/**
 * Shop-owner emails about refunds and payouts (refund fix PR 6a and 7a;
 * approved words W10, W13, N32, N36, N14).
 *
 * - W13 / N32: once per refund that created or deepened a debt, as soon as the
 *   provider has accepted it (F62). The database decides which one
 *   (svc_refund_debt_email): W13 when the refunded sale had been paid out, N32
 *   when the whole debt is fee-only; otherwise none.
 * - N14 "approved": once per approved refund, when the provider accepts it,
 *   whoever sent it (the decide route, the shop's "Refund" again, the hourly job).
 * - W10: once per payout a refund stopped, after the rebuild, only when the
 *   refund went through (a declined or failed refund made no refund).
 * - Switch-on: one run, once payouts are on, sends at most one email per owing
 *   shop and currency (W13, N32 or N36) for the refunds made before payouts were
 *   switched on, and marks each refund it names.
 *
 * The switch-on time is the platform payouts_on mark: the first code path that
 * sees ENABLE_PAYOUTS on claims it (atomically, once). Refunds and events after
 * it get their emails when they happen; refunds before it belong to the
 * switch-on email. The two sets cannot overlap.
 *
 * Each email claims its mark first (svc_claim_email_mark, F63), saves its
 * subject and text on the mark (never the recipient's address), is sent once,
 * then the mark is stamped, so two workers never both send. An email that
 * failed is sent again once, after an hour, from the saved subject and text
 * (retryUnsentMarks, the hourly job), to the recipient looked up afresh.
 * Nothing payout-related is sent or claimed while ENABLE_PAYOUTS is not 'true'
 * (B20), and never to a shop on split payments (F66). These functions never
 * throw: a refund or a payout run never fails because of an email.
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

/** The admin inbox for admin alerts (N24, B31). */
const ADMIN_INBOX = 'hello@waaiio.com';
/** Kinds that are real emails (a retry resends them); the rest are records. */
const EMAIL_KINDS = ['W13', 'N32', 'N24', 'switch_on', 'W10', 'N14'];
/** Kinds that close a refund for the debt emails: it got one, or was checked. */
const DEBT_DONE_KINDS = ['W13', 'N32', 'debt_checked'];

export function payoutsOn(): boolean {
  return process.env.ENABLE_PAYOUTS === 'true';
}

type Mark = { p_kind: string; p_refund_id: string | null; p_business_id: string | null; p_currency: string | null; p_payout_id?: string | null };
type Claim = { status?: string; mark_id?: string; claimed_at?: string; payload?: { subject: string; text: string } | null; retry?: boolean };

async function claim(service: SupabaseClient, mark: Mark): Promise<Claim> {
  const { data, error } = await service.rpc('svc_claim_email_mark', { ...mark, p_payout_id: mark.p_payout_id ?? null });
  if (error) throw new Error(`email_mark_claim_failed: ${error.message}`);
  return (data ?? {}) as Claim;
}

/** A record, not an email: claimed and stamped at once. */
async function record(service: SupabaseClient, mark: Mark): Promise<void> {
  const c = await claim(service, mark);
  if (c.status === 'claimed' && c.mark_id) await service.rpc('svc_stamp_email_mark', { p_mark_id: c.mark_id });
}

/**
 * The switch-on time (ms), or null while payouts are off. The first caller with
 * payouts on claims the platform payouts_on mark; its claimed_at is the time.
 */
export async function ensurePayoutsOn(service: SupabaseClient): Promise<number | null> {
  if (!payoutsOn()) return null;
  const c = await claim(service, { p_kind: 'payouts_on', p_refund_id: null, p_business_id: null, p_currency: null });
  if (c.status === 'claimed' && c.mark_id) await service.rpc('svc_stamp_email_mark', { p_mark_id: c.mark_id });
  if (c.claimed_at) return Date.parse(c.claimed_at);
  const { data } = await service.from('payout_email_marks').select('claimed_at').eq('kind', 'payouts_on').limit(1);
  const at = (data as { claimed_at: string }[] | null)?.[0]?.claimed_at;
  if (!at) throw new Error('payouts_on_unreadable');
  return Date.parse(at);
}

type Shop = { name: string; owner_id: string | null; payout_mode: string | null };

async function shopOwner(service: SupabaseClient, businessId: string): Promise<{ shop: Shop; email: string }> {
  const { data: shop, error } = await service.from('businesses').select('name, owner_id, payout_mode').eq('id', businessId).single();
  if (error || !shop) throw new Error(`shop_read_failed: ${error?.message ?? 'not found'}`);
  const s = shop as Shop;
  if (!s.owner_id) throw new Error('shop_owner_missing');
  const { data: owner } = await service.from('profiles').select('email').eq('id', s.owner_id).single();
  if (!owner?.email) throw new Error('shop_owner_email_missing');
  return { shop: s, email: owner.email as string };
}

/** The shop owner for a payout email, or null for a shop on split payments (F66: no W10, W13, N32). */
async function shopContact(service: SupabaseClient, businessId: string): Promise<{ shop: Shop; email: string } | null> {
  const c = await shopOwner(service, businessId);
  return c.shop.payout_mode === 'direct_split' ? null : c;
}

function emailParts(text: string, subject?: string) {
  return { subject: (subject ?? text).replace(/[\r\n]+/g, ' ').slice(0, 200), html: wrap(p(esc(text))) };
}

/** Claim the mark, save the email on it, send once, then stamp it. The text is the whole email and its subject unless a subject is given. */
async function sendOnce(service: SupabaseClient, mark: Mark, to: string, text: string, subject?: string): Promise<EmailResult> {
  const c = await claim(service, mark);
  if (c.status !== 'claimed' || !c.mark_id) return 'skipped';
  const parts = emailParts(text, subject);
  await service.rpc('svc_set_email_mark_payload', { p_mark_id: c.mark_id, p_subject: parts.subject, p_text: text });
  // One send per claim: retries are the mark's own (once, after an hour), never inside one claim.
  const result = await sendEmail({ to, ...parts, noRetry: true });
  if (!result.success) return 'failed'; // retried once after an hour from the saved email (retryUnsentMarks)
  await service.rpc('svc_stamp_email_mark', { p_mark_id: c.mark_id });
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
/** N14 "approved" (approved words; the sentence is the whole email and its subject). */
export function n14ApprovedText(amount: string): string {
  return `Your refund of ${amount} was approved and sent to your customer.`;
}
/** W10 (approved words): subject and text; without a new payout the second sentence is the "later payout" one. */
export function w10Email(shop: string, oldAmount: string, newAmount: string | null): { subject: string; text: string } {
  const second = newAmount === null ? 'The remaining amount will be in a later payout.' : `The new amount is ${newAmount}.`;
  return {
    subject: `Your payout changed: ${shop}`,
    text: `A refund was made while your payout of ${oldAmount} was waiting. ${second} There is nothing to do.`,
  };
}

type DebtAnswer = {
  kind: 'W13' | 'N32' | null; reason?: string; refused?: string; held_by?: string[];
  business_id?: string; currency?: string; refund_amount?: number; debt?: number; fee?: number;
};

/** W13 or N32 for one refund the provider has accepted (F62). */
export async function sendRefundDebtEmail(service: SupabaseClient, refundId: string): Promise<EmailResult> {
  if (!payoutsOn()) return 'off';
  try {
    await ensurePayoutsOn(service);
    const { data, error } = await service.rpc('svc_refund_debt_email', { p_refund_id: refundId });
    if (error) throw new Error(`refund_debt_email_failed: ${error.message}`);
    const d = data as DebtAnswer | null;
    if (!d?.business_id || !d.currency) return 'skipped'; // not a refund of a held sale
    const mark = { p_refund_id: refundId, p_business_id: d.business_id, p_currency: d.currency };
    // Made before payouts were switched on: the switch-on email covers it.
    if (d.reason === 'before_payouts_on') return 'skipped';
    // Figures refused right now: nothing recorded; the hourly job checks it again.
    if (d.refused) return 'skipped';
    // Held back only by approved bank payouts waiting for their W16 answer: record which ones; the answer decides.
    if (!d.kind && d.reason === 'bank_payout_unanswered') {
      for (const payoutId of d.held_by ?? []) await record(service, { p_kind: 'debt_held', ...mark, p_payout_id: payoutId });
      return 'skipped';
    }
    if (!d.kind) { await record(service, { p_kind: 'debt_checked', ...mark }); return 'skipped'; }
    const contact = await shopContact(service, d.business_id);
    if (!contact) { await record(service, { p_kind: 'debt_checked', ...mark }); return 'skipped'; }
    const text = d.kind === 'W13'
      ? w13Text(money(d.refund_amount, d.currency), money(d.debt, d.currency))
      : n32Text(money(d.refund_amount, d.currency), money(d.fee, d.currency));
    return await sendOnce(service, { p_kind: d.kind, ...mark }, contact.email, text);
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'refund.debt_email' }, extra: { refund_id: refundId } });
    logger.error('[REFUND] Debt email not sent', { refund_id: refundId, error: (err as Error).message });
    return 'failed';
  }
}

/**
 * N14 "approved", once per approved refund, when the provider has accepted it,
 * whoever sent it. Not tied to payouts being on: N14 is about the refund.
 */
export async function sendApprovedRefundEmail(service: SupabaseClient, refundId: string): Promise<EmailResult> {
  try {
    const { data: refund, error } = await service.from('refunds')
      .select('id, amount, business_id, payment_id, status, approved_at').eq('id', refundId).single();
    if (error || !refund) throw new Error(`refund_read_failed: ${error?.message ?? 'not found'}`);
    if (!refund.approved_at || !['success', 'provider_pending', 'provider_success_unfinalized'].includes(refund.status as string)) return 'skipped';
    const { data: payment } = await service.from('payments').select('currency').eq('id', refund.payment_id).single();
    const currency = payment?.currency as string | undefined;
    if (!currency) throw new Error('payment_currency_missing');
    const owner = await shopOwner(service, refund.business_id as string);
    return await sendOnce(service, { p_kind: 'N14', p_refund_id: refundId, p_business_id: refund.business_id as string, p_currency: currency },
      owner.email, n14ApprovedText(money(refund.amount, currency)));
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'refund.approved_email' }, extra: { refund_id: refundId } });
    logger.error('[REFUND] Approved email not sent', { refund_id: refundId, error: (err as Error).message });
    return 'failed';
  }
}

/** Every email a refund gets once the provider has accepted it, on every path that finishes one. */
export async function onRefundAccepted(service: SupabaseClient, refundId: string): Promise<void> {
  await sendRefundDebtEmail(service, refundId);
  await sendApprovedRefundEmail(service, refundId);
}

/**
 * After the W16 answer for an approved bank payout (F62): the refunds that
 * payout held back (debt_held marks). "I already sent it": the sale is in a paid
 * payout now, so each gets its W13 or N32 check again (once, through the usual
 * marks; another payout may still hold it). "I have not sent it": the payout is
 * stopped and rebuilt, so no debt email is due from it; a refund no other
 * unanswered payout holds is recorded as checked.
 */
export async function sendHeldBackDebtEmails(service: SupabaseClient, payoutId: string, answer: 'sent' | 'not_sent'): Promise<void> {
  if (!payoutsOn()) return;
  try {
    const { data: held, error } = await service.from('payout_email_marks')
      .select('refund_id, business_id, currency').eq('kind', 'debt_held').eq('payout_id', payoutId);
    if (error) throw new Error(`held_marks_read_failed: ${error.message}`);
    for (const h of (held ?? []) as { refund_id: string; business_id: string; currency: string }[]) {
      if (answer === 'sent') { await sendRefundDebtEmail(service, h.refund_id); continue; }
      const { data: others } = await service.from('payout_email_marks').select('payout_id')
        .eq('kind', 'debt_held').eq('refund_id', h.refund_id).neq('payout_id', payoutId);
      const otherIds = ((others ?? []) as { payout_id: string }[]).map(o => o.payout_id);
      if (otherIds.length > 0) {
        const { data: stillWaiting } = await service.from('business_payouts').select('id')
          .in('id', otherIds).eq('status', 'approved').eq('transfer_method', 'manual_bank');
        if ((stillWaiting ?? []).length > 0) continue;
      }
      await record(service, { p_kind: 'debt_checked', p_refund_id: h.refund_id, p_business_id: h.business_id, p_currency: h.currency });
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
    // B20: a payout stopped before payouts were switched on never gets a W10 later.
    const switchedOn = await ensurePayoutsOn(service);
    if (switchedOn === null || Date.parse(went.created_at as string) < switchedOn) return outcomes.map(() => 'skipped');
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
 * The switch-on emails (F62, B30): at most one per owing shop and currency, for
 * the refunds made before payouts were switched on. The first run claims the
 * platform switch_on_run mark; until that run is stamped finished, later runs
 * carry on where it stopped (one error never loses it); once stamped, no run
 * sends switch-on emails again. The per-shop switch_on mark keeps each shop and
 * currency to one email, and the refunds an email names get their own W13 or
 * N32 mark, so nothing later emails them again.
 */
export async function sendSwitchOnEmails(service: SupabaseClient): Promise<{ ran: boolean; sent: number; skipped: number; failed: number }> {
  const tally = { ran: false, sent: 0, skipped: 0, failed: 0 };
  if (!payoutsOn()) return tally;
  let runMark: string;
  let shops: Awaited<ReturnType<typeof shopFigures>>;
  try {
    await ensurePayoutsOn(service);
    const c = await claim(service, { p_kind: 'switch_on_run', p_refund_id: null, p_business_id: null, p_currency: null });
    // Finished: later runs never send switch-on emails. Claimed or unfinished: run, or carry on.
    if (c.status === 'already_sent' || !c.mark_id) return tally;
    runMark = c.mark_id;
    tally.ran = true;
    shops = await shopFigures(service, { onlySplit: false });
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'payout.switch_on_email' } });
    tally.failed += 1;
    return tally; // not stamped: the next run carries on
  }
  for (const s of shops) {
    if ('refused' in s || s.debt <= 0 || s.payout_mode === 'direct_split') continue;
    try {
      const { data, error } = await service.rpc('svc_switch_on_email', { p_business_id: s.business_id, p_currency: s.currency });
      if (error) throw new Error(`switch_on_email_failed: ${error.message}`);
      const d = data as { kind: 'W13' | 'N32' | 'N36' | null; refund_ids?: string[]; refund_amount?: number; debt?: number; fee?: number; count?: number; total_fee?: number } | null;
      if (!d?.kind) { tally.skipped += 1; continue; }
      const contact = await shopContact(service, s.business_id);
      if (!contact) { tally.skipped += 1; continue; }
      const text = d.kind === 'W13' ? w13Text(money(d.refund_amount, s.currency), money(d.debt, s.currency))
        : d.kind === 'N32' ? n32Text(money(d.refund_amount, s.currency), money(d.fee, s.currency))
          : n36Text(Number(d.count), money(d.total_fee, s.currency));
      const r = await sendOnce(service, { p_kind: 'switch_on', p_refund_id: null, p_business_id: s.business_id, p_currency: s.currency }, contact.email, text);
      if (r === 'sent') {
        // The refunds this email names are done for the debt emails (W13 for W13, N32 for N32 and N36).
        for (const refundId of d.refund_ids ?? []) {
          await record(service, { p_kind: d.kind === 'W13' ? 'W13' : 'N32', p_refund_id: refundId, p_business_id: s.business_id, p_currency: s.currency });
        }
      }
      tally[r === 'sent' || r === 'failed' ? r : 'skipped'] += 1;
    } catch (err) {
      tally.failed += 1;
      Sentry.captureException(err, { tags: { op: 'payout.switch_on_email' }, extra: { business_id: s.business_id, currency: s.currency } });
    }
  }
  // Finished (claimed_at is when it started); from now on no run sends switch-on emails.
  await service.rpc('svc_stamp_email_mark', { p_mark_id: runMark });
  return tally;
}

/**
 * Emails whose send failed after their mark was claimed: sent again once, an
 * hour or more later, from the subject and text saved on the mark, to the
 * recipient looked up now (the shop owner, or the admin inbox for N24). A mark
 * with no saved email (claimed before refund fix PR 7a) is left listed.
 */
export async function retryUnsentMarks(service: SupabaseClient, limit = 50): Promise<{ sent: number; failed: number; no_payload: number }> {
  const tally = { sent: 0, failed: 0, no_payload: 0 };
  const { data: due, error } = await service.from('payout_email_marks')
    .select('id, kind, refund_id, business_id, currency, payout_id, payload')
    .is('sent_at', null).in('kind', EMAIL_KINDS).lt('attempts', 2)
    .lt('claimed_at', new Date(Date.now() - 3600_000).toISOString())
    .order('claimed_at', { ascending: true }).limit(limit);
  if (error) throw new Error(`unsent_marks_read_failed: ${error.message}`);
  for (const m of (due ?? []) as { id: string; kind: string; refund_id: string | null; business_id: string; currency: string; payout_id: string | null; payload: { subject: string; text: string } | null }[]) {
    try {
      if (!m.payload) { tally.no_payload += 1; continue; }
      if (!payoutsOn() && m.kind !== 'N24' && m.kind !== 'N14') continue; // payout emails wait while payouts are off (N24, N14 are not payout emails)
      const c = await claim(service, { p_kind: m.kind, p_refund_id: m.refund_id, p_business_id: m.business_id, p_currency: m.currency, p_payout_id: m.payout_id });
      if (c.status !== 'claimed' || !c.retry || !c.mark_id) continue;
      const payload = c.payload ?? m.payload;
      let to: string;
      if (m.kind === 'N24') to = ADMIN_INBOX;
      else if (m.kind === 'N14') to = (await shopOwner(service, m.business_id)).email;
      else {
        const contact = await shopContact(service, m.business_id);
        if (!contact) continue;
        to = contact.email;
      }
      const result = await sendEmail({ to, subject: payload.subject, html: wrap(p(esc(payload.text))), noRetry: true });
      if (!result.success) { tally.failed += 1; continue; }
      await service.rpc('svc_stamp_email_mark', { p_mark_id: c.mark_id });
      tally.sent += 1;
    } catch (err) {
      tally.failed += 1;
      Sentry.captureException(err, { tags: { op: 'email_mark.retry' }, extra: { mark_id: m.id } });
    }
  }
  return tally;
}

/**
 * Refunds accepted since payouts were switched on (within the last 7 days) that
 * carry no debt mark yet, for instance because the figures were refused at the
 * time: checked again (W13, N32, or recorded as checked).
 */
export async function recheckUncheckedRefunds(service: SupabaseClient, limit = 100): Promise<number> {
  const switchedOn = await ensurePayoutsOn(service);
  if (switchedOn === null) return 0;
  const since = new Date(Math.max(switchedOn, Date.now() - 7 * 86400_000)).toISOString();
  let checked = 0;
  // Paged, oldest first, so refunds that already carry a mark never hide newer ones.
  for (let from = 0; checked < limit; from += 200) {
    const { data: refunds, error } = await service.from('refunds').select('id')
      .in('status', ['success', 'provider_pending', 'provider_success_unfinalized']).gte('created_at', since)
      .order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, from + 199);
    if (error) throw new Error(`refunds_read_failed: ${error.message}`);
    const ids = ((refunds ?? []) as { id: string }[]).map((r) => r.id);
    if (ids.length === 0) break;
    const { data: marks, error: marksErr } = await service.from('payout_email_marks').select('refund_id')
      .in('refund_id', ids).in('kind', [...DEBT_DONE_KINDS, 'debt_held']);
    if (marksErr) throw new Error(`debt_marks_read_failed: ${marksErr.message}`);
    const done = new Set(((marks ?? []) as { refund_id: string }[]).map((m) => m.refund_id));
    for (const id of ids) {
      if (done.has(id) || checked >= limit) continue;
      await sendRefundDebtEmail(service, id);
      checked += 1;
    }
    if (ids.length < 200) break;
  }
  return checked;
}
