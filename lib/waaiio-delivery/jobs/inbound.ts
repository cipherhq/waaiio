/**
 * Waaiio Delivery PR-5a: pool job replies on WhatsApp (M617).
 *
 *   handlePoolJobMessage   on Waaiio's own numbers, from a pool rider: Accept / No thanks on an offer (button id
 *                          wdj:<offer token>:acc|dec, checked against the message it answers), and the customer's
 *                          4-digit delivery code while their pool jobs wait for one (with several, the code picks the
 *                          job: private.wdj_rider_code). A card PIN step wins over the code (step 1 F44).
 *   handlePoolCustomerTap  on the shop's number, from the order's customer: the W-D20 answer (wdc:<token>:p|f), as a
 *                          button or as the template's quick reply; and W-D31 (M688): the [Report a problem] button
 *                          (wdc:<token>:r) opens the list, a list row (wdc:<token>:rnd|rdm|rwi|rot) records the report
 *                          for the desk and thanks the customer.
 * Everything else returns false and the message goes on as before. With waaiio_delivery_enabled off these still
 * answer, so jobs that already exist finish (the delivery code, the customer's choice); the database refuses an Accept
 * (platform_off: no new pool work) and the rider is told it is too late.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import { isAwaitingCardPin } from '@/lib/bot/card-pin-guard';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { RIDER_WA } from '@/lib/rider-dispatch/whatsapp-copy';
import { parseWdjCustomerTap, parseWdjReportTap, parseWdjRiderTap, WDJ_COPY, wdjReportRow, type ReportKind } from './copy';
import { drainPoolOutbox } from './sender';

export interface PoolJobInbound {
  supabase: SupabaseClient;
  sender: MessageSender;
  /** Digits only. */
  from: string;
  text: string;
  /** The WhatsApp id of the message a button tap answers (msg.context.id). */
  tappedMessageId: string | null;
}

const CODE = /^\d{4}$/;

/** True when the message was a pool job reply and has been answered. */
export async function handlePoolJobMessage(m: PoolJobInbound): Promise<boolean> {
  const text = (m.text ?? '').trim();
  const tap = parseWdjRiderTap(text);
  if (!tap && !CODE.test(text)) return false;
  try {
    if (tap) return await riderTap(m, tap);
    return await riderCode(m, text);
  } catch (err) {
    logger.withContext({ op: 'waaiio_delivery.pool_job_reply', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Pool job reply failed');
    // A tap is ours whatever happened; a code may be anything else, so it goes on to the bot.
    return !!tap;
  }
}

async function reply(m: PoolJobInbound, text: string) {
  try { await m.sender.sendPlatformText?.({ to: m.from, text }); } catch { /* logged by the sender */ }
}

async function drainSoon(db: SupabaseClient) {
  await drainPoolOutbox(db, { limit: 20, budgetMs: 8_000 }).catch(() => undefined);
}

async function riderTap(m: PoolJobInbound, tap: { token: string; action: 'accept' | 'decline' }): Promise<boolean> {
  const { data, error } = await m.supabase.rpc('svc_wdj_rider_tap', { p_offer_token: tap.token, p_phone: m.from,
    p_action: tap.action, p_context_message_id: m.tappedMessageId });
  if (error) throw error;
  switch ((data as { reply?: string } | null)?.reply) {
    case 'accepted': case 'declined': break; // the job details (or nothing) come from the outbox
    case 'already_yours': await reply(m, RIDER_WA.alreadyAccepted); break;
    case 'busy': await reply(m, RIDER_WA.fullOwnNumber); break;
    case 'too_late': case 'platform_off': await reply(m, RIDER_WA.tooLate); break;
    default: await reply(m, RIDER_WA.invalid); break;
  }
  await drainSoon(m.supabase);
  return true;
}

async function awaitingCardPin(db: SupabaseClient, phone: string): Promise<boolean> {
  const { data, error } = await db.from('bot_sessions').select('current_step, session_data')
    .eq('whatsapp_number', phone).eq('is_active', true).limit(20);
  if (error) return true;
  return ((data || []) as Array<{ current_step: string | null; session_data: Record<string, unknown> | null }>).some(s => isAwaitingCardPin(s));
}

async function riderCode(m: PoolJobInbound, code: string): Promise<boolean> {
  if (await awaitingCardPin(m.supabase, m.from)) return false;
  const { data, error } = await m.supabase.rpc('svc_wdj_rider_code', { p_phone: m.from, p_code: code });
  if (error) throw error;
  const r = (data ?? {}) as { reply?: string; tries_left?: number; job_id?: string; job_ids?: string[] };
  // several_jobs: two of the rider's jobs share the code (rare); the desk has a task for each, the message goes on.
  if (r.reply === 'not_awaiting' || r.reply === 'invalid_code' || r.reply === 'several_jobs') return false;
  // With several jobs the answer names them all (job_ids); with one, that job.
  const ids = r.job_id ? [r.job_id] : (r.job_ids ?? []);
  const ref = (await Promise.all(ids.map(id => orderRef(m.supabase, id)))).filter(Boolean).join(', ');
  if (r.reply === 'code_wrong') await reply(m, RIDER_WA.codeWrong(ref, Number(r.tries_left ?? 0)));
  else if (r.reply === 'code_locked') await reply(m, RIDER_WA.codeLocked(ref, 'Waaiio'));
  await drainSoon(m.supabase);
  return true;
}

async function orderRef(db: SupabaseClient, jobId: string): Promise<string> {
  const { data } = await db.from('delivery_jobs').select('orders(reference_code)').eq('id', jobId).maybeSingle();
  const o = (data as { orders?: { reference_code?: string } | Array<{ reference_code?: string }> } | null)?.orders;
  return (Array.isArray(o) ? o[0]?.reference_code : o?.reference_code) ?? '';
}

/** The customer's W-D20 answer. True when it was one (answered or refused); false for anything else. */
export async function handlePoolCustomerTap(db: SupabaseClient, sender: MessageSender, from: string, text: string): Promise<boolean> {
  const report = parseWdjReportTap((text ?? '').trim());
  if (report) return handleReport(db, sender, from, report);
  const tap = parseWdjCustomerTap((text ?? '').trim());
  if (!tap) return false;
  try {
    const { data, error } = await db.rpc('svc_wdj_customer_tap', { p_customer_token: tap.token, p_phone: from, p_choice: tap.choice });
    if (error) throw error;
    if (!(data as { ok?: boolean } | null)?.ok) {
      await sender.sendText({ to: from, text: RIDER_WA.invalid, messageCategory: 'service' }).catch(() => undefined);
    }
    await drainSoon(db);
  } catch (err) {
    logger.withContext({ op: 'waaiio_delivery.customer_tap', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Customer choice failed');
  }
  return true;
}

export const isWdjCustomerPayload = (payload: string | null | undefined) =>
  !!payload && (parseWdjCustomerTap(payload) !== null || parseWdjReportTap(payload) !== null);

const REPORT_KINDS = Object.keys(WDJ_COPY.reportKinds) as ReportKind[];

/**
 * W-D31 (M688). The button opens the list (no database write); a list row records the report (the database checks the
 * token, the customer's number and that the order was handed over). Not gated on the switch: a report is about a job
 * that was already handed over, so it is part of finishing it.
 */
async function handleReport(db: SupabaseClient, sender: MessageSender, from: string,
  tap: { token: string; kind: ReportKind | null }): Promise<boolean> {
  try {
    if (tap.kind === null) {
      await sender.sendList({ to: from, title: WDJ_COPY.reportProblem, body: WDJ_COPY.reportProblem, buttonLabel: WDJ_COPY.reportProblem,
        items: REPORT_KINDS.map(k => ({ title: WDJ_COPY.reportKinds[k], postbackText: wdjReportRow(tap.token, k) })),
        messageCategory: 'service', billingPurpose: 'delivery_update' });
      return true;
    }
    const { data, error } = await db.rpc('svc_wdo_customer_report', { p_customer_token: tap.token, p_phone: from, p_kind: tap.kind });
    if (error) throw error;
    const ok = !!(data as { ok?: boolean } | null)?.ok;
    await sender.sendText({ to: from, text: ok ? WDJ_COPY.reportThanks : RIDER_WA.invalid, messageCategory: 'service',
      billingPurpose: 'delivery_update' }).catch(() => undefined);
  } catch (err) {
    logger.withContext({ op: 'waaiio_delivery.customer_report', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Problem report failed');
  }
  return true;
}
