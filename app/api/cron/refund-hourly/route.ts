import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createCronLogger } from '@/lib/observability/cron';
import { dispatchApprovedRefund, finishUnfinishedRefund, settleCutOffApprovedRefund } from '@/lib/payments/refund-handler';
import { rebuildStoppedPayouts } from '@/lib/payouts/rebuild';
import { ensurePayoutsOn, RECHECK_AFTER_MS, recheckUncheckedRefunds, retryUnsentMarks, sendSwitchOnEmails } from '@/lib/payouts/refund-emails';
import { sendStuckRefundRequestAlerts } from '@/lib/payments/refund-approval-notify';
import { recheckDeliveryRefund } from '@/lib/waaiio-delivery/refunds';
import { alertPromotedEvents } from '@/lib/payments/outside-refund-pickup';

/**
 * GET /api/cron/refund-hourly (refund fix PR 7a; r7 F50, F52, F68, R2)
 *
 * Every hour at :20 (vercel.json). Each item stands alone: one item's error is
 * reported and the run goes on (F29). No new item starts after BUDGET_MS, so the
 * run ends inside its limit; what is left waits for the next run.
 *  c. Approved but not sent for 15 minutes: sent (F68). First, so a slow provider
 *     read never delays a refund the shop is waiting for. An approved refund whose
 *     send was cut off (claimed over 15 minutes ago, no answer) is never sent again
 *     where repeating is unsafe: it becomes outcome-unknown and is listed (F52).
 *  a. Unfinished at the provider (pending, or unknown, with a provider refund id):
 *     the provider is asked (read only) and the refund finished if it now knows.
 *     Nothing is ever sent to the provider again by this step (F52).
 *  b. Confirmed by the provider but not recorded: recorded.
 *  a'. Waaiio Delivery refunds (M609) left pending by Paystack, with its refund id: asked again, read only, and
 *     finished if it now knows (least recently changed first). Never sent again.
 *  d. Outside refund events waiting for an in-app refund: for each payment with
 *     no in-app refund still active, matched again; an event that became
 *     reported stops its payouts (the database step) and they are rebuilt.
 *  e. Emails: refunds whose debt check was refused, the one retry of an email that
 *     was not sent, then the switch-on run (last, with its own deadline: it reads
 *     every shop's figures, so it can never starve the other two).
 *  f. Customer refund requests held "Refund in progress" for more than 15 minutes:
 *     one email each to the admin inbox (Owner D3, 2026-12-07). Read only; they are
 *     fixed by hand. Its email key keeps it to about one a day while still stuck.
 *     Runs before e's switch-on run, which reads every shop and must not starve it.
 * Rotation: every item a step looks at is stamped (checked_at, M581) and the
 * steps read the least recently checked first, skipping items checked within the
 * last 50 minutes (so every hourly run sees each one again), so items that stay
 * unresolved can never hold back the rest.
 * Refunds waiting for approval, declined ones and reported events are never touched.
 * Each refund is claimed or locked by its own database step, so a second worker
 * running at the same time finds it already moved.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const PER_STEP = 25;
const BUDGET_MS = 40_000;
const APPROVED_UNSENT_AFTER_MS = 15 * 60 * 1000;
/** An in-app refund on the payment still in progress (as private.payment_has_active_refund, M572). */
const ACTIVE_REFUND = ['pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'];

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const started = Date.now();
  const inTime = () => Date.now() - started < BUDGET_MS;
  const cron = createCronLogger('refund-hourly');
  cron.started();
  const service = createServiceClient();
  const totals = { finished: 0, not_finished: 0, dispatched: 0, cut_off_listed: 0, rematched: 0, rebuilt: 0, errors: 0, out_of_time: false };
  const failed = (step: string, err: unknown, extra: Record<string, unknown>) => {
    totals.errors++;
    Sentry.captureException(err, { tags: { cron: `refund-hourly.${step}` }, extra });
  };
  const notCheckedSince = `checked_at.is.null,checked_at.lt."${new Date(started - RECHECK_AFTER_MS).toISOString()}"`;
  /** Stamp one looked-at item (one at a time: one bad row never blocks the others). */
  const stamp = async (refundId: string | null, eventId: string | null) => {
    const { error } = await service.rpc('svc_mark_hourly_checked', { p_refund_ids: refundId ? [refundId] : [], p_event_ids: eventId ? [eventId] : [] });
    if (error) failed('stamp', error, { refund_id: refundId, event_id: eventId });
  };

  try {
    // The switch-on time is claimed by the first run with payouts on (no-op while off).
    await ensurePayoutsOn(service).catch((err) => failed('payouts_on', err, {}));

    // c. Approved, not sent for 15 minutes (F68): sent once; the dispatch claim keeps it to one worker.
    const cutoff = new Date(started - APPROVED_UNSENT_AFTER_MS).toISOString();
    const approved = await service.from('refunds').select('id').eq('status', 'pending')
      .not('approved_at', 'is', null).lt('approved_at', cutoff).is('dispatched_at', null).or(notCheckedSince)
      .order('checked_at', { ascending: true, nullsFirst: true }).order('approved_at', { ascending: true }).limit(PER_STEP);
    if (approved.error) failed('approved_read', approved.error, {});
    for (const r of (approved.data ?? []) as { id: string }[]) {
      if (!inTime()) break;
      try { await dispatchApprovedRefund(r.id); totals.dispatched++; } catch (err) { failed('dispatch', err, { refund_id: r.id }); }
      await stamp(r.id, null);
    }

    // c'. Approved refunds whose send was cut off (claimed, no provider answer).
    const cutOff = inTime() ? await service.from('refunds').select('id').eq('status', 'pending')
      .not('approved_at', 'is', null).not('dispatched_at', 'is', null).lt('dispatched_at', cutoff).or(notCheckedSince)
      .order('checked_at', { ascending: true, nullsFirst: true }).order('dispatched_at', { ascending: true }).limit(PER_STEP) : { data: [], error: null };
    if (cutOff.error) failed('cut_off_read', cutOff.error, {});
    for (const r of (cutOff.data ?? []) as { id: string }[]) {
      if (!inTime()) break;
      try {
        const out = await settleCutOffApprovedRefund(r.id);
        if (out.state === 'provider_ambiguous') totals.cut_off_listed++;
      } catch (err) { failed('cut_off', err, { refund_id: r.id }); }
      await stamp(r.id, null);
    }

    // a + b. Unfinished refunds the provider can be asked about, or already confirmed.
    const [confirmed, asked] = await Promise.all([
      service.from('refunds').select('id').eq('status', 'provider_success_unfinalized').or(notCheckedSince)
        .order('checked_at', { ascending: true, nullsFirst: true }).order('created_at', { ascending: true }).limit(PER_STEP),
      service.from('refunds').select('id').in('status', ['provider_pending', 'provider_ambiguous'])
        .not('provider_refund_id', 'is', null).or(notCheckedSince)
        .order('checked_at', { ascending: true, nullsFirst: true }).order('created_at', { ascending: true }).limit(PER_STEP),
    ]);
    if (confirmed.error) failed('confirmed_read', confirmed.error, {});
    if (asked.error) failed('unfinished_read', asked.error, {});
    for (const r of [...(confirmed.data ?? []), ...(asked.data ?? [])] as { id: string }[]) {
      if (!inTime()) break;
      try {
        const out = await finishUnfinishedRefund(r.id);
        if (out.success) totals.finished++; else totals.not_finished++;
      } catch (err) { failed('finish', err, { refund_id: r.id }); }
      await stamp(r.id, null);
    }

    // a'. Waaiio Delivery refunds Paystack left pending (M609): asked again, read only.
    const wdPending = inTime() ? await service.from('waaiio_delivery_refunds').select('id').in('status', ['provider_pending', 'provider_ambiguous'])
      .not('provider_refund_id', 'is', null).order('updated_at', { ascending: true }).limit(PER_STEP) : { data: [], error: null };
    if (wdPending.error) failed('delivery_refund_read', wdPending.error, {});
    for (const r of (wdPending.data ?? []) as { id: string }[]) {
      if (!inTime()) break;
      try {
        const out = await recheckDeliveryRefund(service, r.id);
        if (out.status === 'success' || out.status === 'failed') totals.finished++; else totals.not_finished++;
      } catch (err) { failed('delivery_refund', err, { refund_id: r.id }); }
    }

    // d. Deferred outside refund events, per payment with no in-app refund still active
    //    (the database step locks the shop and reports them).
    const deferred = inTime() ? await service.from('outside_refund_events').select('id, payment_id').eq('state', 'deferred').or(notCheckedSince)
      .order('checked_at', { ascending: true, nullsFirst: true }).order('created_at', { ascending: true }).limit(PER_STEP) : { data: [], error: null };
    if (deferred.error) failed('deferred_read', deferred.error, {});
    const byPayment = new Map<string, string[]>();
    for (const e of (deferred.data ?? []) as { id: string; payment_id: string }[]) {
      byPayment.set(e.payment_id, [...(byPayment.get(e.payment_id) ?? []), e.id]);
    }
    const busy = new Set<string>();
    if (byPayment.size > 0) {
      const { data: active, error } = await service.from('refunds').select('payment_id').in('payment_id', [...byPayment.keys()]).in('status', ACTIVE_REFUND);
      if (error) failed('active_read', error, {});
      for (const r of (active ?? []) as { payment_id: string }[]) busy.add(r.payment_id);
      if (error) for (const id of byPayment.keys()) busy.add(id); // unknown: leave them for the next run
    }
    for (const [paymentId, eventIds] of byPayment) {
      if (!inTime()) break;
      if (!busy.has(paymentId)) {
        try {
          const { data: n, error } = await service.rpc('svc_rematch_outside_events', { p_payment_id: paymentId });
          if (error) throw new Error(`rematch_failed: ${error.message}`);
          totals.rematched += Number(n ?? 0);
          const { data: reported, error: readErr } = await service.from('outside_refund_events').select('id')
            .in('id', eventIds).eq('state', 'reported');
          if (readErr) throw new Error(`reported_read_failed: ${readErr.message}`);
          for (const e of (reported ?? []) as { id: string }[]) {
            await rebuildStoppedPayouts(service, { eventId: e.id });
            totals.rebuilt++;
          }
          // B5: staff hear about each newly reported event (a repeat of a store-time alert shares its idempotency key).
          await alertPromotedEvents(service, ((reported ?? []) as { id: string }[]).map(e => e.id));
        } catch (err) { failed('rematch', err, { payment_id: paymentId }); }
      }
      for (const id of eventIds) await stamp(null, id);
    }

    // e. Emails. Each step stands alone; a failed read is reported and the next step runs.
    const rechecked = inTime() ? await recheckUncheckedRefunds(service, 100, { deadline: started + BUDGET_MS }).catch((err) => { failed('recheck', err, {}); return null; }) : null;
    const retried = inTime() ? await retryUnsentMarks(service).catch((err) => { failed('retry', err, {}); return null; }) : null;
    // f. Stuck refund requests: reported to admins, never changed (Owner D3). Before the switch-on run.
    const stuck = inTime() ? await sendStuckRefundRequestAlerts(service, { deadline: started + BUDGET_MS, now: started }) : null;
    if (stuck?.failed) totals.errors += stuck.failed;
    const switchOn = inTime() ? await sendSwitchOnEmails(service, { deadline: started + BUDGET_MS }) : null;
    totals.out_of_time = !inTime();

    cron.completed({ successCount: totals.finished + totals.dispatched, skippedCount: totals.not_finished, failureCount: totals.errors });
    return NextResponse.json({ ...totals, switch_on_emails: switchOn, rechecked, retried, stuck_requests_alerted: stuck?.alerted ?? null });
  } catch (error) {
    cron.failed(error, { failureCount: totals.errors });
    Sentry.captureException(error, { tags: { cron: 'refund-hourly' } });
    return NextResponse.json({ error: 'Refund hourly check failed' }, { status: 500 });
  }
}
