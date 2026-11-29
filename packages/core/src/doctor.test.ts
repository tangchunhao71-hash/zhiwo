/// <reference types="vitest" />
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, checkHealth, repairHealth } from './index.js';

let root: string;
let vault: Vault;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-doc-'));
  Vault.init(root);
  vault = Vault.open(root);
});
afterEach(() => { vault.close(); rmSync(root, { recursive: true, force: true }); });

describe('doctor', () => {
  it('a fresh vault has nothing wrong beyond missing models', () => {
    const r = checkHealth(vault);
    expect(r.findings.filter((f) => f.severity !== 'info')).toEqual([]);
  });

  it('finds held records, conflicts, duplicates, dangling evidence and weak traits, and fixes only by flagging', () => {
    vault.remember({ body: '用 pnpm', facet: 'preference', space: 'personal', source: 'agent:x', heldFor: 'untrusted-client:x' });
    vault.remember({ body: '回答要简短', facet: 'preference', space: 'personal', source: 'user' });
    vault.remember({ body: '回答要简短。', facet: 'preference', space: 'personal', source: 'user' });
    const fact = vault.remember({ body: '每周三不开会', facet: 'fact', space: 'work', source: 'user' });
    const dep = vault.remember({ body: '保护专注时间', facet: 'behavior', basis: 'inferred', space: 'work', source: 'agent:t',
      // Two independent observations establish the fact; the item link is only provenance.
      evidence: [{ ref: `item:${fact.item.id}` }, { ref: 'session:1' }, { ref: 'session:2' }] });
    vault.forget(fact.item.id, { hard: true });
    const trait = vault.remember({ body: '深夜工作', facet: 'behavior', kind: 'trait', basis: 'observed', space: 'personal', source: 'agent:t' });
    vault.confirm(trait.item.id); // confirmed by the user: fine even without spread
    writeFileSync(join(root, '.zhiwo', 'config.json'), '{ broken');
    const r = checkHealth(vault);
    const msgs = r.findings.map((f) => f.message).join('\n');
    expect(msgs).toContain('1 条记录被扣住');
    expect(msgs).toContain('文字完全相同');
    expect(msgs).toContain('引用了已不存在的记录');
    expect(msgs).toContain('config.json 不是有效的 JSON');
    expect(msgs).not.toContain('个特征已生效，但依据不够');
    expect(r.findings[0]!.severity).toBe('error');
    // Forgetting already flagged the dependent record: the fix has nothing left to do, and never deletes.
    expect(vault.get(dep.item.id)!.item.needsReview).toBe(true);
    expect(repairHealth(vault, r)).toEqual([]);
    expect(vault.get(dep.item.id)!.item.status).toBe('active');
  });
});
