/**
 * Reply matchers for the conversation tester (#1665 r7 S6, F7).
 *
 * 1. Message type.
 * 2. Button and list-row IDs exactly: they are the stable postback contract. Titles are never
 *    compared unless a script asserts one, so a wording change never fails a chat.
 * 3. Text loosely: a resolved copy string (`getFlowCopy(lang, key)` at the deployed SHA, resolved
 *    by the chat scripts) with `{placeholders}` as wildcards, or a list of key phrases. Both sides
 *    are lower-cased, emoji and `*` `_` `~` markdown removed and spaces collapsed first.
 * 4. "Powered by Waaiio" present or absent in the footer or body, per the shop's tier (F7).
 *
 * Reuses the capture shape of `lib/bot/__tests__/bot-harness.ts` (`hasButtonWithId`); the exact
 * list-row-ID matcher is new because the harness's `hasListItem` matches by title.
 */
import type { CapturedReply, Expectation, TextMatch } from './types';

// Not \p{Emoji_Component}: it includes the digits 0-9, '#' and '*', which must survive.
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\u200d\ufe0f\u20e3]/gu;

/** Lower-case, drop emoji and WhatsApp markdown, collapse whitespace. */
export function normaliseText(s: string): string {
  return s
    .replace(EMOJI, ' ')
    .replace(/[*_~`]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * True when `actual` matches the copy template. Each `{name}` placeholder matches any text
 * (including none); the rest must appear in order, after normalisation, anywhere in the reply.
 */
export function matchesTemplate(actual: string, template: string): boolean {
  const parts = template.split(/\{[a-zA-Z0-9_]+\}/).map(p => normaliseText(p)).filter(p => p.length > 0);
  if (parts.length === 0) return true;
  const re = new RegExp(parts.map(escapeRe).join('.*'), 's');
  return re.test(normaliseText(actual));
}

export function matchesText(actual: string | undefined, m: TextMatch): boolean {
  const text = actual ?? '';
  if ('template' in m) return matchesTemplate(text, m.template);
  const norm = normaliseText(text);
  return m.phrases.every(p => norm.includes(normaliseText(p)));
}

export const hasButtonId = (r: CapturedReply, id: string) => (r.buttons ?? []).some(b => b.id === id);
export const hasRowId = (r: CapturedReply, id: string) => (r.rows ?? []).some(row => row.id === id);
const hasAnyId = (r: CapturedReply, id: string) => hasButtonId(r, id) || hasRowId(r, id);

/** The newest offered button or row id that passes `test`, or null. */
export function offeredIdMatching(replies: CapturedReply[], test: (id: string) => boolean): string | null {
  for (const r of [...replies].reverse()) {
    const ids = [...(r.buttons ?? []), ...(r.rows ?? [])].map(x => x.id).reverse();
    const hit = ids.find(test);
    if (hit) return hit;
  }
  return null;
}

/** The newest offered button or row id that starts with `prefix`, or null. */
export const offeredIdWithPrefix = (replies: CapturedReply[], prefix: string) => offeredIdMatching(replies, id => id.startsWith(prefix));

/** The first phrase any reply contains, after the same normalisation as `phrases`, or null. */
export function forbiddenPhrase(replies: CapturedReply[], phrases: string[]): string | null {
  const texts = replies.map(r => normaliseText(`${r.text ?? ''} ${r.footer ?? ''}`));
  return phrases.find(p => texts.some(t => t.includes(normaliseText(p)))) ?? null;
}

const POWERED_BY = 'powered by waaiio';
export const showsPoweredBy = (r: CapturedReply) =>
  normaliseText(`${r.footer ?? ''} ${r.text ?? ''}`).includes(POWERED_BY);

/** Why one reply fails one expectation, or null when it matches. */
export function mismatch(reply: CapturedReply, e: Expectation): string | null {
  if (e.type && reply.type !== e.type) return `expected a ${e.type} message, got ${reply.type}`;
  for (const id of e.buttonIds ?? []) if (!hasButtonId(reply, id)) return `missing button id ${id}`;
  for (const id of e.rowIds ?? []) if (!hasRowId(reply, id)) return `missing list row id ${id}`;
  for (const p of e.idPrefixes ?? []) if (!offeredIdWithPrefix([reply], p)) return `missing an id starting ${p}`;
  for (const id of e.absentIds ?? []) if (hasAnyId(reply, id)) return `unexpected id ${id}`;
  if (e.text && !matchesText(reply.text, e.text)) return 'text does not match';
  if (e.header !== undefined && reply.header !== e.header) return `header is not "${e.header}"`;
  if (e.poweredBy === 'present' && !showsPoweredBy(reply)) return '"Powered by Waaiio" missing';
  if (e.poweredBy === 'absent' && showsPoweredBy(reply)) return '"Powered by Waaiio" shown where the plan hides it';
  return null;
}

export function describeExpectation(e: Expectation): string {
  const bits: string[] = [];
  if (e.label) bits.push(e.label);
  if (e.type) bits.push(e.type);
  if (e.buttonIds?.length) bits.push(`buttons [${e.buttonIds.join(', ')}]`);
  if (e.rowIds?.length) bits.push(`rows [${e.rowIds.join(', ')}]`);
  if (e.idPrefixes?.length) bits.push(`ids starting [${e.idPrefixes.join(', ')}]`);
  if (e.absentIds?.length) bits.push(`not [${e.absentIds.join(', ')}]`);
  if (e.header !== undefined) bits.push(`header "${e.header}"`);
  if (e.text) bits.push('template' in e.text ? `text "${e.text.template}"` : `phrases [${e.text.phrases.join(', ')}]`);
  if (e.poweredBy) bits.push(`Powered by Waaiio ${e.poweredBy}`);
  return bits.join('; ') || 'any reply';
}

export interface TurnMatch {
  ok: boolean;
  /** The first expectation that could not be matched, and the closest reason. */
  failedAt?: number;
  reason?: string;
}

/**
 * Matches the expectations in order against the replies (an in-order subsequence: each
 * expectation takes the next reply that fits). Extra replies are allowed unless `only`, which
 * requires exactly one reply per expectation.
 */
export function matchTurn(replies: CapturedReply[], expectations: Expectation[], only = false): TurnMatch {
  if (expectations.length > 0 && replies.length === 0) return { ok: false, failedAt: 0, reason: 'no reply' };
  let cursor = 0;
  for (let i = 0; i < expectations.length; i++) {
    let reason: string | null = null;
    let found = -1;
    for (let j = cursor; j < replies.length; j++) {
      const why = mismatch(replies[j], expectations[i]);
      if (why === null) { found = j; break; }
      reason ??= why;
    }
    if (found < 0) return { ok: false, failedAt: i, reason: reason ?? 'no further reply' };
    cursor = found + 1;
  }
  if (only && replies.length !== expectations.length) {
    return { ok: false, failedAt: expectations.length, reason: `expected exactly ${expectations.length} replies, got ${replies.length}` };
  }
  return { ok: true };
}
