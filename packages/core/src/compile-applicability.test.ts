import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, compileContext, compileMe, compileSession, type ClientPolicy } from './index.js';

let root: string;
let vault: Vault;
const policy: ClientPolicy = { name: 'test', spaces: ['*'], facets: ['*'], write: true };
const denied: ClientPolicy = { ...policy, can: { read: false, propose: true, write: false, delete: false } };
const now = new Date('2026-11-28T12:00:00Z');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-compile-applicability-'));
  Vault.init(root);
  vault = Vault.open(root);
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

describe('context compilation eligibility', () => {
  it('does not let out-of-situation records crowd out an applicable preference', () => {
    const relevant = vault.remember({ body: 'Use concrete examples when explaining a topic', facet: 'preference', space: 'personal', source: 'user', appliesTo: ['learning'] }, new Date('2026-10-28T12:00:00Z')).item;
    for (const body of ['Prefer tabs', 'Prefer Vim', 'Prefer Rust', 'Prefer pnpm', 'Prefer Linux', 'Prefer tmux', 'Prefer Bash', 'Prefer pytest', 'Prefer Docker']) {
      vault.remember({ body, facet: 'preference', space: 'personal', source: 'user', appliesTo: ['coding'] }, now);
    }
    const result = compileMe(vault, policy, { context: 'learning', now, receipt: false });
    expect(result.ids).toContain(relevant.id);
    expect(result.text).not.toContain('Prefer Docker');
    expect(compileSession(vault, policy, { context: 'learning', now, receipt: false }).ids).toContain(relevant.id);
  });

  it('does not disclose user-authored documents when read permission is denied', () => {
    writeFileSync(join(root, 'me.md'), 'PRIVATE_PROFILE_TEST_MARKER');
    writeFileSync(join(root, 'now.md'), 'PRIVATE_WORKSET_TEST_MARKER');
    const opts = { now, receipt: false };
    expect(compileMe(vault, policy, opts).text).toContain('PRIVATE_PROFILE_TEST_MARKER');
    expect(compileContext(vault, policy, opts).text).toContain('PRIVATE_WORKSET_TEST_MARKER');
    for (const result of [compileMe(vault, denied, opts), compileContext(vault, denied, opts), compileSession(vault, denied, opts)]) {
      expect(result.text).not.toMatch(/PRIVATE_PROFILE_TEST_MARKER|PRIVATE_WORKSET_TEST_MARKER/);
      expect(result.ids).toEqual([]);
    }
  });
});
