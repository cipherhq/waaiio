/**
 * Own number, connect again after leaving (Owner decision 2026-12-08, M596, M568). Server only.
 *
 * The Facebook callback stores an 'again' attempt and sets the number up at Meta (own_number_start_again), then
 * makes it ready. The owner's emailed code (action 'connect_again', target = that attempt) then connects it in one
 * database transaction (own_number_connect_again). The owner is emailed as for a first connect, through the same
 * "due" record, so a lost answer is still emailed by the daily job. An attempt that is never finished ends after
 * 15 minutes and is cleaned up like any other.
 */
import { createServiceClient } from '@/lib/supabase/service';
import { ownChannel, ownNumberDbCode, type OwnNumberCode } from '@/lib/channels/own-number-connect';
import { closeNotice, recordNoticeDue, sendNotice } from '@/lib/channels/own-number-notify';
import { decryptToken } from '@/lib/encryption';
import { readyConnectedNumber } from '@/lib/channels/after-connect';
import { logger } from '@/lib/logger';

type Db = ReturnType<typeof createServiceClient>;
interface Who { ownerId: string; sessionId: string; businessId: string }

/** The shop's 'again' attempt, started by this owner: its number. Null when it is not one. Throws when unreadable. */
async function againAttempt(db: Db, businessId: string, ownerId: string, attemptId: string) {
  const [attempt, side] = await Promise.all([
    db.from('whatsapp_channel_candidates').select('phone_number_normalized, phone_number_id, waba_id, meta_access_token')
      .eq('id', attemptId).eq('business_id', businessId).maybeSingle(),
    db.from('own_number_attempts').select('kind, initiated_by').eq('attempt_id', attemptId).maybeSingle(),
  ]);
  if (attempt.error || side.error) throw new Error('attempt could not be read');
  if (!attempt.data || side.data?.kind !== 'again' || side.data.initiated_by !== ownerId) return null;
  return attempt.data as { phone_number_normalized: string | null; phone_number_id: string | null; waba_id: string | null; meta_access_token: string | null };
}

/** The owner's confirmed code connects the number. The database checks everything again, under lock. */
export async function finishAgain(
  db: Db, who: Who, attemptId: string, stepUpId: string, shopName: string, accountEmail: string | null | undefined, deadline: number, signal?: AbortSignal,
): Promise<{ ok: true; channel_id: string; number: string } | { refused: OwnNumberCode }> {
  const attempt = await againAttempt(db, who.businessId, who.ownerId, attemptId);
  if (!attempt?.phone_number_normalized || !attempt.phone_number_id) return { refused: 'attempt_not_found' };
  const digits = attempt.phone_number_normalized;
  // Written before the connect: whatever happens next, the daily job sees whether it took effect.
  const notice = await recordNoticeDue({ ownerId: who.ownerId, businessId: who.businessId, digits },
    { kind: 'connect', attempt_id: attemptId, phone_number_id: attempt.phone_number_id });
  if (!notice) return { refused: 'failed' };

  const { data, error } = await db.rpc('own_number_connect_again', {
    p_attempt_id: attemptId, p_business_id: who.businessId, p_owner_id: who.ownerId, p_session_id: who.sessionId, p_step_up_id: stepUpId,
  });
  let channelId: string | null = !error && data?.ok === true && typeof data.channel_id === 'string' ? data.channel_id : null;
  if (!channelId) {
    const code = ownNumberDbCode(error);
    if (code) { await closeNotice(notice); return { refused: code }; }
    // The answer was lost: the number in place means it worked.
    const live = await ownChannel(db, who.businessId).catch(() => null);
    if (live?.phone_number_id !== attempt.phone_number_id) return { refused: 'failed' };
    channelId = live.id;
  }
  await sendNotice(db, notice, shopName, accountEmail);
  await afterAgain(db, who, channelId, attempt, deadline, signal);
  return { ok: true, channel_id: channelId, number: `+${digits}` };
}

/** As after a first connect (allowance, profile, templates): the shop ends in the same state. A new account gets the
 * templates the bot needs. Never throws: the number is connected whatever
 * happens here. */
async function afterAgain(db: Db, who: Who, channelId: string, attempt: NonNullable<Awaited<ReturnType<typeof againAttempt>>>, deadline: number, signal?: AbortSignal) {
  const businessId = who.businessId;
  try {
    const [channel, shop] = await Promise.all([
      db.from('whatsapp_channels').select('waba_id, phone_number_id, meta_access_token').eq('id', channelId).maybeSingle(),
      db.from('businesses').select('id, name, address').eq('id', businessId).maybeSingle(),
    ]);
    const c = channel.data, b = shop.data;
    if (channel.error || shop.error || !c?.waba_id || !c.phone_number_id || !c.meta_access_token || !b) throw new Error('channel could not be read');
    // Existing profile/allowance/other-template work is nonfatal; only the new order lane requires the original destination.
    const matches = c.waba_id === attempt.waba_id && c.phone_number_id === attempt.phone_number_id && c.meta_access_token === attempt.meta_access_token;
    await readyConnectedNumber(db, b, { wabaId: c.waba_id, phoneId: c.phone_number_id, token: decryptToken(c.meta_access_token) },
      { ownerId: who.ownerId, channelId, expectedStoredToken: attempt.meta_access_token ?? undefined, deadline: matches ? deadline : 0, signal });
  } catch {
    logger.error('[OWN-NUMBER] connect again: the steps after connecting could not start');
  }
}
