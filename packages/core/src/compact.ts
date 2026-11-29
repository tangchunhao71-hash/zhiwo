import { BASES, type Basis, type Item } from './types.js';
import { contentJaccard, divergentNumbers, judgeAgainstNeighbour } from './lib/contradictionGuards.js';
import type { Embedder } from './lib/embedClient.js';
import { VectorCache, embedText } from './semantic.js';
import type { Vault } from './vault.js';

/**
 * Compaction & conflict surfacing (Layer 5): find near-duplicate active records
 * within each `(space, facet)` bucket plus unresolved live conflict pairs, pick
 * canonical survivors, and apply merges/resolutions atomically in a vault batch.
 */

export interface DuplicateGroup {
  space: string;
  facet: string;
  keep: Item;
  drop: Item[];
  reason: 'exact' | 'lexical' | 'semantic';
  score: number;
}

export interface ConflictPair {
  newer: Item;
  older: Item;
}

export interface CompactPlan {
  duplicates: DuplicateGroup[];
  conflicts: ConflictPair[];
}

export interface CompactResult {
  merged: number;
  droppedIds: string[];
  conflictsResolved: number;
}

const BASIS_ORDER: Record<Basis, number> = Object.fromEntries(BASES.map((b, i) => [b, BASES.length - i])) as Record<Basis, number>;
const fingerprint = (s: string) => s.toLowerCase().replace(/[\s\p{P}]+/gu, '');
const scopeKey = (i: Item) => [...i.appliesTo].sort().join('\0');
const dot = (a: Float32Array, b: Float32Array): number => {
  if (a.length !== b.length) return -1;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i]! * b[i]!;
  return s;
};
const compareSurvivor = (a: Item, b: Item): number => (
  (b.confirmedAt ? 1 : 0) - (a.confirmedAt ? 1 : 0)
  || (BASIS_ORDER[b.basis] ?? 0) - (BASIS_ORDER[a.basis] ?? 0)
  || b.evidence.length - a.evidence.length
  || b.updated.localeCompare(a.updated)
  || a.id.localeCompare(b.id)
);

function similarity(
  a: Item,
  b: Item,
  vecs?: Map<string, Float32Array>,
): { reason: DuplicateGroup['reason']; score: number } | null {
  if (a.visibility !== b.visibility || scopeKey(a) !== scopeKey(b)) return null;
  if (a.eventDate && b.eventDate && a.eventDate.slice(0, 10) !== b.eventDate.slice(0, 10)) return null;
  if (fingerprint(a.body) === fingerprint(b.body) && fingerprint(a.body)) {
    return { reason: 'exact', score: 1 };
  }
  if (divergentNumbers(a.body, b.body)) return null;
  if (judgeAgainstNeighbour(a.body, b.body) !== 'none' || judgeAgainstNeighbour(b.body, a.body) !== 'none') return null;
  const jac = contentJaccard(a.body, b.body);
  if (jac >= 0.72) return { reason: 'lexical', score: Math.round(jac * 1000) / 1000 };
  const va = vecs?.get(embedText(a));
  const vb = vecs?.get(embedText(b));
  if (va && vb) {
    const sim = dot(va, vb);
    if (sim >= 0.90) return { reason: 'semantic', score: Math.round(sim * 1000) / 1000 };
  }
  return null;
}

export async function planCompact(
  vault: Vault,
  opts: { space?: string; embedder?: Embedder | null } = {},
): Promise<CompactPlan> {
  const live = vault.list({
    statuses: ['active', 'hypothesis'],
    ...(opts.space ? { spaces: [opts.space] } : {}),
    limit: 5000,
  }).map((h) => h.item);
  const byId = new Map(live.map((i) => [i.id, i]));
  const active = live.filter((i) => i.status === 'active' && !i.heldFor);

  let vecs: Map<string, Float32Array> | undefined;
  if (opts.embedder && active.length > 1) {
    const cache = VectorCache.for(vault);
    try { vecs = cache.getMany(opts.embedder.id, active.map(embedText)); } finally { cache.close(); }
  }

  const buckets = new Map<string, Item[]>();
  for (const item of active) {
    const k = `${item.space}\0${item.facet}`;
    const list = buckets.get(k) ?? [];
    list.push(item);
    buckets.set(k, list);
  }

  const duplicates: DuplicateGroup[] = [];
  for (const items of buckets.values()) {
    if (items.length < 2) continue;
    const sorted = [...items].sort(compareSurvivor);
    const taken = new Set<string>();
    for (let i = 0; i < sorted.length; i += 1) {
      const keep = sorted[i]!;
      if (taken.has(keep.id)) continue;
      const drop: Item[] = [];
      let bestReason: DuplicateGroup['reason'] = 'exact';
      let bestScore = 0;
      for (let j = i + 1; j < sorted.length; j += 1) {
        const cand = sorted[j]!;
        if (taken.has(cand.id)) continue;
        const sim = similarity(keep, cand, vecs);
        if (!sim) continue;
        drop.push(cand);
        taken.add(cand.id);
        if (sim.score > bestScore) { bestScore = sim.score; bestReason = sim.reason; }
      }
      if (drop.length) {
        taken.add(keep.id);
        duplicates.push({ space: keep.space, facet: keep.facet, keep, drop, reason: bestReason, score: bestScore });
      }
    }
  }

  const pairSeen = new Set<string>();
  const conflicts: ConflictPair[] = [];
  for (const item of live) {
    for (const cid of item.conflicts) {
      const other = byId.get(cid);
      if (!other) continue;
      const key = item.id < other.id ? `${item.id}|${other.id}` : `${other.id}|${item.id}`;
      if (pairSeen.has(key)) continue;
      pairSeen.add(key);
      const [newer, older] = compareSurvivor(item, other) <= 0 ? [item, other] : [other, item];
      conflicts.push({ newer, older });
    }
  }
  return { duplicates, conflicts };
}

export function applyCompact(
  vault: Vault,
  plan: CompactPlan,
  opts: { resolveConflicts?: 'keep-newer' | 'none' } = {},
): CompactResult {
  let merged = 0;
  const droppedIds: string[] = [];
  let conflictsResolved = 0;
  vault.batch(() => {
    const dropped = new Set<string>();
    for (const group of plan.duplicates) {
      for (const item of group.drop) {
        if (dropped.has(item.id) || dropped.has(group.keep.id)) continue;
        const keepLive = vault.get(group.keep.id);
        const dropLive = vault.get(item.id);
        if (!keepLive || !dropLive || keepLive.item.status !== 'active' || dropLive.item.status !== 'active' || keepLive.item.visibility !== dropLive.item.visibility) continue;
        vault.mergeDuplicate(group.keep.id, item.id);
        dropped.add(item.id);
        droppedIds.push(item.id);
        merged += 1;
      }
    }
    if (opts.resolveConflicts === 'keep-newer') {
      for (const pair of plan.conflicts) {
        if (dropped.has(pair.newer.id) || dropped.has(pair.older.id)) continue;
        if (pair.newer.heldFor) continue;
        vault.resolveConflictPair(pair.newer.id, pair.older.id, 'supersede');
        conflictsResolved += 1;
      }
    }
  });
  return { merged, droppedIds, conflictsResolved };
}
