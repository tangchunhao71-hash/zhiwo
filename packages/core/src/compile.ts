import {
  DATA_NOTICE, byConfidence, canServe, deliver, estimateTokens, policyCovers, renderItem, type Delivery,
} from './delivery.js';
import type { Hit, SearchFilter } from './index-db.js';
import { appliesIn, isDeliverable } from './lifecycle.js';
import { resolveProject, type ProjectInfo } from './project.js';
import { SELF_FACETS, SERVABLE, type ClientPolicy, type Item } from './types.js';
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
  /** Candidates rejected by the Delivery Kernel, with the reason. */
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

// Ineligible records must not consume a section's limited candidate slots.
// The Delivery Kernel still checks all selected records before serving them.
function eligibleHit(policy: ClientPolicy, context: string | undefined, now: Date) {
  return ({ item }: Hit): boolean => canServe(policy, item) && !item.heldFor
    && isDeliverable(item, now) && appliesIn(item.appliesTo, context);
}

function selfSections(vault: Vault, policy: ClientPolicy, now: Date, context?: string, perFacet = 8): Section[] {
  return SELF_FACETS.map((facet) => ({
    title: FACET_LABEL[facet]!,
    hits: vault.list(servedFilter(policy, { spaces: ['personal', 'work'], facets: [facet], limit: 200 }))
      .filter(eligibleHit(policy, context, now)).sort(byConfidence(now)).slice(0, perFacet),
  }));
}

function nowSections(
  vault: Vault,
  policy: ClientPolicy,
  project: ProjectInfo | null,
  now: Date,
  exclude: Set<string>,
  context?: string,
  recentDays = 14,
): { project: Section[]; recent: Section[] } {
  const projectSections: Section[] = project
    ? (['convention', 'decision', 'fact', 'note'] as const).map((facet) => ({
      title: FACET_LABEL[facet]!,
      hits: vault.list(servedFilter(policy, { spaces: [project.space], facets: [facet], limit: 15 }))
        .filter(eligibleHit(policy, context, now)),
    }))
    : [];
  const taken = new Set([...exclude, ...projectSections.flatMap((s) => s.hits.map((h) => h.item.id))]);
  const since = new Date(now.getTime() - recentDays * 86_400_000).toISOString();
  const recent = vault.list(servedFilter(policy, { limit: 60 }))
    .filter(eligibleHit(policy, context, now))
    .filter((h) => h.item.updated >= since && !taken.has(h.item.id))
    .filter((h) => !h.item.space.startsWith('projects/') || h.item.space === project?.space)
    .slice(0, 10);
  return { project: projectSections, recent: [{ title: '最近更新', hits: recent }] };
}

function resolve(opts: CompileOptions): { project: ProjectInfo | null; context: string | undefined; now: Date } {
  const project = opts.project !== undefined ? opts.project : (opts.cwd ? resolveProject(opts.cwd) : null);
  return { project, context: opts.context ?? (project ? 'coding' : undefined), now: opts.now ?? new Date() };
}

/** Who the user is: me.md + the self model by facet (personal + work spaces). */
export function compileMe(vault: Vault, policy: ClientPolicy, opts: CompileOptions = {}): Compiled {
  const { context, now } = resolve(opts);
  const me = policy.can?.read !== false && policyCovers(policy, 'personal', 'preference') ? vault.readDoc('me') : '';
  const sections = selfSections(vault, policy, now, context);
  const d = deliver(vault, policy, sections.flatMap((s) => s.hits), {
    tool: opts.tool ?? 'get_me', context, now, receipt: opts.receipt,
    budgetTokens: Math.max(500, (opts.budgetTokens ?? 3000) - estimateTokens(me)),
  });
  return { text: join([me, renderSections(sections, d, now)]), ids: d.items.map((i) => i.id), dropped: d.dropped };
}

/** What is going on now: now.md + the current project's space + recent changes. */
export function compileContext(
  vault: Vault,
  policy: ClientPolicy,
  opts: CompileOptions & { exclude?: string[] } = {},
): Compiled & { project: ProjectInfo | null } {
  const { project, context, now } = resolve(opts);
  const nowDoc = policy.can?.read !== false && policyCovers(policy, 'personal', 'note') ? vault.readDoc('now') : '';
  const s = nowSections(vault, policy, project, now, new Set(opts.exclude ?? []), context);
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
  const me = policy.can?.read !== false && policyCovers(policy, 'personal', 'preference') ? vault.readDoc('me') : '';
  const nowDoc = policy.can?.read !== false && policyCovers(policy, 'personal', 'note') ? vault.readDoc('now') : '';
  const self = selfSections(vault, policy, now, context);
  const rest = nowSections(vault, policy, project, now, new Set(self.flatMap((s) => s.hits.map((h) => h.item.id))), context);
  // Priority under budget: the current project first, then who the user is, then recent changes.
  const d = deliver(vault, policy, [...rest.project, ...self, ...rest.recent].flatMap((s) => s.hits), {
    tool: opts.tool ?? 'session-start', query: project?.space, context, now, receipt: opts.receipt,
    budgetTokens: Math.max(800, (opts.budgetTokens ?? 4000) - estimateTokens(me) - estimateTokens(nowDoc)),
  });
  const selfText = join([me, renderSections(self, d, now)]);
  const projectBody = renderSections(rest.project, d, now);
  const nowText = join([
    nowDoc,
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
