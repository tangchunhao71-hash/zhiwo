import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OpsStore, Vault, drainCaptureQueue, enqueueCapture, failedCaptures, isLlmLocal, pendingCaptures, pipelineStatus, planBackfill, spaceForCwd, processSources, runBackfill, type ClientPolicy, type Embedder, type LlmCall, type Turn } from './index.js';
import { servedFilter } from './compile.js';
import { EXTRACT_VERSION, hasPendingWork } from './pipeline.js';

let root: string;
let home: string;
let vault: Vault;
const all: ClientPolicy = { name: 't', spaces: ['*'], facets: ['*'], write: true };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-pipe-'));
  home = join(root, 'home');
  mkdirSync(home);
  Vault.init(join(root, 'vault'));
  vault = Vault.open(join(root, 'vault'));
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

const t = (role: Turn['role'], text: string): Turn => ({ role, text, at: '2026-11-28T10:00:00.000Z' });
const ingest = (id: string, turns: Turn[], over: Record<string, unknown> = {}) => vault.sources.ingest({
  id, client: 'claude-code', channel: 'hook', kind: 'session', fidelity: 'verbatim',
  occurredAt: '2026-11-28T10:00:00.000Z', space: 'projects/acme', ended: true, ...over,
}, turns);

/** A fake model that turns every user line into a stated preference, quoting it. */
const echoLlm = (calls: string[] = []): LlmCall => async (prompt) => {
  calls.push(prompt);
  const convo = prompt.slice(prompt.indexOf('--- BEGIN CONVERSATION'));
  const memories = [...convo.matchAll(/^用户：(.+)$/gm)].map((m) => ({
    content: `用户说：${m[1]}`, facet: 'preference', basis: 'stated', relation: 'new', source_excerpt: m[1],
  }));
  return { memories };
};

describe('processing pipeline', () => {
  it('never processes archival-only sources, even when explicitly selected', async () => {
    ingest('archive', [t('user', 'ARCHIVE_PRIVATE_MARKER')], { visibility: 'vault', extract: true });
    const calls: string[] = [];
    expect(hasPendingWork(vault)).toBe(false);
    expect(pipelineStatus(vault, { includeParked: true })).toMatchObject({ parked: 1, pending: 0, pendingTokens: 0 });
    expect((await processSources(vault, { llm: echoLlm(calls), includeParked: true, onlyKeys: new Set(['claude-code:archive']) })).windows).toBe(0);
    expect(calls).toHaveLength(0);
    expect(vault.list({ limit: 100 })).toHaveLength(0);
    ingest('ordinary', [t('user', '以后回答先给结论')]);
    expect((await processSources(vault, { llm: echoLlm(calls) })).windows).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('extracts closed windows once, with the session as evidence and the right spaces', async () => {
    ingest('s1', [t('user', '以后回答先给结论'), t('assistant', '好的')]);
    const calls: string[] = [];
    const r = await processSources(vault, { llm: echoLlm(calls) });
    expect(r).toMatchObject({ windows: 1, created: 1, failed: 0 });
    const item = vault.search('先给结论', servedFilter(all))[0]!.item;
    expect(item).toMatchObject({ space: 'personal', source: 'capture:claude-code', basis: 'stated' });
    expect(item.evidence[0]!.ref).toBe('source:claude-code:s1');
    expect((await processSources(vault, { llm: echoLlm(calls) })).windows).toBe(0);
    expect(calls).toHaveLength(1);
    expect(pipelineStatus(vault)).toMatchObject({ caughtUp: 1, pending: 0 });
  });

  it('leaves an ongoing conversation alone until it ends or goes idle', async () => {
    ingest('live', [t('user', '还在聊')], { ended: false, updatedAt: new Date().toISOString() });
    expect((await processSources(vault, { llm: echoLlm() })).windows).toBe(0);
    expect(pipelineStatus(vault).open).toBe(1);
    expect((await processSources(vault, { llm: echoLlm(), now: Date.now() + 31 * 60_000 })).windows).toBe(1);
  });

  it('extracts only the new turns when a processed conversation continues', async () => {
    ingest('cont', [t('user', '第一句话'), t('assistant', '好')]);
    const calls: string[] = [];
    await processSources(vault, { llm: echoLlm(calls) });
    ingest('cont', [t('user', '第一句话'), t('assistant', '好'), t('user', '第二句话'), t('assistant', '嗯')]);
    await processSources(vault, { llm: echoLlm(calls) });
    expect(calls).toHaveLength(2);
    const second = calls[1]!.slice(calls[1]!.indexOf('--- BEGIN CONVERSATION'));
    expect(second).toContain('第二句话');
    expect(second).not.toContain('第一句话');
  });

  it('reads a turn again when it grew after extraction', async () => {
    ingest('grow', [t('user', '帮我看看'), t('assistant', '我先查一下')]);
    const calls: string[] = [];
    await processSources(vault, { llm: echoLlm(calls) });
    const r = ingest('grow', [t('user', '帮我看看'), t('assistant', '我先查一下\n\n查好了，是端口冲突')]);
    expect(r).toMatchObject({ replaced: false, grew: true, added: 0 });
    expect(r.source.generation).toBe(1);
    await processSources(vault, { llm: echoLlm(calls) });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('查好了，是端口冲突');
  });

  it('a resumed session file starts after the turns it copied, and counts as the same evidence', async () => {
    const first = [t('user', '我习惯深夜工作'), t('assistant', '好')];
    ingest('file-a', first, { conversation: 'conv-1' });
    const guessing: LlmCall = async (prompt) => ({ memories: prompt.includes('深夜')
      ? [{ content: '习惯深夜工作', facet: 'behavior', kind: 'trait', basis: 'observed', relation: 'new', source_excerpt: '我习惯深夜工作' }] : [] });
    await processSources(vault, { llm: guessing });
    expect(vault.inbox().hypotheses).toHaveLength(1);
    // Claude Code resumes into a NEW file that copies the earlier turns.
    const copy = ingest('file-b', [...first, t('user', '继续'), t('assistant', '好的')], { conversation: 'conv-1' });
    expect(copy.source.copiedTurns).toBe(2);
    const calls: string[] = [];
    const sameAgain: LlmCall = async (prompt, o) => { calls.push(prompt); return guessing(prompt, o); };
    await processSources(vault, { llm: sameAgain });
    expect(calls.every((p) => !p.slice(p.indexOf('--- BEGIN CONVERSATION')).includes('深夜'))).toBe(true);
    // Even if the copied part WERE extracted again, the evidence is the same conversation:
    const id = vault.inbox().hypotheses[0]!.id;
    expect(vault.support(id, { ref: 'source:claude-code:conv-1' }).promoted).toBe(false);
    expect(vault.get(id)!.item.status).toBe('hypothesis');
  });

  it('resumes after a crash without duplicating records', async () => {
    const turns = Array.from({ length: 60 }, (_, i) => t(i % 2 ? 'assistant' : 'user', `第 ${i} 句 ${'内容'.repeat(400)}`));
    ingest('big', turns);
    let n = 0;
    const flaky: LlmCall = async (p, o) => { n += 1; if (n === 2) throw new Error('connection reset'); return echoLlm()(p, o); };
    const first = await processSources(vault, { llm: flaky });
    expect(first).toMatchObject({ windows: 2, failed: 1 });
    const second = await processSources(vault, { llm: echoLlm() });
    expect(second.failed).toBe(0);
    expect(second.windows).toBeGreaterThan(1);
    const total = vault.list({ statuses: ['active', 'hypothesis'], limit: 10_000 }).length;
    expect(total).toBe(30); // one record per user turn, none twice
    expect((await processSources(vault, { llm: echoLlm() })).windows).toBe(0);
  });

  it('gives up on a source after three failures in a row until --retry', async () => {
    ingest('bad', [t('user', 'x')]);
    const broken: LlmCall = async () => { throw new Error('500'); };
    for (let i = 0; i < 4; i += 1) await processSources(vault, { llm: broken }); // eslint-disable-line no-await-in-loop
    expect(pipelineStatus(vault).failed).toBe(1);
    const ops = OpsStore.for(vault);
    expect(ops.resetFailed()).toBe(1);
    ops.close();
    expect((await processSources(vault, { llm: echoLlm() })).windows).toBe(1);
  });

  it('marks work done with an older prompt as outdated', async () => {
    ingest('s', [t('user', 'a')]);
    await processSources(vault, { llm: echoLlm() });
    const ops = OpsStore.for(vault);
    ops.put({ ...ops.get('claude-code:s')!, version: 'old-prompt' });
    ops.close();
    expect(pipelineStatus(vault).outdated).toBe(1);
    expect((await processSources(vault, { llm: echoLlm() })).windows).toBe(0);
    expect((await processSources(vault, { llm: echoLlm(), rerunOutdated: true })).windows).toBe(1);
    expect(EXTRACT_VERSION).toMatch(/^[0-9a-f]{8}$/);
  });

  it('skips parked (backfilled) sources unless asked, and respects limits', async () => {
    ingest('p1', [t('user', 'a')], { extract: false });
    ingest('p2', [t('user', 'b')], { extract: false });
    expect(pipelineStatus(vault).parked).toBe(2);
    expect((await processSources(vault, { llm: echoLlm() })).windows).toBe(0);
    expect(await processSources(vault, { llm: echoLlm(), includeParked: true, limit: 1 })).toMatchObject({ windows: 1, stoppedBy: 'limit' });
  });

  it('does not count a pasted quote as something the user said', async () => {
    ingest('paste', [t('user', '帮我看看这段'), t('pasted', '我最喜欢的语言是 COBOL'), t('assistant', '好')]);
    const llm: LlmCall = async () => ({ memories: [{ content: '用户最喜欢 COBOL', facet: 'preference', basis: 'stated', relation: 'new', source_excerpt: '我最喜欢的语言是 COBOL' }] });
    await processSources(vault, { llm });
    const item = vault.list({ statuses: ['active', 'hypothesis'] })[0]!.item;
    expect(item).toMatchObject({ basis: 'inferred', status: 'hypothesis' });
  });

  it('holds everything from an untrusted client', async () => {
    vault.sources.ingest({ id: 'w', client: 'some-web', channel: 'api', kind: 'chat', fidelity: 'reported',
      occurredAt: '2026-11-28T10:00:00.000Z', space: 'personal', ended: true }, [t('user', '我喜欢简洁')]);
    const r = await processSources(vault, { llm: echoLlm() });
    expect(r.held).toBe(1);
    expect(vault.inbox().held).toHaveLength(1);
  });

  it('does nothing without an LLM and says so', async () => {
    ingest('s', [t('user', 'a')]);
    const saved = { ...process.env };
    for (const k of ['ZHIWO_LLM_PROVIDER', 'ZHIWO_LLM_API_KEY', 'ZHIWO_LLM_BASE_URL', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']) delete process.env[k];
    expect((await processSources(vault)).stoppedBy).toBe('no-llm');
    process.env = saved;
  });
});

const ccLine = (o: object) => JSON.stringify(o);
function writeClaudeSession(dir: string, id: string, cwd: string, lines: [string, string][], at = '2026-11-28T10:00:00Z'): string {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `${id}.jsonl`);
  writeFileSync(f, lines.map(([role, text], i) => ccLine({
    type: role, isSidechain: false, sessionId: id, cwd, timestamp: at.replace(':00Z', `:${String(i).padStart(2, '0')}Z`),
    message: { role, content: role === 'user' ? text : [{ type: 'text', text }] },
  })).join('\n'));
  return f;
}

describe('capture queue', () => {
  it('queues one request per session, keeps "end" sticky, and drains into the sources layer', async () => {
    const f = writeClaudeSession(join(home, '.claude', 'projects', 'p'), 'S1', root, [['user', '帮我修 bug，密码是 DB_PASSWORD=hunter2hunter2'], ['assistant', '修好了']]);
    enqueueCapture(vault.root, { client: 'claude-code', sessionId: 'S1', transcriptPath: f, cwd: root, event: 'end', at: 'x' });
    enqueueCapture(vault.root, { client: 'claude-code', sessionId: 'S1', transcriptPath: f, cwd: root, event: 'stop', at: 'y' });
    expect(pendingCaptures(vault.root)).toHaveLength(1);
    const r = await drainCaptureQueue(vault);
    expect(r.ingested).toHaveLength(1);
    expect(pendingCaptures(vault.root)).toHaveLength(0);
    const s = vault.sources.get('claude-code', 'S1')!;
    expect(s).toMatchObject({ ended: true, channel: 'hook', fidelity: 'verbatim', visibility: 'derive' });
    expect(s.turns[0]!.text).not.toContain('hunter2');
    expect(vault.readActivity()[0]).toMatchObject({ action: 'capture', via: 'hook' });
  });

  it('respects capture off and per-project exclusion', async () => {
    const repo = join(root, 'acme-api');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/api.git'], { cwd: repo });
    const f = writeClaudeSession(join(home, '.claude', 'projects', 'p'), 'S2', repo, [['user', 'x']]);
    vault.setCapture(false, 'acme-api');
    enqueueCapture(vault.root, { client: 'claude-code', sessionId: 'S2', transcriptPath: f, cwd: repo, event: 'stop', at: 'x' });
    const r = await drainCaptureQueue(vault);
    expect(r.skipped[0]!.reason).toMatch(/excluded/);
    expect(vault.sources.list()).toHaveLength(0);
    vault.setCapture(false);
    expect(vault.captureConfig()).toMatchObject({ enabled: false, excludeProjects: ['acme-api'] });
  });

  it('files a session from a deleted folder as personal unless the tool recorded a git remote', () => {
    expect(spaceForCwd('/nonexistent/acme-api')).toBe('personal');
    expect(spaceForCwd('/nonexistent/acme-api', 'git@github.com:Acme/API.git')).toBe('projects/acme-api');
    expect(spaceForCwd(undefined)).toBe('personal');
  });

  it('parks a request that keeps failing, and logs it', async () => {
    const dir = join(home, 'unreadable');
    mkdirSync(dir);
    const f = join(dir, 'S9.jsonl');
    writeFileSync(f, 'x');
    rmSync(f);
    mkdirSync(f); // a directory where the transcript should be: reading it throws
    for (let i = 0; i < 3; i += 1) {
      enqueueCapture(vault.root, { client: 'claude-code', sessionId: 'S9', transcriptPath: f, cwd: root, event: 'stop', at: 'x' });
      // the hook fires again each time; the failure count must survive that
      await drainCaptureQueue(vault); // eslint-disable-line no-await-in-loop
      if (i < 2) expect(pendingCaptures(vault.root)).toHaveLength(1);
    }
    expect(pendingCaptures(vault.root)).toHaveLength(0);
    expect(failedCaptures(vault.root)).toHaveLength(1);
    expect(vault.readActivity()[0]).toMatchObject({ action: 'capture-failed' });
  });

  it('finds a Codex session by id when the hook did not say where it is', async () => {
    const dir = join(home, '.codex', 'sessions', '2026', '11', '28');
    mkdirSync(dir, { recursive: true });
    const id = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000';
    writeFileSync(join(dir, `rollout-2026-11-28T10-00-00-${id}.jsonl`), [
      JSON.stringify({ timestamp: '2026-11-28T10:00:00Z', type: 'session_meta', payload: { id, cwd: '/repo' } }),
      JSON.stringify({ timestamp: '2026-11-28T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '加个测试' }] } }),
    ].join('\n'));
    enqueueCapture(vault.root, { client: 'codex', sessionId: id, event: 'stop', at: 'x' });
    await drainCaptureQueue(vault, { home });
    expect(vault.sources.get('codex', `rollout-2026-11-28T10-00-00-${id}`)!.turns[0]!.text).toBe('加个测试');
  });
});

describe('backfill', () => {
  it('previews, then stores parked sessions in range, idempotently', async () => {
    const dir = join(home, '.claude', 'projects', 'p');
    writeClaudeSession(dir, 'new1', '/w/acme', [['user', '最近的会话'], ['assistant', '好']]);
    const old = writeClaudeSession(dir, 'old1', '/w/acme', [['user', '很久以前'], ['assistant', '好']]);
    const longAgo = (Date.now() - 90 * 86_400_000) / 1000;
    utimesSync(old, longAgo, longAgo);
    writeClaudeSession(dir, 'empty', '/w/acme', [['user', '<task-notification>x</task-notification>']]);

    const plan = await planBackfill({ clients: ['claude-code'], home });
    expect(plan.totals.sessions).toBe(1);
    expect(plan.empty).toBe(1);
    expect(plan.totals.tokens.input).toBeGreaterThan(1000);
    expect(plan.totals.tokens.high).toBeGreaterThan(plan.totals.tokens.low);
    expect(plan.sessions[0]!.space).toBe('personal'); // /w/acme does not exist and is not a known repo

    runBackfill(vault, plan);
    const s = vault.sources.get('claude-code', 'new1')!;
    expect(s).toMatchObject({ extract: false, channel: 'backfill', ended: true });
    expect(runBackfill(vault, plan).results[0]).toMatchObject({ created: false, added: 0 });

    const wider = await planBackfill({ clients: ['claude-code'], home, since: 0 });
    expect(wider.totals.sessions).toBe(2);
    expect((await planBackfill({ clients: ['claude-code'], home, since: 0, project: 'nomatch' })).totals.sessions).toBe(0);
    expect(readdirSync(join(vault.root, 'sources'))).toHaveLength(1);
  });

  it('hasPendingWork tracks pending captures and byte-size fast-path caught-up sources, and end event cleans dsh staging', async () => {
    expect(hasPendingWork(vault)).toBe(false);
    const dshDir = join(vault.root, '.zhiwo', 'transcripts', 'dsh');
    mkdirSync(dshDir, { recursive: true });
    const stage = join(dshDir, 'sess-end.jsonl');
    writeFileSync(stage, `${JSON.stringify({ role: 'user', text: '默认用 pnpm', at: '2026-11-28T10:00:00Z' })}\n`);
    enqueueCapture(vault.root, { client: 'dsh', sessionId: 'sess-end', transcriptPath: stage, cwd: root, event: 'end', at: '2026-11-28T10:00:00Z' });
    expect(hasPendingWork(vault)).toBe(true);
    await drainCaptureQueue(vault);
    expect(readdirSync(dshDir)).toEqual([]); // staging cleaned after end ingest
    expect(hasPendingWork(vault)).toBe(true);
    await processSources(vault, { llm: async () => ({ memories: [{ content: '默认用 pnpm', facet: 'preference', basis: 'stated', source_excerpt: '默认用 pnpm' }] }) });
    expect(hasPendingWork(vault)).toBe(false);
    expect(pipelineStatus(vault)).toMatchObject({ sources: 1, caughtUp: 1, pending: 0 });
  });

  it('F8: blocks localOnly sources from cloud LLM/embedder, allows local LLM with ownQuotesOnly', async () => {
    const saved = { ...process.env };
    try {
      ingest('priv', [
        t('user', '我平时下班后去游泳'),
        t('assistant', '好的，收到'),
        t('pasted', '他人原话：我周末喜欢加班写代码'),
      ], { localOnly: true });

      delete process.env.ZHIWO_LLM_BASE_URL;
      process.env.ZHIWO_LLM_PROVIDER = 'openai';
      process.env.ZHIWO_LLM_API_KEY = 'sk-cloud-test';
      expect(isLlmLocal()).toBe(false);
      expect(hasPendingWork(vault)).toBe(false);
      expect(pipelineStatus(vault)).toMatchObject({ blockedLocalOnly: 1, pending: 0 });

      let llmCalls = 0;
      const blocked = await processSources(vault, {
        llm: async () => { llmCalls += 1; return { memories: [] }; },
      });
      expect(blocked.skippedLocalOnly).toBe(1);
      expect(llmCalls).toBe(0);

      // Pointing to loopback allows local-only extraction while still skipping non-local embedders
      // and dropping quotes copied from third-party / pasted text.
      process.env.ZHIWO_LLM_BASE_URL = 'http://127.0.0.1:11434/v1';
      expect(isLlmLocal()).toBe(true);
      expect(hasPendingWork(vault)).toBe(true);

      let cloudEmbedCalls = 0;
      const cloudEmbedder: Embedder = {
        id: 'cloud-embed',
        local: false,
        embed: async (texts) => { cloudEmbedCalls += 1; return texts.map(() => new Float32Array([1, 0])); },
      };
      const localLlm: LlmCall = async () => ({
        memories: [
          { content: '下班后习惯去游泳', facet: 'behavior', basis: 'stated', relation: 'new', source_excerpt: '我平时下班后去游泳' },
          { content: '团队周末喜欢写代码', facet: 'fact', basis: 'observed', relation: 'new', source_excerpt: '他人原话：我周末喜欢加班写代码' },
        ],
      });
      const r = await processSources(vault, { llm: localLlm, embedder: cloudEmbedder });
      expect(r).toMatchObject({ windows: 1, created: 2, skippedLocalOnly: 0 });
      expect(cloudEmbedCalls).toBe(0);

      const items = vault.list({ statuses: ['active', 'hypothesis'], limit: 100 }).map((h) => h.item);
      const own = items.find((i) => i.body.includes('游泳'))!;
      const pasted = items.find((i) => i.body.includes('团队'))!;
      expect(own.evidence[0]!.quote).toBe('我平时下班后去游泳');
      expect(pasted.evidence[0]!.quote).toBeUndefined();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
