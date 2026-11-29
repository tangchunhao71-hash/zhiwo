import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EntityStore, Vault, VectorCache, applyCompact, applyProposedNow, compileSession,
  extract, planCompact, proposeNow, readProposedNow, recallAsOf, searchSources,
  type ClientPolicy, type Embedder,
} from './index.js';
import { servedFilter } from './compile.js';
import { compilePack } from './context-pack.js';
import { mentions } from './entities.js';
import { writeLockPath } from './layout.js';
import { withFileLock, yieldLock } from './lock.js';
import { hybridRecall } from './semantic.js';

let root: string;
let vault: Vault;
const all: ClientPolicy = { name: 't', spaces: ['*'], facets: ['*'], write: true };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-imp-'));
  Vault.init(root);
  vault = Vault.open(root);
});

afterEach(() => {
  delete process.env.ZHIWO_LOG_MAX_BYTES;
  delete process.env.ZHIWO_EMBED_ON_READ;
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

describe('now.md proposal & apply', () => {
  it('excludes vault/derive records and preserves existing <!-- private --> blocks on apply', async () => {
    writeFileSync(join(root, 'now.md'), '# 当下\n\n<!-- private -->\n绝密私人备忘\n<!-- /private -->\n\n## 稳定背景\n- 旧内容\n');
    vault.remember({ body: '正在重构 Zhiwo 索引层', facet: 'decision', space: 'projects/zhiwo', source: 'user' });
    vault.remember({ body: '秘密草稿不应进草案', facet: 'note', space: 'personal', visibility: 'vault', source: 'user' });
    vault.remember({ body: '内部派生不应泄露', facet: 'note', space: 'personal', visibility: 'derive', source: 'user' });

    const prop = await proposeNow(vault, { llm: null });
    expect(prop.text).toContain('重构 Zhiwo 索引层');
    expect(prop.text).not.toContain('秘密草稿');
    expect(prop.text).not.toContain('内部派生');
    expect(readProposedNow(vault)).toContain('重构 Zhiwo 索引层');

    const applied = applyProposedNow(vault);
    const saved = readFileSync(applied.path, 'utf8');
    expect(saved).toContain('绝密私人备忘');
    expect(saved).toContain('重构 Zhiwo 索引层');
    expect(readProposedNow(vault)).toBeNull();
    expect(readFileSync(applied.backup!, 'utf8')).toContain('旧内容');
  });
});

describe('compaction & conflict resolution', () => {
  it('does not propose or execute a duplicate merge across visibility levels', async () => {
    const common = { body: 'Use short examples when explaining concepts', facet: 'preference' as const, space: 'personal', source: 'user' };
    const shared = vault.remember({ ...common, visibility: 'agents' }).item;
    const secret = vault.remember({ ...common, visibility: 'vault', evidence: [{ ref: 'session:private', quote: 'PRIVATE_MERGE_MARKER' }] }).item;
    const plan = await planCompact(vault);
    expect(plan.duplicates).toHaveLength(0);
    expect(() => vault.mergeDuplicate(shared.id, secret.id)).toThrow(/visibility/);
    expect(vault.get(shared.id)!.item.evidence).toHaveLength(0);
    expect(vault.get(secret.id)!.item.status).toBe('active');
  });

  it('clusters exact and lexical duplicates without merging divergent numbers or distinct-date episodes', async () => {
    const u = vault.remember({ body: '回答时先给结论再展开理由', facet: 'preference', space: 'personal', source: 'user' });
    const a1 = vault.remember({ body: '回答时先给结论，再展开理由！', facet: 'preference', space: 'personal', source: 'agent:cc', evidence: [{ ref: 's:1' }] });
    vault.confirm(u.item.id);
    // Divergent numbers must NOT merge as duplicates.
    vault.remember({ body: 'API 服务监听端口 8080', facet: 'fact', space: 'work', source: 'user' });
    vault.remember({ body: 'API 服务监听端口 9090', facet: 'fact', space: 'work', source: 'user' });
    // Distinct eventDate episodes must NOT merge.
    vault.remember({ body: '完成每周一次的 5km 长跑', facet: 'behavior', kind: 'episode', eventDate: '2026-10-01', space: 'personal', source: 'user' });
    vault.remember({ body: '完成每周一次的 5km 长跑训练', facet: 'behavior', kind: 'episode', eventDate: '2026-10-08', space: 'personal', source: 'user' });

    const plan = await planCompact(vault);
    expect(plan.duplicates).toHaveLength(1);
    expect(plan.duplicates[0]!.keep.id).toBe(u.item.id);
    expect(plan.duplicates[0]!.drop.map((d) => d.id)).toEqual([a1.item.id]);
    expect(plan.conflicts).toHaveLength(1);

    const res = applyCompact(vault, plan, { resolveConflicts: 'keep-newer' });
    expect(res).toMatchObject({ merged: 1, droppedIds: [a1.item.id], conflictsResolved: 1 });
    expect(vault.get(a1.item.id)!.item.status).toBe('superseded');
    expect(vault.get(u.item.id)!.item.evidence.map((e) => e.ref)).toContain('s:1');
    expect(vault.inbox().conflicts).toHaveLength(0);
  });

  it('supports keep-both conflict resolution', async () => {
    vault.remember({ body: '开发环境超时设为 30 秒', facet: 'decision', space: 'work', source: 'user' });
    vault.remember({ body: '生产环境超时设为 5 秒', facet: 'decision', space: 'work', source: 'user' });
    const plan = await planCompact(vault);
    expect(plan.conflicts).toHaveLength(1);
    vault.resolveConflictPair(plan.conflicts[0]!.newer.id, plan.conflicts[0]!.older.id, 'keep-both');
    expect(vault.inbox().conflicts).toHaveLength(0);
    expect((await planCompact(vault)).conflicts).toHaveLength(0);
  });
});

describe('historical snapshot recallAsOf', () => {
  it('restores historical text and rev for --as-of and matches words edited away later', async () => {
    const r = vault.remember({ body: '首选后端数据库是 Postgres', facet: 'decision', space: 'work', source: 'user' }, new Date('2026-01-10T10:00:00Z'));
    // Simulate a later in-place edit replacing Postgres with SQLite on 2026-06-01.
    writeFileSync(join(root, vault.get(r.item.id)!.path), `---\nid: ${r.item.id}\nrev: 2\nkind: fact\nfacet: decision\nbasis: stated\nstatus: active\nstability: slow\nvisibility: agents\nsource: user\ncreated: 2026-01-10T10:00:00.000Z\nupdated: 2026-06-01T10:00:00.000Z\n---\n# 首选后端数据库是 SQLite\n\n首选后端数据库是 SQLite\n`);
    vault.index.sync();
    const v2 = Vault.open(root);
    try {
      // Because sync() ran at current wall-clock (2026-11-28 > 2026-03-01), firstAfter('2026-03-01') sees the replaced Postgres revision!
      const march = await recallAsOf(v2, all, '数据库', new Date('2026-03-01T12:00:00Z'), { receipt: false });
      expect(march.items).toHaveLength(1);
      expect(march.items[0]!.body).toContain('Postgres');
      expect(march.items[0]!.rev).toBe(1);

      const byOldWord = await recallAsOf(v2, all, 'Postgres', new Date('2026-03-01T12:00:00Z'), { receipt: false });
      expect(byOldWord.items.map((i) => i.id)).toEqual([r.item.id]);

      const falseNewWord = await recallAsOf(v2, all, 'SQLite', new Date('2026-03-01T12:00:00Z'), { receipt: false });
      expect(falseNewWord.items).toHaveLength(0);
    } finally {
      v2.close();
    }
  });
});

describe('multi-probe extraction, source FTS, entity guards, vector cap & log rotation', () => {
  it('finds existing memories matching the tail of a long transcript during extraction', async () => {
    const existing = vault.remember({ body: '线上任务队列统一用 BullMQ', facet: 'decision', space: 'work', source: 'user' });
    // Create 35 unrelated newer records so existing is outside recent-30 fallback.
    for (let i = 0; i < 35; i += 1) {
      vault.remember({ body: `常规说明第 ${i} 条关于前端布局`, facet: 'note', space: 'work', source: 'user' });
    }
    const padding = '用户：今天我们来聊聊前端 CSS 布局和页面间距的问题。\n助手：好的。\n'.repeat(160);
    const tail = '\n用户：顺便确认下，异步队列还是统一用 BullMQ 处理吧。\n助手：明白。';
    let capturedPrompt = '';
    const out = await extract(vault, `${padding}${tail}`, {
      space: 'work',
      source: 'user',
      sourceRef: 'file:long',
      llm: async (prompt) => {
        capturedPrompt = prompt;
        return { memories: [] };
      },
    });
    expect(out.created).toBe(0);
    expect(capturedPrompt).toContain(existing.item.title);
  });

  it('indexes sources into FTS5 lazily and tracks edits and removals', () => {
    vault.sources.ingest({
      id: 's1', client: 'claude-code', channel: 'hook', kind: 'session', fidelity: 'verbatim',
      occurredAt: '2026-11-28T10:00:00Z', space: 'personal', visibility: 'agents', ended: true,
    }, [{ role: 'user', text: '把镜像推到阿里云杭州仓库' }]);
    expect(searchSources(vault, '阿里云杭州', { servableOnly: true, policy: all })).toHaveLength(1);
    vault.sources.ingest({
      id: 's1', client: 'claude-code', channel: 'hook', kind: 'session', fidelity: 'verbatim',
      occurredAt: '2026-11-28T10:00:00Z', space: 'personal', visibility: 'agents', ended: true,
    }, [
      { role: 'user', text: '把镜像推到阿里云杭州仓库' },
      { role: 'user', text: '测试环境改用东京节点' },
    ]);
    expect(searchSources(vault, '东京节点', { servableOnly: true, policy: all })).toHaveLength(1);
    vault.sources.remove('claude-code:s1');
    expect(searchSources(vault, '阿里云杭州', { servableOnly: true, policy: all })).toHaveLength(0);
  });

  it('guards 1-char CJK and underscore boundaries in entity mentions()', () => {
    expect(mentions('今天找老李开会', ['李'])).toBe(true);
    expect(mentions('行李箱忘在高铁上', ['李'])).toBe(false);
    expect(mentions('需要调用 api_v2 接口', ['api'])).toBe(false);
    expect(mentions('需要调用 api 接口', ['api'])).toBe(true);
    new EntityStore(vault).save({ name: '李', kind: 'person' });
    vault.remember({ body: '找老李讨论部署', facet: 'note', space: 'personal', source: 'user' });
    vault.remember({ body: '行李箱要托运', facet: 'note', space: 'personal', source: 'user' });
    const page = vault.get(vault.list({ statuses: ['active'] })[0]!.item.id);
    expect(page).not.toBeNull();
  });

  it('supports VectorCache.getMany across >400 entries and respects ZHIWO_EMBED_ON_READ=0', async () => {
    const items = Array.from({ length: 12 }, (_, i) => vault.remember({
      body: `关于架构测试项 ${i}`, facet: 'note', space: 'personal', source: 'user',
    }).item);
    const cache = VectorCache.for(vault);
    const texts = Array.from({ length: 420 }, (_, i) => `text-${i}`);
    for (const t of texts) cache.put('m', t, new Float32Array([1, 0]));
    expect(cache.getMany('m', texts).size).toBe(420);
    cache.close();

    const calls: string[][] = [];
    const embedder: Embedder = {
      id: 'fake/read-cap',
      embed: async (xs) => {
        calls.push(xs);
        return xs.map(() => new Float32Array([1, 0]));
      },
    };
    process.env.ZHIWO_EMBED_ON_READ = '0';
    const r = await hybridRecall(vault, '架构测试项', servedFilter(all), embedder);
    expect(calls).toEqual([['架构测试项']]); // Only query embedded, zero candidate re-embeddings during read
    expect(r.pending).toBe(items.length);
  });

  it('rotates JSONL logs and reads seamlessly across active and .1 files', () => {
    process.env.ZHIWO_LOG_MAX_BYTES = '4096';
    for (let i = 0; i < 24; i += 1) {
      vault.activity({ action: 'remember', detail: `第 ${i} 条足够长的活动日志记录用于触发滚动归档 ${'x'.repeat(140)}` });
    }
    expect(readFileSync(join(root, '.zhiwo', 'activity.jsonl.1'), 'utf8').length).toBeGreaterThan(0);
    const items = vault.readActivity({ limit: 30 });
    expect(items).toHaveLength(24);
    expect(items[0]!.detail).toContain('第 23 条');
    expect(items[23]!.detail).toContain('第 0 条');
  });

  it('yields batch lock safely and propagates pins into classic compileSession', () => {
    const p = writeLockPath(root);
    let yielded = false;
    withFileLock(p, () => {
      yieldLock(p, () => {}, () => { yielded = true; });
    });
    expect(yielded).toBe(true);

    const pinned = vault.remember({ body: '我的核心置顶规则', facet: 'preference', space: 'personal', source: 'user' }).item;
    vault.pin(pinned.id, 'coding');
    const sess = compileSession(vault, vault.policy('claude-code'), { context: 'coding', receipt: false });
    expect(sess.text).toContain('### 置顶');
    expect(sess.ids).toContain(pinned.id);

    writeFileSync(join(root, 'me.md'), '这是很长很长的一行自我介绍内容。\n'.repeat(120));
    const pack = compilePack(vault, vault.policy('cursor'), { budgetTokens: 320, context: 'coding', receipt: false });
    expect(pack.text).toContain('me.md 因上下文包预算已截断');
  });
});
