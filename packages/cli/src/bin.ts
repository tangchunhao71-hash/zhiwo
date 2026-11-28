#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  BASES, FACETS, LLM_CONFIG, Vault, SkillStore, importSkillDir, EntityStore, ENTITY_KINDS, entityPage, writeEntityPage, suggestEntities, checkHealth, repairHealth, analyzeVoice, writeVoiceCard, acceptVoiceSamples, VectorCache, pipelineStatus, extract, importDrafts, isLlmConfigured, parseImport, compileContext, compileMe, compileSession, confidence, defaultHome, deliver,
  embedConfigFromEnv, embedderFromEnv, recallAsOf, timeline, whenOf, ensureEmbedded, hybridRecall, isBasis, isFacet, isKind, rememberSemantic,
  renderItem, resolveProject, sanitizeQuery, scanMemoryText, servedFilter, standing, type Item,
} from '@zhiwo/core';
import { TARGETS, connect, type Target } from './connect.js';
import {
  backfillCommand, captureCommand, historyCommand, hookCapture, importChatsCommand, internalizeCommand, watchCommand, logCommand, processCommand, readsCommand,
  sourcesCommand,
  spawnWorker,
} from './ops.js';
import { exportCommand, remoteGuide, serveCommand, tokenCommand } from './remote.js';

// node:sqlite prints an ExperimentalWarning on some Node versions. It goes to
// stderr, but hooks and MCP hosts sometimes surface stderr as an error.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.error(w); });

const HELP = `zhiwo — 知我：让每个 AI 都知道你是谁

用法:
  zhiwo init                         创建资料库（默认 ~/zhiwo，可用 --home 或 ZHIWO_HOME 指定）
  zhiwo connect <tool...> [--dry-run]  接入 AI 工具：${TARGETS.join(' | ')} | all
  zhiwo context [--client c] [--cwd dir]  预览会话开始时 AI 会看到什么
  zhiwo remember <内容> --facet <f> [--space s] [--basis b] [--kind k] [--applies-to 场合] [--tag t] [--supersedes id]
  zhiwo recall <关键词> [--facet f] [--space s] [--context 场合] [--as-of 日期]
  zhiwo timeline <主题>              一个主题随时间的变化（包括被替代的旧说法）
  zhiwo reads [--client c] [--since 日期] [--id id]   AI 读了你的什么
  zhiwo show <id>                    查看一条记录的依据、可信度和状态
  zhiwo inbox                        待你处理的：假设、冲突、依据变化
  zhiwo confirm <id>                 确认一条记录是对的（也用来放行被扣住的记录）
  zhiwo trust [<客户端> trusted|untrusted]   查看或设置客户端的信任等级
  zhiwo scan [--hold]                检查已生效的记录里有没有像指令的内容；--hold 把它们扣住
  zhiwo retract <id>                 这条记录是错的
  zhiwo forget <id> [--hard]
  zhiwo extract <文件|-> [--space s] [--date YYYY-MM-DD] [--dry-run]   用 LLM 从对话或文字里抽取记录
  zhiwo import <文件|-> --from chatgpt|claude|text [--space s] [--dry-run]   导入其他 AI 工具里的记忆
  zhiwo status                       查看 LLM 和嵌入模型的配置
  zhiwo voice [--from 客户端,…] [--write] [--accept 1,3,…]
                                     从你自己写的话统计语言风格；--write 存成风格卡，--accept 把选中的原句作为样本给 AI
  zhiwo skill [list|proposed|show|add|approve|reject|rm|search] [名字|文件|目录]
                                     技能库：你做某类事的固定步骤（SKILL.md）。AI 写的只是提议，你批准后才生效
  zhiwo entity [list|add <名字> [--kind person|project|tool|place|org|topic] [--alias 别名]|show <名字> [--write]|rm|suggest]
                                     人物、项目、工具等实体：别名合并，一页看到所有相关记录
  zhiwo doctor [--fix]               健康检查：冲突、积压、断掉的关联、失败的抽取和采集、模型配置
  zhiwo reindex                      重建索引
  zhiwo embed                        查看语义检索的配置，并为还没有向量的记录补建
  zhiwo mcp [--client c]             启动 MCP 服务（stdio），供 AI 工具调用
  zhiwo serve [--port 8787] [--host 127.0.0.1] [--public-url https://…]
                                     启动 HTTP 服务（远程 MCP + OAuth + /v1/ingest），供网页端和个人 agent 接入
  zhiwo proxy --upstream https://api.openai.com/v1 [--client 名字] [--port 8788] [--inject]
                                     日志代理：把客户端的接口地址改成它，转发的同时记下对话原文（OpenAI / Anthropic 兼容）
  zhiwo token [list|create <客户端名>|revoke <编号|客户端名>]   管理 HTTP 服务的访问 token
  zhiwo connect --remote [--url 地址]  各个网页端 / 个人 agent 的接入步骤
  zhiwo export user-md|soul-md|instructions|agent-skill [--out 路径] [--sync] [--client c]
                                     导出给接不了 MCP 的客户端；--sync 登记后随记录自动更新（zhiwo export sync|list|unsync）
  zhiwo hook session-start --client c  会话开始钩子（由 AI 工具调用）
  zhiwo hook capture --client c      会话采集钩子（由 AI 工具调用）

会话和来源：
  zhiwo capture [on|off] [--project slug]   查看或开关会话自动采集
  zhiwo backfill [--from claude-code,codex] [--days 30] [--since 日期] [--project 关键词] [--dry-run] [--extract]
                                     把磁盘上的历史会话存进来源层（默认最近 30 天，只存不抽取）
  zhiwo import-chats <导出文件> [--since 日期] [--dry-run] [--extract] [--from muse|meta-ai | --format generic] [--client c] [--me 你的名字]
                                     导入 ChatGPT / Claude 官方导出、Google Takeout 的 Gemini 记录（默认只存不抽取）；
                                     Meta Muse 等没有格式说明的导出按结构识别，Memory.md 作为记忆导入
  zhiwo internalize [--dry-run] [--budget token数] [--min-score n] [--from chatgpt,gemini] [--consolidate-only] [--force]
                                     消化导入的对话：挑出值得读的、按时间抽取、跨对话归纳特征
  zhiwo watch [目录…] [--once] [--interval 秒] [--internalize --budget n]
                                     发现新的导出包就自动导入（默认 ~/Downloads）
  zhiwo process [--status] [--include-backfill] [--limit n] [--max-tokens n] [--retry] [--rerun]
                                     从来源层抽取记录（需要 LLM）
  zhiwo sources [list|show|search|rm|extract|park|share|unshare] [来源|关键词]   查看和管理来源层

历史和审计：
  zhiwo history <id>                 一条记录的所有版本
  zhiwo undo <id> [--to 版本号]      回到上一版或指定的版本（也能恢复 --hard 删除的记录）
  zhiwo log [--security] [--id id] [--limit n]   活动日志

维度 facet: ${FACETS.join(', ')}
依据 basis: ${BASES.join(', ')}（observed / inferred 先作为假设，不会给 AI）
空间 space: personal | work | projects/<slug>
`;

/**
 * Every command is one short-lived process: sync the index once when it opens,
 * then let reads within the command reuse it instead of re-walking the vault.
 */
function openVault(home: string): Vault {
  const v = Vault.open(home);
  v.syncTtlMs = 2000;
  return v;
}

function fail(msg: string): never {
  console.error(`zhiwo: ${msg}`);
  process.exit(1);
}

function readStdin(): string {
  if (process.stdin.isTTY) return '';
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

async function main(argv: string[]): Promise<void> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      home: { type: 'string' },
      client: { type: 'string' },
      cwd: { type: 'string' },
      facet: { type: 'string' },
      space: { type: 'string' },
      tag: { type: 'string', multiple: true },
      title: { type: 'string' },
      supersedes: { type: 'string' },
      basis: { type: 'string' },
      kind: { type: 'string' },
      context: { type: 'string' },
      from: { type: 'string' },
      days: { type: 'string' },
      since: { type: 'string' },
      project: { type: 'string' },
      extract: { type: 'boolean' },
      status: { type: 'boolean' },
      retry: { type: 'boolean' },
      rerun: { type: 'boolean' },
      quiet: { type: 'boolean' },
      source: { type: 'string' },
      limit: { type: 'string' },
      'max-tokens': { type: 'string' },
      'as-of': { type: 'string' },
      all: { type: 'boolean' },
      'include-backfill': { type: 'boolean' },
      security: { type: 'boolean' },
      id: { type: 'string' },
      to: { type: 'string' },
      date: { type: 'string' },
      'applies-to': { type: 'string', multiple: true },
      hard: { type: 'boolean' },
      hold: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      port: { type: 'string' },
      budget: { type: 'string' },
      'min-score': { type: 'string' },
      'consolidate-only': { type: 'boolean' },
      once: { type: 'boolean' },
      interval: { type: 'string' },
      internalize: { type: 'boolean' },
      force: { type: 'boolean' },
      fix: { type: 'boolean' },
      write: { type: 'boolean' },
      accept: { type: 'string' },
      alias: { type: 'string', multiple: true },
      sync: { type: 'boolean' },
      upstream: { type: 'string' },
      format: { type: 'string' },
      me: { type: 'string' },
      inject: { type: 'boolean' },
      host: { type: 'string' },
      'public-url': { type: 'string' },
      out: { type: 'string' },
      url: { type: 'string' },
      remote: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, ...rest] = positionals;
  const home = o.home ? resolve(o.home) : defaultHome();
  const client = o.client ?? 'cli';

  if (!cmd || o.help || cmd === 'help') { process.stdout.write(HELP); return; }

  switch (cmd) {
    case 'init': {
      const { created } = Vault.init(home);
      console.log(`Zhiwo 资料库：${home}`);
      console.log(created.length ? `新建：${created.join(', ')}` : '已存在，未改动任何文件。');
      console.log('\n下一步：\n  1. 编辑 me.md，写几句关于你自己的话\n  2. zhiwo connect all   接入 Claude Code / Codex / Cursor\n  3. zhiwo context       预览 AI 会看到什么');
      return;
    }

    case 'connect': {
      if (o.remote) { console.log(remoteGuide((o.url ?? 'http://127.0.0.1:8787').replace(/\/+$/, ''))); return; }
      if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
      // `all` = the tools installed here; Gemini CLI only when it has a config directory.
      const wanted = rest.includes('all')
        ? TARGETS.filter((t) => (t !== 'gemini-cli' || existsSync(join(homedir(), '.gemini')))
          && (t !== 'dsh' || existsSync(process.env.DSH_HOME || join(homedir(), '.dsh'))))
        : rest;
      // The dsh plugin ships next to this CLI (workspace) or as an installed package.
      const dshPluginPath = (() => {
        try { return fileURLToPath(import.meta.resolve('@zhiwo/dsh-plugin')); } catch { return ''; }
      })();
      if (!wanted.length) fail(`指定要接入的工具：${TARGETS.join(' | ')} | all`);
      const bin = realpathSync(fileURLToPath(import.meta.url));
      const dryRun = Boolean(o['dry-run']);
      for (const t of wanted) {
        if (!(TARGETS as readonly string[]).includes(t)) fail(`不支持的工具：${t}`);
        console.log(`\n[${t}]${dryRun ? '（dry run，未写入）' : ''}`);
        if (t === 'dsh' && !dshPluginPath) fail('找不到 @zhiwo/dsh-plugin（npm i -g @zhiwo/dsh-plugin 后再试）');
        for (const c of connect(t as Target, { node: process.execPath, bin, home }, { dryRun, dshPluginPath })) {
          console.log(`  ${c.file}: ${c.action}`);
          if (c.preview) console.log(`    ${c.preview}`);
        }
      }
      if (!dryRun) console.log('\n被改动的文件都留了 .bak-zhiwo 备份。重启对应工具后生效。');
      return;
    }

    case 'context': {
      const vault = openVault(home);
      const policy = vault.policy(client);
      const cwd = resolve(o.cwd ?? process.cwd());
      const s = compileSession(vault, policy, { cwd, context: o.context, receipt: false });
      process.stdout.write(`${s.text}\n`);
      console.error(`\n(${s.ids.length} 条记录，${s.text.length} 字符，未列出 ${s.dropped.filter((d) => d.reason === 'budget').length} 条；客户端 ${client}；项目 ${resolveProject(cwd)?.space ?? '无'})`);
      return;
    }

    case 'me': {
      const vault = openVault(home);
      process.stdout.write(`${compileMe(vault, vault.policy(client), { context: o.context, receipt: false }).text}\n`);
      return;
    }

    case 'now': {
      const vault = openVault(home);
      process.stdout.write(`${compileContext(vault, vault.policy(client), { cwd: resolve(o.cwd ?? process.cwd()), context: o.context, receipt: false }).text}\n`);
      return;
    }

    case 'remember': {
      const body = rest.join(' ').trim();
      if (!body) fail('要记住什么？zhiwo remember "内容" --facet preference');
      if (!o.facet || !isFacet(o.facet)) fail(`--facet 必填，可选：${FACETS.join(', ')}`);
      if (o.basis && !isBasis(o.basis)) fail(`--basis 可选：${BASES.join(', ')}`);
      if (o.kind && !isKind(o.kind)) fail('--kind 可选：fact, episode, trait');
      const vault = openVault(home);
      const p = resolveProject(resolve(o.cwd ?? process.cwd()));
      const space = o.space ?? (p && ['decision', 'convention', 'fact'].includes(o.facet) ? p.space : 'personal');
      const r = await rememberSemantic(vault, {
        body, title: o.title, facet: o.facet, space, tags: o.tag, supersedes: o.supersedes, source: 'user',
        basis: o.basis as never, kind: o.kind as never, appliesTo: o['applies-to'],
        scan: false, // typed by the user themselves
      }, embedderFromEnv());
      if (r.degraded) console.error(`（语义检索不可用，已按关键词比对：${r.degraded}）`);
      console.log(`${r.item.status === 'hypothesis' ? '已作为假设记下' : '已记住'} ${r.item.id}（${space} · ${r.item.facet}）`);
      if (r.superseded) console.log(`已替代 ${r.superseded.id}`);
      if (r.flagged.length) console.log(`待复核：${r.flagged.join(', ')}`);
      if (r.similar.length) {
        console.log('相似的已有记录：');
        for (const h of r.similar) {
          console.log(`  ${renderItem(h.item, { max: 120 })}${h.verdict === 'none' ? '' : `  ← ${h.verdict === 'conflict' ? '冲突' : '像是被新记录更正'}`}`);
        }
      }
      return;
    }

    case 'recall': {
      const q = sanitizeQuery(rest.join(' ').trim());
      if (!q.query) fail('要找什么？zhiwo recall "关键词"');
      const vault = openVault(home);
      const policy = vault.policy(client);
      if (o['as-of']) {
        const at = new Date(String(o['as-of']).length <= 10 ? `${o['as-of']}T23:59:59Z` : String(o['as-of']));
        if (Number.isNaN(at.getTime())) fail('--as-of 需要日期，例如 2026-03-01');
        const d = await recallAsOf(vault, policy, q.query, at, { context: o.context, limit: 20, receipt: false, embedder: embedderFromEnv() });
        if (!d.items.length) { console.log(`在 ${o['as-of']} 那时没有找到相关记录。`); return; }
        const now = new Date();
        console.log(`在 ${o['as-of']} 那时成立的记录：`);
        for (const i of d.items) console.log(`${renderItem(i, { max: 200, now })}  [${i.space} · ${i.facet}]`);
        return;
      }
      const r = await hybridRecall(vault, q.query, servedFilter(policy, {
        facets: o.facet ? [o.facet] : undefined,
        spaces: o.space ? [o.space] : undefined,
        limit: 20,
      }), embedderFromEnv());
      if (r.degraded) console.error(`（语义检索不可用，只按关键词查找：${r.degraded}）`);
      const d = deliver(vault, policy, r.hits, { tool: 'recall', query: q.query, context: o.context, receipt: false });
      if (!d.items.length) { console.log('没有找到。'); return; }
      const now = new Date();
      for (const i of d.items) console.log(`${renderItem(i, { max: 200, now })}  [${i.space} · ${i.facet}]`);
      return;
    }

    case 'timeline': {
      const topic = rest.join(' ').trim();
      if (!topic) fail('zhiwo timeline <主题>');
      const vault = openVault(home);
      const d = await timeline(vault, vault.policy(client), topic, { context: o.context, receipt: false, embedder: embedderFromEnv() });
      if (!d.items.length) { console.log('没有找到相关记录。'); return; }
      const now = new Date();
      for (const i of d.items) console.log(`${whenOf(i).slice(0, 10)}  ${renderItem(i, { max: 160, now }).slice(2)}  [${i.space}]`);
      return;
    }

    case 'import-chats': {
      const src = rest[0];
      if (!src) fail('zhiwo import-chats <导出的 zip | 文件夹 | conversations.json> [--since 日期] [--dry-run] [--extract]');
      const vault = openVault(home);
      vault.via = 'import';
      await importChatsCommand(vault, resolve(src), o, (l = '') => console.log(l));
      return;
    }

    case 'watch': {
      if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
      const dirs = rest.length ? rest.map((d) => resolve(d)) : [join(homedir(), 'Downloads')];
      await watchCommand(home, dirs, o, (l = '') => console.log(l), () => openVault(home));
      return;
    }

    case 'voice': {
      const vault = openVault(home);
      const card = analyzeVoice(vault, { clients: typeof o.from === 'string' ? o.from.split(',') : undefined });
      if (card.messages < 20) { console.log(`只找到 ${card.messages} 条你自己写的消息，太少了。先导入或采集更多对话。`); return; }
      console.log(card.text);
      if (o.write) {
        const item = writeVoiceCard(vault, card);
        console.log(`\n已存成风格卡 ${item.id}（${item.status === 'active' ? '已生效' : '假设：对话跨度还不够，旧的风格卡（如果有）仍然有效；zhiwo confirm 后生效'}）。`);
      }
      if (typeof o.accept === 'string') {
        const picks = o.accept.split(',').map((x) => Number.parseInt(x, 10)).filter((x) => x >= 1 && x <= card.samples.length);
        const items = acceptVoiceSamples(vault, picks.map((i) => card.samples[i - 1]!));
        console.log(`\n已加入 ${items.length} 条原句样本，AI 会看到它们。`);
        return;
      }
      if (card.samples.length) {
        console.log('\n候选原句（你自己写的，只有你选中的才会给 AI）：');
        card.samples.forEach((x, i) => console.log(`  ${String(i + 1).padStart(2)}. ${x.text}`));
        console.log('\n选中：zhiwo voice --accept 1,4,7（顺序不变，前提是期间没有新的对话进来）');
      }
      return;
    }

    case 'skill': case 'skills': {
      const vault = openVault(home);
      const store = new SkillStore(vault);
      const [sub = 'list', arg] = rest;
      const warn = (f: { pattern: string; excerpt: string }[]) => (f.length ? `  ⚠ 像指令注入的写法：${f.map((x) => `${x.pattern}「${x.excerpt}」`).join('；')}` : '');
      if (sub === 'list' || sub === 'proposed') {
        const list = store.list(sub === 'list' ? 'active' : 'proposed');
        if (!list.length) { console.log(sub === 'list' ? '技能库是空的。zhiwo skill add <SKILL.md 或技能目录> 添加。' : '没有待批准的技能。'); return; }
        for (const k of list) console.log(`${k.slug.padEnd(24)} ${k.description}${k.proposedBy ? `  （${k.proposedBy} 提议）` : ''}${warn(k.findings)}`);
        if (sub === 'list' && store.list('proposed').length) console.log(`\n另有 ${store.list('proposed').length} 个待批准：zhiwo skill proposed`);
        return;
      }
      if (sub === 'search') {
        const q = rest.slice(1).join(' ');
        if (!q) fail('zhiwo skill search <关键词>');
        for (const k of store.search(q)) console.log(`${k.slug.padEnd(24)} ${k.description}`);
        return;
      }
      if (!arg) fail(`zhiwo skill ${sub} <${sub === 'add' ? '文件、目录或 -' : '名字'}>`);
      if (sub === 'show') {
        const k = store.get(arg) ?? store.get(arg, 'proposed');
        if (!k) fail(`没有技能 ${arg}`);
        console.log(`# ${k!.name}（${k!.status === 'active' ? '已生效' : `待批准${k!.proposedBy ? `，${k!.proposedBy} 提议` : ''}`}）\n${k!.description}\n\n${k!.body}${warn(k!.findings) ? `\n\n${warn(k!.findings)}` : ''}`);
        return;
      }
      if (sub === 'add') {
        if (arg !== '-' && existsSync(resolve(arg)) && statSync(resolve(arg)).isDirectory()) {
          const dir = resolve(arg);
          const added = existsSync(join(dir, 'SKILL.md')) ? [store.save(readFileSync(join(dir, 'SKILL.md'), 'utf8'), 'user')] : importSkillDir(vault, dir);
          console.log(added.length ? `已添加 ${added.length} 个技能：${added.map((k) => k.slug).join('、')}` : '这个目录里没有 SKILL.md。');
          for (const k of added) if (k.findings.length) console.log(`${k.slug}${warn(k.findings)}`);
          return;
        }
        const textIn = arg === '-' ? readStdin() : readFileSync(resolve(arg), 'utf8');
        const k = store.save(textIn, 'user');
        console.log(`已添加技能 ${k.slug}。${warn(k.findings)}`);
        return;
      }
      if (sub === 'approve') {
        const pending = store.get(arg, 'proposed');
        if (pending?.findings.length) console.log(`注意：${warn(pending.findings)}`);
        const k = store.approve(arg);
        console.log(`已批准技能 ${k.slug}，AI 现在能找到并加载它。`);
        return;
      }
      if (sub === 'reject') { store.remove(arg, 'proposed'); console.log(`已拒绝 ${arg}。`); return; }
      if (sub === 'rm') { store.remove(arg); console.log(`已删除技能 ${arg}（旧版本留在 skills/<名字>/.history/）。`); return; }
      fail('zhiwo skill [list|proposed|show|add|approve|reject|rm|search]');
      return;
    }

    case 'entity': case 'entities': {
      const vault = openVault(home);
      const store = new EntityStore(vault);
      const [sub = 'list', ...names] = rest;
      const name = names.join(' ').trim();
      if (sub === 'list') {
        const list = store.list();
        if (!list.length) { console.log('还没有实体。zhiwo entity suggest 看看记录里常提到谁，或 zhiwo entity add <名字>。'); return; }
        for (const e of list) console.log(`${e.name.padEnd(16)} ${e.kind.padEnd(8)} ${e.aliases.join('、')}`);
        return;
      }
      if (sub === 'suggest') {
        const s = await suggestEntities(vault);
        if (!s.length) { console.log('没有发现反复出现、还不是实体的名字。'); return; }
        console.log('记录里反复出现的名字（加入：zhiwo entity add <名字> --kind …）：');
        for (const x of s) console.log(`  ${x.name.padEnd(16)} ${x.kind.padEnd(8)} ${x.records} 条记录${x.aliases.length ? `  别名：${x.aliases.join('、')}` : ''}`);
        return;
      }
      if (!name) fail(`zhiwo entity ${sub} <名字>`);
      if (sub === 'add') {
        const kind = o.kind as string | undefined;
        if (kind && !(ENTITY_KINDS as readonly string[]).includes(kind)) fail(`--kind 只能是 ${ENTITY_KINDS.join(' / ')}`);
        const e = store.save({ name, kind: kind as never, aliases: (o.alias ?? []).flatMap((a) => a.split(/[,，、]/)) });
        console.log(`已保存实体 ${e.name}（${e.kind}）${e.aliases.length ? `，别名：${e.aliases.join('、')}` : ''}。笔记写在 entities/${e.slug}.md。`);
        return;
      }
      if (sub === 'rm') { store.remove(name); console.log(`已删除实体 ${name}（记录本身不受影响）。`); return; }
      if (sub === 'show') {
        const e = store.find(name);
        if (!e) fail(`没有实体 ${name}`);
        const p = entityPage(vault, vault.policy(client), e!, { receipt: false, budgetTokens: 1_000_000 });
        console.log(p.text);
        if (o.write) console.log(`\n已写入 ${writeEntityPage(vault, e!, p.text)}`);
        return;
      }
      fail('zhiwo entity [list|add|show|rm|suggest]');
      return;
    }

    case 'doctor': {
      const vault = openVault(home);
      const report = checkHealth(vault);
      const c = report.counts;
      console.log(`记录：生效 ${c.active}，假设 ${c.hypotheses}，扣住 ${c.held}，已被替代 ${c.superseded}，变淡 ${c.fading}，特征 ${c.traits}`);
      if (!report.findings.length) { console.log('没有发现问题。'); return; }
      const mark = { error: '✗', warn: '!', info: '·' } as const;
      for (const f of report.findings) {
        console.log(`${mark[f.severity]} ${f.message}${f.hint ? `\n    → ${f.hint}` : ''}`);
        if (f.ids?.length) console.log(`    ${f.ids.slice(0, 5).join(' ')}${f.ids.length > 5 ? ` …（共 ${f.ids.length} 条）` : ''}`);
      }
      if (o.fix) {
        const fixed = repairHealth(vault, report);
        console.log(fixed.length ? `\n已把 ${fixed.length} 条记录标为待复核（zhiwo inbox 里处理）。` : '\n没有能自动修复的问题。');
      } else if (report.findings.some((f) => f.fixable)) console.log('\n加 --fix 自动处理标了「--fix」的项（只标记待复核，不删改内容）。');
      if (report.findings.some((f) => f.severity === 'error')) process.exitCode = 1;
      return;
    }

    case 'internalize': {
      await internalizeCommand(openVault(home), o, (l = '') => console.log(l));
      return;
    }

    case 'reads': {
      readsCommand(openVault(home), o, (l = '') => console.log(l));
      return;
    }

    case 'show': {
      const id = rest[0];
      if (!id) fail('zhiwo show <id>');
      const found = openVault(home).get(id);
      if (!found) fail(`没有找到 ${id}`);
      const i = found.item;
      const now = new Date();
      console.log(`${i.title}\n${i.body === i.title ? '' : `${i.body}\n`}`);
      console.log(`文件      ${found.path}`);
      console.log(`层 / 维度 ${i.kind} / ${i.facet}（${i.space}）`);
      console.log(`依据类型  ${i.basis}${i.confirmedAt ? `，已于 ${i.confirmedAt.slice(0, 10)} 确认` : ''}`);
      console.log(`状态      ${standing(i, now)}，可信度 ${confidence(i, now)}，稳定性 ${i.stability}`);
      if (i.appliesTo.length) console.log(`适用场合  ${i.appliesTo.join(', ')}`);
      if (i.heldFor) console.log(`待放行    ${i.heldFor}`);
      console.log(`写入者    ${i.source}`);
      if (i.conflicts.length) console.log(`冲突      ${i.conflicts.join(', ')}`);
      if (i.needsReview) console.log('待复核    它依据的记录已变化');
      if (i.supersedes) console.log(`替代了    ${i.supersedes}`);
      if (i.supersededBy) console.log(`被替代    ${i.supersededBy}`);
      if (i.evidence.length) {
        console.log('依据：');
        for (const e of i.evidence) console.log(`  ${e.at?.slice(0, 10) ?? ''} ${e.ref}${e.pending ? ' [候选依据]' : ''}${e.quote ? ` — “${e.quote}”` : ''}`);
      }
      return;
    }

    case 'inbox': {
      const box = openVault(home).inbox();
      const now = new Date();
      const print = (title: string, items: Item[], hint: string) => {
        if (!items.length) return;
        console.log(`\n${title}（${items.length}）  ${hint}`);
        for (const i of items) console.log(`  ${renderItem(i, { max: 120, now })}  [${i.space} · ${i.facet}]`);
      };
      print('待放行', box.held, '由不受信任的客户端写入，或内容像指令。确认无误：zhiwo confirm <id>；否则：zhiwo forget <id>');
      print('假设', box.hypotheses, '对的话：zhiwo confirm <id>；不对：zhiwo retract <id>');
      print('冲突', box.conflicts, '用 zhiwo show <id> 看冲突对象，确认对的那条，撤回错的那条');
      print('待复核', box.review, '它依据的记录被替代或撤回了');
      if (!box.held.length && !box.hypotheses.length && !box.conflicts.length && !box.review.length) console.log('没有待处理的内容。');
      return;
    }

    case 'confirm': {
      const id = rest[0];
      if (!id) fail('zhiwo confirm <id>');
      const item = openVault(home).confirm(id);
      console.log(`已确认 ${item.id}：${item.title}`);
      return;
    }

    case 'retract': {
      const id = rest[0];
      if (!id) fail('zhiwo retract <id>');
      const r = openVault(home).retract(id);
      console.log(`已撤回 ${r.item.id}：${r.item.title}`);
      if (r.flagged.length) console.log(`待复核：${r.flagged.join(', ')}`);
      return;
    }

    case 'forget': {
      const id = rest[0];
      if (!id) fail('zhiwo forget <id>');
      const item = openVault(home).forget(id, { hard: Boolean(o.hard) });
      console.log(`${o.hard ? '已删除' : '已忘记'} ${item.id}：${item.title}`);
      return;
    }

    case 'trust': {
      const vault = openVault(home);
      const [name, level] = rest;
      if (name && level) {
        if (level !== 'trusted' && level !== 'untrusted') fail('信任等级只能是 trusted 或 untrusted');
        vault.setTrust(name, level);
        console.log(`${name} → ${level}`);
        if (level === 'trusted') console.log('它写入的记录会按依据直接生效，也可以删除和撤回记录。只对你自己电脑上、不读取不可信内容的工具这样设置。');
        return;
      }
      if (name) fail('zhiwo trust <客户端> trusted|untrusted');
      const names = new Set(['claude-code', 'codex', 'cursor', ...Object.keys(vault.config().clients)]);
      console.log('客户端的信任等级（没列出的客户端一律 untrusted）：\n');
      for (const n of names) {
        const p = vault.policy(n);
        const perms = Object.entries(p.can!).filter(([, v]) => v).map(([k]) => k).join(', ');
        console.log(`  ${n.padEnd(16)} ${p.trust!.padEnd(10)} ${perms}`);
      }
      console.log('\ntrusted：写入按依据直接生效，可以删除。untrusted：写入的记录先扣住，你确认后才给 AI；不能删除。');
      console.log('无论哪个等级，AI 写入的内容像指令（外发数据、读取凭据、执行命令、绕过规则）时都会被扣住。');
      return;
    }

    case 'scan': {
      const vault = openVault(home);
      const active = vault.list({ statuses: ['active'], limit: 100_000 }).map((h) => h.item);
      let hits = 0;
      for (const i of active) {
        if (i.confirmedAt) continue; // the user already looked at it
        const f = scanMemoryText([i.title, i.body, ...i.evidence.map((e) => e.quote ?? '')].join('\n'))[0];
        if (!f) continue;
        hits += 1;
        console.log(`${i.id}  [${i.space} · ${i.facet} · ${i.source}]  ${f.pattern}\n    ${f.excerpt}`);
        if (o.hold) vault.hold(i.id, `injection:${f.pattern}`);
      }
      console.log(hits ? `\n${hits} 条已生效的记录内容像指令。${o.hold ? '已全部扣住，用 zhiwo inbox 处理。' : '加 --hold 把它们扣住；或逐条 zhiwo show / forget。'}`
        : `检查了 ${active.length} 条已生效的记录，没有发现像指令的内容。`);
      return;
    }

    case 'status': {
      const vault = openVault(home);
      const live = vault.list({ statuses: ['active', 'hypothesis'], limit: 100_000 });
      console.log(`资料库    ${home}（${live.length} 条记录）`);
      console.log(`配置文件  ${home}/.zhiwo/.env（不进 git；环境变量优先）`);
      const src = vault.sources.size();
      const st = pipelineStatus(vault);
      console.log(`来源层    ${src.count} 份会话（${(src.bytes / 1e6).toFixed(1)} MB）；待抽取 ${st.pending} 个窗口，只存不抽取 ${st.parked} 份${st.failed ? `，失败 ${st.failed} 份` : ''}`);
      captureCommand(vault, [], {}, (l = '') => console.log(l.startsWith('  ') ? `  ${l.trim()}` : `采集      ${l.replace(/^会话采集：/, '')}`));
      console.log('');
      const provider = LLM_CONFIG.provider;
      console.log(`LLM（抽取、导入、归纳）  ${isLlmConfigured() ? `已配置：${provider}${LLM_CONFIG.model ? ` / ${LLM_CONFIG.model}` : '（默认模型）'}${LLM_CONFIG.baseUrl ? ` @ ${LLM_CONFIG.baseUrl}` : ''}` : '未配置'}`);
      if (!isLlmConfigured()) {
        console.log('  ZHIWO_LLM_PROVIDER=anthropic | openai | gemini     # openai 表示任何 OpenAI 兼容接口');
        console.log('  ZHIWO_LLM_API_KEY=…');
        console.log('  ZHIWO_LLM_MODEL=…                                  # 可选');
        console.log('  ZHIWO_LLM_BASE_URL=…                               # 可选：兼容接口或本地模型的地址');
        console.log('  没有 LLM 时：remember / recall / 注入照常可用；extract 不可用，import 按行拆分。');
      }
      const ecfg = embedConfigFromEnv();
      console.log(`\n嵌入模型（语义检索）     ${ecfg ? `已配置：${embedderFromEnv()!.id}` : '未配置'}`);
      if (!ecfg) {
        console.log('  ZHIWO_EMBED_API_KEY=…');
        console.log('  ZHIWO_EMBED_BASE_URL=…                             # 任何 OpenAI 兼容的 /embeddings 地址');
        console.log('  ZHIWO_EMBED_MODEL=…');
        console.log('  没有嵌入模型时：recall 只按关键词查找。');
      }
      return;
    }

    case 'extract': {
      const src = rest[0];
      if (!src) fail('zhiwo extract <文件|-> ，- 表示从标准输入读');
      const body = src === '-' ? readStdin() : readFileSync(resolve(src), 'utf8');
      const vault = openVault(home);
      if (!isLlmConfigured()) fail('抽取需要 LLM。运行 zhiwo status 查看怎么配置。');
      const p = resolveProject(resolve(o.cwd ?? process.cwd()));
      const space = o.space ?? p?.space ?? 'personal';
      const referenceDate = o.date ? new Date(o.date) : new Date();
      if (Number.isNaN(referenceDate.getTime())) fail('--date 需要 YYYY-MM-DD');
      const r = await extract(vault, body, {
        space, source: 'user', sourceRef: `file:${src === '-' ? 'stdin' : src}:${new Date().toISOString().slice(0, 10)}`,
        referenceDate, guide: vault.readGuide(space), embedder: embedderFromEnv(), dryRun: Boolean(o['dry-run']),
      });
      const label: Record<string, string> = {
        created: '新增', held: '待放行', reinforced: '加依据', superseded: '替代', conflict: '冲突', duplicate: '重复', preview: '预览',
      };
      for (const x of r.outcomes) {
        console.log(`[${label[x.action]}${x.item?.status === 'hypothesis' ? '·假设' : ''}] ${x.candidate.content}  〔${x.candidate.facet} · ${x.candidate.basis}〕${x.item ? ` ${x.item.id} [${x.item.space}]` : ''}${x.target && x.target.id !== x.item?.id ? ` → ${x.target.id}` : ''}`);
      }
      console.log(o['dry-run'] ? `\n预览 ${r.outcomes.length} 条，未写入（${space}）。`
        : `\n写入 ${r.created} 条（${r.hypotheses} 条假设${r.held ? `，${r.held} 条待放行` : ''}；项目类进 ${space}，关于你本人的进 personal），加依据 ${r.reinforced}，替代 ${r.superseded}，冲突 ${r.conflicts}，重复 ${r.duplicates}。${r.hypotheses || r.conflicts ? ' 用 zhiwo inbox 查看待处理的。' : ''}`);
      return;
    }

    case 'import': {
      const src = rest[0];
      const from = o.from ?? 'text';
      if (!src) fail('zhiwo import <文件|-> --from chatgpt|claude|text');
      if (!['chatgpt', 'claude', 'text'].includes(from)) fail('--from 可选：chatgpt, claude, text');
      const body = src === '-' ? readStdin() : readFileSync(resolve(src), 'utf8');
      const vault = openVault(home);
      const space = o.space ?? 'personal';
      const parsed = await parseImport(from as never, body);
      console.log(`${parsed.parsedBy === 'llm' ? '由 LLM 拆分' : '按行 / 段落拆分（未配置 LLM）'}：${parsed.drafts.length} 条`);
      if (o['dry-run']) {
        for (const d of parsed.drafts) console.log(`  - 〔${d.facet}〕${d.content.replace(/\s+/g, ' ').slice(0, 120)}`);
        console.log('预览，未写入。');
        return;
      }
      const r = await importDrafts(vault, parsed.drafts, { source: from as never, space, embedder: embedderFromEnv() });
      console.log(`已导入 ${r.created.length} 条到 ${space}，跳过重复 ${r.duplicates} 条。${r.held ? `其中 ${r.held} 条内容像指令，已扣住，用 zhiwo inbox 查看。` : ''}`);
      return;
    }

    case 'embed': {
      const vault = openVault(home);
      const cfg = embedConfigFromEnv();
      if (!cfg) {
        console.log('语义检索未开启。运行 zhiwo status 查看怎么配置嵌入模型。');
        return;
      }
      const embedder = embedderFromEnv()!;
      console.log(`嵌入模型：${embedder.id}`);
      const items = vault.list({ statuses: ['active', 'hypothesis'], limit: 100_000 }).map((h) => h.item);
      const cache = VectorCache.for(vault);
      console.log(cache.indexed ? '近邻查询：sqlite-vec（在 SQLite 里做）' : '近邻查询：逐条比对（没有装 sqlite-vec；记录到几万条会变慢）');
      let done = 0;
      try {
        for (;;) {
          const p = await ensureEmbedded(cache, embedder, items, 100);
          done += p.embedded;
          if (p.skipped && !done && !p.pending) console.log(`跳过 ${p.skipped} 条 vault 级记录（不发给云端）。`);
          if (!p.pending) { console.log(`已为 ${done} 条记录建立向量，共 ${items.length - p.skipped} 条可检索${p.skipped ? `，${p.skipped} 条 vault 级记录未发送` : ''}。`); break; }
          console.log(`  已处理 ${done}，剩余 ${p.pending}…`);
        }
        const pruned = cache.prune(embedder.id, new Set(items.map((i) => i.id)));
        if (pruned) console.log(`清掉 ${pruned} 条已不再生效的记录的向量。`);
      } finally { cache.close(); }
      return;
    }

    case 'reindex': {
      const vault = openVault(home);
      vault.index.db.exec('DELETE FROM items; DELETE FROM items_fts; DELETE FROM evidence;');
      const r = vault.index.sync();
      console.log(`索引了 ${r.added} 条记录。`);
      for (const s of r.skipped) console.log(`跳过：${s}`);
      return;
    }

    case 'mcp': {
      const { serveStdio } = await import('@zhiwo/server');
      const vault = openVault(home);
      await serveStdio({ vault, client: o.client ?? 'mcp', cwd: process.cwd() });
      return;
    }

    case 'serve': {
      if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
      const bin = realpathSync(fileURLToPath(import.meta.url));
      await serveCommand(home, o, (l = '') => console.log(l), () => spawnWorker(home, { node: process.execPath, bin }));
      return;
    }

    case 'proxy': {
      if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
      if (typeof o.upstream !== 'string' || !/^https?:\/\//.test(o.upstream)) fail('需要 --upstream <真实接口地址>，例如 https://api.openai.com/v1 或 https://api.anthropic.com/v1');
      const { startProxy } = await import('@zhiwo/server');
      const bin = realpathSync(fileURLToPath(import.meta.url));
      const name = (o.client ?? 'proxy').toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
      let pending: NodeJS.Timeout | null = null;
      const p = await startProxy({
        root: home, upstream: o.upstream as string, client: name, inject: o.inject === true,
        port: o.port ? Number.parseInt(String(o.port), 10) : 8788, host: typeof o.host === 'string' ? o.host : '127.0.0.1',
        onIngest: () => { if (isLlmConfigured() && !pending) pending = setTimeout(() => { pending = null; spawnWorker(home, { node: process.execPath, bin }); }, 5000); },
      });
      console.log(`日志代理：${p.url}  →  ${o.upstream}`);
      console.log(`把客户端的接口地址（base URL）改成 ${p.url}，API key 照旧填真实的（只转发，不保存）。`);
      console.log(`对话记在客户端 ${name} 名下${o.inject ? '，并在每次请求前加上你的上下文' : ''}；默认不受信任，抽出的记录要你在 zhiwo inbox 里确认（zhiwo trust ${name} trusted 可以改）。`);
      console.log('只给你自己用的客户端接这个代理：别人的话会被当成你说的。Ctrl+C 停止。');
      await new Promise<void>((resolve) => { const stop = () => { void p.close().then(resolve); }; process.once('SIGINT', stop); process.once('SIGTERM', stop); });
      return;
    }

    case 'token': {
      if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
      await tokenCommand(home, rest, (l = '') => console.log(l));
      return;
    }

    case 'export': {
      exportCommand(openVault(home), rest, o, (l = '') => console.log(l));
      return;
    }

    case 'sources': {
      const out = (l = '') => console.log(l);
      sourcesCommand(openVault(home), rest, o, out);
      return;
    }

    case 'history': {
      historyCommand(openVault(home), rest, (l = '') => console.log(l));
      return;
    }

    case 'undo': {
      const id = rest[0];
      if (!id) fail('zhiwo undo <id>');
      const to = o.to === undefined ? undefined : Number(o.to);
      if (to !== undefined && !(Number.isInteger(to) && to > 0)) fail('--to 需要版本号，见 zhiwo history <id>');
      const item = openVault(home).undo(id, new Date(), { toRev: to });
      console.log(`已回到${to ? `第 ${to} 版` : '上一版'}的内容：${renderItem(item, { max: 120 })}（现在是第 ${item.rev} 版；撤销本身也记在历史里）`);
      return;
    }

    case 'log': {
      logCommand(openVault(home), o, (l = '') => console.log(l));
      return;
    }

    case 'capture': {
      captureCommand(openVault(home), rest, o, (l = '') => console.log(l));
      return;
    }

    case 'process': {
      const vault = openVault(home);
      vault.via = 'process';
      await processCommand(vault, o, (l = '') => console.log(l));
      return;
    }

    case 'backfill': {
      const vault = openVault(home);
      vault.via = 'backfill';
      await backfillCommand(vault, o, (l = '') => console.log(l));
      return;
    }

    case 'hook': {
      if (rest[0] === 'capture') {
        // Never fail or slow the host tool: any error is swallowed.
        try {
          if (Vault.exists(home)) {
            hookCapture(home, client, readStdin(), { node: process.execPath, bin: realpathSync(fileURLToPath(import.meta.url)) });
          }
        } catch (err) {
          if (process.env.ZHIWO_DEBUG) console.error(err);
        }
        return;
      }
      if (rest[0] !== 'session-start') fail('未知的 hook：session-start 或 capture');
      // A hook must never break the host tool: on any error, print nothing and exit 0.
      try {
        if (process.env.ZHIWO_OFF) return;
        const payload = (() => { try { return JSON.parse(readStdin() || '{}'); } catch { return {}; } })();
        const cwd = payload.cwd ?? payload.workspace_roots?.[0] ?? process.cwd();
        const vault = openVault(home);
        const s = compileSession(vault, vault.policy(client), { cwd });
        // Work left over from earlier sessions (a Codex session's last part closes only after 30
        // idle minutes, with no hook firing then): give the worker a chance now. Cheap: it exits
        // at once if another worker runs or there is nothing to do.
        if (isLlmConfigured() && pipelineStatus(vault).pending > 0) {
          spawnWorker(home, { node: process.execPath, bin: realpathSync(fileURLToPath(import.meta.url)) });
        }
        const out = client === 'cursor'
          ? { additional_context: s.text }
          : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: s.text } };
        process.stdout.write(JSON.stringify(out));
      } catch (err) {
        if (process.env.ZHIWO_DEBUG) console.error(err);
      }
      return;
    }

    default:
      fail(`未知命令 ${cmd}。运行 zhiwo --help 查看用法。`);
  }
}

main(process.argv.slice(2)).catch((err: Error) => fail(err.message));
