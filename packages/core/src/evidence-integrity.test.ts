import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault } from './vault.js';
import { confidence, independentEvidence, lastSupportedAt, traitSpread } from './lifecycle.js';
import { spreadOf } from './internalize.js';

let root: string;
let vault: Vault;
const now = new Date('2026-11-28T12:00:00Z');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-evidence-'));
  Vault.init(root);
  vault = Vault.open(root);
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

describe('evidence integrity', () => {
  it('does not let repeated source timestamps create a second month of support', () => {
    const jan = '2026-01-10T00:00:00Z';
    const feb = '2026-02-10T00:00:00Z';
    const t = vault.remember({
      body: 'User prefers quiet mornings', kind: 'trait', facet: 'behavior', space: 'personal',
      source: 'agent:test', basis: 'inferred',
      evidence: ['a', 'b', 'c'].map((ref) => ({ ref: `session:${ref}`, at: jan })),
    }, now).item;
    expect(t.status).toBe('hypothesis');
    const replay = vault.support(t.id, { ref: 'session:a', quote: 'Repeated citation', at: feb }, now);
    expect(replay.promoted).toBe(false);
    expect(traitSpread(replay.item)).toEqual({ conversations: 3, months: 1 });
    const spread = spreadOf([t, replay.item]);
    expect(spread.conversations.size).toBe(3);
    expect([...spread.months]).toEqual(['2026-01']);
    expect(spread.refs.get('session:a')).toBe(new Date(jan).toISOString());
    expect(vault.support(t.id, { ref: 'session:d', at: feb }, now).promoted).toBe(true);
  });

  it('keeps old evidence old even if a dependency link or repeated citation is added later', () => {
    const jan = '2026-01-10T00:00:00Z';
    const created = new Date(jan);
    const item = vault.remember({
      body: 'User occasionally sketches diagrams', facet: 'behavior', space: 'personal',
      source: 'agent:test', basis: 'observed', evidence: [{ ref: 'session:a', at: jan }],
    }, created).item;
    const replay = vault.support(item.id, { ref: 'session:a', quote: 'Repeated citation', at: now.toISOString() }, now).item;
    const linked = vault.support(item.id, { ref: 'item:derived', at: now.toISOString() }, now).item;
    expect(lastSupportedAt(replay)).toBe(created.getTime());
    expect(lastSupportedAt(linked)).toBe(created.getTime());
    expect(confidence(linked, now)).toBe(confidence(item, now));
    const fresh = vault.support(item.id, { ref: 'session:b', at: now.toISOString() }, now).item;
    expect(lastSupportedAt(fresh)).toBe(now.getTime());
    expect(confidence(fresh, now)).toBeGreaterThan(confidence(item, now));
  });

  it('does not count dependency and consolidation links as independent support at creation or reinforcement', () => {
    const original = vault.remember({ body: 'User records a reading note', facet: 'fact', space: 'personal', source: 'user' }, now).item;
    const guess = vault.remember({
      body: 'User prefers written outlines', facet: 'preference', space: 'personal', basis: 'inferred', source: 'agent:test',
      evidence: [{ ref: 'session:one' }, { ref: `item:${original.id}` }],
    }, now).item;
    expect(independentEvidence(guess)).toBe(1);
    expect(guess.status).toBe('hypothesis');
    const extra = vault.support(guess.id, { ref: 'consolidate:summary' }, now);
    expect(extra.promoted).toBe(false);
    expect(independentEvidence(extra.item)).toBe(1);
    expect(confidence(extra.item, now)).toBe(confidence(guess, now));
    const direct = vault.support(guess.id, { ref: 'session:two' }, now);
    expect(direct.promoted).toBe(true);
    expect(direct.item.status).toBe('active');
  });

  it('propagates review through shared dependencies, already flagged nodes and cycles without rewriting the root', () => {
    const add = (body: string, dependencies: string[] = []) => vault.remember({
      body, facet: 'fact', space: 'work', source: 'user',
      evidence: dependencies.map((id) => ({ ref: `item:${id}` })),
    }, now).item;
    const base = add('Original premise');
    const left = add('Derived planning note', [base.id]);
    const right = add('Derived scheduling note', [base.id]);
    const leaf = add('Combined operating plan', [left.id, right.id]);
    const tail = add('Downstream recommendation', [leaf.id]);
    const unrelated = add('Unrelated detail');
    vault.support(base.id, { ref: `item:${tail.id}` }, now); // malformed cycle must terminate
    vault.flag(left.id, 'already awaiting review', now);
    const result = vault.retract(base.id, now);
    expect(new Set(result.flagged)).toEqual(new Set([right.id, leaf.id, tail.id]));
    expect(result.flagged).toHaveLength(3);
    for (const i of [left, right, leaf, tail]) expect(vault.get(i.id)!.item.needsReview).toBe(true);
    expect(vault.get(base.id)!.item.status).toBe('retracted');
    expect(vault.get(base.id)!.item.needsReview).toBeUndefined();
    expect(vault.get(unrelated.id)!.item.needsReview).toBeUndefined();
  });

  it('flags descendants of a superseded or forgotten record without changing their status', () => {
    const rootItem = vault.remember({ body: 'Original work convention', facet: 'convention', space: 'work', source: 'user' }, now).item;
    const mid = vault.remember({ body: 'Related practice', facet: 'note', space: 'work', source: 'user', evidence: [{ ref: `item:${rootItem.id}` }] }, now).item;
    const leaf = vault.remember({ body: 'Derived preference', facet: 'preference', space: 'work', source: 'agent:test', basis: 'inferred', evidence: [{ ref: `item:${mid.id}` }] }, now).item;
    vault.remember({ body: 'Updated work convention', facet: 'convention', space: 'work', source: 'user', supersedes: rootItem.id }, now);
    expect(vault.get(leaf.id)!.item.needsReview).toBe(true);
    expect(vault.get(leaf.id)!.item.status).toBe('hypothesis');
    vault.confirm(mid.id, now);
    vault.confirm(leaf.id, now);
    vault.forget(mid.id);
    expect(vault.get(leaf.id)!.item.needsReview).toBe(true);
    expect(vault.get(leaf.id)!.item.status).toBe('active');
  });
});
