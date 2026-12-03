/**
 * Shop-owner emails about refunds and payouts (refund fix PR 6a; approved
 * words W10, W13, N32, N36).
 *
 * - W13 / N32: once per refund that created or deepened a debt, as soon as the
 *   provider has accepted it (F62). The database decides which one
 *   (svc_refund_debt_email): W13 when the refunded sale had been paid out, N32
 *   when the whole debt is fee-only; otherwise none.
 * - W10: once per payout a refund stopped, after the rebuild, only when the
 *   refund went through (a declined or failed refund made no refund).
 * - Switch-on: the first weekly run with payouts on (once ever: the platform
 *   switch_on_run mark, claimed atomically, never retried) sends at most one
 *   email per owing shop and currency (W13, N32 or N36) for the refunds made
 *   while payouts were off. A refund checked when it happened (payouts on)
 *   carries a W13, N32 or debt_checked mark, so it is never emailed later.
 *
 * Each email claims its mark first (svc_claim_email_mark, F63), is sent once,
 * then the mark is stamped, so two workers never both send. Nothing is sent or
 * claimed while ENABLE_PAYOUTS is not 'true' (B20), and never to a shop on
 * split payments (F66). These functions never throw: a refund or a payout run
 * never fails because of an email.
 */
import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';
import { formatCurrencyCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { shopFigures } from '@/lib/payouts/shop-figures';
import type { RebuildOutcome } from '@/lib/payouts/rebuild';

export type EmailResult = 'sent' | 'skipped' | 'off' | 'failed';

export function payoutsOn(): boolean {
  return process.env.ENABLE_PAYOUTS === 'true';
}

type Shop = { name: string; owner_id: string | null; payout_mode: string | null };

async function shopContact(service: SupabaseClient, businessId: string): Promise<{ shop: Shop; email: string } | null> {
  const { data: shop, error } = await service.from('businesses').select('name, owner_id, payout_mode').eq('id', businessId).single();
  if (error || !shop) throw new Error(`shop_read_failed: ${error?.message ?? 'not found'}`);
  const s = shop as Shop;
  // F66: shops on split payments get no W10, W13 or N32.
  if (s.payout_mode === 'direct_split') return null;
  if (!s.owner_id) throw new Error('shop_owner_missing');
  const { data: owner } = await service.from('profiles').select('email').eq('id', s.owner_id).single();
  if (!owner?.email) throw new Error('shop_owner_email_missing');
  return { shop: s, email: owner.email as string };
}

/** Claim the mark, send, then stamp it. The text is the whole email and its subject unless a subject is given. */
async function sendOnce(
  service: SupabaseClient,
  mark: { p_kind: string; p_refund_id: string | null; p_business_id: string; p_currency: string; p_payout_id?: string | null },
  to: string, text: string, subject?: string,
): Promise<EmailResult> {
  const { data, error } = await service.rpc('svc_claim_email_mark', { ...mark, p_payout_id: mark.p_payout_id ?? null });
  if (error) throw new Error(`email_mark_claim_failed: ${error.message}`);
  const claimed = data as { status?: string; mark_id?: string } | null;
  if (claimed?.status !== 'claimed' || !claimed.mark_id) return 'skipped';
  // One send per claim: retries are the mark's own (once, after an hour), never inside one claim.
  const result = await sendEmail({ to, subject: (subject ?? text).replace(/[\r\n]+/g, ' ').slice(0, 200), html: wrap(p(esc(text))), noRetry: true });
  // Not sent: the mark stays claimed and is retried once after an hour (F63).
  if (!result.success) return 'failed';
  await service.rpc('svc_stamp_email_mark', { p_mark_id: claimed.mark_id });
  return 'sent';
}

const money = (amount: unknown, currency: string) => formatCurrencyCode(Number(amount), currency);

/** W13 (approved words). */
export function w13Text(refundAmount: string, debt: string): string {
  return `A refund of ${refundAmount} was made after we paid you for that sale. ${debt} will come out of your next payouts.`;
}
/** N32 (approved words). */
export function n32Text(refundAmount: string, fee: string): string {
  return `A refund of ${refundAmount} was made before we paid you for that sale. Your payment provider keeps its fee of ${fee}, which will come out of your next payouts.`;
}
/** N36 (approved words). */
export function n36Text(count: number, totalFee: string): string {
  return `${count} refunds were made before we paid you for those sales. Your payment provider keeps its fees of ${totalFee} in total, which will come out of your next payouts.`;
}
/** W10 (approved words): subject and text; without a new payout the second sentence is the "later payout" one. */
export function w10Email(shop: string, oldAmount: string, newAmount: string | null): { subject: string; text: string } {
  const second = newAmount === null ? 'The remaining amount will be in a later payout.' : `The new amount is ${newAmount}.`;
  return {
    subject: `Your payout changed: ${shop}`,
    text: `A refund was made while your payout of ${oldAmount} was waiting. ${second} There is nothing to do.`,
  };
}

/** A refund checked with payouts on that gets no email: recorded, so the switch-on run never emails it later. */
async function recordChecked(service: SupabaseClient, refundId: string, businessId: string, currency: string): Promise<void> {
  const { data, error } = await service.rpc('svc_claim_email_mark', {
    p_kind: 'debt_checked', p_refund_id: refundId, p_business_id: businessId, p_currency: currency, p_payout_id: null,
  });
  if (error) throw new Error(`debt_checked_mark_failed: ${error.message}`);
  const mark = data as { status?: string; mark_id?: string } | null;
  if (mark?.status === 'claimed' && mark.mark_id) await service.rpc('svc_stamp_email_mark', { p_mark_id: mark.mark_id });
}

/** W13 or N32 for one refund the provider has accepted (F62). */
export async function sendRefundDebtEmail(service: SupabaseClient, refundId: string): Promise<EmailResult> {
  if (!payoutsOn()) return 'off';
  try {
    const { data, error } = await service.rpc('svc_refund_debt_email', { p_refund_id: refundId });
    if (error) throw new Error(`refund_debt_email_failed: ${error.message}`);
    const d = data as { kind: 'W13' | 'N32' | null; reason?: string; business_id?: string; currency?: string; refund_amount?: number; debt?: number; fee?: number } | null;
    if (!d?.business_id || !d.currency) return 'skipped'; // not a refund of a held sale
    // Held back only by an approved bank payout waiting for its W16 answer: not checked yet;
    // the answer decides (sendHeldBackDebtEmails).
    if (!d.kind && d.reason === 'bank_payout_unanswered') return 'skipped';
    if (!d.kind) { await recordChecked(service, refundId, d.business_id, d.currency); return 'skipped'; }
    const contact = await shopContact(service, d.business_id);
    if (!contact) { await recordChecked(service, refundId, d.business_id, d.currency); return 'skipped'; }
    const text = d.kind === 'W13'
      ? w13Text(money(d.refund_amount, d.currency), money(d.debt, d.currency))
      : n32Text(money(d.refund_amount, d.currency), money(d.fee, d.currency));
    return await sendOnce(service, { p_kind: d.kind, p_refund_id: refundId, p_business_id: d.business_id, p_currency: d.currency }, contact.email, text);
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'refund.debt_email' }, extra: { refund_id: refundId } });
    logger.error('[REFUND] Debt email not sent', { refund_id: refundId, error: (err as Error).message });
    return 'failed';
  }
}

/**
 * After the W16 answer for an approved bank payout (F62): refunds whose debt
 * email was held back only by that unanswered payout. "I already sent it": the
 * sale is in a paid payout now, so each gets its W13 or N32 check again (once,
 * through the usual marks). "I have not sent it": the payout is stopped and
 * rebuilt, so no debt email is due; each is recorded as checked.
 */
export async function sendHeldBackDebtEmails(service: SupabaseClient, payoutId: string, answer: 'sent' | 'not_sent'): Promise<void> {
  if (!payoutsOn()) return;
  try {
    const { data: payout, error } = await service.from('business_payouts')
      .select('business_id, currency, approved_at').eq('id', payoutId).single();
    if (error || !payout?.approved_at) throw new Error(`payout_read_failed: ${error?.message ?? 'no approval time'}`);
    // Refunds since that payout was approved that were never checked (no W13, N32 or debt_checked mark).
    const { data: refunds, error: refundsError } = await service.from('refunds')
      .select('id, payment_id, status, created_at').eq('business_id', payout.business_id)
      .in('status', ['success', 'provider_pending', 'provider_success_unfinalized']).gte('created_at', payout.approved_at);
    if (refundsError) throw new Error(`refunds_read_failed: ${refundsError.message}`);
    for (const r of (refunds ?? []) as { id: string; payment_id: string }[]) {
      const { data: pay } = await service.from('payments').select('currency').eq('id', r.payment_id).single();
      if (pay?.currency !== payout.currency) continue;
      const { data: marked } = await service.from('payout_email_marks').select('id')
        .eq('refund_id', r.id).in('kind', ['W13', 'N32', 'debt_checked']).limit(1);
      if (marked && marked.length > 0) continue;
      if (answer === 'sent') await sendRefundDebtEmail(service, r.id);
      else await recordChecked(service, r.id, payout.business_id, payout.currency);
    }
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'refund.held_back_debt_email' }, extra: { payout_id: payoutId } });
    logger.error('[REFUND] Held-back debt emails not checked', { payout_id: payoutId, error: (err as Error).message });
  }
}

/** W10, once per stopped payout, after its rebuild. */
export async function sendPayoutChangedEmails(
  service: SupabaseClient, cause: { refundId: string } | { eventId: string }, outcomes: RebuildOutcome[],
): Promise<EmailResult[]> {
  if (!payoutsOn() || outcomes.length === 0) return [];
  const results: EmailResult[] = [];
  try {
    // A refund that was declined or failed made no refund: the payout comes back unchanged, no W10.
    const went = 'refundId' in cause
      ? (await service.from('refunds').select('status, created_at').eq('id', cause.refundId).single()).data
      : (await service.from('outside_refund_events').select('state, created_at').eq('id', cause.eventId).single()).data;
    if (!went || ('status' in went ? went.status !== 'success' : went.state !== 'recorded')) return outcomes.map(() => 'skipped');
    // B20: a payout stopped while payouts were off never gets a W10 later. Payouts are "on" from
    // the switch-on run (its claimed_at); the stop happened when its refund or outside event did.
    const { data: run } = await service.from('payout_email_marks').select('claimed_at').eq('kind', 'switch_on_run').limit(1);
    const switchedOn = (run as { claimed_at: string }[] | null)?.[0]?.claimed_at;
    if (!switchedOn || Date.parse(went.created_at as string) < Date.parse(switchedOn)) return outcomes.map(() => 'skipped');
    for (const o of outcomes) {
      try {
        // "Waiting" because this week already has a payout: nothing changed for the shop.
        if (o.result === 'waiting' && o.reason === 'week_exists') { results.push('skipped'); continue; }
        const { data: stopped, error } = await service.from('business_payouts')
          .select('id, business_id, currency, net_amount').eq('id', o.stopped_payout_id).single();
        if (error || !stopped) throw new Error(`stopped_payout_read_failed: ${error?.message}`);
        let newAmount: string | null = null;
        if (o.payout_id) {
          const { data: rebuilt, error: rebuiltErr } = await service.from('business_payouts').select('net_amount').eq('id', o.payout_id).single();
          if (rebuiltErr || !rebuilt) throw new Error(`rebuilt_payout_read_failed: ${rebuiltErr?.message}`);
          newAmount = money(rebuilt.net_amount, stopped.currency);
        }
        const contact = await shopContact(service, stopped.business_id);
        if (!contact) { results.push('skipped'); continue; }
        const email = w10Email(contact.shop.name, money(stopped.net_amount, stopped.currency), newAmount);
        results.push(await sendOnce(service,
          { p_kind: 'W10', p_refund_id: null, p_business_id: stopped.business_id, p_currency: stopped.currency, p_payout_id: stopped.id },
          contact.email, email.text, email.subject));
      } catch (err) {
        results.push('failed');
        Sentry.captureException(err, { tags: { op: 'payout.changed_email' }, extra: { stopped_payout_id: o.stopped_payout_id } });
      }
    }
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'payout.changed_email' } });
    logger.error('[PAYOUT] Payout-changed emails skipped after an error', { error: (err as Error).message });
  }
  return results;
}

/**
 * The switch-on emails (F62, B30): at most one per owing shop and currency,
 * for the refunds made while payouts were off. Called by every weekly run once
 * payouts are on, but runs once ever: the first run claims the platform
 * switch_on_run mark (atomic, never retried) and stamps it when finished; every
 * later run finds it and sends nothing. The per-shop switch_on mark keeps each
 * shop and currency to one email even inside that run.
 */
export async function sendSwitchOnEmails(service: SupabaseClient): Promise<{ ran: boolean; sent: number; skipped: number; failed: number }> {
  const tally = { ran: false, sent: 0, skipped: 0, failed: 0 };
  if (!payoutsOn()) return tally;
  let runMark: string;
  let shops: Awaited<ReturnType<typeof shopFigures>>;
  try {
    const { data, error } = await service.rpc('svc_claim_email_mark', {
      p_kind: 'switch_on_run', p_refund_id: null, p_business_id: null, p_currency: null, p_payout_id: null,
    });
    if (error) throw new Error(`switch_on_run_claim_failed: ${error.message}`);
    const claim = data as { status?: string; mark_id?: string } | null;
    // Already run (or running elsewhere): later runs never send switch-on emails.
    if (claim?.status !== 'claimed' || !claim.mark_id) return tally;
    runMark = claim.mark_id;
    tally.ran = true;
    shops = await shopFigures(service, { onlySplit: false });
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'payout.switch_on_email' } });
    tally.failed += 1;
    return tally;
  }
  for (const s of shops) {
    if ('refused' in s || s.debt <= 0 || s.payout_mode === 'direct_split') continue;
    try {
      const { data, error } = await service.rpc('svc_switch_on_email', { p_business_id: s.business_id, p_currency: s.currency });
      if (error) throw new Error(`switch_on_email_failed: ${error.message}`);
      const d = data as { kind: 'W13' | 'N32' | 'N36' | null; refund_amount?: number; debt?: number; fee?: number; count?: number; total_fee?: number } | null;
      if (!d?.kind) { tally.skipped += 1; continue; }
      const contact = await shopContact(service, s.business_id);
      if (!contact) { tally.skipped += 1; continue; }
      const text = d.kind === 'W13' ? w13Text(money(d.refund_amount, s.currency), money(d.debt, s.currency))
        : d.kind === 'N32' ? n32Text(money(d.refund_amount, s.currency), money(d.fee, s.currency))
          : n36Text(Number(d.count), money(d.total_fee, s.currency));
      const r = await sendOnce(service, { p_kind: 'switch_on', p_refund_id: null, p_business_id: s.business_id, p_currency: s.currency }, contact.email, text);
      tally[r === 'sent' || r === 'failed' ? r : 'skipped'] += 1;
    } catch (err) {
      tally.failed += 1;
      Sentry.captureException(err, { tags: { op: 'payout.switch_on_email' }, extra: { business_id: s.business_id, currency: s.currency } });
    }
  }
  // When the run finished (claimed_at is when it started).
  await service.rpc('svc_stamp_email_mark', { p_mark_id: runMark });
  return tally;
}
