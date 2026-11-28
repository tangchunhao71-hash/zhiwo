import YAML from 'yaml';
import { defaultStability } from './lifecycle.js';
import {
  isBasis, isFacet, isKind, isStability, isStatus, isVisibility, type Evidence, type Item,
} from './types.js';

const FM = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = FM.exec(text);
  if (!m) return { data: {}, body: text };
  let data: unknown;
  try { data = YAML.parse(m[1]!); } catch { return { data: {}, body: m[2] ?? '' }; }
  return { data: data && typeof data === 'object' ? data as Record<string, unknown> : {}, body: m[2] ?? '' };
}

const str = (v: unknown): string | undefined => {
  if (v instanceof Date) return v.toISOString();
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};

const strList = (v: unknown): string[] => (
  Array.isArray(v) ? v.map((x) => str(x)).filter((x): x is string => !!x) : []);

function parseEvidence(v: unknown): Evidence[] {
  if (!Array.isArray(v)) return [];
  const out: Evidence[] = [];
  for (const e of v) {
    if (typeof e === 'string' && e.trim()) out.push({ ref: e.trim() });
    else if (e && typeof e === 'object') {
      const o = e as Record<string, unknown>;
      const ref = str(o.ref);
      if (ref) out.push({ ref, quote: str(o.quote), at: str(o.at), ...(o.pending === true ? { pending: true } : {}) });
    }
  }
  return out;
}

/**
 * Parse an item file. Returns null when the file is not a valid item.
 * Fields added after M1 default so that M1 files stay valid without rewriting:
 * `kind: fact`, `basis: stated`, stability from kind + facet.
 */
export function parseItem(text: string, space: string): Item | null {
  const { data, body } = parseFrontmatter(text);
  const id = str(data.id);
  if (!id || !isFacet(data.facet)) return null;
  const lines = body.replace(/^\s+/, '').split('\n');
  let title = str(data.title);
  let content = body.trim();
  if (!title && lines[0]?.startsWith('# ')) {
    title = lines[0].slice(2).trim();
    content = lines.slice(1).join('\n').trim();
  }
  const kind = isKind(data.kind) ? data.kind : 'fact';
  return {
    id,
    rev: Number.isInteger(data.rev) && (data.rev as number) > 0 ? data.rev as number : 1,
    title: title ?? content.slice(0, 60),
    body: content,
    kind,
    facet: data.facet,
    space,
    basis: isBasis(data.basis) ? data.basis : 'stated',
    stability: isStability(data.stability) ? data.stability : defaultStability(kind, data.facet),
    visibility: isVisibility(data.visibility) ? data.visibility : 'agents',
    status: isStatus(data.status) ? data.status : 'active',
    tags: strList(data.tags),
    appliesTo: strList(data.applies_to),
    evidence: parseEvidence(data.evidence),
    conflicts: strList(data.conflicts),
    heldFor: str(data.held_for),
    needsReview: data.needs_review === true ? true : undefined,
    source: str(data.source) ?? 'user',
    confidence: typeof data.confidence === 'number' ? data.confidence : undefined,
    created: str(data.created) ?? new Date(0).toISOString(),
    updated: str(data.updated) ?? str(data.created) ?? new Date(0).toISOString(),
    confirmedAt: str(data.confirmed_at),
    eventDate: str(data.event_date),
    validFrom: str(data.valid_from),
    validTo: str(data.valid_to),
    supersedes: str(data.supersedes),
    supersededBy: str(data.superseded_by),
  };
}

export function serializeItem(item: Item): string {
  const data: Record<string, unknown> = {
    id: item.id,
    rev: item.rev ?? 1,
    kind: item.kind,
    facet: item.facet,
    basis: item.basis,
    status: item.status,
    stability: item.stability,
    visibility: item.visibility,
    source: item.source,
    created: item.created,
    updated: item.updated,
  };
  if (item.tags.length) data.tags = item.tags;
  if (item.appliesTo.length) data.applies_to = item.appliesTo;
  if (item.evidence.length) {
    data.evidence = item.evidence.map((e) => {
      const o: Record<string, string | boolean> = { ref: e.ref };
      if (e.quote) o.quote = e.quote;
      if (e.at) o.at = e.at;
      if (e.pending) o.pending = true;
      return o;
    });
  }
  if (item.conflicts.length) data.conflicts = item.conflicts;
  if (item.heldFor) data.held_for = item.heldFor;
  if (item.needsReview) data.needs_review = true;
  if (item.confidence !== undefined) data.confidence = item.confidence;
  if (item.confirmedAt) data.confirmed_at = item.confirmedAt;
  if (item.eventDate) data.event_date = item.eventDate;
  if (item.validFrom) data.valid_from = item.validFrom;
  if (item.validTo) data.valid_to = item.validTo;
  if (item.supersedes) data.supersedes = item.supersedes;
  if (item.supersededBy) data.superseded_by = item.supersededBy;
  const fm = YAML.stringify(data).trimEnd();
  return `---\n${fm}\n---\n# ${item.title}\n\n${item.body.trim()}\n`;
}
