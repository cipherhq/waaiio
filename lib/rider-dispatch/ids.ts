/**
 * Rider dispatch slice C: button ids and rider words.
 *
 * A button id never grants anything by itself: every tap is checked in the database (F34) against the
 * message it answers (context.id), the number that tapped and the job's state. Typed text that looks like
 * an id is never a tap (F36): ids act only when the message is an interactive reply.
 */

export type JobAction = 'accept' | 'decline' | 'arrived' | 'show_pickup_code' | 'delivered';
const JOB_ACTIONS: Record<string, JobAction> = { acc: 'accept', dec: 'decline', arr: 'arrived', code: 'show_pickup_code', dlv: 'delivered' };
const JOB_SHORT: Record<JobAction, string> = { accept: 'acc', decline: 'dec', arrived: 'arr', show_pickup_code: 'code', delivered: 'dlv' };

export type InviteAction = 'accept' | 'decline' | 'block';
const INVITE_ACTIONS: Record<string, InviteAction> = { acc: 'accept', dec: 'decline', blk: 'block' };
const INVITE_SHORT: Record<InviteAction, string> = { accept: 'acc', decline: 'dec', block: 'blk' };

export type CustomerAction = 'track' | 'message_shop' | 'all_good' | 'checkin_yes' | 'checkin_no';
const CUSTOMER_ACTIONS: Record<string, CustomerAction> = { t: 'track', m: 'message_shop', ok: 'all_good', y: 'checkin_yes', n: 'checkin_no' };
const CUSTOMER_SHORT: Record<CustomerAction, string> = { track: 't', message_shop: 'm', all_good: 'ok', checkin_yes: 'y', checkin_no: 'n' };

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

export const jobButton = (offerToken: string, action: JobAction) => `rdr:${offerToken}:${JOB_SHORT[action]}`;
export const inviteButton = (inviteId: string, action: InviteAction) => `rdr_inv:${inviteId}:${INVITE_SHORT[action]}`;
export const customerButton = (token: string, action: CustomerAction) => `rdr_cu:${token}:${CUSTOMER_SHORT[action]}`;

/** Shift and link buttons (no job): Off duty, On duty / Stay on duty, Switch off a shop, a shop row, Leave, STOP picker. */
export const SHIFT_IDS = { off: 'rdr:off', on: 'rdr:on', switchOff: 'rdr:sw', leaveNo: 'rdr:lvn' } as const;
export const switchOffShop = (businessId: string) => `rdr:swb:${businessId}`;
export const leaveShop = (businessId: string) => `rdr:lv:${businessId}`;
export const leaveYes = (businessId: string) => `rdr:lvy:${businessId}`;
export const stopShop = (businessId: string | 'all') => `rdr:st:${businessId}`;
export const ownerPickShop = (businessId: string) => `rdr:own:${businessId}`;
export const OWNER_IDS = { addAnother: 'rdr:own_more', done: 'rdr:own_done' } as const;
/** Rider web sign-in (F53, S-W53/S-W54): Yes / No on the sign-in prompt, Sign out all devices. */
export const WEB_IDS = { loginYes: 'rdr:wl:y', loginNo: 'rdr:wl:n', signOutAll: 'rdr:wso' } as const;
/** S-MJ1 rows: "rdr:mx:{n}", n = 1..10 (M613). */
export const maxJobsRow = (n: number) => `rdr:mx:${n}`;

export type ParsedTap =
  | { kind: 'job'; offerToken: string; action: JobAction }
  | { kind: 'invite'; inviteId: string; action: InviteAction }
  | { kind: 'customer'; token: string; action: CustomerAction }
  | { kind: 'off' } | { kind: 'on' } | { kind: 'switch_off_list' } | { kind: 'switch_off'; businessId: string }
  | { kind: 'leave'; businessId: string } | { kind: 'leave_yes'; businessId: string } | { kind: 'leave_no' }
  | { kind: 'stop'; businessId: string | 'all' }
  | { kind: 'owner_pick'; businessId: string } | { kind: 'owner_more' } | { kind: 'owner_done' }
  | { kind: 'web_login'; yes: boolean } | { kind: 'web_sign_out_all' }
  | { kind: 'max_jobs'; n: number }
  | { kind: 'invalid' };

/**
 * A dispatch template's quick-reply payload (T36 whitelist in the webhook): the rider invite's three buttons
 * and the on-the-way template's Track button. The handler still checks each against the message it answers.
 */
export const isDispatchTemplatePayload = (payload: unknown): payload is string =>
  typeof payload === 'string'
  && (new RegExp(`^rdr_inv:${UUID}:(acc|dec|blk)$`, 'i').test(payload) || /^rdr_cu:[0-9a-f]{32}:t$/i.test(payload));

/** True for any dispatch id prefix (used to decide, before the bot runs, whether the rider handler owns a tap). */
export const isDispatchId = (text: string) => /^rdr(_inv|_cu)?:/.test(text);

export function parseTap(text: string): ParsedTap | null {
  if (!isDispatchId(text)) return null;
  let m = new RegExp(`^rdr:(${UUID}):(acc|dec|arr|code|dlv)$`, 'i').exec(text);
  if (m) return { kind: 'job', offerToken: m[1].toLowerCase(), action: JOB_ACTIONS[m[2].toLowerCase()] };
  m = new RegExp(`^rdr_inv:(${UUID}):(acc|dec|blk)$`, 'i').exec(text);
  if (m) return { kind: 'invite', inviteId: m[1].toLowerCase(), action: INVITE_ACTIONS[m[2].toLowerCase()] };
  m = /^rdr_cu:([0-9a-f]{32}):(t|m|ok|y|n)$/i.exec(text);
  if (m) return { kind: 'customer', token: m[1].toLowerCase(), action: CUSTOMER_ACTIONS[m[2].toLowerCase()] };
  if (text === SHIFT_IDS.off) return { kind: 'off' };
  if (text === SHIFT_IDS.on) return { kind: 'on' };
  if (text === SHIFT_IDS.switchOff) return { kind: 'switch_off_list' };
  if (text === SHIFT_IDS.leaveNo) return { kind: 'leave_no' };
  if (text === OWNER_IDS.addAnother) return { kind: 'owner_more' };
  if (text === OWNER_IDS.done) return { kind: 'owner_done' };
  if (text === WEB_IDS.loginYes) return { kind: 'web_login', yes: true };
  if (text === WEB_IDS.loginNo) return { kind: 'web_login', yes: false };
  if (text === WEB_IDS.signOutAll) return { kind: 'web_sign_out_all' };
  m = new RegExp(`^rdr:(swb|lv|lvy|own):(${UUID})$`, 'i').exec(text);
  if (m) {
    const businessId = m[2].toLowerCase();
    const kind = m[1].toLowerCase();
    if (kind === 'swb') return { kind: 'switch_off', businessId };
    if (kind === 'lv') return { kind: 'leave', businessId };
    if (kind === 'lvy') return { kind: 'leave_yes', businessId };
    return { kind: 'owner_pick', businessId };
  }
  m = /^rdr:mx:(10|[1-9])$/.exec(text);
  if (m) return { kind: 'max_jobs', n: Number(m[1]) };
  m = new RegExp(`^rdr:st:(${UUID}|all)$`, 'i').exec(text);
  if (m) return { kind: 'stop', businessId: m[1].toLowerCase() as string };
  return { kind: 'invalid' };
}

/** Rider words (F9, F14, F58). English only until the Owner approves words in other languages (Q11). */
export const ON_DUTY = /^\s*(on\s*duty|start\s+shift)\s*[.!]?\s*$/i;
export const OFF_DUTY = /^\s*(off\s*duty|end\s+shift)\s*[.!]?\s*$/i;
/** Rider multi-job words (F2, F19; M613). */
export const MAX_JOBS = /^\s*max(?:imum)?\s*jobs\s*[.!?]?\s*$/i;
export const MY_JOBS = /^\s*my\s*jobs\s*[.!?]?\s*$/i;
export const LEAVE = /^\s*leave(?:\s+(.{1,80}))?\s*$/i;
/**
 * The free invite link's join message (S-W44), group 1 = the code. Accepts the Owner's prefilled text (2026-12-10)
 * "Deliver for {shop} — press send to accept the invitation. Code: {code}" and the older "RIDER JOIN <code>".
 * The shop name is display only: it is never read, and the code alone decides which invite this answers.
 * The pool sign-up's bare "RIDER JOIN" never matches.
 */
export const RIDER_JOIN_CODE =
  /^\s*(?:rider\s+join\s+|deliver\s+for\s+.{1,100}?\s+[\u2014\u2013-]\s+press\s+send\s+to\s+accept\s+the\s+invitation\.?\s+code:\s*)([a-z2-7]{10})\s*$/iu; // u: count characters (code points), as riderJoinText does
/** The prefilled join message the invite link opens WhatsApp with (Owner 2026-12-10, option "Deliver for {shop}"). */
export function riderJoinText(shopName: string | null | undefined, code: string): string {
  // Cut whole code points, never half an emoji (a lone surrogate makes encodeURIComponent throw).
  const shop = Array.from((shopName ?? '').replace(/\s+/g, ' ').trim()).slice(0, 80).join('').trim() || 'the shop';
  return `Deliver for ${shop} \u2014 press send to accept the invitation. Code: ${code}`;
}
/** The URL-encoded prefill for wa.me. Fails safe: any name that still cannot be encoded falls back to "RIDER JOIN {code}". */
export function riderJoinPrefill(shopName: string | null | undefined, code: string): string {
  try {
    return encodeURIComponent(riderJoinText(shopName, code));
  } catch {
    return encodeURIComponent(`RIDER JOIN ${code}`);
  }
}
export const ADD_RIDER = /^\s*add\s+rider\s*$/i;
/** F53: "RIDER LOGIN <code>" from the rider web page's button (six digits). Accepted only on Waaiio's shared numbers. */
export const RIDER_LOGIN_CODE = /^\s*rider\s+login\s+(\d{6})\s*$/i;
/** F44: exactly four digits, nothing else. */
export const DELIVERY_CODE = /^\d{4}$/;
/** F38 / F48 escape words. STOP is handled by the existing STOP flow first. */
export const ESCAPE = /^\s*(cancel|exit|quit|stop|restart|start\s+over|menu)\s*$/i;
