/**
 * Rider dispatch, step 1 (M599): server helpers shared by the dashboard routes (slice B) and, later, the
 * WhatsApp handler (slice C) and the rider web (slice D). Server only: uses TOKEN_ENCRYPTION_KEY.
 *
 * The database never sees a plain invite code or a plain number in the consent log: it gets keyed hashes
 * made here (S22). Codes are 10 base32 characters (50 bits), single use (F50).
 */
import { createHmac, randomBytes } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { canonicalPublicOrigin } from '@/lib/url';
import { parseMerchantKey } from '@/app/m/resolve';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const RIDER_DISPATCH_SETTING_KEY = 'rider_dispatch_enabled';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function secret(): string {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key) throw new Error('TOKEN_ENCRYPTION_KEY is missing');
  return key;
}

function keyed(label: string, value: string): string {
  return createHmac('sha256', secret()).update(`rider_dispatch:${label}:${value}`).digest('hex');
}

/** A WhatsApp number with country code, as digits (S1 check). Null when it isn't one. */
export function normaliseRiderPhone(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  // A leading 0 is a local number without the country code (S-W4b asks for the code).
  if (!/^\+?[0-9 ()\-.]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, '');
  return /^[1-9][0-9]{6,14}$/.test(digits) ? digits : null;
}

/**
 * A number the shop types when adding a rider must be a valid number for its country (Owner 2026-12-10:
 * "+1" and 9 digits was saved). Validity, not just length: a Nigerian number typed with its leading 0
 * (+234 0803…) has a possible length but is not a real number. Rider sign-in and WhatsApp joins keep
 * normaliseRiderPhone alone: those numbers come from WhatsApp itself or must match a rider already added.
 */
export function riderPhoneValid(digits: string): boolean {
  return parsePhoneNumberFromString(`+${digits}`)?.isValid() === true;
}

/**
 * The number as it is saved: E.164 digits from libphonenumber, so "+44 07911 123456" is saved as 447911123456
 * (the trunk 0 dropped) and matches the number the rider writes from. Null when it is not a valid number.
 */
export function canonicalRiderPhone(digits: string): string | null {
  const n = parsePhoneNumberFromString(`+${digits}`);
  return n?.isValid() ? n.number.replace(/\D/g, '') : null;
}

/** A new single-use invite code: 10 base32 characters from 50 random bits. */
export function newInviteCode(): string {
  const bytes = randomBytes(10);
  let out = '';
  for (let i = 0; i < 10; i++) out += BASE32[bytes[i] & 31];
  return out;
}

export const hashInviteCode = (code: string) => keyed('invite', code.trim().toLowerCase());
export const hashRiderPhone = (digits: string) => keyed('phone', digits);
/** S23: the rider web sign-in code, browser token, network address and session token are stored only as keyed hashes. */
export const hashRiderWeb = (label: 'login_code' | 'browser' | 'ip' | 'session', value: string) => keyed(`web_${label}`, value);

/** S-W44: the free invite link. It opens the shop's WhatsApp number pre-filled with the join text (riderJoinText in ids.ts). */
/**
 * The shop's rider invite link. With a bot code it is the short waaiio.com/m/{BOTCODE}/r/{code} (Owner 2026-12-10);
 * a shop without one keeps /m/{businessId}/rider/{code}, which also stays valid for links already sent.
 */
export function riderInviteLink(businessId: string, code: string, botCode?: string | null): string {
  // Only a bot code the /m resolver accepts as a bot code; anything else keeps the long link that always resolves.
  if (botCode && parseMerchantKey(botCode)?.column === 'bot_code') return `${canonicalPublicOrigin()}/m/${encodeURIComponent(botCode)}/r/${code}`;
  return `${canonicalPublicOrigin()}/m/${businessId}/rider/${code}`;
}

/** The shop's bot code for its invite link, or null (then the long link is used). */
export async function shopBotCode(service: SupabaseClient, businessId: string): Promise<string | null> {
  const { data } = await service.from('businesses').select('bot_code').eq('id', businessId).maybeSingle();
  return ((data as { bot_code?: string | null } | null)?.bot_code) || null;
}

/** The platform switch (S11). Off, or unreadable, means off. */
export async function riderDispatchOn(service: SupabaseClient): Promise<boolean> {
  const { data, error } = await service.from('platform_settings').select('value')
    .eq('key', RIDER_DISPATCH_SETTING_KEY).maybeSingle();
  if (error) {
    // Fail closed, but visibly (a failed read stops every rider path, the outbox included).
    logger.withContext({ op: 'rider_dispatch.switch_read', ...safeLogErrorContext(error) }).warn('[RIDER-DISPATCH] Switch read failed; treated as off');
    return false;
  }
  if (!data) return false;
  const v = (data as { value: unknown }).value;
  return v === true || (typeof v === 'object' && v !== null && String((v as Record<string, unknown>).enabled) === 'true');
}

/** Q1/X3: Pro, Premium, the feature trial, or an admin override of `delivery` (M599 dispatch_plan_ok). */
export async function riderPlanOk(service: SupabaseClient, businessId: string): Promise<boolean> {
  const { data, error } = await service.rpc('svc_dispatch_plan_ok', { p_business_id: businessId });
  return !error && data === true;
}

/** Only the last 4 digits of a rider number ever reach a log (S21). */
export const maskPhone = (digits: string | null | undefined) => (digits ? `…${digits.slice(-4)}` : '');
