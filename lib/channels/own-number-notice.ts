/**
 * Own number: the email that own-number notices go to (M565). Server only.
 * An address counts only after the owner enters a code Waaiio sent to exactly that email
 * (app/api/account/notice-email). A changed account email must be confirmed the same way, then the
 * stored address is told, and the database waits 7 days before using the new one.
 */
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { logger } from '@/lib/logger';
import { ownNumberEnvOn } from '@/lib/channels/own-number-connect';
import { reportFailure } from '@/lib/observability/report-failure';
import { wrap } from '@/lib/email/layout';

export const NOTICE_CODE_SUBJECT = 'Your Waaiio code';
export const noticeCodeHtml = (code: string) =>
  `<p>Enter this code in Waaiio to confirm your email:</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p>` +
  '<p>It works for 5 minutes. Waaiio will never ask you for it. If you did not ask for it, do not share it and change your Waaiio password.</p>';

export const NOTICE_TELL_OLD_SUBJECT = 'Your Waaiio notice email is changing';
export const NOTICE_TELL_OLD_HTML =
  '<p>The account email on your Waaiio account was changed. In 7 days, messages about your own WhatsApp number will go to the new email instead of this one.</p>' +
  '<p>If this was not you, change your Waaiio password now and contact Waaiio support.</p>';

type SyncResult = { status: string; old_email: string | null; account_email: string | null };
export type NoticeState = 'confirmed' | 'needed' | 'no_email' | 'confirm_new' | 'waiting';

const SEND_LIMIT_MS = 8_000;
const SIGN_IN_LIMIT_MS = 1_000;
const OWNER_LIMIT_MS = 10_000;
const RUN_LIMIT_MS = 25_000;

/** Stops waiting after `ms`; the work itself may still finish later. */
export async function within<T>(ms: number, work: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Sends one email. True only when the provider gave it an id in time; a local run that sends nothing is false. */
export async function noticeEmailAccepted(to: string, subject: string, html: string): Promise<boolean> {
  try {
    // E2: every own-number notice gets the shared layout; the Owner-approved words are unchanged.
    // A caller may pass html already wrapped (it starts with the doctype); wrap everything else once.
    const sent = await within(SEND_LIMIT_MS, sendEmail({ to, subject, html: html.startsWith('<!DOCTYPE html>') ? html : wrap(html) }));
    return sent.success === true && 'id' in sent && !!sent.id;
  } catch {
    return false;
  }
}

export async function readNoticeSync(ownerId: string): Promise<SyncResult> {
  const { data, error } = await createServiceClient().rpc('own_number_notice_sync', { p_owner_id: ownerId });
  const result = data as SyncResult | null;
  if (error || typeof result?.status !== 'string') throw error ?? new Error('notice sync returned nothing');
  return result;
}

export function noticeState({ status, account_email }: SyncResult): NoticeState {
  if (status === 'missing') return account_email ? 'needed' : 'no_email';
  if (status === 'prove_new') return 'confirm_new';
  return status === 'tell_old' || status === 'waiting' ? 'waiting' : 'confirmed';
}

/** Compares the stored address with the account email, and tells the old address when that is due.
 * The 7 days start only after the provider accepted that email; a failure is tried again daily. */
export async function syncNoticeAddress(ownerId: string): Promise<NoticeState> {
  const result = await readNoticeSync(ownerId);
  if (result.status === 'tell_old' && result.old_email && result.account_email) {
    if (!await noticeEmailAccepted(result.old_email, NOTICE_TELL_OLD_SUBJECT, NOTICE_TELL_OLD_HTML)) {
      throw new Error('old notice address could not be told');
    }
    const { error } = await createServiceClient()
      .rpc('own_number_notice_old_told', { p_owner_id: ownerId, p_new_email: result.account_email });
    if (error) throw error;
  }
  return noticeState(result);
}

/** After a link that may have changed the account email: drops a waiting change that no longer matches.
 * Sends nothing, so a slow email provider cannot hold up a sign-in. The daily run repeats it. */
export async function syncNoticeAddressAfterEmailChange(ownerId: string): Promise<void> {
  if (!ownNumberEnvOn()) return;
  try {
    await within(SIGN_IN_LIMIT_MS, readNoticeSync(ownerId));
  } catch {
    logger.warn('[OWN-NUMBER] notice email check failed');
  }
}

const PAGE = 500;
const TOGETHER = 10;

/** Daily. Never throws: anything left over is reported once and tried again the next day. Starts at a
 * random owner and wraps around, so the same owners are not always last. */
export async function syncAllNoticeAddresses(): Promise<{ checked: number; failed: number; complete: boolean }> {
  const stopAt = Date.now() + RUN_LIMIT_MS;
  const out = { checked: 0, failed: 0, complete: false };
  try {
    const service = createServiceClient();
    const start = globalThis.crypto.randomUUID();
    let after = start;
    let wrapped = false;
    while (!out.complete) {
      let query = service.from('own_number_notice_addresses').select('owner_id').gt('owner_id', after);
      if (wrapped) query = query.lte('owner_id', start);
      const { data, error } = await within(OWNER_LIMIT_MS, query.order('owner_id').limit(PAGE));
      if (error) throw error;
      for (let i = 0; i < data.length; i += TOGETHER) {
        if (Date.now() >= stopAt) throw new Error('notice email check ran out of time');
        const results = await Promise.allSettled(data.slice(i, i + TOGETHER)
          .map(row => within(OWNER_LIMIT_MS, syncNoticeAddress(row.owner_id))));
        out.checked += results.length;
        out.failed += results.filter(r => r.status === 'rejected').length;
      }
      if (data.length === PAGE) after = data[PAGE - 1].owner_id;
      else if (wrapped) out.complete = true;
      else { wrapped = true; after = '00000000-0000-0000-0000-000000000000'; }
    }
    if (out.failed) throw new Error('some notice emails could not be checked');
  } catch (err) {
    reportFailure(err, { area: 'cron', op: 'own_number_notice_sync', job: 'cleanup' });
  }
  return out;
}
