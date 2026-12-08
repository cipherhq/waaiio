/**
 * Own number S7c: change to a new own number (plan r5 §6.2, amendments 30 and 31, M596). Server only.
 *
 * The Facebook callback starts a 'change' attempt and sets the new number up at Meta (own_number_start_change).
 * A message to the new number proves it (M569). Then the owner's emailed code makes the change in one database
 * transaction (own_number_change): the old number is retired, the new one promoted. The owner is emailed as for
 * a first connect, through the same "due" record, so a lost answer is still emailed by the daily job.
 *
 * A cancelled or ended change has its key erased; Waaiio's app is unlinked from that Meta account first, unless
 * another number or open attempt still uses it (amendment 31).
 */
import { createServiceClient } from '@/lib/supabase/service';
import { OPEN_ATTEMPT } from '@/lib/channels/own-number-attempt';
import { ownChannel, ownNumberDbCode, type OwnNumberCode } from '@/lib/channels/own-number-connect';
import { closeNotice, recordNoticeDue, sendNotice } from '@/lib/channels/own-number-notify';
import { unlinkMetaAccount } from '@/lib/channels/own-number-erase';
import { reportFailure } from '@/lib/observability/report-failure';

type Db = ReturnType<typeof createServiceClient>;
interface Who { ownerId: string; sessionId: string; businessId: string }
interface ChangeAttempt {
  id: string; business_id: string; status: string; phone_number_normalized: string | null; phone_number_id: string | null;
  waba_id: string | null; meta_access_token: string | null; provider_state: { registered?: boolean } | null;
}

/** The shop's change attempt, started by this owner. Null when it is not one. Throws when unreadable. */
async function changeAttempt(db: Db, businessId: string, ownerId: string, attemptId: string): Promise<ChangeAttempt | null> {
  const [attempt, side] = await Promise.all([
    db.from('whatsapp_channel_candidates')
      .select('id, business_id, status, phone_number_normalized, phone_number_id, waba_id, meta_access_token, provider_state')
      .eq('id', attemptId).eq('business_id', businessId).maybeSingle(),
    db.from('own_number_attempts').select('kind, initiated_by').eq('attempt_id', attemptId).maybeSingle(),
  ]);
  if (attempt.error || side.error) throw new Error('change could not be read');
  if (!attempt.data || side.data?.kind !== 'change' || side.data.initiated_by !== ownerId) return null;
  return attempt.data as ChangeAttempt;
}

/** The owner's confirmed code makes the change. The database checks everything again, under lock. */
export async function finishChange(
  db: Db, who: Who, attemptId: string, stepUpId: string, shopName: string, accountEmail: string | null | undefined,
): Promise<{ ok: true; channel_id: string; number: string } | { refused: OwnNumberCode }> {
  const attempt = await changeAttempt(db, who.businessId, who.ownerId, attemptId);
  if (!attempt?.phone_number_normalized || !attempt.phone_number_id) return { refused: 'attempt_not_found' };
  const digits = attempt.phone_number_normalized;
  // Written before the change: whatever happens next, the daily job sees whether it took effect.
  const notice = await recordNoticeDue({ ownerId: who.ownerId, businessId: who.businessId, digits },
    { kind: 'connect', attempt_id: attemptId, phone_number_id: attempt.phone_number_id });
  if (!notice) return { refused: 'failed' };

  const { data, error } = await db.rpc('own_number_change', {
    p_attempt_id: attemptId, p_business_id: who.businessId, p_owner_id: who.ownerId, p_session_id: who.sessionId, p_step_up_id: stepUpId,
  });
  let channelId: string | null = !error && data?.ok === true && typeof data.channel_id === 'string' ? data.channel_id : null;
  if (!channelId) {
    const code = ownNumberDbCode(error);
    if (code) { await closeNotice(notice); return { refused: code }; }
    // The answer was lost: the new number in place means it worked.
    const live = await ownChannel(db, who.businessId).catch(() => null);
    if (live?.phone_number_id !== attempt.phone_number_id) return { refused: 'failed' };
    channelId = live.id;
  }
  await sendNotice(db, notice, shopName, accountEmail);
  return { ok: true, channel_id: channelId, number: `+${digits}` };
}

/** The owner gives the change up while it waits. Its key is erased; the PIN stays only if Meta may hold it. */
export async function cancelChange(db: Db, businessId: string, ownerId: string, attemptId: string): Promise<boolean> {
  const attempt = await changeAttempt(db, businessId, ownerId, attemptId);
  if (!attempt || !OPEN_ATTEMPT.includes(attempt.status)) return false;
  const registered = attempt.provider_state?.registered === true;
  const { data, error } = await db.from('whatsapp_channel_candidates').update({
    status: 'failed', failure_reason: 'cancelled', meta_access_token: null, updated_at: new Date().toISOString(),
    ...(registered ? {} : { encrypted_registration_pin: null }),
  }).eq('id', attemptId).in('status', OPEN_ATTEMPT).select('id');
  if (error) throw new Error('change could not be cancelled');
  // Not open any more: the change was made or ended meanwhile, so nothing of it is unlinked.
  if (data.length !== 1) return false;
  await unlinkEndedChange(db, attempt);
  return true;
}

/** Amendment 31: unlink Waaiio's app from the ended change's Meta account, unless anything else uses it. */
export async function unlinkEndedChange(db: Db, attempt: Pick<ChangeAttempt, 'business_id' | 'waba_id' | 'meta_access_token'>): Promise<boolean> {
  if (!attempt.waba_id || !attempt.meta_access_token) return false;
  try {
    // A number that is live, or left and still holding its key (its 30 days), or an open attempt uses the account.
    const [live, keyed, attempts] = await Promise.all([
      db.from('whatsapp_channels').select('id').eq('waba_id', attempt.waba_id).eq('is_active', true).limit(1),
      db.from('whatsapp_channels').select('id').eq('waba_id', attempt.waba_id).not('meta_access_token', 'is', null).limit(1),
      db.from('whatsapp_channel_candidates').select('id').eq('waba_id', attempt.waba_id).in('status', OPEN_ATTEMPT).limit(1),
    ]);
    if (live.error || keyed.error || attempts.error) throw new Error('Meta account use could not be read');
    if (live.data.length || keyed.data.length || attempts.data.length) return false;
  } catch (err) {
    reportFailure(err, { area: 'cron', op: 'own_number_change_unlink', job: 'cleanup', businessId: attempt.business_id });
    return false;
  }
  return unlinkMetaAccount(attempt.waba_id, attempt.meta_access_token, attempt.business_id, 'own_number_change_unlink');
}
