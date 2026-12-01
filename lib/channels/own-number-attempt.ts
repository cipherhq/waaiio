/** Own number: the Meta calls and the database steps of one connect attempt (M565). Server only.
 * Keys and PINs stay in this process and, encrypted, in the database. Only safe codes are stored. */
import { createHmac, randomInt } from 'crypto';
import type { createServiceClient } from '@/lib/supabase/service';
import type { MetaCloudService } from '@/lib/channels/meta-cloud';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { decryptToken } from '@/lib/encryption';
import { logger } from '@/lib/logger';
import { ownNumberTake, type OwnNumberCode } from '@/lib/channels/own-number-connect';
import { listSignupPhones } from '@/lib/whatsapp/embedded-signup-assets';

type Db = ReturnType<typeof createServiceClient>;
export const OPEN_ATTEMPT = ['pending', 'validating', 'ready'];
/** Meta ids go into Meta URLs and the database as digits only. */
export const isMetaId = (value: unknown): value is string => typeof value === 'string' && /^\d{1,64}$/.test(value);
export const digitsOf = (phone: string | null | undefined) => (phone ?? '').replace(/[^0-9]/g, '');

/** A PIN that can be used, or null. */
export function storedPin(encrypted: string | null | undefined): string | null {
  if (!encrypted) return null;
  try {
    const pin = decryptToken(encrypted);
    return /^\d{6}$/.test(pin) ? pin : null;
  } catch {
    return null;
  }
}

/** C7: an earlier attempt of this shop for this phone id may have left its PIN at Meta, so it is used again.
 * Also one whose server stopped in the middle; while it is still running the database refuses the start. */
export async function pinForConnect(db: Db, businessId: string, phoneId: string): Promise<{ pin: string; reused: boolean }> {
  const { data, error } = await db.from('whatsapp_channel_candidates').select('encrypted_registration_pin')
    .eq('business_id', businessId).eq('phone_number_id', phoneId).not('encrypted_registration_pin', 'is', null)
    .order('updated_at', { ascending: false }).limit(1);
  if (error) throw new Error('earlier attempts could not be read');
  const earlier = storedPin(data[0]?.encrypted_registration_pin);
  return earlier ? { pin: earlier, reused: true } : { pin: String(randomInt(100000, 1000000)), reused: false };
}

/** Meta said this PIN is wrong, so it must not be offered again. */
export async function forgetPins(db: Db, businessId: string, phoneId: string): Promise<void> {
  const { error } = await db.from('whatsapp_channel_candidates').update({ encrypted_registration_pin: null })
    .eq('business_id', businessId).eq('phone_number_id', phoneId).eq('status', 'failed');
  if (error) logger.warn('[OWN-NUMBER] earlier PIN could not be removed');
}

/** C10: three registrations per phone per day, counted on a keyed hash, never the number. */
export function mayRegister(db: Db, digits: string): Promise<boolean> {
  const hash = createHmac('sha256', process.env.TOKEN_ENCRYPTION_KEY || '').update(`own_number:${digits}`).digest('hex');
  return ownNumberTake(db, `register:${hash}`, 3, '1 day');
}

export type Registration = { ok: true } | { ok: false; code: OwnNumberCode; /** Meta answered no, so nothing was registered. */ refused: boolean };
const META_CODES: Record<number, OwnNumberCode> = {
  133005: 'meta_pin', 133006: 'meta_not_verified',
  133000: 'meta_wait', 133004: 'meta_wait', 133008: 'meta_wait', 133009: 'meta_wait', 133015: 'meta_wait', 133016: 'meta_wait',
};
export async function register(cloud: MetaCloudService, pin: string): Promise<Registration> {
  try {
    if ((await cloud.registerPhoneNumber(pin)).success === true) return { ok: true };
    return { ok: false, code: 'meta_register_failed', refused: false };
  } catch (err) {
    const meta = err instanceof MetaApiError ? err : null;
    const known = meta?.metaErrorCode ? META_CODES[meta.metaErrorCode] : undefined;
    logger.warn('[OWN-NUMBER] Meta registration failed', { httpStatus: meta?.httpStatus, errorCode: meta?.metaErrorCode });
    return { ok: false, code: known ?? 'meta_register_failed', refused: !!meta && meta.httpStatus >= 400 && meta.httpStatus < 500 };
  }
}

/** C4: our app gets this account's messages (read back, not only asked for) and the number is still shared. */
export async function subscribedAndListed(wabaId: string, phoneId: string, token: string): Promise<OwnNumberCode | null> {
  const appId = (process.env.NEXT_PUBLIC_META_APP_ID || process.env.META_APP_ID || '').trim();
  try {
    const url = `https://graph.facebook.com/${process.env.META_GRAPH_API_VERSION || 'v22.0'}/${wabaId}/subscribed_apps`;
    const call = async (method: 'POST' | 'GET') => {
      const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error('refused');
      return res.json();
    };
    if ((await call('POST')).success !== true) return 'meta_subscribe_failed';
    const apps: { whatsapp_business_api_data?: { id?: unknown } }[] = (await call('GET')).data;
    if (!appId || !apps.some(app => String(app.whatsapp_business_api_data?.id) === appId)) return 'meta_subscribe_failed';
  } catch {
    return 'meta_subscribe_failed';
  }
  try {
    return (await listSignupPhones(wabaId, token)).some(phone => phone.id === phoneId) ? null : 'meta_number_gone';
  } catch {
    return 'meta_unreadable';
  }
}

/** C5: one conditional step. False when the attempt is no longer in `from`. */
export async function moveAttempt(db: Db, id: string, from: string, to: string, provider_state?: Record<string, unknown>): Promise<boolean> {
  const { data, error } = await db.from('whatsapp_channel_candidates')
    .update({ status: to, updated_at: new Date().toISOString(), ...(provider_state ? { provider_state } : {}) })
    .eq('id', id).eq('status', from).select('id');
  if (error) throw new Error('attempt could not be updated');
  return data.length === 1;
}

/** C8: the key is erased; the PIN stays only if Meta may hold it. Waits for a connect that is running, so
 * false means the attempt is gone, for example because that connect succeeded. */
export async function failAttempt(db: Db, id: string, code: OwnNumberCode, registered: boolean): Promise<boolean> {
  const { data, error } = await db.from('whatsapp_channel_candidates').update({
    status: 'failed', failure_reason: code, meta_access_token: null, provider_state: { registered },
    updated_at: new Date().toISOString(), ...(registered ? {} : { encrypted_registration_pin: null }),
  }).eq('id', id).in('status', OPEN_ATTEMPT).select('id');
  // The daily clean-up erases the key of an attempt that could not be failed here.
  if (error) { logger.error('[OWN-NUMBER] attempt could not be marked failed'); return false; }
  return data.length === 1;
}
