import { getFlowCopy } from '@/lib/bot/flows/flow-localization';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import type { VerifyCheckResult, VerifyResultKind } from './check';

export interface VerifyBotReplyInput {
  kind: VerifyResultKind | 'ask_code' | 'unknown_business' | 'wrong_chat' | 'switch_hint' | 'switch_hint_pin' | 'shared_no_brand' | 'invalid';
  businessName?: string;
  language?: string;
  timezone?: string;
  result?: VerifyCheckResult;
  shopName?: string;
  challengeId?: string;
  liveChat?: boolean;
  subscriptionTier?: string | null;
  isWhitelabel?: boolean | null;
  now?: Date;
}

export interface VerifyBotReply {
  text: string;
  buttons?: Array<{ id: string; title: string }>;
  footer?: string;
}

const genuineResults = new Set<VerifyBotReplyInput['kind']>(['first', 'repeat_first_checker', 'first_checker_after_flag', 'repeat_below']);
const reportedResults = new Set<VerifyBotReplyInput['kind']>(['repeat_warning', 'not_found']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function dateLabel(value: string | null | undefined, timezone: string, monthOnly = false): string {
  if (!value) return '';
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(dateOnly ? `${value}T00:00:00.000Z` : value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: dateOnly ? 'UTC' : timezone,
    ...(monthOnly ? {} : { day: 'numeric' }), month: 'short', year: 'numeric',
  }).format(date);
}

function todayInZone(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: string) => parts.find(item => item.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function expiryPassed(value: string | null | undefined, monthOnly: boolean, now: Date, timezone: string): boolean {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const today = todayInZone(now, timezone);
  return monthOnly ? value.slice(0, 7) < today.slice(0, 7) : value < today;
}

function nextHourLabel(value: string | undefined, timezone: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: 'numeric', hour12: true }).format(date).toLowerCase();
}

/** Deterministic customer response. Optional merchant rows are omitted when empty.
 * Source data is rendered literally, with no fallback lookup or translation of a
 * merchant's product, names or notes. Routing/authorization own the result IDs. */
export function renderVerifyBotReply(input: VerifyBotReplyInput): VerifyBotReply | null {
  const { kind, result, language } = input;
  if (result?.send === false || kind === 'pass_through' || kind === 'promo_hit' || kind === 'rollout_off') return null;
  let timezone = input.timezone || 'UTC';
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { timezone = 'UTC'; }
  const copy = (key: string) => getFlowCopy(language, `genuine.${key}`);
  const format = (key: string, values: Record<string, string>) => copy(key).split('\n')
    .filter(line => [...line.matchAll(/\{(\w+)\}/g)].every(match => Object.hasOwn(values, match[1]) && (values[match[1]] !== '' || match[1] === 'area')))
    .map(line => line.replace(/\{(\w+)\}/g, (_, name: string) => values[name]))
    .join('\n');
  const monthOnly = result?.best_before_precision === 'month';
  const madeOn = dateLabel(result?.made_on, timezone);
  const madeAt = result?.made_at || '';
  const madeLine = madeOn && madeAt ? format('made_both', { made_on: madeOn, made_at: madeAt })
    : madeOn ? format('made_on', { made_on: madeOn }) : madeAt ? format('made_at', { made_at: madeAt }) : '';
  const bestBefore = dateLabel(result?.best_before, timezone, monthOnly);
  const count = result?.distinct_checkers;
  const values = {
    business: input.businessName || '', product: result?.product_name || '', batch: result?.batch_label || '',
    made_line: madeLine, best_before: bestBefore, note: result?.note || '', date: dateLabel(result?.first_checked_at, timezone),
    count: count === undefined ? '' : String(kind === 'first_checker_after_flag' ? Math.max(0, count - 1) : count),
    area: '', shop: input.shopName || '', minutes: result?.retry_minutes === undefined ? '' : String(result.retry_minutes),
    next_hour: nextHourLabel(result?.next_hour, timezone), min_age: '18',
  };
  const key = kind === 'unavailable' ? 'not_available' : kind === 'age_question' ? 'age_ask' : kind === 'invalid' ? 'ask_code' : kind;
  if (kind === 'age_question' && (!input.challengeId || !uuid.test(input.challengeId))) return null;
  let text = format(key, values);
  if (!text) return null;
  if (genuineResults.has(kind) && expiryPassed(result?.best_before, monthOnly, input.now ?? new Date(), timezone)) {
    text += `\n${format('expired_line', { best_before: bestBefore })}`;
  }
  const event = result?.check_event_id;
  const button = (action: string, id: string) => ({ id, title: copy(`button_${action}`) });
  let buttons: VerifyBotReply['buttons'];
  if (kind === 'age_question') {
    buttons = [button('yes', `verify_age_yes:${input.challengeId}`), button('no', `verify_age_no:${input.challengeId}`)];
  } else if (event && uuid.test(event)) {
    if (genuineResults.has(kind)) {
      buttons = [button('another', `verify_another:${event}`), button('menu', `verify_menu:${event}`)];
    } else if (reportedResults.has(kind)) {
      buttons = [button('report', `verify_report:${event}`)];
      if (input.liveChat) buttons.push(button('talk', `verify_talk:${event}`));
      buttons.push(button('menu', `verify_menu:${event}`));
    }
  }
  return { text, buttons, footer: getPoweredByInteractiveFooter(input.subscriptionTier, input.isWhitelabel) };
}
