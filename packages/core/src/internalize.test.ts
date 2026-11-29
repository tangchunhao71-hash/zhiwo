/// <reference types="vitest" />
import { mkdtempSync, rmSync } from 'node:fs';
import { processSources, recallAsOf, timeline } from './index.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { consolidateEntities, EntityStore, entityPage, Vault, internalize, planInternalize, type Item, type LlmCall, type Turn } from './index.js';
import { parseGeminiActivity, htmlToText } from './exports.js';
import { consolidate, triageSource } from './internalize.js';

let root: string;
let vault: Vault;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-int-'));
  Vault.init(root);
  vault = Vault.open(root);
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

const user = (text: string): Turn => ({ role: 'user', text, at: '2025-01-01T00:00:00Z' });
const ai = (text: string): Turn => ({ role: 'assistant', text, at: '2025-01-01T00:00:00Z' });
const importChat = (id: string, turns: Turn[], occurredAt = '2025-01-01T00:00:00Z') => vault.sources.ingest({
  id, client: 'chatgpt', channel: 'import', kind: 'chat', fidelity: 'verbatim', occurredAt, updatedAt: occurredAt,
  space: 'personal', conversation: id, ended: true, extract: false,
}, turns.map((t) => ({ ...t, at: occurredAt })));

describe('triage', () => {
  it('ranks conversations about the user above one-off tasks, by what the USER wrote', () => {
    const self = importChat('self', [user('我一般早上写代码，不喜欢开会。以后回答都先给结论，别铺垫，太啰嗦了。我是做后端的。'), ai('好的')]).source;
    const task = importChat('task', [user('翻译'), ai('我喜欢我习惯我一般我是'.repeat(20))]).source;
    const code = importChat('code', [user('const a = 1;\nfunction f() {\n  return a;\n}\nimport x from "y";'), ai('ok')]).source;
    const [s, t, c] = [triageSource(self), triageSource(task), triageSource(code)];
    expect(s.tier).toBe('self');
    expect(s.signals.correction).toBeGreaterThanOrEqual(2);
    expect(t.tier).toBe('task'); // the assistant's words never count
    expect(t.score).toBeLessThan(s.score);
    expect(c.score).toBeLessThan(s.score);
  });

  it('plans within a budget, best first, and ignores live captures and already-chosen sources', () => {
    importChat('a', [user('我喜欢简洁的回答，我习惯先看结论，以后都这样。'.repeat(5)), ai('好')]);
    importChat('b', [user('我们决定用 Postgres。'), ai('好')]);
    importChat('c', [user('hi'), ai('hello')]);
    vault.sources.ingest({ id: 'live', client: 'claude-code', channel: 'hook', kind: 'session', fidelity: 'verbatim',
      occurredAt: '2025-01-01T00:00:00Z', space: 'personal', ended: true }, [user('我喜欢 vim'.repeat(30))]);
    const all = planInternalize(vault);
    expect(all.selected.map((t) => t.source)).toEqual(['chatgpt:a', 'chatgpt:b']);
    expect(all.skipped.map((t) => t.source)).toEqual(['chatgpt:c']);
    const tight = planInternalize(vault, { budgetTokens: all.selected[0]!.tokens });
    expect(tight.selected.map((t) => t.source)).toEqual(['chatgpt:a']);
    expect(tight.later.map((t) => t.source)).toEqual(['chatgpt:b']);
  });

  it('internalize marks the chosen sources, reads them oldest first, and dates records by the conversation', async () => {
    importChat('new', [user('我以后都用 pnpm，记住。我习惯用 pnpm。'), ai('好')], '2025-06-01T00:00:00Z');
    importChat('old', [user('我习惯写很长的注释，我一般用中文写注释，记住这一点。'), ai('好')], '2024-02-01T00:00:00Z');
    const order: string[] = [];
    const llm: LlmCall = async (prompt) => {
      if (prompt.includes('TRAITS')) return { traits: [] };
      const isOld = !prompt.includes('我以后都用 pnpm');
      order.push(isOld ? 'old' : 'new');
      return { memories: [isOld
        ? { content: '用中文写注释', facet: 'preference', basis: 'stated', relation: 'new', source_excerpt: '我一般用中文写注释' }
        : { content: '用 pnpm', facet: 'preference', basis: 'stated', relation: 'new', source_excerpt: '我以后都用 pnpm' }] };
    };
    const r = await internalize(vault, { llm });
    expect(r.plan!.selected).toHaveLength(2);
    expect(order).toEqual(['old', 'new']);
    const old = vault.list({ statuses: ['active'] }).map((h) => h.item).find((i) => i.body.includes('注释'))!;
    expect(old.created.slice(0, 7)).toBe('2024-02');
  });
});

describe('history learned in any order', () => {
  const all = { name: 't', spaces: ['*'], facets: ['*'], write: true };
  /** An imported conversation in which the user says the package manager changed to `tool`. */
  const said = (id: string, tool: string, at: string) => importChat(id, [user(`纠正一下，项目的包管理器改成 ${tool} 了。`), ai('好')], at);
  const llm: LlmCall = async (prompt) => {
    const tool = /改成 (\w+) 了/.exec(prompt.split('<conversation>').pop() ?? prompt)?.[1] ?? /改成 (\w+) 了/.exec(prompt)![1]!;
    const line = prompt.split('\n').find((l) => /^\[\d+\]/.test(l) && l.includes('包管理器'));
    const idx = line ? Number(/^\[(\d+)\]/.exec(line)![1]) : -1;
    return { memories: [{ content: `项目的包管理器用 ${tool}`, facet: 'decision', basis: 'corrected',
      relation: idx >= 0 ? `updates:${idx}` : 'new', source_excerpt: `纠正一下，项目的包管理器改成 ${tool} 了` }] };
  };

  it('whatever order the conversations are read in, as-of answers one thing and the chain is in time order', async () => {
    // Read newest first (they were imported out of order), then the oldest, then the middle one.
    said('c3', 'bun', '2025-09-01T00:00:00Z');
    await processSources(vault, { llm, onlyKeys: new Set(['chatgpt:c3']) });
    said('c1', 'npm', '2024-01-01T00:00:00Z');
    await processSources(vault, { llm, onlyKeys: new Set(['chatgpt:c1']) });
    said('c2', 'pnpm', '2025-01-01T00:00:00Z');
    await processSources(vault, { llm, onlyKeys: new Set(['chatgpt:c2']) });
    const at = async (d: string) => (await recallAsOf(vault, all, '包管理器', new Date(d), { receipt: false })).items.map((i) => i.body);
    expect(await at('2024-06-01')).toEqual(['项目的包管理器用 npm']);
    expect(await at('2025-03-01')).toEqual(['项目的包管理器用 pnpm']);
    expect(await at('2025-12-01')).toEqual(['项目的包管理器用 bun']);
    const t = await timeline(vault, all, '包管理器', { receipt: false });
    expect(t.items.map((i) => i.body)).toEqual(['项目的包管理器用 npm', '项目的包管理器用 pnpm', '项目的包管理器用 bun']);
    expect(vault.inbox().conflicts).toHaveLength(0);
  });

  it('a live session is dated by the end of each window, so a later correction replaces, never becomes history', async () => {
    const decided = vault.remember({ body: '项目的包管理器用 yarn', facet: 'decision', space: 'personal', source: 'user' });
    const now = Date.now();
    vault.sources.ingest({ id: 'live', client: 'claude-code', channel: 'hook', kind: 'session', fidelity: 'verbatim',
      occurredAt: new Date(now - 3 * 3600_000).toISOString(), space: 'personal', ended: true }, [
      { role: 'user', text: '开始干活', at: new Date(now - 3 * 3600_000).toISOString() },
      { role: 'user', text: '纠正一下，项目的包管理器改成 pnpm 了。', at: new Date(now - 60_000).toISOString() },
    ]);
    // The window starts BEFORE the record was written, but ends after it.
    vault.get(decided.item.id); // (written now; the window's first turn is 3 hours ago)
    await processSources(vault, { llm, onlyKeys: new Set(['claude-code:live']) });
    expect(vault.get(decided.item.id)!.item.status).toBe('superseded');
  });
});

describe('budget', () => {
  it('reads only what it chose; what the budget did not reach stays parked for the next run', async () => {
    importChat('a', [user('我喜欢简洁的回答，我习惯先看结论，以后都这样。'.repeat(5)), ai('好')], '2024-01-01T00:00:00Z');
    importChat('b', [user('我一般周末写作，我习惯手写提纲，记住。'.repeat(5)), ai('好')], '2024-02-01T00:00:00Z');
    const pending = vault.sources.ingest({ id: 'p', client: 'claude-code', channel: 'hook', kind: 'session', fidelity: 'verbatim',
      occurredAt: '2023-01-01T00:00:00Z', space: 'personal', ended: true }, [user('我喜欢 vim，记住。')]);
    expect(pending.source.extract).toBe(true);
    const read: string[] = [];
    const llm: LlmCall = async (prompt) => { if (!prompt.includes('TRAITS')) read.push(prompt.includes('vim') ? 'p' : 'x'); return { memories: [], traits: [] }; };
    const first = planInternalize(vault).selected[0]!;
    const r = await internalize(vault, { llm, budgetTokens: first.tokens });
    expect(r.plan!.selected).toHaveLength(1);
    expect(read).toEqual(['x']); // not the already-pending live session
    expect(vault.sources.list({ client: 'chatgpt' }).every((s) => !s.extract)).toBe(true); // nothing flagged for the worker
    expect(planInternalize(vault).selected).toHaveLength(1); // the other one, next time
  });
});

describe('consolidation', () => {
  /** A preference said in `n` conversations, spread over the given months. */
  const records = (months: string[]): Item[] => months.map((m, i) => vault.remember({
    body: `第 ${i} 次：要求回答更短、先说结论`, facet: 'preference', space: 'personal', source: 'capture:chatgpt',
    evidence: [{ ref: `source:chatgpt:c${i}`, at: `${m}-10T00:00:00.000Z` }],
  }).item);
  const proposing = (traits: unknown[], seen: { prompt?: string } = {}): LlmCall => async (prompt) => { seen.prompt = prompt; return { traits }; };

  it('a trait stands only when its support spans 3 conversations and 2 months', async () => {
    records(['2025-01', '2025-03', '2025-07']);
    const seen: { prompt?: string } = {};
    const r = await consolidate(vault, { facets: ['preference'], llm: proposing([{ content: '偏好简短、先给结论的回答', supports: [1, 2, 3] }], seen) });
    expect(seen.prompt).toContain('Facet: preference');
    expect(r[0]).toMatchObject({ created: 1, established: 1 });
    const trait = vault.list({ kinds: ['trait'], statuses: ['active', 'hypothesis'] })[0]!.item;
    expect(trait).toMatchObject({ kind: 'trait', basis: 'inferred', status: 'active' });
    expect(trait.evidence.map((e) => e.ref).filter((r) => r.startsWith('source:')).sort()).toEqual(['source:chatgpt:c0', 'source:chatgpt:c1', 'source:chatgpt:c2']);
    expect(trait.created.slice(0, 7)).toBe('2025-07'); // dated by its latest support
    // Retracting a supporting record marks the trait for review.
    const support = vault.list({ kinds: ['fact'], statuses: ['active'] })[0]!.item;
    expect(vault.retract(support.id).flagged).toContain(trait.id);
  });

  it('does not turn untrusted support into trusted evidence through consolidation', async () => {
    const facts = records(['2025-01', '2025-01', '2025-01']);
    for (const [i, fact] of facts.entries()) {
      vault.support(fact.id, { ref: `source:web:${i}`, at: '2025-07-10T00:00:00Z' }, new Date(), { mayPromote: false });
    }
    const r = await consolidate(vault, { facets: ['preference'], llm: proposing([{ content: '偏好简短的回答', supports: [1, 2, 3] }]) });
    expect(r[0]).toMatchObject({ created: 1, established: 0 });
    const trait = vault.list({ kinds: ['trait'], statuses: ['hypothesis'] })[0]!.item;
    expect(trait.evidence.some((e) => e.ref.startsWith('source:web:') && !e.untrusted)).toBe(false);
  });

  it('too little spread: a hypothesis for the user, not a belief', async () => {
    records(['2025-01', '2025-01', '2025-01']); // one month only
    const r = await consolidate(vault, { facets: ['preference'], llm: proposing([{ content: '偏好简短的回答', supports: [1, 2, 3] }]) });
    expect(r[0]).toMatchObject({ created: 1, established: 0 });
    expect(vault.list({ kinds: ['trait'], statuses: ['hypothesis'] })).toHaveLength(1);
  });

  it('drops invented ids and single-record "traits"; skips when nothing changed', async () => {
    records(['2025-01', '2025-03', '2025-07']);
    const llm = proposing([{ content: 'x', supports: [99, 100] }, { content: '只有一条', supports: [1] }]);
    expect((await consolidate(vault, { facets: ['preference'], llm }))[0]).toMatchObject({ created: 0, rejected: 2 });
    expect((await consolidate(vault, { facets: ['preference'], llm }))[0]).toMatchObject({ skipped: 'unchanged' });
  });

  it('an existing trait gains evidence instead of a duplicate, and is flagged when contradicted', async () => {
    records(['2025-01', '2025-03', '2025-07']);
    await consolidate(vault, { facets: ['preference'], llm: proposing([{ content: '偏好简短的回答', supports: [1, 2, 3] }]) });
    vault.remember({ body: '这次要求写得越详细越好', facet: 'preference', space: 'personal', source: 'capture:chatgpt',
      evidence: [{ ref: 'source:chatgpt:d1', at: '2025-09-01T00:00:00.000Z' }] });
    vault.remember({ body: '又要求展开细节，越长越好', facet: 'preference', space: 'personal', source: 'capture:chatgpt',
      evidence: [{ ref: 'source:chatgpt:d2', at: '2025-10-01T00:00:00.000Z' }] });
    const seen: { prompt?: string } = {};
    const llm: LlmCall = async (prompt) => {
      seen.prompt = prompt;
      const n = (needle: string) => Number(/\[(\d+)\][^\n]*/.exec(prompt.split('\n').find((l) => l.includes(needle)) ?? '')?.[1]);
      return { traits: [{ content: '偏好简短的回答', same_as: 'T1', supports: [n('第 0 次'), n('第 1 次')], contradicts: [n('越详细'), n('越长越好')] }] };
    };
    const r = await consolidate(vault, { facets: ['preference'], llm });
    expect(seen.prompt).toContain('[T1] 偏好简短的回答');
    expect(r[0]).toMatchObject({ created: 0, reinforced: 1, flagged: 1 });
    // A contradiction alone, with no support listed, still flags it.
    vault.confirm(vault.list({ kinds: ['trait'], statuses: ['active', 'hypothesis'] })[0]!.item.id);
    vault.remember({ body: '第三次要求长回答', facet: 'preference', space: 'personal', source: 'capture:chatgpt',
      evidence: [{ ref: 'source:chatgpt:d3', at: '2025-11-01T00:00:00.000Z' }] });
    const onlyAgainst: LlmCall = async (prompt) => {
      const n = (needle: string) => Number(/\[(\d+)\][^\n]*/.exec(prompt.split('\n').find((l) => l.includes(needle)) ?? '')?.[1]);
      return { traits: [{ content: '偏好简短的回答', same_as: 'T1', supports: [], contradicts: [n('越详细'), n('第三次')] }] };
    };
    expect((await consolidate(vault, { facets: ['preference'], llm: onlyAgainst }))[0]).toMatchObject({ flagged: 1, rejected: 0 });
    expect(vault.inbox().review.map((i) => i.kind)).toEqual(['trait']);
  });

  it('skips vault-visibility items during consolidation and strips derive-item quotes from synthesized traits', async () => {
    vault.remember({ body: '偏好隐私秘密 vault 条目', facet: 'preference', space: 'personal', source: 'user', visibility: 'vault' });
    vault.remember({ body: '喜欢喝黑咖啡 1', facet: 'preference', space: 'personal', source: 'capture:chatgpt',
      visibility: 'derive', evidence: [{ ref: 'source:chatgpt:c1', quote: '私密对话原话一', at: '2025-01-01T00:00:00Z' }] });
    vault.remember({ body: '喜欢喝黑咖啡 2', facet: 'preference', space: 'personal', source: 'capture:chatgpt',
      visibility: 'derive', evidence: [{ ref: 'source:chatgpt:c2', quote: '私密对话原话二', at: '2025-05-01T00:00:00Z' }] });
    vault.remember({ body: '喜欢喝黑咖啡 3', facet: 'preference', space: 'personal', source: 'capture:chatgpt',
      visibility: 'derive', evidence: [{ ref: 'source:chatgpt:c3', quote: '私密对话原话三', at: '2025-09-01T00:00:00Z' }] });
    const seen: { prompt?: string } = {};
    const llm: LlmCall = async (p) => {
      seen.prompt = p;
      const n = (needle: string) => Number(/\[(\d+)\][^\n]*/.exec(p.split('\n').find((l) => l.includes(needle)) ?? '')?.[1]);
      return { traits: [{ content: '一直喜欢喝黑咖啡', supports: [n('黑咖啡 1'), n('黑咖啡 2'), n('黑咖啡 3')], contradicts: [] }] };
    };
    await consolidate(vault, { facets: ['preference'], llm });
    expect(seen.prompt).not.toContain('vault 条目');
    const trait = vault.list({ kinds: ['trait'], statuses: ['active', 'hypothesis'] })[0]!.item;
    expect(trait.evidence.every((e) => e.quote === undefined)).toBe(true);
  });
});

describe('review fixes', () => {
  it('a long CJK title survives listing (envelope read by bytes, not by chunk)', () => {
    const title = '关于部署流程的长篇讨论'.repeat(200); // well over 4 KB of UTF-8
    vault.sources.ingest({ id: 'long', client: 'chatgpt', channel: 'import', kind: 'chat', fidelity: 'verbatim',
      occurredAt: '2025-01-01T00:00:00Z', space: 'personal', title, ended: true, extract: false }, [user('你好')]);
    const listed = vault.sources.list({ client: 'chatgpt' });
    expect(listed).toHaveLength(1);
    expect(listed[0]!.title).toBe(title);
  });

  it('Gemini CLI is a trusted local tool: what it captures is not held', async () => {
    vault.sources.ingest({ id: 'g', client: 'gemini-cli', channel: 'hook', kind: 'session', fidelity: 'verbatim',
      occurredAt: '2025-01-01T00:00:00Z', space: 'personal', ended: true }, [user('以后都用 Go 写后端，记住。')]);
    const llm: LlmCall = async () => ({ memories: [{ content: '用 Go 写后端', facet: 'preference', basis: 'stated', relation: 'new', source_excerpt: '以后都用 Go 写后端' }] });
    const r = await processSources(vault, { llm, onlyKeys: new Set(['gemini-cli:g']) });
    expect(r).toMatchObject({ created: 1, held: 0 });
  });
});

describe('Gemini Takeout activity', () => {
  const entry = (time: string, prompt: string, html: string) => ({
    header: 'Gemini Apps', title: `Prompted ${prompt}`, time, products: ['Gemini Apps'], safeHtmlItem: [{ html }],
  });

  it('cuts entries into conversations by 30-minute gaps, oldest first, with stable ids', () => {
    const items = [
      entry('2025-03-01T10:20:00Z', '再短一点', '<p>好的：</p><ul><li>一</li><li>二</li></ul>'),
      entry('2025-03-01T10:00:00Z', '帮我写个自我介绍', '<p>你好 &amp; 欢迎</p>'),
      entry('2025-03-01T15:00:00Z', '另一个话题', '<p>ok</p>'),
      { header: 'Search', title: 'Searched for x', time: '2025-03-01T10:05:00Z', products: ['Search'] },
    ];
    const convs = parseGeminiActivity(items);
    expect(convs.map((c) => c.turns.length)).toEqual([4, 2]);
    expect(convs[0]).toMatchObject({ format: 'gemini', id: 'gemini-20250301100000', startedAt: '2025-03-01T10:00:00.000Z' });
    expect(convs[0]!.turns.map((t) => [t.role, t.text])).toEqual([
      ['user', '帮我写个自我介绍'], ['assistant', '你好 & 欢迎'], ['user', '再短一点'], ['assistant', '好的：\n- 一\n- 二'],
    ]);
    // A later Takeout with more of the same session keeps the id: the import appends.
    expect(parseGeminiActivity([...items, entry('2025-03-01T10:40:00Z', '谢谢', '')])[0]!.id).toBe('gemini-20250301100000');
  });

  it('decodes HTML answers', () => {
    expect(htmlToText('<h2>标题</h2><p>a&lt;b &#x4e2d;&#25991;</p><script>x</script>')).toBe('标题\na<b 中文');
  });
});

describe('entity consolidation & local-only planning (C3 / F8)', () => {
  it('consolidates project traits onto the entity page and enforces relationship-only framing for person entities', async () => {
    const entities = new EntityStore(vault);
    const acme = entities.save({ name: 'Acme', kind: 'project', aliases: ['阿克梅'] });
    const zhang = entities.save({ name: '张工', kind: 'person' });

    const months = ['2025-01', '2025-04', '2025-08'];
    months.forEach((m, i) => {
      vault.remember({
        body: `${i ? '阿克梅' : 'Acme'} 第 ${i + 1} 次采用灰度发布再全量`,
        facet: 'convention', space: 'projects/acme', source: 'user',
        evidence: [{ ref: `source:cc:p${i}`, at: `${m}-10T00:00:00Z` }],
      });
      vault.remember({
        body: `第 ${i + 1} 次和张工先文字对设计稿再开会`,
        facet: 'people', space: 'personal', source: 'user',
        evidence: [{ ref: `source:cc:z${i}`, at: `${m}-12T00:00:00Z` }],
      });
    });

    const prompts: string[] = [];
    const llm: LlmCall = async (prompt) => {
      prompts.push(prompt);
      if (prompt.includes('PERSON "张工"')) {
        return {
          traits: [{ content: '和张工协作前习惯先文字确认方案细节', applies_to: ['work'], supports: [1, 2, 3], contradicts: [] }],
        };
      }
      return {
        traits: [{ content: '发布前统一走灰度验证再扩全量', applies_to: ['coding'], supports: [1, 2, 3], contradicts: [] }],
      };
    };

    const res = await consolidateEntities(vault, { llm });
    expect(res).toHaveLength(2);
    expect(res.find((r) => r.entity === 'Acme')).toMatchObject({ created: 1, established: 1, facet: 'convention', space: 'projects/acme' });
    expect(res.find((r) => r.entity === '张工')).toMatchObject({ created: 1, established: 1, facet: 'people', space: 'personal' });
    expect(prompts.find((p) => p.includes('PERSON "张工"'))).toContain('NEVER profile 张工');

    const page = entityPage(vault, { name: 't', spaces: ['*'], facets: ['*'], write: false }, acme, { receipt: false });
    expect(page.text).toContain('灰度验证再扩全量');
    const personPage = entityPage(vault, { name: 't', spaces: ['*'], facets: ['*'], write: false }, zhang, { receipt: false });
    expect(personPage.text).toContain('先文字确认方案细节');

    // Unchanged records are skipped on second run.
    expect((await consolidateEntities(vault, { llm })).every((r) => r.skipped === 'unchanged')).toBe(true);
  });

  it('skips localOnly chats in internalize planning unless local LLM is allowed', () => {
    vault.sources.ingest({
      id: 'priv-chat', client: 'chatgpt', channel: 'import', kind: 'chat', fidelity: 'verbatim',
      occurredAt: '2025-02-01T00:00:00Z', space: 'personal', ended: true, extract: false, localOnly: true,
    }, [user('我喜欢在周末跑半程马拉松，记住。'.repeat(2))]);
    const blocked = planInternalize(vault, { localLlm: false });
    expect(blocked.selected).toHaveLength(0);
    expect(blocked.skippedLocalOnly).toBe(1);
    const allowed = planInternalize(vault, { localLlm: true });
    expect(allowed.selected.map((s) => s.source)).toEqual(['chatgpt:priv-chat']);
  });
});
