/**
 * The record model. See docs/memory-architecture.md.
 *
 * Layers stored as items today: L1 episode, L2 fact, L3 trait. (L0 sources,
 * L4 pages and skills arrive with M2b/M2c and are not items.)
 */
export const KINDS = ['episode', 'fact', 'trait'] as const;
export type Kind = (typeof KINDS)[number];

/** What the record is about. */
export const SELF_FACETS = ['voice', 'behavior', 'knowledge', 'thinking', 'preference', 'people'] as const;
export const WORK_KINDS = ['fact', 'decision', 'convention', 'note'] as const;
export const FACETS = [...SELF_FACETS, ...WORK_KINDS] as const;
export type Facet = (typeof FACETS)[number];

/**
 * How we know it. Authority: corrected > stated > observed > inferred.
 *  stated    — the user said or wrote it
 *  corrected — the user corrected an AI or an earlier record
 *  observed  — seen in what the user did
 *  inferred  — an AI's generalisation
 */
export const BASES = ['stated', 'corrected', 'observed', 'inferred'] as const;
export type Basis = (typeof BASES)[number];

/** How fast a record goes stale without fresh evidence. */
export const STABILITIES = ['permanent', 'slow', 'medium', 'fast'] as const;
export type Stability = (typeof STABILITIES)[number];

/**
 * vault   — archived only; never processed, never served
 * derive  — may be used to derive traits; never served verbatim
 * agents  — may be served to connected AI clients
 * public  — may appear in public exports
 */
export const VISIBILITIES = ['vault', 'derive', 'agents', 'public'] as const;
export type Visibility = (typeof VISIBILITIES)[number];
export const SERVABLE: ReadonlySet<Visibility> = new Set(['agents', 'public']);

/**
 * hypothesis — not yet believed: a single observation or inference. Never served.
 * active     — believed and served.
 * superseded — replaced by a newer record (end-dated, kept).
 * retracted  — the user said it is wrong.
 * forgotten  — the user asked to forget it.
 * (`fading` is derived at read time from age and stability; it is not stored.)
 */
export const STATUSES = ['hypothesis', 'active', 'superseded', 'retracted', 'forgotten'] as const;
export type Status = (typeof STATUSES)[number];

/** `personal`, `work`, or `projects/<slug>`. */
export type Space = string;

export interface Evidence {
  /** `item:<id>`, `source:<source id>`, `session:<client>`, or a URL. */
  ref: string;
  /** Short verbatim supporting quote. */
  quote?: string;
  /** When the evidence was seen. */
  at?: string;
  /** Retained for review; never counts toward belief or freshness. */
  pending?: boolean;
}

export interface Item {
  id: string;
  /** Revision number, bumped on every change made through Zhiwo (hand edits are recorded in history). */
  rev?: number;
  title: string;
  body: string;
  kind: Kind;
  facet: Facet;
  space: Space;
  basis: Basis;
  stability: Stability;
  visibility: Visibility;
  status: Status;
  tags: string[];
  /** Situations this applies to (`coding`, `writing/twitter`, …). Empty = everywhere. */
  appliesTo: string[];
  evidence: Evidence[];
  /** Ids of records this one disagrees with; resolved by the user, never automatically. */
  conflicts: string[];
  /**
   * Why the record is held for the user (`untrusted-client:<name>`, `injection:<pattern>`).
   * A held record stays a hypothesis whatever its evidence, until the user confirms it.
   */
  heldFor?: string;
  /** Set when evidence this record depends on was superseded, retracted or forgotten. */
  needsReview?: boolean;
  /** Who wrote it: `user`, `agent:<client>`, `import:<source>`. */
  source: string;
  /** Optional manual override of the computed confidence, 0–1. */
  confidence?: number;
  created: string;
  updated: string;
  /** When the user confirmed it. */
  confirmedAt?: string;
  /** When the thing described happened (not when it was recorded). */
  eventDate?: string;
  validFrom?: string;
  validTo?: string;
  supersedes?: string;
  supersededBy?: string;
}

export interface ClientPolicy {
  /** Client name, recorded on receipts and as `agent:<name>` on writes. */
  name: string;
  /** Space prefixes this client may read; `*` = all. */
  spaces: string[];
  /** Facets this client may read; `*` = all. */
  facets: string[];
  /** Whether this client may write at all (propose or write). */
  write: boolean;
  /** `trusted`: a tool on the user's machine. `untrusted` (default): its writes are held. */
  trust?: 'trusted' | 'untrusted';
  /** Resolved permissions; see guard.ts. Absent on hand-built policies, which follow `write`. */
  can?: { read: boolean; propose: boolean; write: boolean; delete: boolean };
}

const oneOf = <T extends string>(list: readonly T[]) => (v: unknown): v is T => (
  typeof v === 'string' && (list as readonly string[]).includes(v));

export const isKind = oneOf(KINDS);
export const isFacet = oneOf(FACETS);
export const isBasis = oneOf(BASES);
export const isStability = oneOf(STABILITIES);
export const isVisibility = oneOf(VISIBILITIES);
export const isStatus = oneOf(STATUSES);

export function isValidSpace(v: string): boolean {
  return v === 'personal' || v === 'work' || /^projects\/[a-z0-9][a-z0-9._-]{0,99}$/.test(v);
}

/** `writing/twitter`, `coding` — lowercase path segments. */
export function isValidContext(v: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,39}(\/[a-z0-9][a-z0-9-]{0,39}){0,3}$/.test(v);
}
