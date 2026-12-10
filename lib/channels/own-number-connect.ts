/**
 * Own number (M565): the switch, which step a shop may take, and what a refusal says. Server only.
 *
 * The switch needs BOTH the env var and the database mode row. A missing, unknown, unreadable or ended
 * mode is off. It is read on connect-side routes only and never cached; the database checks it again.
 * A connected shop may always refresh its key, whatever the switch says (plan r5, section 3).
 * Independent of the broad channel-operations switch, which is not read here.
 */
import { NextResponse } from 'next/server';
import type { createServiceClient } from '@/lib/supabase/service';
import { REPAIR_WORDS } from '@/lib/own-number-setup-words';

type Db = ReturnType<typeof createServiceClient>;

/** The env half only. Confirming an email needs just this: the mode cannot open for a shop before its
 * owner has a confirmed email. */
export function ownNumberEnvOn(): boolean {
  return process.env.ENABLE_OWN_NUMBER_CONNECT === 'true';
}

export async function ownNumberOpenFor(db: Db, businessId: string): Promise<boolean> {
  if (!ownNumberEnvOn()) return false;
  try {
    const { data, error } = await db.from('own_number_connect_mode').select('mode, business_id, ends_at').maybeSingle();
    if (error || !data) return false;
    if (data.mode === 'everyone') return true;
    return data.mode === 'one_shop' && data.business_id === businessId && Date.parse(data.ends_at) > Date.now();
  } catch {
    return false;
  }
}

const UNAVAILABLE_TEXT = 'Connecting your own WhatsApp number is coming soon. Nothing has changed for your shop.';
const AGAIN = 'Something went wrong. Please try again.';
const WAIT = 'Too many tries. Please wait and try again.';
const SUPPORT = 'Your number can’t be connected here. Please contact Waaiio support.';

/** Every refusal a merchant can get: status and text. Nothing from Meta or the database is ever shown. */
const REFUSALS = {
  // Switch and shop
  mode_off: [503, UNAVAILABLE_TEXT],
  not_owner: [403, 'Only the shop owner can do this.'],
  shop_not_active: [409, 'Your shop isn’t active yet, so a number can’t be connected.'],
  shop_suspended: [409, 'Messaging is paused for your shop. Please contact Waaiio support.'],
  already_connected: [409, 'Your own number is already connected.'],
  support_required: [409, SUPPORT],
  step_up_required: [409, SUPPORT],
  step_up_unavailable: [409, SUPPORT],
  notice_email_required: [409, 'Add and confirm an email first, so we can tell you if your number changes.'],
  // Emailed code (connect again, change, leave)
  support_only: [409, 'Please contact Waaiio support to do this.'],
  // Leave (W9, approved 2026-12-08)
  no_shared_number: [409, 'We can’t move you right now. Your number keeps working. Contact support.'],
  session_ended: [401, AGAIN],
  code_not_sent: [503, 'We couldn’t send the code. Please try again.'],
  step_up_invalid: [400, 'That code is wrong or has expired. Check it or ask for a new one.'],
  // Number
  invalid_number: [422, 'This number can’t be used. Choose another one.'],
  number_in_use: [409, 'This number is already used on Waaiio. Choose another one.'],
  number_quarantined: [409, 'Another shop used this number in the last 30 days. Choose another one.'],
  // Attempt
  attempt_in_progress: [409, 'A connection is already in progress. Please wait 15 minutes, then try again.'],
  attempt_not_found: [409, AGAIN],
  attempt_not_ready: [409, AGAIN],
  attempt_expired: [409, 'This took too long. Please connect with Facebook again.'],
  attempt_invalid: [409, AGAIN],
  promote_refused: [409, AGAIN],
  // Refresh
  not_connected: [409, AGAIN],
  number_mismatch: [409, 'That isn’t the number your shop uses. Choose the same number again.'],
  number_readded: [409, 'Leave this number first, then connect it again.'],
  meta_account_not_shared: [409, REPAIR_WORDS.accountNotShared],
  key_missing: [409, AGAIN],
  key_changed: [409, AGAIN],
  // Meta
  session_used: [409, 'This Meta connection expired or was already used. Please reconnect with Meta.'],
  meta_number_gone: [403, 'This number is no longer shared by the selected account. Please reconnect.'],
  meta_unreadable: [422, 'Unable to verify the selected number with Meta. Please reconnect.'],
  meta_no_messaging: [422, 'Meta couldn’t link this number to Waaiio. Please try again.'],
  meta_pin: [422, 'Meta needs your number’s existing PIN. Reset it in WhatsApp Manager, then try again.'],
  meta_not_verified: [422, 'Finish verifying this number in Meta, then try again.'],
  meta_wait: [429, 'Meta is limiting tries for this number. Please try again later.'],
  meta_register_failed: [422, 'Meta couldn’t set up this number. Please try again.'],
  meta_subscribe_failed: [422, 'Meta couldn’t link this number to Waaiio. Please try again.'],
  // Other
  too_many_tries: [429, WAIT],
  failed: [503, AGAIN],
} as const satisfies Record<string, readonly [number, string]>;

export type OwnNumberCode = keyof typeof REFUSALS;
const isCode = (code: string): code is OwnNumberCode => Object.hasOwn(REFUSALS, code);
export const ownNumberText = (code: string): string => (isCode(code) ? REFUSALS[code][1] : AGAIN);

/** `keep`: the Meta sign-in was not used up, so the merchant can press the same button again. */
export function ownNumberReply(code: OwnNumberCode, keep = false) {
  const [status, text] = REFUSALS[code];
  if (code === 'mode_off') return NextResponse.json(OWN_NUMBER_CONNECT_UNAVAILABLE, { status });
  return NextResponse.json({ code, error: text, message: text, ...(keep ? { keep: true } : {}) }, { status });
}

/** The refusal behind a database error, or null when the answer is unknown. A row written by someone
 * else at the same moment arrives as a plain unique violation; its detail holds the number. */
export function ownNumberDbCode(error: { code?: string; message?: string } | null): OwnNumberCode | null {
  if (error?.code === '23505') return 'number_in_use';
  const code = /^own_number:([a-z_]+)/.exec(error?.message ?? '')?.[1];
  return code && isCode(code) ? code : null;
}

/** 'again': the shop left an own number before (M565 `step_up_required`) and connects one again with the emailed code
 * (M596 own_number_start_again / own_number_connect_again). The database checks theft and the email again. */
export type OwnNumberStep = { step: 'first' | 'refresh' | 'again' } | { step: 'refused'; code: OwnNumberCode; /** Why the shop itself is refused, also while the switch is off. */ shop?: OwnNumberCode };

/** Needs no Meta call, so it runs before the one-use Meta sign-in is consumed (C1). */
export async function ownNumberStep(db: Db, businessId: string, ownerId: string): Promise<OwnNumberStep> {
  const { data, error } = await db.rpc('own_number_precheck', { p_business_id: businessId, p_owner_id: ownerId });
  const known = !error && typeof data?.allowed === 'boolean';
  if (known && data.reason === 'already_connected') return { step: 'refresh' };
  // Unreadable is an error, not "coming soon"; with the env switch off nothing is offered anyway.
  if (!known) return { step: 'refused', code: ownNumberEnvOn() ? 'failed' : 'mode_off' };
  const shop: OwnNumberCode = isCode(String(data.reason)) ? data.reason : 'failed';
  if (!await ownNumberOpenFor(db, businessId)) return { step: 'refused', code: 'mode_off', shop };
  if (data.allowed) return { step: 'first' };
  return shop === 'step_up_required' ? { step: 'again' } : { step: 'refused', code: shop, shop };
}

/** One limit for every server (own_number_take). Throws when it cannot be read. Keys hold no phone or email. */
export async function ownNumberTake(db: Db, key: string, limit: number, window: string): Promise<boolean> {
  const { data, error } = await db.rpc('own_number_take', { p_key: `own_number:${key}`, p_limit: limit, p_window: window });
  if (error) throw new Error('own number limit could not be read');
  return data === true;
}

export interface OwnChannel {
  id: string; phone_number: string | null; phone_number_id: string | null; waba_id: string | null; meta_access_token: string | null;
}
/** The shop's one connected own number, or null when there is none or more than one. Throws when unreadable. */
export async function ownChannel(db: Db, businessId: string): Promise<OwnChannel | null> {
  const { data, error } = await db.from('whatsapp_channels')
    .select('id, phone_number, phone_number_id, waba_id, meta_access_token')
    .eq('business_id', businessId).eq('channel_type', 'dedicated').eq('connection_method', 'embedded_signup').eq('is_active', true)
    .limit(2);
  if (error) throw new Error('own number could not be read');
  return data.length === 1 ? data[0] : null;
}

export const OWN_NUMBER_CONNECT_UNAVAILABLE = {
  code: 'OWN_NUMBER_CONNECT_UNAVAILABLE',
  error: UNAVAILABLE_TEXT,
  message: UNAVAILABLE_TEXT,
} as const;

/** Body of the 410 from the removed set-up routes (typed number, old sign-up, number request). */
export const OWN_NUMBER_ROUTE_REMOVED = {
  code: 'OWN_NUMBER_ROUTE_REMOVED',
  error: 'This way of setting up a WhatsApp number is no longer available.',
  message: 'This way of setting up a WhatsApp number is no longer available.',
} as const;
