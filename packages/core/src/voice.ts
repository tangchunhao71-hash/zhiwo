import { servedFilter, type Compiled } from './compile.js';
import { DATA_NOTICE, byConfidence, deliver, policyCovers, renderItem } from './delivery.js';
import { evidenceRef } from './pipeline.js';
import { PROCESSABLE, type ClientPolicy, type Facet, type Item } from './types.js';
import type { Vault } from './vault.js';

/**
 * Voice card and sample sentences (roadmap C4): how the user writes, measured
 * on what they typed — never on what an assistant said, never on pasted text.
 *
 * The card is statistics, written as an observed trait whose evidence is the
 * conversations measured, so it stands only on enough spread like any other
 * guessed trait. Sample sentences are the user's verbatim words: they are
 * only PROPOSED, and become records (served to AIs) one by one when the user
 * accepts them.
 */

export interface VoiceSample { text: string; source: string; at?: string }

export interface VoiceCard {
  messages: number;
  conversations: number;
  /** Median characters per message. */
  medianLength: number;
  /** Share of messages that are mostly Chinese / mostly Latin script / mixed. */
  script: { chinese: number; latin: number; mixed: number };
  /** Full-width (，。) vs half-width (, .) punctuation in Chinese messages. */
  fullWidthPunctuation: number;
  questionRate: number;
  exclamationRate: number;
  emojiPer100: number;
  /** Sentence-final particles: 吧、呢、啊、哈… with their rate per 100 messages. */
  particles: { word: string; per100: number }[];
  /** Recurring phrases (seen in several different conversations). */
  phrases: string[];
  /** How the user tends to open a request. */
  openers: string[];
  politeness: number;
  /** The card as text, what an AI is given. */
  text: string;
  /** Conversations measured, with the latest time each was seen (the card's evidence). */
  refs: Map<string, string>;
  samples: VoiceSample[];
}

const CJK = /[㐀-鿿]/g;
const LATIN = /[A-Za-z]/g;
const EMOJI = /\p{Extended_Pictographic}/gu;
const CODEISH = /[{};=<>]|^\s*(import|const|let|def|function|class|SELECT)\b|https?:\/\/|\[已隐去/i;
const PARTICLES = ['吧', '呢', '啊', '哈', '呀', '嘛', '哦', '嗯', '啦'];
const POLITE = /请|谢谢|麻烦|辛苦|please|thanks|thank you/gi;
const STOP_PHRASES = new Set(['一下', '这个', '那个', '什么', '怎么', '可以', '是不是', '我们', '你们', '他们', '因为', '所以', '然后', '但是', '如果']);

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);

/** Measure the user's own messages across verbatim sources. */
export function analyzeVoice(vault: Vault, opts: { clients?: string[]; maxMessages?: number } = {}): VoiceCard {
  const msgs: { text: string; source: string; at?: string }[] = [];
  const refs = new Map<string, string>();
  const maxMsgs = opts.maxMessages ?? 20_000;
  for (const env of vault.sources.list()) {
    if (msgs.length >= maxMsgs) break;
    if (!PROCESSABLE.has(env.visibility) || env.fidelity !== 'verbatim') continue; // a model's summary is not the user's voice
    if (opts.clients?.length && !opts.clients.includes(env.client)) continue;
    const userBrought = env.channel === 'import' || env.channel === 'backfill' || env.channel === 'manual';
    if (!userBrought && !opts.clients?.includes(env.client) && vault.policy(env.client).trust !== 'trusted') continue;
    const s = vault.sources.get(env.client, env.id);
    if (!s || !PROCESSABLE.has(s.visibility)) continue;
    const ref = evidenceRef(s);
    for (const t of s.turns) {
      if (t.role !== 'user') continue;
      const text = t.text.trim();
      if (!text || text.length > 2000) continue;
      const lines = text.split('\n');
      if (lines.filter((l) => CODEISH.test(l)).length > lines.length / 2) continue; // mostly code
      msgs.push({ text, source: ref, at: t.at });
      const at = t.at ?? s.updatedAt;
      if (!refs.has(ref) || refs.get(ref)! < at) refs.set(ref, at);
      if (msgs.length >= maxMsgs) break;
    }
  }
  const n = msgs.length;
  let chinese = 0; let latin = 0; let mixed = 0; let fw = 0; let hw = 0; let q = 0; let ex = 0; let emoji = 0; let polite = 0;
  const particle = new Map<string, number>();
  const phraseConvs = new Map<string, Set<string>>();
  const phraseMsgs = new Map<string, number>();
  const openers = new Map<string, number>();
  for (const m of msgs) {
    const c = (m.text.match(CJK) ?? []).length;
    const l = (m.text.match(LATIN) ?? []).length;
    if (c && l > 6 && c > 6) mixed += 1; else if (c >= l) chinese += 1; else latin += 1;
    if (c) {
      fw += (m.text.match(/[，。！？：；]/g) ?? []).length;
      hw += (m.text.match(/[,.!?:;](?=\s|$|[㐀-鿿])/g) ?? []).length;
    }
    if (/[?？]\s*$/.test(m.text)) q += 1;
    if (/[!！]/.test(m.text)) ex += 1;
    emoji += (m.text.match(EMOJI) ?? []).length;
    if (POLITE.test(m.text)) polite += 1;
    POLITE.lastIndex = 0;
    for (const p of PARTICLES) if (new RegExp(`${p}[。！？!?~～]*\\s*$`).test(m.text)) particle.set(p, (particle.get(p) ?? 0) + 1);
    const head = (m.text.match(/^[㐀-鿿]{2}/) ?? m.text.match(/^[A-Za-z]+(?:\s+[A-Za-z]+)?/) ?? [''])[0]!;
    if (head) openers.set(head, (openers.get(head) ?? 0) + 1);
  }
  // Phrases: pieces of Chinese runs, 2–10 characters, counted per conversation and per message —
  // on an evenly spread sample, so a long history does not mean millions of n-grams in memory.
  const step = Math.max(1, Math.ceil(n / 3000));
  for (let k = 0; k < n; k += step) {
    const m = msgs[k]!;
    const runs = m.text.match(/[㐀-鿿]{2,}/g) ?? [];
    const seen = new Set<string>();
    for (const r of runs) {
      for (let len = 2; len <= Math.min(10, r.length); len += 1) {
        for (let i = 0; i + len <= r.length; i += 1) seen.add(r.slice(i, i + len));
      }
    }
    for (const p of seen) {
      const set = phraseConvs.get(p) ?? new Set<string>();
      set.add(m.source);
      phraseConvs.set(p, set);
      phraseMsgs.set(p, (phraseMsgs.get(p) ?? 0) + 1);
    }
  }
  const convs = refs.size;
  // A phrase is the user's if it recurs across conversations, not if one conversation repeats it.
  const minConvs = Math.max(3, Math.ceil(convs * 0.1));
  const candidates = [...phraseConvs].filter(([p, s]) => s.size >= minConvs && !STOP_PHRASES.has(p)).map(([p]) => p);
  // A piece of a longer phrase is not a phrase of its own unless it also turns up elsewhere:
  // keep it only if it appears in more messages than every longer candidate containing it.
  const maximal = candidates.filter((p) => !candidates.some((q) => q.length > p.length && q.includes(p)
    && phraseMsgs.get(q)! >= phraseMsgs.get(p)!));
  const kept = maximal
    .sort((a, b) => phraseConvs.get(b)!.size - phraseConvs.get(a)!.size || phraseMsgs.get(b)! - phraseMsgs.get(a)! || b.length - a.length)
    .slice(0, 8);
  const card: VoiceCard = {
    messages: n, conversations: convs,
    medianLength: median(msgs.map((m) => m.text.length)),
    script: { chinese: pct(chinese, n), latin: pct(latin, n), mixed: pct(mixed, n) },
    fullWidthPunctuation: pct(fw, fw + hw),
    questionRate: pct(q, n), exclamationRate: pct(ex, n),
    emojiPer100: n ? Math.round((emoji / n) * 100) : 0,
    particles: [...particle].map(([word, k]) => ({ word, per100: Math.round((k / n) * 100) })).filter((p) => p.per100 >= 2)
      .sort((a, b) => b.per100 - a.per100),
    phrases: kept,
    openers: [...openers].filter(([, k]) => k >= Math.max(3, n * 0.02)).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([o]) => o),
    politeness: pct(polite, n),
    text: '', refs, samples: [],
  };
  card.text = describe(card);
  card.samples = pickSamples(msgs);
  return card;
}

function describe(c: VoiceCard): string {
  const parts: string[] = [];
  parts.push(`消息通常${c.medianLength <= 20 ? '很短' : c.medianLength <= 60 ? '不长' : '较长'}（中位数 ${c.medianLength} 字）`);
  if (c.script.mixed >= 15) parts.push(`经常中英混写（${c.script.mixed}% 的消息）`);
  else if (c.script.latin > c.script.chinese) parts.push('主要用英文');
  else parts.push('主要用中文');
  if (c.script.chinese >= 30) parts.push(c.fullWidthPunctuation >= 60 ? '用全角标点' : c.fullWidthPunctuation <= 30 ? '中文里也常用半角标点或不加标点' : '全角半角标点混用');
  if (c.particles.length) parts.push(`句尾常带「${c.particles.slice(0, 3).map((p) => p.word).join('」「')}」`);
  if (c.emojiPer100 >= 10) parts.push('常用表情符号'); else if (c.emojiPer100 === 0) parts.push('不用表情符号');
  if (c.exclamationRate >= 20) parts.push('语气偏强（常用感叹号）');
  if (c.politeness <= 5) parts.push('很少客套，直接说要什么'); else if (c.politeness >= 30) parts.push('常带「请」「谢谢」之类的客气话');
  if (c.openers.length) parts.push(`开头常是「${c.openers.slice(0, 3).join('」「')}」`);
  if (c.phrases.length) parts.push(`常用说法：${c.phrases.slice(0, 6).map((p) => `「${p}」`).join('')}`);
  return `用户的语言风格（统计自 ${c.conversations} 段对话里用户自己写的 ${c.messages} 条消息）：${parts.join('；')}。`;
}

/**
 * Candidate sample sentences: the user's own short messages, no code, no
 * links, no redacted parts, at most two per conversation, spread over time.
 */
function pickSamples(msgs: { text: string; source: string; at?: string }[], count = 12): VoiceSample[] {
  const ok = msgs.filter((m) => m.text.length >= 8 && m.text.length <= 80 && !m.text.includes('\n')
    && !CODEISH.test(m.text) && !/\d{4,}/.test(m.text));
  const perConv = new Map<string, number>();
  const out: VoiceSample[] = [];
  // Every k-th one, so the samples span the whole history rather than its start.
  const step = Math.max(1, Math.floor(ok.length / (count * 3)));
  for (let i = 0; i < ok.length && out.length < count; i += step) {
    const m = ok[i]!;
    const k = perConv.get(m.source) ?? 0;
    if (k >= 2 || out.some((o) => o.text === m.text)) continue;
    perConv.set(m.source, k + 1);
    out.push({ text: m.text, source: m.source, at: m.at });
  }
  return out;
}

const CARD_TAG = 'voice-card';
const SAMPLE_TAG = 'voice-sample';

/** The current card record, if any. */
function voiceCards(vault: Vault): Item[] {
  return vault.list({ spaces: ['personal'], facets: ['voice'], statuses: ['active', 'hypothesis'], limit: 500 })
    .map((h) => h.item).filter((i) => i.tags.includes(CARD_TAG));
}

/**
 * Write the card as a record: an observed trait whose evidence is the
 * conversations measured. A previous card becomes its past version.
 */
export function writeVoiceCard(vault: Vault, card: VoiceCard, now = new Date()): Item {
  const same = voiceCards(vault).find((c) => c.body === card.text);
  if (same) return same;
  const latest = [...card.refs.values()].sort().at(-1);
  const r = vault.remember({
    body: card.text, title: '语言风格卡', facet: 'voice', kind: 'trait', basis: 'observed', space: 'personal',
    source: 'voice', tags: [CARD_TAG],
    evidence: [...card.refs].map(([ref, at]) => ({ ref, at })),
    observedAt: latest,
  }, now);
  // Only a card that stands replaces the others; a hypothesis waits in the inbox beside the card in force.
  // Earlier proposals are always retired: there is one pending card at most.
  for (const c of voiceCards(vault)) {
    if (c.id === r.item.id) continue;
    if (c.status === 'hypothesis' || r.item.status === 'active') vault.markReplaced(c.id, r.item.id, now);
  }
  return r.item;
}

/** The user chose these sentences: they are the user's words, shown to AIs as examples of the voice. */
export function acceptVoiceSamples(vault: Vault, samples: VoiceSample[], now = new Date()): Item[] {
  return samples.map((s) => vault.remember({
    body: `原句样本：「${s.text}」`, title: '原句样本', facet: 'voice', kind: 'episode', basis: 'stated', space: 'personal',
    source: 'user', tags: [SAMPLE_TAG], evidence: [{ ref: s.source, quote: s.text, at: s.at }],
  }, now).item);
}

/**
 * Compile the `write_like_me` prompt: voice card, accepted verbatim voice samples,
 * writing preferences and personal glossary through the Delivery Kernel.
 */
export function compileWriteLikeMe(
  vault: Vault,
  policy: ClientPolicy,
  opts: { context?: string; topic?: string; receipt?: boolean; now?: Date } = {},
): Compiled {
  const now = opts.now ?? new Date();
  const allowed = (facet: Facet) => (
    policy.can?.read === false ? []
      : vault.list(servedFilter(policy, { spaces: ['personal', 'work'], facets: [facet], limit: 200 }))
  );
  const voiceHits = allowed('voice');
  const card = voiceHits.filter((h) => h.item.tags.includes(CARD_TAG)).sort(byConfidence(now));
  const samples = voiceHits.filter((h) => h.item.tags.includes(SAMPLE_TAG)).sort(byConfidence(now));
  const otherVoice = voiceHits.filter((h) => !h.item.tags.includes(CARD_TAG) && !h.item.tags.includes(SAMPLE_TAG)).sort(byConfidence(now));
  const prefs = allowed('preference').sort(byConfidence(now)).slice(0, 10);
  const d = deliver(vault, policy, [...card, ...otherVoice, ...prefs, ...samples], {
    tool: 'write_like_me',
    query: opts.topic?.trim() || undefined,
    context: opts.context,
    budgetTokens: 2000,
    now,
    receipt: opts.receipt,
  });
  const styleItems = d.items.filter((i) => !i.tags.includes(SAMPLE_TAG));
  const sampleItems = d.items.filter((i) => i.tags.includes(SAMPLE_TAG));
  const canGlossary = policy.can?.read !== false
    && (policyCovers(policy, 'personal', 'voice') || policyCovers(policy, 'personal', 'preference') || policyCovers(policy, 'personal', 'knowledge'));
  const glossary = canGlossary ? vault.readDoc('glossary').trim() : '';
  const blocks: string[] = [DATA_NOTICE];
  if (styleItems.length) blocks.push(`### 语言风格与表达偏好\n${styleItems.map((i) => renderItem(i, { now })).join('\n')}`);
  if (sampleItems.length) blocks.push(`### 原句样本（参考用词、句长、标点与语气）\n${sampleItems.map((i) => renderItem(i, { now })).join('\n')}`);
  if (glossary) blocks.push(`### 个人词汇表\n${glossary}`);
  if (!styleItems.length && !sampleItems.length && !glossary) {
    blocks.push('（当前没有可交付的语言风格、原句样本或个人词汇表。可先运行 zhiwo voice --write --accept 或填写 glossary.md。）');
  }
  const instructions = [
    '请严格按上述语言风格、句长、标点习惯、语气和个人词汇起草或改写文字，不要用客套话或模板腔。',
    ...(opts.context ? [`当前写作场合：${opts.context}`] : []),
    ...(opts.topic?.trim() ? [`待写主题 / 草稿：\n${opts.topic.trim()}`] : []),
  ];
  blocks.push(instructions.join('\n'));
  return { text: blocks.join('\n\n'), ids: d.items.map((i) => i.id), dropped: d.dropped };
}
