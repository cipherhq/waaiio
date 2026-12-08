/** Own number: daily clean-up of connect attempts (plan r5, C6 and C8). Server only. Never throws.
 * Old rows of the limits counter are removed by own-number-erase.ts (M596 own_number_counters_clean). */
import { createServiceClient } from '@/lib/supabase/service';
import { OPEN_ATTEMPT } from '@/lib/channels/own-number-attempt';
import { within } from '@/lib/channels/own-number-notice';
import { unlinkEndedChange } from '@/lib/channels/own-number-change';
import { reportFailure } from '@/lib/observability/report-failure';

const LIMIT_MS = 15_000;
const ATTEMPT_MS = 15 * 60_000;
const PIN_MS = 30 * 86_400_000;
/** Newest first, so attempts that ended since yesterday are always in. */
const MOST = 200;

export async function cleanUpOwnNumberAttempts(): Promise<{ expired: number; stuck: number; unlinked: number; complete: boolean }> {
  const out = { expired: 0, stuck: 0, unlinked: 0, complete: false };
  try {
    await within(LIMIT_MS, run(out));
    out.complete = true;
    // Opened by the old route, so they have no end time and block their shop. Counted, never changed here.
    if (out.stuck) throw Object.assign(new Error('own number attempts without an end time'), { code: 'stuck_attempts' });
  } catch (err) {
    reportFailure(err, { area: 'cron', op: 'own_number_clean_up', job: 'cleanup' });
  }
  return out;
}

async function run(out: { expired: number; stuck: number; unlinked: number }) {
  const db = createServiceClient();
  const attempts = () => db.from('whatsapp_channel_candidates');
  const ok = <T extends { error: unknown }>(result: T): T => {
    if (result.error) throw new Error('own number clean-up step failed');
    return result;
  };
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();

  const open = ok(await attempts().select('id').in('status', OPEN_ATTEMPT).lt('created_at', iso(now - ATTEMPT_MS))
    .order('created_at', { ascending: false }).limit(MOST)).data ?? [];
  /** Changes whose key is erased below, read first: amendment 31 unlinks their Meta account afterwards, with that key. */
  const changes: Awaited<ReturnType<typeof endedChanges>> = [];
  if (open.length) {
    const ids = open.map(row => row.id as string);
    const sides = ok(await db.from('own_number_attempts').select('attempt_id, expires_at').in('attempt_id', ids)).data ?? [];
    out.stuck = ids.length - sides.length;
    const expired = sides.filter(side => Date.parse(side.expires_at) <= now).map(side => side.attempt_id as string);
    changes.push(...await endedChanges(db, expired));
    if (expired.length) {
      const failed = { status: 'failed', failure_reason: 'attempt_expired', meta_access_token: null, updated_at: iso(now) };
      const kept = ok(await attempts().update(failed).in('id', expired).in('status', OPEN_ATTEMPT)
        .eq('provider_state->>registered', 'true').select('id')).data ?? [];
      const rest = ok(await attempts().update({ ...failed, encrypted_registration_pin: null }).in('id', expired).in('status', OPEN_ATTEMPT)
        .select('id')).data ?? [];
      out.expired = kept.length + rest.length;
    }
  }
  // Every failed attempt's key is erased, MOST at a time, so every change among them is read (and unlinked) first.
  for (;;) {
    const keyed = (ok(await attempts().select('id').eq('status', 'failed').eq('connection_source', 'embedded_signup')
      .not('meta_access_token', 'is', null).limit(MOST)).data ?? []).map(row => row.id as string);
    if (!keyed.length) break;
    changes.push(...await endedChanges(db, keyed));
    ok(await attempts().update({ meta_access_token: null }).in('id', keyed));
    if (keyed.length < MOST) break;
  }
  for (const change of changes) if (await unlinkEndedChange(db, change)) out.unlinked++;
  ok(await attempts().update({ encrypted_registration_pin: null }).eq('status', 'failed').eq('connection_source', 'embedded_signup')
    .not('encrypted_registration_pin', 'is', null).lt('updated_at', iso(now - PIN_MS)));
  ok(await db.from('whatsapp_signup_sessions').delete().lt('expires_at', iso(now)));
}

/** The change attempts among these, with the key they still hold (read before it is erased). */
async function endedChanges(db: ReturnType<typeof createServiceClient>, ids: string[]) {
  if (!ids.length) return [];
  const sides = await db.from('own_number_attempts').select('attempt_id').in('attempt_id', ids).eq('kind', 'change');
  if (sides.error) throw new Error('own number clean-up step failed');
  const changeIds = sides.data.map(side => side.attempt_id as string);
  if (!changeIds.length) return [];
  const rows = await db.from('whatsapp_channel_candidates').select('business_id, waba_id, meta_access_token').in('id', changeIds)
    .not('meta_access_token', 'is', null);
  if (rows.error) throw new Error('own number clean-up step failed');
  return rows.data as { business_id: string; waba_id: string | null; meta_access_token: string | null }[];
}
