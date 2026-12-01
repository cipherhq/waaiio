/** Own number: daily clean-up of connect attempts (plan r5, C6 and C8). Server only. Never throws.
 * Not removed here: old rows of the limits counter. The app has no DELETE right on it (M565), and its keys
 * hold no phone or email. */
import { createServiceClient } from '@/lib/supabase/service';
import { OPEN_ATTEMPT } from '@/lib/channels/own-number-attempt';
import { within } from '@/lib/channels/own-number-notice';
import { reportFailure } from '@/lib/observability/report-failure';

const LIMIT_MS = 15_000;
const ATTEMPT_MS = 15 * 60_000;
const PIN_MS = 30 * 86_400_000;
/** Newest first, so attempts that ended since yesterday are always in. */
const MOST = 200;

export async function cleanUpOwnNumberAttempts(): Promise<{ expired: number; stuck: number; complete: boolean }> {
  const out = { expired: 0, stuck: 0, complete: false };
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

async function run(out: { expired: number; stuck: number }) {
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
  if (open.length) {
    const ids = open.map(row => row.id as string);
    const sides = ok(await db.from('own_number_attempts').select('attempt_id, expires_at').in('attempt_id', ids)).data ?? [];
    out.stuck = ids.length - sides.length;
    const expired = sides.filter(side => Date.parse(side.expires_at) <= now).map(side => side.attempt_id as string);
    if (expired.length) {
      const failed = { status: 'failed', failure_reason: 'attempt_expired', meta_access_token: null, updated_at: iso(now) };
      const kept = ok(await attempts().update(failed).in('id', expired).in('status', OPEN_ATTEMPT)
        .eq('provider_state->>registered', 'true').select('id')).data ?? [];
      const rest = ok(await attempts().update({ ...failed, encrypted_registration_pin: null }).in('id', expired).in('status', OPEN_ATTEMPT)
        .select('id')).data ?? [];
      out.expired = kept.length + rest.length;
    }
  }
  ok(await attempts().update({ meta_access_token: null }).eq('status', 'failed').eq('connection_source', 'embedded_signup')
    .not('meta_access_token', 'is', null));
  ok(await attempts().update({ encrypted_registration_pin: null }).eq('status', 'failed').eq('connection_source', 'embedded_signup')
    .not('encrypted_registration_pin', 'is', null).lt('updated_at', iso(now - PIN_MS)));
  ok(await db.from('whatsapp_signup_sessions').delete().lt('expires_at', iso(now)));
}
