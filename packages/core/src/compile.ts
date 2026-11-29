import { MAX_PINS_PER_SCOPE, type ContextPackConfig } from './config.js';
import {
  DATA_NOTICE, byConfidence, deliver, estimateTokens, policyCovers, refusal, renderItem, type Delivery,
} from './delivery.js';
import type { Hit, SearchFilter } from './index-db.js';
import { resolveProject, type ProjectInfo } from './project.js';
import { isValidContext, SELF_FACETS, SERVABLE, WORK_KINDS, type ClientPolicy, type Item } from './types.js';
import type { Vault } from './vault.js';

/**
 * Context compilation: what an AI sees about the user is *assembled* from the
 * structured vault, not retrieved by similarity. Everything goes out through
 * the Delivery Kernel (delivery.ts).
 */

const FACET_LABEL: Record<string, string> = {
  voice: '语言风格', behavior: '行为习惯', knowledge: '知识', thinking: '思维与立场',
  preference: '偏好', people: '人物', fact: '事实', decision: '决定', convention: '约定', note: '笔记',
};

/**
 * SQL-level pre-filter for candidates: the client's policy and servable
 * visibility. A first line of defence only — `deliver` re-checks every record.
 */
export function servedFilter(policy: ClientPolicy, extra: SearchFilter = {}): SearchFilter {
  const narrow = (want: string[] | undefined, allowed: string[]): string[] => {
    if (allowed.includes('*')) return want ?? ['*'];
    if (!want || want.includes('*')) return allowed;
    return want.filter((w) => allowed.includes(w)
      || allowed.some((a) => a.endsWith('/*') && w.startsWith(a.slice(0, -1))));
  };
  return {
    ...extra,
    spaces: narrow(extra.spaces, policy.spaces),
    facets: narrow(extra.facets, policy.facets),
    visibilities: [...SERVABLE],
    statuses: extra.statuses ?? ['active'],
  };
}

interface Section { title: string; hits: Hit[] }

export interface Compiled {
  text: string;
  /** Records actually delivered. */
  ids: string[];
  /** Retrieved but not delivered, with the reason. */
  dropped: Delivery['dropped'];
}

const join = (parts: string[]) => parts.filter((p) => p.trim()).join('\n\n');

function renderSections(sections: Section[], d: Delivery, now: Date): string {
  return join(sections.map((s) => {
    const lines = s.hits.filter((h) => d.has(h.item.id)).map((h) => renderItem(h.item, { now }));
    return lines.length ? `### ${s.title}\n${lines.join('\n')}` : '';
  }));
}

export interface CompileOptions {
  cwd?: string;
  project?: ProjectInfo | null;
  /** Current situation; defaults to `coding` inside a git project. */
  context?: string;
  budgetTokens?: number;
  now?: Date;
  /** false = local preview, no receipt. */
  receipt?: boolean;
  tool?: string;
}

function selfSections(vault: Vault, policy: ClientPolicy, now: Date, perFacet = 8, exclude: Set<string> = new Set()): Section[] {
  const entries = [
    ...SELF_FACETS.map((facet) => ({ facet, max: perFacet })),
    ...WORK_KINDS.map((facet) => ({ facet, max: facet === 'note' ? Math.min(perFacet, 5) : perFacet })),
  ];
  return entries.map(({ facet, max }) => ({
    title: FACET_LABEL[facet]!,
    hits: vault.list(servedFilter(policy, { spaces: ['personal', 'work'], facets: [facet], limit: 200 }))
      .filter((h) => !exclude.has(h.item.id))
      .sort(byConfidence(now)).slice(0, max),
  }));
}

function pinIds(config: ContextPackConfig | undefined, context: string | undefined): string[] {
  const parts = context && isValidContext(context) ? context.split('/') : [];
  const scopes = parts.map((_, i) => parts.slice(0, i + 1).join('/')).reverse();
  const ids = new Set<string>();
  for (const scope of [...scopes, '*']) {
    const pins = config?.pins && Object.hasOwn(config.pins, scope) ? config.pins[scope] : undefined;
    if (!Array.isArray(pins)) continue;
    for (const id of pins) {
      if (typeof id === 'string' && id) ids.add(id);
      if (ids.size === MAX_PINS_PER_SCOPE) return [...ids];
    }
  }
  return [...ids];
}

/** Resolve active pinned items visible to `policy` in `context` and `spaces`. */
export function pinnedHits(
  vault: Vault,
  policy: ClientPolicy,
  opts: { context?: string; spaces?: string[]; now?: Date; exclude?: Set<string> } = {},
): Hit[] {
  if (policy.can?.read === false) return [];
  const spaces = opts.spaces ?? ['personal', 'work'];
  const now = opts.now ?? new Date();
  return pinIds(vault.config().contextPacks, opts.context).flatMap((id) => {
    const found = vault.get(id);
    if (!found || opts.exclude?.has(found.item.id) || !spaces.includes(found.item.space)) return [];
    return refusal(policy, found.item, { context: opts.context, now }) ? [] : [{ ...found, score: 0 }];
  });
}

function nowSections(
  vault: Vault,
  policy: ClientPolicy,
  project: ProjectInfo | null,
  now: Date,
  exclude: Set<string>,
  recentDays = 14,
): { project: Section[]; recent: Section[] } {
  const projectSections: Section[] = project
    ? (['convention', 'decision', 'fact', 'note'] as const).map((facet) => ({
      title: FACET_LABEL[facet]!,
      hits: vault.list(servedFilter(policy, { spaces: [project.space], facets: [facet], limit: 15 })),
    }))
    : [];
  const taken = new Set([...exclude, ...projectSections.flatMap((s) => s.hits.map((h) => h.item.id))]);
  const since = new Date(now.getTime() - recentDays * 86_400_000).toISOString();
  const recent = vault.list(servedFilter(policy, { limit: 60 }))
    .filter((h) => h.item.updated >= since && !taken.has(h.item.id))
    .filter((h) => !h.item.space.startsWith('projects/') || h.item.space === project?.space)
    .slice(0, 10);
  return { project: projectSections, recent: [{ title: '最近更新', hits: recent }] };
}

function resolve(opts: CompileOptions): { project: ProjectInfo | null; context: string | undefined; now: Date } {
  const project = opts.project !== undefined ? opts.project : (opts.cwd ? resolveProject(opts.cwd) : null);
  return { project, context: opts.context ?? (project ? 'coding' : undefined), now: opts.now ?? new Date() };
}

/** Shared policy gate for user-authored context documents. */
export function readContextDoc(vault: Vault, policy: ClientPolicy, doc: 'me' | 'now'): string {
  const facet = doc === 'me' ? 'preference' : 'note';
  return policy.can?.read !== false && policyCovers(policy, 'personal', facet) ? vault.readDoc(doc) : '';
}

export function readGlossary(vault: Vault, policy: ClientPolicy): string {
  if (policy.can?.read === false) return '';
  if (!policyCovers(policy, 'personal', 'preference') && !policyCovers(policy, 'personal', 'knowledge')) return '';
  const g = vault.readDoc('glossary').trim();
  return g ? `### 个人词汇表\n${g}` : '';
}

/** Who the user is: me.md (+ glossary.md) + the self model by facet (personal + work spaces). */
export function compileMe(vault: Vault, policy: ClientPolicy, opts: CompileOptions = {}): Compiled {
  const { context, now } = resolve(opts);
  const me = readContextDoc(vault, policy, 'me');
  const glossary = readGlossary(vault, policy);
  const sections = selfSections(vault, policy, now);
  const d = deliver(vault, policy, sections.flatMap((s) => s.hits), {
    tool: opts.tool ?? 'get_me', context, now, receipt: opts.receipt,
    budgetTokens: Math.max(500, (opts.budgetTokens ?? 3000) - estimateTokens(me) - estimateTokens(glossary)),
  });
  return { text: join([me, glossary, renderSections(sections, d, now)]), ids: d.items.map((i) => i.id), dropped: d.dropped };
}

/** What is going on now: now.md + the current project's space + recent changes. */
export function compileContext(
  vault: Vault,
  policy: ClientPolicy,
  opts: CompileOptions & { exclude?: string[] } = {},
): Compiled & { project: ProjectInfo | null } {
  const { project, context, now } = resolve(opts);
  const nowDoc = readContextDoc(vault, policy, 'now');
  const s = nowSections(vault, policy, project, now, new Set(opts.exclude ?? []));
  const d = deliver(vault, policy, [...s.project, ...s.recent].flatMap((x) => x.hits), {
    tool: opts.tool ?? 'get_context', query: project?.space, context, now, receipt: opts.receipt,
    budgetTokens: Math.max(500, (opts.budgetTokens ?? 3000) - estimateTokens(nowDoc)),
  });
  const projectBody = renderSections(s.project, d, now);
  const projectBlock = project
    ? `## 当前项目：${project.slug}\n${projectBody || `（这个项目还没有记录。可以用 remember 记下约定和决定，space 填 "${project.space}"。）`}`
    : '';
  return {
    text: join([nowDoc, projectBlock, renderSections(s.recent, d, now)]),
    ids: d.items.map((i) => i.id),
    dropped: d.dropped,
    project,
  };
}

/** Everything injected at session start: one delivery, one receipt, one budget. */
export function compileSession(vault: Vault, policy: ClientPolicy, opts: CompileOptions = {}): Compiled {
  const { project, context, now } = resolve(opts);
  const me = readContextDoc(vault, policy, 'me');
  const glossary = readGlossary(vault, policy);
  const nowDoc = readContextDoc(vault, policy, 'now');
  const spaces = ['personal', 'work', ...(project ? [project.space] : [])];
  const pinned = pinnedHits(vault, policy, { context, spaces, now });
  const pinSet = new Set(pinned.map((h) => h.item.id));
  const self = selfSections(vault, policy, now, 8, pinSet);
  const rest = nowSections(vault, policy, project, now, new Set([...pinSet, ...self.flatMap((s) => s.hits.map((h) => h.item.id))]));
  // Priority under budget: pinned first, then current project, then who the user is, then recent changes.
  const ordered = [
    ...pinned,
    ...rest.project.flatMap((s) => s.hits),
    ...self.flatMap((s) => s.hits),
    ...rest.recent.flatMap((s) => s.hits),
  ];
  const d = deliver(vault, policy, ordered, {
    tool: opts.tool ?? 'session-start', query: project?.space, context, now, receipt: opts.receipt,
    budgetTokens: Math.max(800, (opts.budgetTokens ?? 4000) - estimateTokens(me) - estimateTokens(glossary) - estimateTokens(nowDoc)),
  });
  const selfText = join([me, glossary, renderSections(self, d, now)]);
  const pinBlock = pinned.length ? renderSections([{ title: '置顶', hits: pinned }], d, now) : '';
  const projectBody = renderSections(rest.project, d, now);
  const nowText = join([
    nowDoc,
    pinBlock,
    project ? `## 当前项目：${project.slug}\n${projectBody || '（这个项目还没有记录。）'}` : '',
    renderSections(rest.recent, d, now),
  ]);
  const cut = d.dropped.filter((x) => x.reason === 'budget').length;
  const text = join([
    `<zhiwo>\n${DATA_NOTICE}`,
    selfText ? `## 关于用户\n${selfText}` : '',
    nowText ? `## 当下\n${nowText}` : '',
    cut ? `（还有 ${cut} 条记录因篇幅未列出，可用 recall 查找。）` : '',
    '需要更多时调用 Zhiwo MCP 工具：recall 查找，remember 记下用户明确表达的偏好、决定和事实。\n</zhiwo>',
  ]);
  return { text, ids: d.items.map((i) => i.id), dropped: d.dropped };
}

export type { Item };
