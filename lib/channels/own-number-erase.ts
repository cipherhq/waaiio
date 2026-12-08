/**
 * Own number left by its shop (r5 §6.1 and §6.4, slice S7, M596): once its 30 days end, the daily job unlinks
 * Waaiio's app from the shop's Meta account (unless something else still uses that account) and erases the
 * stored key. Also removes limit counters nobody touched for 31 days. Server only. Never throws.
 *
 * The key is erased even when Meta cannot be reached: keeping it is the larger risk. A Meta account left
 * linked only sends Waaiio messages for a number that no longer has a row, which nothing answers.
 */
import { createServiceClient } from '@/lib/supabase/service';
import { decryptToken } from '@/lib/encryption';
import { within } from '@/lib/channels/own-number-notice';
import { reportFailure } from '@/lib/observability/report-failure';

const LIMIT_MS = 20_000;
const BATCH = 50;

interface KeyToErase {
  channel_id: string;
  business_id: string;
  waba_id: string | null;
  meta_access_token: string | null;
  waba_in_use: boolean;
}

export interface EraseResult { erased: number; unlinked: number; counters: number; complete: boolean }

export async function eraseLeftNumberKeys(): Promise<EraseResult> {
  const out: EraseResult = { erased: 0, unlinked: 0, counters: 0, complete: false };
  try {
    await within(LIMIT_MS, run(out));
    out.complete = true;
  } catch (err) {
    reportFailure(err, { area: 'cron', op: 'own_number_erase_keys', job: 'cleanup' });
  }
  return out;
}

async function run(out: EraseResult) {
  const db = createServiceClient();
  const { data, error } = await db.rpc('own_number_keys_to_erase', { p_limit: BATCH });
  if (error) throw new Error('left-number keys could not be read');
  for (const row of (data ?? []) as KeyToErase[]) {
    if (row.meta_access_token && row.waba_id && !row.waba_in_use
      && await unlinkMetaAccount(row.waba_id, row.meta_access_token, row.business_id, 'own_number_unlink')) out.unlinked++;
    const erased = await db.rpc('own_number_erase_key', { p_channel_id: row.channel_id, p_stored_key: row.meta_access_token });
    if (erased.error) throw new Error('left-number key could not be erased');
    if (erased.data === true) out.erased++;
  }
  const cleaned = await db.rpc('own_number_counters_clean');
  if (cleaned.error) throw new Error('limit counters could not be cleaned');
  out.counters = Number(cleaned.data) || 0;
}

/** Waaiio's app stops getting this Meta account's messages, with the stored (encrypted) key. False (reported)
 * when Meta did not confirm it. Also used for a change that was cancelled or ended (amendment 31). */
export async function unlinkMetaAccount(wabaId: string, encryptedKey: string, businessId: string, op: string): Promise<boolean> {
  try {
    const url = `https://graph.facebook.com/${process.env.META_GRAPH_API_VERSION || 'v22.0'}/${encodeURIComponent(wabaId)}/subscribed_apps`;
    const res = await fetch(url, { method: 'DELETE', headers: { Authorization: `Bearer ${decryptToken(encryptedKey)}` },
      cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (res.ok && (await res.json().catch(() => null))?.success === true) return true;
    throw Object.assign(new Error('Meta did not unlink the number'), { code: `meta_${res.status}` });
  } catch (err) {
    reportFailure(err, { area: 'cron', op, job: 'cleanup', businessId });
    return false;
  }
}
