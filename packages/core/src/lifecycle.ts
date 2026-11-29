import type { Basis, Facet, Item, Kind, Stability, Status } from './types.js';

/**
 * Belief dynamics: how a record's standing follows from how we know it, how
 * much independent evidence it has, and how long since it was last supported.
 * Pure functions — nothing here reads the clock or the disk on its own.
 *
 * Deliberately NOT an input: how often a record was served. Usage is not
 * evidence (docs/memory-architecture.md §1.1).
 */

const DAY = 86_400_000;

/** Half-life of belief without fresh evidence, per stability class. */
const HALF_LIFE_DAYS: Record<Stability, number> = {
  permanent: Infinity,
  slow: 730,
  medium: 180,
  fast: 21,
};

const BASIS_PRIOR: Record<Basis, number> = {
  corrected: 0.97,
  stated: 0.9,
  observed: 0.6,
  inferred: 0.45,
};

/** A record below this effective confidence is `fading`. */
const FADING_BELOW = 0.35;

/** Independent evidence needed before an observation/inference is believed. */
export const PROMOTE_AT_EVIDENCE = 2;

export function defaultStability(kind: Kind, facet: Facet): Stability {
  if (kind === 'episode') return 'permanent'; // what happened does not stop having happened
  switch (facet) {
    case 'voice': case 'thinking': case 'behavior': case 'people':
    case 'decision': case 'convention': case 'fact':
      return 'slow';
    case 'preference': case 'knowledge':
      return 'medium';
    default:
      return 'medium';
  }
}

/** Where a new record starts: stated things are believed, guesses are not. */
export function initialStatus(basis: Basis, evidenceCount: number): Status {
  if (basis === 'stated' || basis === 'corrected') return 'active';
  return evidenceCount >= PROMOTE_AT_EVIDENCE ? 'active' : 'hypothesis';
}

/**
 * A trait (a pattern across conversations) that is only observed or inferred
 * stands on its SPREAD, not on a count: support from this many different
 * conversations, over this many different months. References to other records
 * (`item:`) and synthetic ones (`consolidate:`) are links, not conversations.
 */
export const TRAIT_MIN_CONVERSATIONS = 3;
const TRAIT_MIN_MONTHS = 2;
const LINK_REF = /^(item|consolidate):/;

/** Independent observations only; dependency links remain provenance. */
export const trustedEvidence = (item: Pick<Item, 'evidence'>) => item.evidence.filter((e) => !e.untrusted && !LINK_REF.test(e.ref));

function traitSpread(item: Pick<Item, 'evidence' | 'created'>): { conversations: number; months: number } {
  const refs = new Set<string>();
  const months = new Set<string>();
  for (const e of trustedEvidence(item)) {
    refs.add(e.ref);
    months.add((e.at ?? item.created).slice(0, 7));
  }
  return { conversations: refs.size, months: months.size };
}

/** Whether a record is a guessed trait, whose standing follows `traitSpread`. */
export const isGuessedTrait = (item: Pick<Item, 'kind' | 'basis'>): boolean =>
  item.kind === 'trait' && (item.basis === 'observed' || item.basis === 'inferred');

export function traitEstablished(item: Pick<Item, 'evidence' | 'created'>): boolean {
  const s = traitSpread(item);
  return s.conversations >= TRAIT_MIN_CONVERSATIONS && s.months >= TRAIT_MIN_MONTHS;
}

/** Distinct trusted evidence refs — the same source cited twice is one piece of evidence. */
export function independentEvidence(item: Pick<Item, 'evidence'>): number {
  return new Set(trustedEvidence(item).map((e) => e.ref)).size;
}

/** The most recent moment the record was supported by trusted evidence or user confirmation. */
function lastSupportedAt(item: Item): number {
  const times = [item.confirmedAt, item.created, ...trustedEvidence(item).map((e) => e.at)]
    .filter((t): t is string => !!t)
    .map((t) => Date.parse(t))
    .filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : Date.parse(item.created);
}

/**
 * Effective confidence in [0, 1]: a prior from the basis, raised by independent
 * evidence (diminishing returns), halved by an unresolved conflict or a pending
 * review, and decayed by time since last support according to stability.
 * A manual `confidence` on the record wins outright.
 */
export function confidence(item: Item, now: Date): number {
  if (typeof item.confidence === 'number') return Math.min(1, Math.max(0, item.confidence));
  const basis: Basis = item.confirmedAt ? 'corrected' : item.basis;
  const prior = BASIS_PRIOR[basis];
  const n = Math.max(1, independentEvidence(item));
  let c = 1 - (1 - prior) * 0.7 ** (n - 1);
  if (item.conflicts.length || item.needsReview) c *= 0.5;
  const half = HALF_LIFE_DAYS[item.stability];
  if (Number.isFinite(half)) {
    const age = Math.max(0, now.getTime() - lastSupportedAt(item)) / DAY;
    c *= 0.5 ** (age / half);
  }
  return Math.round(c * 1000) / 1000;
}

export type Standing = Status | 'fading' | 'expired';

/** The stored status, refined by time: an active record may be fading or past its validity. */
export function standing(item: Item, now: Date): Standing {
  if (item.status !== 'active') return item.status;
  if (item.validTo && Date.parse(item.validTo) <= now.getTime()) return 'expired';
  return confidence(item, now) < FADING_BELOW ? 'fading' : 'active';
}

/** Only believed, current records may be handed to an AI. Fading ones still are, marked as such. */
export function isDeliverable(item: Item, now: Date): boolean {
  const s = standing(item, now);
  return s === 'active' || s === 'fading';
}

/** Does a record scoped to `appliesTo` apply in `context`? Unscoped records apply everywhere. */
export function appliesIn(appliesTo: string[], context: string | undefined): boolean {
  if (!appliesTo.length || !context) return true;
  return appliesTo.some((a) => context === a || context.startsWith(`${a}/`) || a.startsWith(`${context}/`));
}

function believedFrom(item: Item): string {
  if (item.validFrom) return item.validFrom;
  if (item.basis === 'stated' || item.basis === 'corrected') return item.created;
  const guessedTrait = isGuessedTrait(item);
  const sorted = trustedEvidence(item)
    .sort((a, b) => (a.at ?? item.created).localeCompare(b.at ?? item.created));
  const refs = new Set<string>();
  const months = new Set<string>();
  let byEvidence: string | undefined;
  for (const e of sorted) {
    refs.add(e.ref);
    const t = e.at ?? item.created;
    months.add(t.slice(0, 7));
    if (guessedTrait) {
      if (refs.size >= TRAIT_MIN_CONVERSATIONS && months.size >= TRAIT_MIN_MONTHS) { byEvidence = t; break; }
    } else if (refs.size >= PROMOTE_AT_EVIDENCE) {
      byEvidence = t;
      break;
    }
  }
  const candidates = [byEvidence, item.confirmedAt].filter((t): t is string => !!t).sort();
  return candidates[0] ?? item.created;
}

/**
 * Whether a record held at time `at`: it existed and was believed then, and had
 * not yet been replaced. Retracted, forgotten and held records never qualify —
 * they were wrong or withdrawn, not merely old.
 */
export function wasValidAt(item: Item, at: Date): boolean {
  if (item.heldFor || (item.status !== 'active' && item.status !== 'superseded')) return false;
  const from = Date.parse(believedFrom(item));
  if (Number.isFinite(from) && from > at.getTime()) return false;
  return !item.validTo || Date.parse(item.validTo) > at.getTime();
}
