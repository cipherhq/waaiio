/**
 * Own number: is it working? (own_number_health, M565; plan r5, section 7.) Server only.
 * A block changes nothing else: no move, no is_active or connection_status. It is cleared by a key refresh
 * (inside own_number_refresh) or by the daily check (own-number-health-check.ts).
 * Every write is conditional on the row as it was read, and on the key the finding was made with.
 */
import { createHash, createHmac } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logAdminAudit } from '@/lib/admin-audit';
import { GateBlockError } from '@/lib/channels/attempt-recording';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';

export const SENDS_FAILING = 'sends_failing';
/** More owners than this in 24 hours is not their doing (see own-number-waaiio-side.ts). */
const OWNERS_PER_DAY = 3;

/**
 * Held: status 'ok' (the link stays open) with one of these reasons. `since` is when the hold of this number
 * began and is never moved by a later run, so it survives restarts and gaps and nobody else can extend it.
 */
export const HELD = 'held';
export const HELD_SENDS = 'held_sends';
/** 24 hours. The daily job starts a little earlier or later each day; without the half hour a hold would last two days. */
export const HOLD_MS = 23.5 * 3_600_000;
export const isHeld = (row: HealthRow | undefined): row is HealthRow & { status: 'ok'; reason_code: string } => row?.status === 'ok' && (row.reason_code === HELD || row.reason_code === HELD_SENDS);
export const holdOver = (row: HealthRow): boolean => Date.parse(row.since) <= Date.now() - HOLD_MS;

/** Meta codes that mean Waaiio may no longer act for the account or number, whoever the customer is:
 * permission (10, 200-299, 131005), key ended (190), policy block or locked account (368, 131031),
 * number no longer registered (131045, 133010). */
const DEAD_CODES = new Set([10, 190, 368, 131005, 131031, 131045, 133010]);
export const isPermanentMetaCode = (code: number | undefined): code is number =>
  code !== undefined && (DEAD_CODES.has(code) || (code >= 200 && code <= 299));

export interface HealthRow { channel_id: string; status: 'ok' | 'blocked'; reason_code: string | null; since: string; updated_at: string }
const COLUMNS = 'channel_id, status, reason_code, since, updated_at';

/** For the public link. Not judged, unreadable or no table yet: not blocked. */
export async function isOwnNumberBlocked(db: SupabaseClient, channelId: string): Promise<boolean> {
  const { data, error } = await db.from('own_number_health').select('status').eq('channel_id', channelId).maybeSingle();
  return !error && data?.status === 'blocked';
}

export async function readHealth(db: SupabaseClient, channelIds: string[]): Promise<Map<string, HealthRow>> {
  const { data, error } = await db.from('own_number_health').select(COLUMNS).in('channel_id', channelIds);
  if (error) throw error;
  return new Map((data as HealthRow[]).map(row => [row.channel_id, row]));
}

/** Right before each send on an own number: the key stored now (a Reconnect may have replaced the one a warm
 * server holds). Unreadable, left, erased or given to another shop: refuse. */
export async function assertOwnNumberLive(db: SupabaseClient | null, channelId: string, shopId: string | undefined): Promise<{ stored: string; wabaId: string | undefined }> {
  const result = db && await db.from('whatsapp_channels').select('is_active, business_id, waba_id, meta_access_token').eq('id', channelId).maybeSingle();
  const row = result && !result.error ? result.data : null;
  if (!row?.is_active || !row.meta_access_token || !row.business_id || row.business_id !== shopId) {
    throw new GateBlockError('Own number is not usable now — zero Meta emission');
  }
  return { stored: row.meta_access_token, wabaId: row.waba_id ?? undefined };
}

/**
 * A left own number sending a receipt (r5 §6.1): the database must still say its window is open (M593), read
 * after the key, so an erase or the window ending between the two reads refuses the send.
 */
export async function assertOwnNumberPass(db: SupabaseClient | null, channelId: string, shopId: string | undefined): Promise<{ stored: string; wabaId: string | undefined }> {
  const result = db && shopId ? await db.from('whatsapp_channels').select('business_id, waba_id, meta_access_token').eq('id', channelId).maybeSingle() : null;
  const row = result && !result.error ? result.data : null;
  if (!db || !row?.meta_access_token || !row.business_id || row.business_id !== shopId) {
    throw new GateBlockError('Own number receipt window is not usable now — zero Meta emission');
  }
  const { data: open, error } = await db.rpc('svc_own_number_pass', { p_channel_id: channelId, p_business_id: shopId });
  if (error || open !== 'open') throw new GateBlockError('Own number receipt window is not usable now — zero Meta emission');
  return { stored: row.meta_access_token, wabaId: row.waba_id ?? undefined };
}

/** Is this still the active row with exactly this stored key? */
async function keyUnchanged(db: SupabaseClient, channelId: string, storedKey: string | null): Promise<boolean> {
  const { data, error } = await db.from('whatsapp_channels').select('is_active, meta_access_token').eq('id', channelId).maybeSingle();
  if (error) throw error;
  return data?.is_active === true && data.meta_access_token === storedKey;
}

export interface Found { channelId: string; businessId: string; storedKey: string | null; reason: string }

/** Holds the number: nothing the customer or owner sees. A hold that has begun keeps its beginning. */
export async function markHeld(db: SupabaseClient, found: Pick<Found, 'channelId' | 'businessId'>, reason: typeof HELD | typeof HELD_SENDS, known: HealthRow | undefined): Promise<void> {
  if (isHeld(known)) return;
  const now = new Date().toISOString();
  const held = { status: 'ok', reason_code: reason, since: now, updated_at: now };
  const { error } = known
    ? await db.from('own_number_health').update(held).eq('channel_id', found.channelId).eq('status', known.status).eq('updated_at', known.updated_at)
    : await db.from('own_number_health').insert({ channel_id: found.channelId, business_id: found.businessId, ...held });
  if (error && error.code !== '23505') throw error;
}

/** Marks the number blocked. True when it is this call that blocked it. `known` is the row as the caller read it. */
export async function markBlocked(db: SupabaseClient, found: Found, known: HealthRow | undefined): Promise<boolean> {
  const now = new Date().toISOString();
  const fresh = { status: 'blocked', reason_code: found.reason, since: now, updated_at: now };
  if (known?.status === 'blocked') {
    if (found.reason !== known.reason_code && found.reason !== SENDS_FAILING) {
      const { error } = await db.from('own_number_health').update({ reason_code: found.reason, updated_at: now })
        .eq('channel_id', found.channelId).eq('status', 'blocked').eq('updated_at', known.updated_at);
      if (error) throw error;
    }
    return false;
  }
  if (!await keyUnchanged(db, found.channelId, found.storedKey)) return false;
  const { data, error } = known
    ? await db.from('own_number_health').update(fresh)
      .eq('channel_id', found.channelId).eq('status', 'ok').eq('updated_at', known.updated_at).select(COLUMNS)
    : await db.from('own_number_health').insert({ channel_id: found.channelId, business_id: found.businessId, ...fresh }).select(COLUMNS);
  if (error?.code === '23505') return false;
  if (error) throw error;
  if (!data?.length) return false;
  // A refresh that committed while we wrote cannot have seen this mark, so it is taken back.
  if (!await keyUnchanged(db, found.channelId, found.storedKey)) {
    const back = await db.from('own_number_health').update({ status: 'ok', reason_code: null, since: now, updated_at: new Date().toISOString() })
      .eq('channel_id', found.channelId).eq('status', 'blocked').eq('updated_at', data[0].updated_at);
    if (back.error) throw back.error;
    return false;
  }
  reportFailure(Object.assign(new Error('own number blocked'), { code: found.reason }), { area: 'whatsapp_send', op: 'own_number_blocked', businessId: found.businessId });
  return true;
}

const SEND_HOLD = 'own_number_send_hold';
async function sendHoldOn(db: SupabaseClient): Promise<boolean> {
  const { data, error } = await db.from('admin_audit_logs').select('id').eq('action', SEND_HOLD)
    .gte('created_at', new Date(Date.now() - HOLD_MS).toISOString()).limit(1);
  if (error) throw error;
  return data.length > 0;
}

/** One owner too many: the last day's marks from failing sends become held, and Waaiio is told. */
async function holdSends(db: SupabaseClient, found: Found, known: HealthRow | undefined, begin: boolean): Promise<void> {
  // Written first: a mark that is still being made sees it afterwards and takes itself back.
  if (begin && (await logAdminAudit({ actorId: null, action: SEND_HOLD, entityType: 'own_number', details: {} })).error) throw new Error('hold not recorded');
  await markHeld(db, found, HELD_SENDS, known);
  const now = new Date();
  const { data, error } = await db.from('own_number_health').update({ status: 'ok', reason_code: HELD_SENDS, since: now.toISOString(), updated_at: now.toISOString() })
    .eq('status', 'blocked').eq('reason_code', SENDS_FAILING).gte('since', new Date(now.getTime() - 86_400_000).toISOString()).select('channel_id');
  if (error) throw error;
  const { alertWaaiio } = await import('@/lib/channels/own-number-waaiio-side');
  const ids = new Set<string>([found.channelId, ...data.map(row => row.channel_id as string)]);
  await alertWaaiio(db, 'live_sends', null, [...ids].map(channelId => ({ channelId, reason: SENDS_FAILING })));
}

/**
 * A send on an own number failed. Three different customers in 24 hours, on the same key, with a permanent
 * code: blocked. For at most OWNERS_PER_DAY owners (a shared Meta account is one owner) in 24 hours; one more and all
 * of them are held. Counted in own_number_take, so every server shares the count; its keys hold no phone.
 * Nothing is read unless the code is permanent. Never throws; without M565 it does nothing.
 */
export async function noteOwnNumberSendFailure(db: SupabaseClient, f: { channelId: string; storedKey: string; phone: string; error: unknown }): Promise<void> {
  if (!(f.error instanceof MetaApiError) || !isPermanentMetaCode(f.error.metaErrorCode)) return;
  try {
    const channel = await db.from('whatsapp_channels').select('business_id, waba_id, is_active, meta_access_token').eq('id', f.channelId).maybeSingle();
    if (channel.error) throw channel.error;
    // An old key on a warm server, or a number that was left: says nothing about the number now.
    if (!channel.data?.business_id || !channel.data.is_active || channel.data.meta_access_token !== f.storedKey) return;
    const known = (await readHealth(db, [f.channelId])).get(f.channelId);
    if (known?.status === 'blocked') {
      // Evidence that it still fails, so the daily check does not clear it yet.
      if (known.reason_code === SENDS_FAILING) {
        await db.from('own_number_health').update({ updated_at: new Date().toISOString() })
          .eq('channel_id', f.channelId).eq('status', 'blocked').eq('updated_at', known.updated_at);
      }
      return;
    }
    const found: Found = { channelId: f.channelId, businessId: channel.data.business_id, storedKey: f.storedKey, reason: SENDS_FAILING };
    if (isHeld(known)) {
      if (holdOver(known)) await markBlocked(db, found, known);
      else await db.from('own_number_health').update({ updated_at: new Date().toISOString() }).eq('channel_id', f.channelId).eq('status', 'ok').eq('updated_at', known.updated_at);
      return;
    }
    const take = async (key: string, limit: number): Promise<boolean> => {
      const { data, error } = await db.rpc('own_number_take', { p_key: key, p_limit: limit, p_window: '24 hours' });
      if (error) throw error;
      return data === true;
    };
    const total = `own_number:send_fail:${f.channelId}:${createHash('sha256').update(f.storedKey).digest('hex').slice(0, 16)}`;
    const customer = createHmac('sha256', f.storedKey).update(f.phone.replace(/\D/g, '')).digest('hex').slice(0, 32);
    if (!await take(`${total}:${customer}`, 1)) return; // this customer is counted already
    if (await take(total, 2)) return; // first or second customer
    if (!await take(`own_number:send_block:${f.channelId}`, 1)) return; // once a day for each number, whatever its key
    if (await sendHoldOn(db)) { await holdSends(db, found, known, false); return; }
    const shop = await db.from('businesses').select('owner_id').eq('id', found.businessId).maybeSingle();
    if (shop.error || !shop.data?.owner_id) throw shop.error ?? new Error('shop not found');
    const account = channel.data.waba_id;
    const counted = await Promise.all([take(`own_number:send_owner:${shop.data.owner_id}`, 1), account ? take(`own_number:send_account:${account}`, 1) : true]);
    if (!counted.includes(false) && !await take('own_number:send_blocks', OWNERS_PER_DAY)) { await holdSends(db, found, known, true); return; }
    if (await markBlocked(db, found, known) && await sendHoldOn(db)) await holdSends(db, found, undefined, false);
  } catch (err) {
    logger.warn('[OWN-NUMBER] send failure could not be counted', { channelId: f.channelId, code: (err as { code?: string })?.code });
  }
}
