import { statSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, type DatabaseSync } from './sqlite.js';
import { pendingCaptures } from './capture.js';
import { estimateTokens } from './delivery.js';
import { buildExtractionPrompt, extract, type LlmCall } from './extract.js';
import { contentHash } from './history.js';
import type { Embedder } from './lib/embedClient.js';
import { completeJSON, isLlmConfigured, isLlmLocal, LlmNotConfiguredError } from './lib/llmClient.js';
import { renderForExtraction, windowsOf, type Source, type Window } from './sources.js';
import type { Vault } from './vault.js';
import { PROCESSABLE } from './types.js';
import { statePath } from './layout.js';

/**
 * The processing pipeline (plan step 1, M3).
 *
 * Each source has a CURSOR in `.zhiwo/ops.sqlite`: the turns before it have
 * been extracted. Work is the closed windows after the cursor; each success
 * moves the cursor to the window's end. So:
 *
 *  - a conversation that continues later is extracted from where it stopped,
 *    never again from the start;
 *  - a resumed or forked session file starts after the turns it copied from
 *    the earlier file (`copiedTurns`), which were extracted there;
 *  - if the turn just before the cursor grew (one role's messages merge into
 *    one turn), that turn is read once more;
 *  - killing the process loses at most the window in flight, and re-running a
 *    window is harmless (extraction skips identical records and evidence).
 *
 * The cursor also stores the STAGE VERSION — a hash of the extraction prompt
 * and window size — so a prompt change shows up as outdated work.
 */

/** Characters per extraction window. */
export const WINDOW_CHARS = 24_000;
/** After this many failures in a row a source waits for `--retry`. */
const MAX_ATTEMPTS = 3;

/** Changes whenever the extraction prompt or windowing changes. */
export const EXTRACT_VERSION = contentHash(
  `${buildExtractionPrompt('', [], '', 'N', new Date(0))}|${WINDOW_CHARS}`,
).slice(0, 8);

/**
 * Tokens one window is expected to cost, for previews and budgets. Calibrated
 * on a real reasoning model (2026-11-29): the prompt scaffold plus 24 existing
 * records is ~1,400 tokens; output (thinking included) ran 470–4,100. Over the six
 * eval conversations the real total (16k) fell inside the estimated range (11k–32k).
 */
const PROMPT_OVERHEAD_TOKENS = 1_400;
const OUTPUT_TOKENS_LOW = 600;
const OUTPUT_TOKENS_HIGH = 4_000;

export function estimateWindowTokens(text: string): { input: number; low: number; high: number } {
  const input = estimateTokens(text) + PROMPT_OVERHEAD_TOKENS;
  return { input, low: input + OUTPUT_TOKENS_LOW, high: input + OUTPUT_TOKENS_HIGH };
}

export interface Cursor {
  source: string;
  /** Turns before this index have been extracted. */
  cursor: number;
  /** Extraction version the turns before the cursor were processed with. */
  version: string;
  /** Hash of the turn just before the cursor, to notice it growing. */
  lastHash: string | null;
  /** Byte length of the source file when all its turns were extracted. */
  sourceBytes?: number | null;
  /** Failures in a row at the cursor. */
  attempts: number;
  error: string | null;
  updated: string;
}

type CursorRow = {
  source: string;
  cursor: number;
  version: string;
  last_hash: string | null;
  source_bytes: number | null;
  attempts: number;
  error: string | null;
  updated: string;
};

const toCursor = (r: CursorRow): Cursor => ({
  source: r.source,
  cursor: r.cursor,
  version: r.version,
  lastHash: r.last_hash,
  sourceBytes: r.source_bytes,
  attempts: r.attempts,
  error: r.error,
  updated: r.updated,
});

export class OpsStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openDatabase(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cursors (
        source TEXT PRIMARY KEY, cursor INTEGER NOT NULL, version TEXT NOT NULL, last_hash TEXT,
        source_bytes INTEGER, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, updated TEXT NOT NULL
      );`);
    const cols = this.db.prepare('PRAGMA table_info(cursors)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'source_bytes')) {
      this.db.exec('ALTER TABLE cursors ADD COLUMN source_bytes INTEGER');
    }
  }

  static for(vault: Vault): OpsStore { return new OpsStore(statePath(vault.root, 'ops.sqlite')); }

  close(): void { this.db.close(); }

  get(source: string): Cursor | null {
    const r = this.db.prepare('SELECT * FROM cursors WHERE source = ?').get(source) as CursorRow | undefined;
    return r ? toCursor(r) : null;
  }

  all(): Map<string, Cursor> {
    const rows = this.db.prepare('SELECT * FROM cursors').all() as CursorRow[];
    return new Map(rows.map((r) => [r.source, toCursor(r)]));
  }

  put(c: Omit<Cursor, 'updated'>): void {
    this.db.prepare(`INSERT INTO cursors (source, cursor, version, last_hash, source_bytes, attempts, error, updated) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT (source) DO UPDATE SET cursor=excluded.cursor, version=excluded.version, last_hash=excluded.last_hash,
        source_bytes=excluded.source_bytes, attempts=excluded.attempts, error=excluded.error, updated=excluded.updated`)
      .run(c.source, c.cursor, c.version, c.lastHash, c.sourceBytes ?? null, c.attempts, c.error, new Date().toISOString());
  }

  resetFailed(): number {
    return Number(this.db.prepare('UPDATE cursors SET attempts = 0 WHERE attempts >= ?').run(MAX_ATTEMPTS).changes);
  }
}

export const sourceKey = (s: Pick<Source, 'client' | 'id'>): string => `${s.client}:${s.id}`;

/** Evidence ref for records extracted from a source: one per CONVERSATION, not per file. */
export const evidenceRef = (s: Pick<Source, 'client' | 'id' | 'conversation'>): string => `source:${s.client}:${s.conversation ?? s.id}`;

const turnHash = (s: Source, i: number): string | null => (i > 0 && s.turns[i - 1] ? contentHash(s.turns[i - 1]!.text) : null);

type Plan =
  | { state: 'failed'; cursor: Cursor }
  | { state: 'outdated'; start: number; windows: Window[] }
  | { state: 'ready'; start: number; windows: Window[] };

/** Where extraction of a source starts, and which windows follow. */
function planSource(source: Source, row: Cursor | null, opts: { rerunOutdated?: boolean; now?: number }): Plan {
  if (row && row.attempts >= MAX_ATTEMPTS) return { state: 'failed', cursor: row };
  const floor = source.copiedTurns;
  let start = Math.max(row?.cursor ?? 0, floor);
  // The last extracted turn grew after it was read: read it again.
  if (row && row.cursor > floor && row.lastHash && turnHash(source, row.cursor) !== row.lastHash) start = row.cursor - 1;
  // A rewritten file can be shorter than the cursor.
  start = Math.min(start, source.turns.length);
  const outdated = !!row && row.cursor > floor && row.version !== EXTRACT_VERSION;
  if (outdated && opts.rerunOutdated) start = floor;
  const windows = windowsOf(source, WINDOW_CHARS, opts.now, start);
  return { state: outdated && !opts.rerunOutdated ? 'outdated' : 'ready', start, windows };
}

/** What is left to extract from one source: closed windows and their rough input tokens. */
export function remainingWork(source: Source, ops: OpsStore, now?: number): { windows: number; tokens: number; failed: boolean } {
  if (!PROCESSABLE.has(source.visibility)) return { windows: 0, tokens: 0, failed: false };
  const plan = planSource(source, ops.get(sourceKey(source)), { now });
  if (plan.state === 'failed') return { windows: 0, tokens: 0, failed: true };
  let tokens = 0;
  let windows = 0;
  for (const w of plan.windows) {
    if (!w.closed) continue;
    windows += 1;
    tokens += estimateWindowTokens(renderForExtraction(source.turns.slice(w.start, w.end)).text).input;
  }
  return { windows, tokens, failed: false };
}

export interface PipelineStatus {
  sources: number;
  /** Sources marked not to extract (backfill without --extract). */
  parked: number;
  /** Sources with nothing left to extract. */
  caughtUp: number;
  /** Closed windows waiting for extraction. */
  pending: number;
  /** Sources whose last part is still open (the conversation goes on). */
  open: number;
  /** Sources stopped after repeated failures. */
  failed: number;
  /** Sources extracted with an older prompt. */
  outdated: number;
  /** Sources marked local-only waiting for a local LLM. */
  blockedLocalOnly: number;
  /** Rough input tokens of the pending work. */
  pendingTokens: number;
  version: string;
}

/**
 * Fast check whether an envelope has nothing left to extract: all turns already extracted,
 * same extractor version, not failed, and the source file byte size has not changed.
 */
function isCaughtUpFast(env: Source, row: Cursor | undefined): boolean {
  if (!row || row.attempts >= MAX_ATTEMPTS) return false;
  if (row.version !== EXTRACT_VERSION) return false;
  if (row.cursor < env.turnCount) return false;
  if (row.sourceBytes == null || env.bytes == null) return false;
  return env.bytes === row.sourceBytes;
}

export function pipelineStatus(vault: Vault, opts: { includeParked?: boolean; now?: number } = {}): PipelineStatus {
  const ops = OpsStore.for(vault);
  const localLlm = isLlmLocal();
  const st: PipelineStatus = {
    sources: 0, parked: 0, caughtUp: 0, pending: 0, open: 0, failed: 0, outdated: 0, blockedLocalOnly: 0, pendingTokens: 0, version: EXTRACT_VERSION,
  };
  try {
    const rows = ops.all();
    for (const env of vault.sources.list()) {
      st.sources += 1;
      if (!PROCESSABLE.has(env.visibility) || (!env.extract && !opts.includeParked)) { st.parked += 1; continue; }
      const row = rows.get(sourceKey(env));
      if (row && row.attempts >= MAX_ATTEMPTS) { st.failed += 1; continue; }
      if (isCaughtUpFast(env, row)) { st.caughtUp += 1; continue; }
      const s = vault.sources.get(env.client, env.id);
      if (!s) continue;
      const plan = planSource(s, row ?? null, { now: opts.now });
      if (plan.state === 'failed') { st.failed += 1; continue; }
      if (plan.state === 'outdated') st.outdated += 1;
      const closed = plan.windows.filter((w) => w.closed);
      if (plan.windows.some((w) => !w.closed)) st.open += 1;
      if (!plan.windows.length) st.caughtUp += 1;
      if (s.localOnly && !localLlm && closed.length) { st.blockedLocalOnly += 1; continue; }
      st.pending += closed.length;
      for (const w of closed) st.pendingTokens += estimateWindowTokens(renderForExtraction(s.turns.slice(w.start, w.end)).text).input;
    }
  } finally {
    ops.close();
  }
  return st;
}

/** Whether there is captured or closed extraction work waiting for the background worker. */
export function hasPendingWork(vault: Vault, now = Date.now()): boolean {
  if (pendingCaptures(vault.root).length > 0) return true;
  const envs = vault.sources.list();
  if (!envs.length) return false;
  const localLlm = isLlmLocal();
  const ops = OpsStore.for(vault);
  try {
    const rows = ops.all();
    for (const env of envs) {
      if (!PROCESSABLE.has(env.visibility) || !env.extract) continue;
      if (env.localOnly && !localLlm) continue;
      const row = rows.get(sourceKey(env));
      if (row && row.attempts >= MAX_ATTEMPTS) continue;
      if (isCaughtUpFast(env, row)) continue;
      const s = vault.sources.get(env.client, env.id);
      if (!s) continue;
      const plan = planSource(s, row ?? null, { now });
      if (plan.state === 'ready' && plan.windows.some((w) => w.closed)) return true;
    }
    return false;
  } finally {
    ops.close();
  }
}

export interface ProcessOptions {
  llm?: LlmCall;
  embedder?: Embedder | null;
  /** Allow `localOnly` sources with the given `llm` (otherwise gated on `isLlmLocal()`). */
  localLlm?: boolean;
  /** Also process sources parked by backfill. */
  includeParked?: boolean;
  /** Re-extract sources done with an older prompt version, from their start. */
  rerunOutdated?: boolean;
  /** Only this source (`client:id`, or the id). */
  only?: string;
  /**
   * Only these sources (`client:id`), whether or not they are marked for
   * extraction: `zhiwo internalize` reads what it chose without marking it, so
   * the background worker never picks up the rest unbudgeted.
   */
  onlyKeys?: ReadonlySet<string>;
  /** Stop after this many windows. */
  limit?: number;
  /** Stop once the estimated input tokens spent reach this. No limit by default. */
  maxTokens?: number;
  now?: number;
  onWindow?: (info: { source: Source; window: Window; created: number; error?: string }) => void;
}

export interface ProcessResult {
  windows: number;
  failed: number;
  created: number;
  reinforced: number;
  held: number;
  skippedLocalOnly: number;
  estimatedTokens: number;
  stoppedBy?: 'limit' | 'budget' | 'no-llm';
}

/**
 * Extract every closed window after each source's cursor, oldest source first.
 * Needs a configured LLM (or `opts.llm`); without one it does nothing and says so.
 */
export async function processSources(vault: Vault, opts: ProcessOptions = {}): Promise<ProcessResult> {
  const result: ProcessResult = { windows: 0, failed: 0, created: 0, reinforced: 0, held: 0, skippedLocalOnly: 0, estimatedTokens: 0 };
  const llm = opts.llm ?? (isLlmConfigured() ? completeJSON : null);
  if (!llm) return { ...result, stoppedBy: 'no-llm' };
  const localAllowed = opts.localLlm ?? isLlmLocal();
  const ops = OpsStore.for(vault);
  const prev = { actor: vault.actor, via: vault.via };
  try {
    const envelopes = vault.sources.list().reverse() // oldest first: records keep their time order
      .filter((e) => (opts.onlyKeys ? opts.onlyKeys.has(sourceKey(e))
        : (e.extract || opts.includeParked) && (!opts.only || sourceKey(e) === opts.only || e.id === opts.only)));
    const rows = ops.all();
    for (const env of envelopes) {
      const key = sourceKey(env);
      const row = rows.get(key) ?? null;
      if (row && row.attempts >= MAX_ATTEMPTS) continue;
      if (isCaughtUpFast(env, row ?? undefined)) continue;
      const source = vault.sources.get(env.client, env.id);
      if (!source || !PROCESSABLE.has(source.visibility)) continue;
      const plan = planSource(source, row, opts);
      if (plan.state !== 'ready') continue;
      if (source.localOnly && !localAllowed) {
        if (plan.windows.some((w) => w.closed)) result.skippedLocalOnly += 1;
        continue;
      }
      const policy = vault.policy(source.client);
      // Trust is about who WROTE the record. Sources the user brought in themselves (an export they
      // downloaded, a backfill they ran) are theirs; only what a client pushed is judged by that client.
      const userInitiated = source.channel === 'import' || source.channel === 'backfill' || source.channel === 'manual';
      const heldFor = !userInitiated && policy.can?.write === false ? `untrusted-client:${source.client}` : undefined;
      let attempts = row?.attempts ?? 0;
      for (const w of plan.windows) {
        if (!w.closed) break;
        if (opts.limit !== undefined && result.windows >= opts.limit) return { ...result, stoppedBy: 'limit' };
        if (opts.maxTokens !== undefined && result.estimatedTokens >= opts.maxTokens) return { ...result, stoppedBy: 'budget' };
        const rendered = renderForExtraction(source.turns.slice(w.start, w.end));
        // A window is dated by its LAST turn: what it says was true by then (a window that
        // starts at 09:00 and ends with a correction at 11:00 is an 11:00 statement).
        const windowTime = source.turns.slice(w.start, w.end).reverse().find((t) => t.at)?.at ?? w.at ?? source.occurredAt;
        const { text } = rendered;
        // A REPORTED source (a model's summary via checkpoint) holds no verbatim words of the user:
        // nothing in it can prove "the user said so", so stated claims become inferences.
        const ownWords = source.fidelity === 'reported' ? '' : rendered.ownWords;
        const tokens = estimateWindowTokens(text).input;
        vault.actor = `capture:${source.client}`;
        vault.via = 'process';
        let ok = false;
        try {
          const embedder = source.localOnly
            ? (opts.embedder?.local ? opts.embedder : null)
            : (opts.embedder ?? null);
          // eslint-disable-next-line no-await-in-loop
          const r = await extract(vault, text, {
            space: source.space,
            sourceRef: evidenceRef(source),
            source: `capture:${source.client}`,
            referenceDate: new Date(windowTime),
            observedAt: new Date(windowTime),
            // Only history the user brought in can arrive older than what is already known.
            history: source.channel === 'import' || source.channel === 'backfill',
            guide: vault.readGuide(source.space),
            ownWords,
            ownQuotesOnly: Boolean(source.localOnly),
            embedder,
            llm,
            heldFor,
          });
          let sourceBytes: number | null = null;
          if (w.end === source.turns.length) {
            try { sourceBytes = statSync(join(vault.root, source.path)).size; } catch { /* gone */ }
          }
          ops.put({ source: key, cursor: w.end, version: EXTRACT_VERSION, lastHash: turnHash(source, w.end), sourceBytes, attempts: 0, error: null });
          attempts = 0;
          ok = true;
          result.created += r.created;
          result.reinforced += r.reinforced;
          result.held += r.held;
          vault.activity({ action: 'extract', detail: `${key} 第 ${w.start + 1}～${w.end} 轮：新增 ${r.created}，加依据 ${r.reinforced}${r.held ? `，扣住 ${r.held}` : ''}` });
          opts.onWindow?.({ source, window: w, created: r.created });
        } catch (err) {
          if (err instanceof LlmNotConfiguredError) return { ...result, stoppedBy: 'no-llm' };
          attempts += 1;
          const message = (err as Error).message.slice(0, 300);
          ops.put({ source: key, cursor: w.start, version: row?.version ?? EXTRACT_VERSION, lastHash: turnHash(source, w.start), attempts, error: message });
          result.failed += 1;
          opts.onWindow?.({ source, window: w, created: 0, error: message });
        } finally {
          vault.actor = prev.actor;
          vault.via = prev.via;
        }
        result.windows += 1;
        result.estimatedTokens += tokens;
        if (!ok) break; // never skip past a failed window: the cursor must stay before it
      }
    }
    return result;
  } finally {
    ops.close();
  }
}
