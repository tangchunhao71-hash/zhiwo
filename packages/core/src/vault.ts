import { randomBytes } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { touchLock, withFileLock, yieldLock } from './lock.js';
import { History, appendActivity, appendJsonlWithRotation, contentHash, readActivity, type Activity, type Revision } from './history.js';
import { SourceStore } from './sources.js';
import {
  captureConfigOf, configPath, initConfig, policyFor, readConfig, removePinIn, setCaptureIn, setContextPacksEnabledIn,
  setPinIn, setTrustIn, updateConfig, type CaptureConfig, type VaultConfig,
} from './config.js';
import { atomicWrite } from './fsutil.js';
import { scanMemoryText } from './guard.js';
import { VaultIndex, spaceOfPath, type Hit, type SearchFilter } from './index-db.js';
import { judgeAgainstNeighbour, type GuardVerdict } from './lib/contradictionGuards.js';
import { defaultStability, independentEvidence, initialStatus, isGuessedTrait, PROMOTE_AT_EVIDENCE, traitEstablished } from './lifecycle.js';
import { parseItem, serializeItem } from './markdown.js';
import { GLOSSARY_TEMPLATE, ME_TEMPLATE, NOW_TEMPLATE, VAULT_README } from './templates.js';
import {
  SERVABLE, VISIBILITIES, isBasis, isFacet, isKind, isStability, isValidContext, isValidSpace, isVisibility,
  type Basis, type ClientPolicy, type Evidence, type Facet, type Item, type Kind, type Stability,
  type Visibility,
} from './types.js';
import { statePath, writeLockPath, STATE_DIR } from './layout.js';

export function defaultHome(): string {
  const env = process.env.ZHIWO_HOME;
  if (env) return resolve(env.replace(/^~(?=$|[\\/])/, homedir()));
  return join(homedir(), 'zhiwo');
}

export interface RememberInput {
  body: string;
  title?: string;
  facet: Facet;
  space: string;
  /** Layer: `fact` (default), `episode` (something that happened) or `trait` (a pattern). */
  kind?: Kind;
  /** How we know it; default `stated`. Observations and inferences start as hypotheses. */
  basis?: Basis;
  stability?: Stability;
  visibility?: Visibility;
  tags?: string[];
  appliesTo?: string[];
  evidence?: Evidence[];
  confidence?: number;
  eventDate?: string;
  validFrom?: string;
  /** Id of an item this one replaces; the old one is end-dated, not deleted. */
  supersedes?: string;
  /**
   * Hold the record for the user regardless of basis (e.g. `untrusted-client:<name>`).
   * A held record is a hypothesis that only the user's confirmation can release.
   */
  heldFor?: string;
  /**
   * Scan the text for injection-shaped content and hold on a hit. Default true;
   * pass false only for text the user typed themselves.
   */
  scan?: boolean;
  /** Ids this record is known to disagree with (e.g. an LLM `updates` tag that failed the evidence gates). */
  conflictsWith?: string[];
  /**
   * When what the record says was observed, if earlier than now (a conversation
   * from an imported history). Sets `created` and the evidence time, so the
   * record ages from then and `as of` queries place it correctly.
   */
  observedAt?: string;
  source: string;
}

/** A similar existing record and what the deterministic guards make of the pair. */
export interface Neighbour extends Hit {
  /** `supersede`: the new text reads as a correction of this one. `conflict`: they disagree. */
  verdict: GuardVerdict;
}

export interface RememberResult {
  item: Item;
  similar: Neighbour[];
  superseded?: Item;
  /** Records that cited the superseded one as evidence and now need review. */
  flagged: string[];
  /** Set when the record was held instead of taking effect. */
  held?: { reason: string; excerpt?: string };
}

export interface Receipt {
  ts: string;
  client: string;
  tool: string;
  query?: string;
  /** Records actually handed to the client (after budget), not merely retrieved. */
  ids: string[];
  /** Retrieved but not delivered: over budget or not applicable. */
  dropped?: string[];
  /** `id@rev` of what was delivered: which VERSION the client saw. */
  versions?: string[];
}

/**
 * Prepare a hand-written doc for serving: drop HTML comments, private blocks,
 * unfilled template bullets (`- 称呼：`, `-`) and headings left with no content.
 */
export function stripPrivate(text: string): string {
  const lines = text
    .replace(/<!--\s*private\s*-->[\s\S]*?<!--\s*\/private\s*-->/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .filter((l) => !/^\s*[-*]\s*([^：:\n]{1,20}[：:])?\s*$/.test(l));
  const level = (l: string) => /^(#{1,6})\s/.exec(l)?.[1]!.length ?? 0;
  // Repeat so a parent heading whose children were all empty also goes.
  let current = lines;
  for (let pass = 0; pass < 6; pass += 1) {
    const kept: string[] = [];
    for (let i = 0; i < current.length; i += 1) {
      const h = level(current[i]!);
      if (h) {
        let j = i + 1;
        while (j < current.length && !current[j]!.trim()) j += 1;
        const next = j < current.length ? level(current[j]!) : 0;
        if (j >= current.length || (next && next <= h)) continue;
      }
      kept.push(current[i]!);
    }
    if (kept.length === current.length) break;
    current = kept;
  }
  return current.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const GITIGNORE_LINES = [
  '.zhiwo/index.sqlite*', '.zhiwo/vectors.sqlite*', '.zhiwo/ops.sqlite*', '.zhiwo/.env', '.zhiwo/*.tmp', '.zhiwo/*.lock',
  '.zhiwo/*.jsonl.1', '.zhiwo/now.proposed.md', '.zhiwo/now.bak.md', '.zhiwo/sync.json',
  '.zhiwo/queue/', '.zhiwo/transcripts/', 'sources/', '.zhiwo/auth.sqlite*', 'pages/',
];

/** Ceiling on what me.md / now.md / glossary.md contribute to a session. */
export const DOC_MAX_CHARS = { me: 6000, now: 3000, glossary: 3000 } as const;

/** Keep API keys and derived caches out of a vault that is under git. */
function protectSecrets(root: string): void {
  try {
    const file = join(root, '.gitignore');
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const have = new Set(current.split('\n').map((l) => l.trim()));
    const missing = GITIGNORE_LINES.filter((l) => !have.has(l));
    if (missing.length) writeFileSync(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  } catch { /* read-only vault: nothing to protect against */ }
}

/**
 * Load `KEY=value` lines from the vault's `.zhiwo/.env` into the environment,
 * without overriding variables that are already set. AI tools launched from a
 * GUI do not inherit the shell's environment, so keys need a home on disk.
 */
export function loadEnvFile(file: string): void {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]!] === undefined) process.env[m[1]!] = value;
  }
}

/** Guard-flagged clashes with this many look-alikes at once read as a series, not a contradiction. */
const SERIES_CLASH = 3;

/** Numbers in order of appearance (full-width digits folded, thousands separators dropped). */
function numbersInOrder(text: string): string[] {
  const folded = String(text ?? '').replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  return (folded.match(/\d[\d,，]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/[,，]/g, ''));
}

/** How many number positions differ between two texts (a different count of numbers counts as all). */
function numbersThatDiffer(a: string, b: string): number {
  const x = numbersInOrder(a);
  const y = numbersInOrder(b);
  if (x.length !== y.length) return Math.max(x.length, y.length);
  return x.reduce((n, v, i) => n + (v === y[i] ? 0 : 1), 0);
}

function newId(now: Date): string {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `${d}-${randomBytes(4).toString('hex')}`;
}

export class Vault {
  readonly index: VaultIndex;
  readonly history: History;
  readonly sources: SourceStore;
  /** Who is acting, for history and the activity log: `user`, `agent:<client>`, `capture:<client>`. */
  actor = 'user';
  /** Through which surface: `cli`, `mcp`, `hook`, `process`, `api`. */
  via = 'cli';

  private constructor(readonly root: string) {
    protectSecrets(root);
    loadEnvFile(statePath(root, '.env'));
    this.history = new History(statePath(root, 'history.sqlite'));
    this.sources = new SourceStore(root);
    this.index = new VaultIndex(
      root,
      statePath(root, 'index.sqlite'),
      (fn, opts) => withFileLock(writeLockPath(root), fn, opts),
      (previous, rel, removed) => {
        // A file changed or vanished outside Zhiwo: keep the version we last knew.
        this.history.record({
          id: previous.id, rev: previous.rev ?? 1, ts: new Date().toISOString(), actor: 'user', via: 'file',
          action: removed ? 'hand-delete' : 'hand-edit', text: serializeItem(previous), path: rel,
        });
        this.activity({ action: removed ? 'hand-delete' : 'hand-edit', ids: [previous.id], actor: 'user', via: 'file' });
      },
    );
    this.index.sync();
  }

  static exists(root: string): boolean {
    return existsSync(configPath(root));
  }

  /** Create the vault layout. Never overwrites existing files. */
  static init(root: string): { created: string[] } {
    const created: string[] = [];
    const put = (rel: string, text: string) => {
      const p = join(root, rel);
      if (existsSync(p)) return;
      atomicWrite(p, text);
      created.push(rel);
    };
    for (const dir of ['spaces/personal', 'spaces/work', 'spaces/projects', STATE_DIR]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    put('me.md', ME_TEMPLATE);
    put('now.md', NOW_TEMPLATE);
    put('glossary.md', GLOSSARY_TEMPLATE);
    put('README.md', VAULT_README);
    put('.gitignore', `${GITIGNORE_LINES.join('\n')}\n`);
    const config = initConfig(root);
    if (config) created.push(config);
    return { created };
  }

  static open(root = defaultHome()): Vault {
    if (!Vault.exists(root)) {
      throw new Error(`No Zhiwo vault at ${root}. Run \`zhiwo init\` first (or set ZHIWO_HOME).`);
    }
    return new Vault(root);
  }

  close(): void { this.index.close(); this.history.close(); }

  /**
   * Re-read changed files into the index before a read. Skipped inside a batch
   * (the batch synced once and every write updates the index itself), and
   * within `syncTtlMs` of the last sync — long-running readers such as the MCP
   * server and the session-start hook set it so one compile does not walk the
   * vault a dozen times.
   */
  syncTtlMs = 0;
  private lastSync = 0;
  private sync(): void {
    if (this.batchIds) return;
    if (this.syncTtlMs > 0 && Date.now() - this.lastSync < this.syncTtlMs) return;
    this.index.sync();
    this.lastSync = Date.now();
  }

  private batchIds?: Set<string>;
  private batchWrites = 0;
  private lastBatchYield = 0;
  /** Contradiction-guard hits not recorded as conflicts during the last batch (see conflictPlausible). */
  lastBatchSuppressed = 0;

  /**
   * Many writes under one lock and one index sync — for imports and backfill.
   * Re-entrant. Inside a batch, records written by the same batch are never
   * flagged as conflicting with each other: a list of runs or expenses has the
   * same sentence shape with different numbers by nature.
   */
  batch<T>(fn: () => T): T {
    return this.locked(() => {
      if (this.batchIds) return fn();
      this.index.sync();
      this.lastSync = Date.now();
      this.batchIds = new Set();
      this.lastBatchYield = Date.now();
      this.lastBatchSuppressed = 0;
      this.index.begin();
      try {
        return fn();
      } finally {
        this.batchIds = undefined;
        this.lastBatchYield = 0;
        // Commit even on failure: the files already written must stay indexed.
        this.index.commit();
      }
    });
  }

  /**
   * Whether a contradiction-guard hit between two records can be a real
   * contradiction. Not when either is an episode (two runs of different
   * lengths both happened), not when both are dated to different days, and
   * not between records written by the same batch.
   */
  private conflictPlausible(a: Item, b: Item): boolean {
    if (a.kind === 'episode' || b.kind === 'episode') return false;
    // "port 8080" vs "port 9090" changes one value of one fact; when several numbers differ
    // at once (item number, topic number, amount) these are two different items.
    if (numbersThatDiffer(a.body, b.body) >= 2) return false;
    if (a.eventDate && b.eventDate && a.eventDate.slice(0, 10) !== b.eventDate.slice(0, 10)) return false;
    if (this.batchIds?.has(b.id)) return false;
    return true;
  }

  /** Append to the activity log. Never throws: logging must not break a write that already happened. */
  activity(a: Omit<Activity, 'ts' | 'actor' | 'via'> & { actor?: string; via?: string }): void {
    try {
      appendActivity(statePath(this.root, 'activity.jsonl'), { actor: this.actor, via: this.via, ...a });
    } catch { /* see above */ }
  }

  readActivity(filter: { security?: boolean; id?: string; limit?: number; since?: string } = {}): Activity[] {
    return readActivity(statePath(this.root, 'activity.jsonl'), filter);
  }

  /**
   * Hold the vault's write lock for a read-modify-write. Every public mutation
   * goes through this, and reads the record afresh inside it.
   */
  private locked<T>(fn: () => T): T {
    return withFileLock(writeLockPath(this.root), fn);
  }

  // Config and client policy live in config.ts; here they get the write lock and the activity log.

  config(): VaultConfig { return readConfig(this.root); }

  policy(client: string): ClientPolicy { return policyFor(this.config(), client); }

  captureConfig(): CaptureConfig { return captureConfigOf(this.config()); }

  /** Turn capture on or off, globally or for one project slug. */
  setCapture(on: boolean, project?: string): CaptureConfig {
    this.locked(() => updateConfig(this.root, (raw) => setCaptureIn(raw, on, project)));
    this.activity({ action: 'capture-config', detail: `${project ?? '全局'} → ${on ? '开' : '关'}` });
    return this.captureConfig();
  }

  /** Set a client's trust level in config.json, keeping the rest of its entry. */
  setTrust(client: string, trust: 'trusted' | 'untrusted'): void {
    this.locked(() => updateConfig(this.root, (raw) => setTrustIn(raw, client, trust)));
    this.activity({ action: 'trust', detail: `${client} → ${trust}` });
  }

  /** Pin a record into a context scope (`*` or a valid context path, max 5 per scope). */
  pin(id: string, scope = '*'): string[] {
    if (!this.get(id)) throw new Error(`没有找到记录 ${id}`);
    if (scope !== '*' && !isValidContext(scope)) throw new Error(`invalid context scope: ${scope}`);
    let next: string[] = [];
    this.locked(() => updateConfig(this.root, (raw) => { next = setPinIn(raw, id, scope); }));
    this.activity({ action: 'pin', ids: [id], detail: scope });
    return next;
  }

  /** Unpin a record from a context scope (or all scopes when `scope` is omitted). */
  unpin(id: string, scope?: string): boolean {
    if (scope !== undefined && scope !== '*' && !isValidContext(scope)) throw new Error(`invalid context scope: ${scope}`);
    let removed = false;
    this.locked(() => updateConfig(this.root, (raw) => { removed = removePinIn(raw, id, scope); }));
    if (removed) this.activity({ action: 'unpin', ids: [id], detail: scope ?? 'all' });
    return removed;
  }

  /** Enable or disable L5 context packs by default for session-start and `zhiwo context`. */
  setContextPacks(enabled: boolean): void {
    this.locked(() => updateConfig(this.root, (raw) => setContextPacksEnabledIn(raw, enabled)));
    this.activity({ action: 'context-packs', detail: enabled ? '开' : '关' });
  }

  /** me.md / now.md / glossary.md with comments and private blocks removed. */
  readDoc(name: 'me' | 'now' | 'glossary'): string {
    let text: string;
    try {
      text = stripPrivate(readFileSync(join(this.root, `${name}.md`), 'utf8'));
    } catch {
      return '';
    }
    // These files go to every session in full, outside the record budget, so they need a ceiling of their own.
    const max = DOC_MAX_CHARS[name];
    if (text.length <= max) return text;
    const cut = text.lastIndexOf('\n', max);
    return `${text.slice(0, cut > max * 0.6 ? cut : max)}\n\n（${name}.md 超过 ${max} 字，后面的内容没有给 AI。）`;
  }

  /** The user's extraction guidance for a space (`spaces/<space>/guide.md`), if any. */
  readGuide(space: string): string {
    try {
      return stripPrivate(readFileSync(join(this.root, 'spaces', space, 'guide.md'), 'utf8')).slice(0, 4000);
    } catch {
      return '';
    }
  }

  private pathFor(item: Item): string {
    return join(this.root, 'spaces', item.space, item.facet, `${item.id}.md`);
  }

  private rel(abs: string): string { return abs.slice(this.root.length + 1).replace(/\\/g, '/'); }

  /**
   * Write a record. The version being replaced goes to history FIRST: if that
   * fails, the record file is not touched. Sets `item.rev` to the next number.
   */
  private write(item: Item, path: string, action = 'update'): void {
    let prevText: string | undefined;
    try { prevText = readFileSync(path, 'utf8'); } catch { /* new record */ }
    if (prevText !== undefined) {
      const prevRev = parseItem(prevText, item.space)?.rev ?? 1;
      this.history.record({
        id: item.id, rev: prevRev, ts: new Date().toISOString(), actor: this.actor, via: this.via, action, text: prevText,
        path: this.rel(path),
      });
      item.rev = prevRev + 1;
    } else {
      item.rev = item.rev ?? 1;
    }
    atomicWrite(path, serializeItem(item));
    const st = statSync(path);
    this.index.upsert(item, this.rel(path), st.mtimeMs, st.size);
    this.afterBatchWrite();
  }

  private afterBatchWrite(): void {
    if (!this.batchIds) return;
    this.batchWrites += 1;
    const dueYield = Date.now() - this.lastBatchYield >= 1000;
    if (this.batchWrites % 200 !== 0 && !dueYield) return;
    touchLock(writeLockPath(this.root));
    if (dueYield) {
      yieldLock(writeLockPath(this.root), () => this.index.commit(), () => { this.index.sync(); this.index.begin(); });
      this.lastBatchYield = Date.now();
    } else {
      this.index.commit();
      this.index.begin();
    }
  }

  get(id: string): { item: Item; path: string } | null {
    this.sync();
    return this.index.get(id);
  }

  /** Restore the title/body/metadata that held at `at`, keeping current privacy and lifecycle locks. */
  snapshotAt(item: Item, at: Date): Item {
    const rev = this.history.firstAfter(item.id, at.toISOString());
    if (!rev) return item;
    const space = spaceOfPath(rev.path) ?? item.space;
    const parsed = parseItem(rev.text, space);
    if (!parsed) return item;
    return {
      ...parsed,
      space,
      status: item.status,
      validTo: item.validTo,
      supersededBy: item.supersededBy,
      heldFor: item.heldFor,
      visibility: !SERVABLE.has(item.visibility) ? item.visibility : parsed.visibility,
    };
  }

  private rememberUnlocked(input: RememberInput, now = new Date(), opts: { neighbours?: Hit[] } = {}): RememberResult {
    const body = input.body.trim();
    if (!body) throw new Error('body is required');
    if (!isFacet(input.facet)) throw new Error(`unknown facet: ${String(input.facet)}`);
    if (!isValidSpace(input.space)) throw new Error(`invalid space: ${input.space}`);
    if (input.kind && !isKind(input.kind)) throw new Error(`invalid kind: ${String(input.kind)}`);
    if (input.basis && !isBasis(input.basis)) throw new Error(`invalid basis: ${String(input.basis)}`);
    if (input.stability && !isStability(input.stability)) throw new Error(`invalid stability: ${String(input.stability)}`);
    if (input.visibility && !isVisibility(input.visibility)) throw new Error(`invalid visibility: ${input.visibility}`);
    const appliesTo = (input.appliesTo ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean);
    for (const c of appliesTo) if (!isValidContext(c)) throw new Error(`invalid applies_to: ${c}`);
    this.sync();
    const ts = now.toISOString();
    const observed = input.observedAt && Date.parse(input.observedAt) < now.getTime() ? new Date(input.observedAt).toISOString() : ts;
    const kind = input.kind ?? 'fact';
    const basis = input.basis ?? 'stated';
    const evidence = (input.evidence ?? [])
      .filter((e) => e.ref?.trim())
      .map((e) => ({
        ref: e.ref.trim(), quote: e.quote?.trim().slice(0, 500) || undefined, at: e.at ?? observed,
        ...(e.untrusted ? { untrusted: true } : {}),
      }));
    const item: Item = {
      id: newId(now),
      title: (input.title?.trim() || body.split('\n')[0]!).slice(0, 120),
      body,
      kind,
      facet: input.facet,
      space: input.space,
      basis,
      stability: input.stability ?? defaultStability(kind, input.facet),
      visibility: input.visibility ?? 'agents',
      status: 'active',
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
      appliesTo,
      evidence,
      conflicts: [],
      source: input.source,
      confidence: input.confidence,
      created: observed,
      updated: ts,
      eventDate: input.eventDate,
      validFrom: input.validFrom,
    };

    // Hold instead of trusting: an untrusted writer, or text shaped like an injection.
    // Quotes are scanned too — they are served alongside the record.
    const finding = input.scan === false ? undefined
      : scanMemoryText([item.title, body, ...evidence.map((e) => e.quote ?? '')].join('\n'))[0];
    const heldFor = input.heldFor ?? (finding ? `injection:${finding.pattern}` : undefined);
    if (heldFor) {
      item.heldFor = heldFor;
      item.evidence = item.evidence.map((e) => ({ ...e, untrusted: true }));
    }
    item.status = heldFor ? 'hypothesis'
      : isGuessedTrait(item) ? (traitEstablished(item) ? 'active' : 'hypothesis')
      : initialStatus(basis, independentEvidence(item));
    const conflictsWith = [...(input.conflictsWith ?? [])];
    // A held record cannot replace anything; what it wanted to replace becomes a conflict to resolve.
    const supersedesId = heldFor ? undefined : input.supersedes;
    if (heldFor && input.supersedes) conflictsWith.push(input.supersedes);

    let superseded: Item | undefined;
    if (supersedesId) {
      const old = this.index.get(supersedesId);
      if (!old) throw new Error(`supersedes: no item ${supersedesId}`);
      if (old.item.status !== 'active' && old.item.status !== 'hypothesis') {
        throw new Error(`supersedes: item ${supersedesId} is ${old.item.status}`);
      }
      // A guess must not silently replace something the user said.
      if (item.status !== 'active') {
        throw new Error('supersedes: only a stated/corrected record (or one with enough evidence) can replace another');
      }
      item.supersedes = old.item.id;
      superseded = { ...old.item, status: 'superseded', supersededBy: item.id, validTo: observed, updated: ts };
    }

    // Similar live records in the same space, judged by the deterministic guards
    // (ported from Rememly). A `conflict` is recorded on the new record; nothing
    // is ever replaced on a guard's say-so.
    const lexical = this.index.search(`${item.title} ${body.slice(0, 200)}`, {
      spaces: [item.space], statuses: ['active', 'hypothesis'], limit: 4,
    }, { fallback: false });
    // Callers with an embedder pass semantic neighbours too (semantic.ts).
    const seenIds = new Set<string>();
    const similar: Neighbour[] = [...(opts.neighbours ?? []), ...lexical]
      .filter((h) => h.item.id !== supersedesId && h.item.space === item.space
        && ['active', 'hypothesis'].includes(h.item.status)
        && !seenIds.has(h.item.id) && seenIds.add(h.item.id))
      .slice(0, 5)
      .map((h) => {
        const verdict = judgeAgainstNeighbour(body, h.item.body);
        if (verdict === 'conflict' && !this.conflictPlausible(item, h.item)) {
          if (this.batchIds) this.lastBatchSuppressed += 1;
          return { ...h, verdict: 'none' as const };
        }
        return { ...h, verdict };
      });
    // A contradiction pairs one record with one other. A new record that "clashes" with several
    // look-alikes at once is one more item of a series (runs, expenses, numbered notes) — but only
    // if those look-alikes also differ from EACH OTHER. Several copies of one old value ("port
    // 8080" recorded three times) are still one fact, and a new value still contradicts it.
    const clashing = similar.filter((n) => n.verdict === 'conflict');
    const distinctValues = new Set(clashing.map((n) => numbersInOrder(n.item.body).join(','))).size;
    if (clashing.length >= SERIES_CLASH && distinctValues >= 2) {
      for (const n of similar) if (n.verdict === 'conflict') { n.verdict = 'none'; if (this.batchIds) this.lastBatchSuppressed += 1; }
    }
    item.conflicts = [...new Set([
      ...conflictsWith.filter((id) => id !== supersedesId && !!this.index.get(id)),
      ...similar.filter((n) => n.verdict === 'conflict').map((n) => n.item.id),
    ])];

    this.write(item, this.pathFor(item));
    this.batchIds?.add(item.id);
    let flagged: string[] = [];
    if (superseded) {
      this.write(superseded, join(this.root, this.index.get(superseded.id)!.path), 'supersede');
      flagged = this.flagDependents(superseded.id, ts);
    }
    const held = heldFor ? { reason: heldFor, excerpt: finding?.excerpt } : undefined;
    this.activity({
      action: held ? 'held' : 'remember', actor: input.source, ids: [item.id, ...(superseded ? [superseded.id] : [])],
      detail: [held?.reason, superseded ? `替代 ${superseded.id}` : '', item.conflicts.length ? `冲突 ${item.conflicts.join(',')}` : '']
        .filter(Boolean).join('；') || undefined,
    });
    return { item, similar, superseded, flagged, held };
  }

  /** Evidence a record rests on changed: mark the records citing it for review. */
  private flagDependents(id: string, ts: string): string[] {
    const out: string[] = [];
    for (const dep of this.index.dependents(`item:${id}`)) {
      if (dep.item.needsReview || !['active', 'hypothesis'].includes(dep.item.status)) continue;
      this.write({ ...dep.item, needsReview: true, updated: ts }, join(this.root, dep.path), 'needs-review');
      out.push(dep.item.id);
    }
    return out;
  }

  private mustGet(id: string): { item: Item; path: string } {
    const found = this.get(id);
    if (!found) throw new Error(`no item ${id}`);
    return found;
  }

  /**
   * Add evidence to a record. A hypothesis becomes active once it has
   * PROMOTE_AT_EVIDENCE independent pieces — the same ref twice counts once.
   */
  private supportUnlocked(
    id: string,
    evidence: Evidence,
    now = new Date(),
    opts: {
      /** false for untrusted writers: their evidence is recorded as untrusted and cannot make a record believed. */
      mayPromote?: boolean;
      /** Scan the quote for injection-shaped content. Default true. */
      scan?: boolean;
    } = {},
  ): { item: Item; promoted: boolean } {
    const found = this.mustGet(id);
    if (!['active', 'hypothesis'].includes(found.item.status)) throw new Error(`item ${id} is ${found.item.status}`);
    const ref = evidence.ref?.trim();
    if (!ref) throw new Error('evidence.ref is required');
    const ts = now.toISOString();
    const quote = evidence.quote?.trim().slice(0, 500) || undefined;
    if (opts.scan !== false && quote) {
      const hit = scanMemoryText(quote)[0];
      if (hit) {
        this.activity({ action: 'denied', ids: [id], detail: `reinforce quote injection:${hit.pattern}`, security: true });
        throw new Error('quote contains instruction-like content and was refused');
      }
    }
    const untrusted = opts.mayPromote === false || evidence.untrusted === true;
    // Re-running the same source must not pile up identical evidence (unless upgrading untrusted → trusted).
    const existingIdx = found.item.evidence.findIndex((e) => e.ref === ref && (e.quote ?? undefined) === quote);
    if (existingIdx >= 0) {
      const existing = found.item.evidence[existingIdx]!;
      if (untrusted || !existing.untrusted) return { item: found.item, promoted: false };
      const upgraded = found.item.evidence.map((e, idx) => (idx === existingIdx
        ? { ref: e.ref, ...(e.quote ? { quote: e.quote } : {}), at: evidence.at ?? e.at ?? ts }
        : e));
      const item: Item = { ...found.item, evidence: upgraded, updated: ts };
      const promoted = item.status === 'hypothesis' && !item.heldFor
        && (isGuessedTrait(item) ? traitEstablished(item) : independentEvidence(item) >= PROMOTE_AT_EVIDENCE);
      if (promoted) item.status = 'active';
      this.write(item, join(this.root, found.path), 'support');
      this.activity({ action: promoted ? 'promote' : 'support', ids: [id], detail: ref });
      return { item, promoted };
    }
    const item: Item = {
      ...found.item,
      evidence: [...found.item.evidence, { ref, quote, at: evidence.at ?? ts, ...(untrusted ? { untrusted: true } : {}) }],
      updated: ts,
    };
    const promoted = item.status === 'hypothesis' && !item.heldFor && !untrusted
      && (isGuessedTrait(item) ? traitEstablished(item) : independentEvidence(item) >= PROMOTE_AT_EVIDENCE);
    if (promoted) item.status = 'active';
    this.write(item, join(this.root, found.path), 'support');
    this.activity({ action: promoted ? 'promote' : 'support', ids: [id], detail: ref });
    return { item, promoted };
  }

  /** The user says it is true: believed from now on, conflicts and review flags cleared. */
  private confirmUnlocked(id: string, now = new Date()): Item {
    const found = this.mustGet(id);
    if (!['active', 'hypothesis'].includes(found.item.status)) throw new Error(`item ${id} is ${found.item.status}`);
    const ts = now.toISOString();
    const item: Item = {
      ...found.item, status: 'active', confirmedAt: ts, conflicts: [], needsReview: undefined, heldFor: undefined, updated: ts,
    };
    this.write(item, join(this.root, found.path), 'confirm');
    this.activity({ action: 'confirm', ids: [id], detail: found.item.heldFor ? `放行（${found.item.heldFor}）` : undefined });
    return item;
  }

  /** Pull a believed record back to a held hypothesis (used by `zhiwo scan --hold`). */
  private holdUnlocked(id: string, reason: string, now = new Date()): Item {
    const found = this.mustGet(id);
    const item: Item = { ...found.item, status: 'hypothesis', heldFor: reason, confirmedAt: undefined, updated: now.toISOString() };
    this.write(item, join(this.root, found.path), 'hold');
    this.activity({ action: 'scan-hold', ids: [id], detail: reason });
    return item;
  }

  /** The user says it is wrong. Kept on disk as `retracted`; dependents are flagged. */
  private retractUnlocked(id: string, now = new Date()): { item: Item; flagged: string[] } {
    const found = this.mustGet(id);
    const ts = now.toISOString();
    const item: Item = { ...found.item, status: 'retracted', validTo: found.item.validTo ?? ts, updated: ts };
    this.write(item, join(this.root, found.path), 'retract');
    const flagged = this.flagDependents(id, ts);
    this.activity({ action: 'retract', ids: [id, ...flagged] });
    return { item, flagged };
  }

  /** Soft-forget keeps the file (status: forgotten); hard deletes it. Dependents are flagged. */
  private forgetUnlocked(id: string, opts: { hard?: boolean } = {}, now = new Date()): Item {
    const found = this.mustGet(id);
    const abs = join(this.root, found.path);
    const ts = now.toISOString();
    if (opts.hard) {
      this.history.record({
        id, rev: found.item.rev ?? 1, ts, actor: this.actor, via: this.via, action: 'forget-hard',
        text: readFileSync(abs, 'utf8'), path: found.path,
      });
      rmSync(abs, { force: true });
      this.index.removeById(id);
      const flagged = this.flagDependents(id, ts);
      this.activity({ action: 'forget-hard', ids: [id, ...flagged] });
      return found.item;
    }
    const item: Item = { ...found.item, status: 'forgotten', updated: ts };
    this.write(item, abs, 'forget');
    const flagged = this.flagDependents(id, ts);
    this.activity({ action: 'forget', ids: [id, ...flagged] });
    return item;
  }

  /** Every stored earlier version of a record, oldest first. */
  revisions(id: string): Revision[] {
    return this.history.list(id);
  }

  /**
   * Go back to the previous version of one record (also restores a hard-deleted
   * one). The version being replaced is kept in history, so undo can be undone.
   * Only this record changes: links such as a supersede it took part in are
   * not unwound.
   */
  private undoUnlocked(id: string, now = new Date(), opts: { toRev?: number } = {}): Item {
    const cur = this.get(id);
    const curText = cur ? readFileSync(join(this.root, cur.path), 'utf8') : null;
    const curHash = curText === null ? null : contentHash(curText);
    const versions = [...this.history.list(id)].reverse();
    const prev = opts.toRev !== undefined
      ? versions.find((r) => r.rev === opts.toRev)
      : versions.find((r) => r.hash !== curHash);
    if (!prev) {
      throw new Error(opts.toRev !== undefined ? `${id} has no stored version ${opts.toRev} (see zhiwo history ${id})` : `no earlier version of ${id}`);
    }
    const relPath = cur?.path ?? prev.path;
    const space = /^spaces\/(personal|work|projects\/[^/]+)\//.exec(relPath)?.[1] ?? 'personal';
    const restored = parseItem(prev.text, space);
    if (!restored) throw new Error(`stored version of ${id} is unreadable`);
    restored.updated = now.toISOString();
    this.write(restored, join(this.root, relPath), 'undo');
    this.activity({ action: 'undo', ids: [id], detail: `回到第 ${prev.rev} 版的内容` });
    return restored;
  }

  // --- public mutations: each holds the vault write lock for its whole read-modify-write ---

  remember(input: RememberInput, now = new Date(), opts: { neighbours?: Hit[] } = {}): RememberResult {
    return this.locked(() => this.rememberUnlocked(input, now, opts));
  }

  confirm(id: string, now = new Date()): Item {
    return this.locked(() => this.confirmUnlocked(id, now));
  }

  /** Mark a record for the user to look at again (e.g. a trait that newer records contradict). */
  flag(id: string, reason: string, now = new Date()): Item {
    return this.locked(() => {
      const found = this.mustGet(id);
      const item: Item = { ...found.item, needsReview: true, updated: now.toISOString() };
      this.write(item, join(this.root, found.path), 'needs-review');
      this.activity({ action: 'flag', ids: [id], detail: reason });
      return item;
    });
  }

  /**
   * File `oldId` — learned late, from history — at its place in time in the
   * replacement chain that ends at the newer record `newerId`. The chain is
   * walked back to the first version that started AFTER the old record; the
   * old record is inserted just before it, and whatever came before (if it is
   * older still) now leads to the old record. The old record becomes a past
   * version instead of a conflict, and `as of` answers stay single-valued.
   */
  markReplaced(oldId: string, newerId: string, now = new Date()): Item {
    return this.locked(() => {
      const old = this.mustGet(oldId);
      const start = (i: Item) => Date.parse(i.validFrom ?? i.created);
      const oldStart = start(old.item);
      let next = this.mustGet(newerId);
      for (let hops = 0; hops < 50; hops += 1) {
        const prevId = next.item.supersedes;
        if (!prevId || prevId === oldId) break;
        const prev = this.get(prevId);
        if (!prev || start(prev.item) <= oldStart) break;
        next = prev;
      }
      const prevId = next.item.supersedes && next.item.supersedes !== oldId ? next.item.supersedes : undefined;
      const prev = prevId ? this.get(prevId) : null;
      const ts = now.toISOString();
      const item: Item = {
        ...old.item, status: 'superseded', supersededBy: next.item.id, validTo: new Date(start(next.item)).toISOString(),
        supersedes: prev?.item.id ?? old.item.supersedes, conflicts: [], updated: ts,
      };
      this.write(item, join(this.root, old.path), 'supersede');
      // The pair was never a live contradiction: drop it from the newer record too.
      this.write({ ...next.item, supersedes: oldId, conflicts: next.item.conflicts.filter((c) => c !== oldId), updated: ts },
        join(this.root, next.path), 'supersede');
      if (prev && prev.item.id !== oldId) {
        this.write({ ...prev.item, supersededBy: oldId, validTo: old.item.created, updated: ts }, join(this.root, prev.path), 'supersede');
      }
      this.activity({ action: 'history', ids: [oldId, next.item.id], detail: `旧说法在 ${item.validTo!.slice(0, 10)} 被替代` });
      return item;
    });
  }

  hold(id: string, reason: string, now = new Date()): Item {
    return this.locked(() => this.holdUnlocked(id, reason, now));
  }

  retract(id: string, now = new Date()): { item: Item; flagged: string[] } {
    return this.locked(() => this.retractUnlocked(id, now));
  }

  forget(id: string, opts: { hard?: boolean } = {}, now = new Date()): Item {
    return this.locked(() => this.forgetUnlocked(id, opts, now));
  }

  /** Back to the previous version, or to stored version `toRev` (`zhiwo history` lists them). */
  undo(id: string, now = new Date(), opts: { toRev?: number } = {}): Item {
    return this.locked(() => this.undoUnlocked(id, now, opts));
  }

  support(
    id: string,
    evidence: Evidence,
    now = new Date(),
    opts: { mayPromote?: boolean; scan?: boolean } = {},
  ): { item: Item; promoted: boolean } {
    return this.locked(() => this.supportUnlocked(id, evidence, now, opts));
  }

  /** Merge duplicate `dropId` into `keepId`: combine evidence/tags/contexts and mark `dropId` superseded. */
  mergeDuplicate(keepId: string, dropId: string, now = new Date()): Item {
    if (keepId === dropId) throw new Error('cannot merge a record into itself');
    return this.locked(() => {
      const keep = this.mustGet(keepId);
      const drop = this.mustGet(dropId);
      if (keep.item.visibility !== drop.item.visibility) throw new Error('cannot merge records with different visibility');
      if (!['active', 'hypothesis'].includes(keep.item.status)) throw new Error(`keep ${keepId} is ${keep.item.status}`);
      if (!['active', 'hypothesis'].includes(drop.item.status)) throw new Error(`drop ${dropId} is ${drop.item.status}`);
      const ts = now.toISOString();
      const evSeen = new Set<string>();
      const evidence: Evidence[] = [];
      for (const e of [...keep.item.evidence, ...drop.item.evidence]) {
        const key = `${e.ref}\n${e.quote ?? ''}`;
        if (evSeen.has(key)) continue;
        evSeen.add(key);
        evidence.push(e);
      }
      const nextKeep: Item = {
        ...keep.item,
        evidence,
        tags: [...new Set([...keep.item.tags, ...drop.item.tags])],
        appliesTo: [...new Set([...keep.item.appliesTo, ...drop.item.appliesTo])],
        conflicts: keep.item.conflicts.filter((c) => c !== dropId),
        updated: ts,
      };
      const nextDrop: Item = {
        ...drop.item,
        status: 'superseded',
        supersededBy: keepId,
        validTo: drop.item.validTo ?? ts,
        conflicts: drop.item.conflicts.filter((c) => c !== keepId),
        updated: ts,
      };
      this.write(nextKeep, join(this.root, keep.path), 'compact-merge');
      this.write(nextDrop, join(this.root, drop.path), 'compact-merge');
      this.flagDependents(dropId, ts);
      this.activity({ action: 'compact-merge', ids: [keepId, dropId], detail: `保留 ${keepId}` });
      return nextKeep;
    });
  }

  /** Resolve a live conflict pair either by superseding `otherId` or clearing conflict flags (`keep-both`). */
  resolveConflictPair(keepId: string, otherId: string, mode: 'supersede' | 'keep-both', now = new Date()): void {
    if (keepId === otherId) return;
    this.locked(() => {
      const keep = this.mustGet(keepId);
      const other = this.mustGet(otherId);
      const ts = now.toISOString();
      if (mode === 'supersede') {
        if (keep.item.heldFor || !['active', 'hypothesis'].includes(keep.item.status)) {
          throw new Error(`${keepId} cannot supersede while ${keep.item.heldFor ?? keep.item.status}`);
        }
        const nextKeep: Item = {
          ...keep.item,
          supersedes: keep.item.supersedes ?? otherId,
          conflicts: keep.item.conflicts.filter((c) => c !== otherId),
          updated: ts,
        };
        const nextOther: Item = {
          ...other.item,
          status: 'superseded',
          supersededBy: keepId,
          validTo: other.item.validTo ?? ts,
          conflicts: other.item.conflicts.filter((c) => c !== keepId),
          updated: ts,
        };
        this.write(nextKeep, join(this.root, keep.path), 'conflict-resolve');
        this.write(nextOther, join(this.root, other.path), 'conflict-resolve');
        this.flagDependents(otherId, ts);
      } else {
        const nextKeep: Item = { ...keep.item, conflicts: keep.item.conflicts.filter((c) => c !== otherId), updated: ts };
        const nextOther: Item = { ...other.item, conflicts: other.item.conflicts.filter((c) => c !== keepId), updated: ts };
        if (nextKeep.conflicts.length !== keep.item.conflicts.length) {
          this.write(nextKeep, join(this.root, keep.path), 'conflict-resolve');
        }
        if (nextOther.conflicts.length !== other.item.conflicts.length) {
          this.write(nextOther, join(this.root, other.path), 'conflict-resolve');
        }
      }
      this.activity({ action: 'conflict-resolve', ids: [keepId, otherId], detail: mode });
    });
  }

  /**
   * Apply a synced item verbatim under the write lock while preserving history before overwrite.
   * Preserves `item.rev` / `updated` on equal-or-newer incoming payloads so two devices converge without ping-pong.
   */
  applySyncedItem(rawText: string, item: Item, relPath: string): 'created' | 'updated' | 'unchanged' | 'kept-local' {
    return this.locked(() => {
      const abs = join(this.root, relPath);
      const cur = this.index.get(item.id);
      let prevText: string | undefined;
      let existingItem: Item | undefined;
      if (cur) {
        const curAbs = join(this.root, cur.path);
        try { prevText = readFileSync(curAbs, 'utf8'); existingItem = cur.item; } catch { /* missing */ }
      } else if (existsSync(abs)) {
        try { prevText = readFileSync(abs, 'utf8'); existingItem = parseItem(prevText, item.space) ?? undefined; } catch { /* missing */ }
      }
      if (prevText !== undefined && contentHash(prevText) === contentHash(rawText)) return 'unchanged';
      if (existingItem) {
        // A sync peer cannot silently broaden the local user's disclosure setting.
        if (VISIBILITIES.indexOf(item.visibility) > VISIBILITIES.indexOf(existingItem.visibility)) return 'kept-local';
        const cmp = item.updated.localeCompare(existingItem.updated);
        if (cmp < 0 || (cmp === 0 && (item.rev ?? 1) <= (existingItem.rev ?? 1))) return 'kept-local';
        const curRel = cur?.path ?? relPath;
        this.history.record({
          id: existingItem.id, rev: existingItem.rev ?? 1, ts: new Date().toISOString(),
          actor: this.actor, via: this.via, action: 'sync', text: prevText!, path: curRel,
        });
        if (cur && cur.path !== relPath) rmSync(join(this.root, cur.path), { force: true });
      }
      atomicWrite(abs, rawText);
      const st = statSync(abs);
      this.index.upsert(item, relPath, st.mtimeMs, st.size);
      this.afterBatchWrite();
      return existingItem ? 'updated' : 'created';
    });
  }

  /** What is waiting on the user: hypotheses, conflicts, and records whose evidence changed. */
  inbox(): { held: Item[]; hypotheses: Item[]; conflicts: Item[]; review: Item[] } {
    const live = this.list({ statuses: ['active', 'hypothesis'], limit: 5000 }).map((h) => h.item);
    return {
      held: live.filter((i) => !!i.heldFor),
      hypotheses: live.filter((i) => i.status === 'hypothesis' && !i.heldFor),
      conflicts: live.filter((i) => i.conflicts.length > 0),
      review: live.filter((i) => i.needsReview),
    };
  }

  search(query: string, filter: SearchFilter): Hit[] {
    this.sync();
    return this.index.search(query, filter);
  }

  list(filter: SearchFilter): Hit[] {
    this.sync();
    return this.index.list(filter);
  }

  receipt(r: Omit<Receipt, 'ts'>): void {
    try {
      appendJsonlWithRotation(statePath(this.root, 'receipts.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...r })}\n`);
    } catch { /* receipts are best-effort */ }
  }
}
