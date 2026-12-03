import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createCronLogger } from '@/lib/observability/cron';
import { dispatchApprovedRefund, finishUnfinishedRefund } from '@/lib/payments/refund-handler';
import { rebuildStoppedPayouts } from '@/lib/payouts/rebuild';
import { ensurePayoutsOn, recheckUncheckedRefunds, retryUnsentMarks, sendSwitchOnEmails } from '@/lib/payouts/refund-emails';

/**
 * GET /api/cron/refund-hourly (refund fix PR 7a; r7 F50, F52, F68, R2)
 *
 * Every hour at :20 (vercel.json). Each item stands alone: one item's error is
 * reported and the run goes on (F29). At most PER_STEP items per step, oldest first.
 *  a. Unfinished at the provider (pending, or unknown, with a provider refund id):
 *     the provider is asked (read only) and the refund finished if it now knows.
 *     Nothing is ever sent to the provider again by this job (F52).
 *  b. Confirmed by the provider but not recorded: recorded.
 *  c. Approved but not sent for 15 minutes: sent (F68).
 *  d. Outside refund events waiting for an in-app refund: matched again; one that
 *     became reported stops its payouts (the database step) and they are rebuilt.
 *  e. Emails: the switch-on time and run, refunds whose debt check was refused,
 *     and the one retry of an email that was not sent.
 * Refunds waiting for approval, declined ones and reported events are never touched.
 * Each refund is claimed or locked by its own database step, so a second worker
 * running at the same time finds it already moved.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const PER_STEP = 25;
const APPROVED_UNSENT_AFTER_MS = 15 * 60 * 1000;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const cron = createCronLogger('refund-hourly');
  cron.started();
  const service = createServiceClient();
  const totals = { finished: 0, not_finished: 0, dispatched: 0, rematched: 0, rebuilt: 0, errors: 0 };
  const failed = (step: string, err: unknown, extra: Record<string, unknown>) => {
    totals.errors++;
    Sentry.captureException(err, { tags: { cron: `refund-hourly.${step}` }, extra });
  };

  try {
    // The switch-on time is claimed by the first run with payouts on (no-op while off).
    await ensurePayoutsOn(service).catch((err) => failed('payouts_on', err, {}));

    // a + b. Unfinished refunds the provider can be asked about, or already confirmed.
    const [asked, confirmed] = await Promise.all([
      service.from('refunds').select('id').in('status', ['provider_pending', 'provider_ambiguous'])
        .not('provider_refund_id', 'is', null).order('created_at', { ascending: true }).limit(PER_STEP),
      service.from('refunds').select('id').eq('status', 'provider_success_unfinalized')
        .order('created_at', { ascending: true }).limit(PER_STEP),
    ]);
    if (asked.error) failed('unfinished_read', asked.error, {});
    if (confirmed.error) failed('confirmed_read', confirmed.error, {});
    for (const r of [...(confirmed.data ?? []), ...(asked.data ?? [])] as { id: string }[]) {
      try {
        const out = await finishUnfinishedRefund(r.id);
        if (out.success) totals.finished++; else totals.not_finished++;
      } catch (err) { failed('finish', err, { refund_id: r.id }); }
    }

    // c. Approved, not sent for 15 minutes (F68): sent once; the dispatch claim keeps it to one worker.
    const cutoff = new Date(Date.now() - APPROVED_UNSENT_AFTER_MS).toISOString();
    const approved = await service.from('refunds').select('id').eq('status', 'pending')
      .not('approved_at', 'is', null).lt('approved_at', cutoff).is('dispatched_at', null)
      .order('approved_at', { ascending: true }).limit(PER_STEP);
    if (approved.error) failed('approved_read', approved.error, {});
    for (const r of (approved.data ?? []) as { id: string }[]) {
      try { await dispatchApprovedRefund(r.id); totals.dispatched++; } catch (err) { failed('dispatch', err, { refund_id: r.id }); }
    }

    // d. Deferred outside refund events, per payment (the database step locks the shop).
    const deferred = await service.from('outside_refund_events').select('id, payment_id').eq('state', 'deferred')
      .order('created_at', { ascending: true }).limit(PER_STEP);
    if (deferred.error) failed('deferred_read', deferred.error, {});
    const byPayment = new Map<string, string[]>();
    for (const e of (deferred.data ?? []) as { id: string; payment_id: string }[]) {
      byPayment.set(e.payment_id, [...(byPayment.get(e.payment_id) ?? []), e.id]);
    }
    for (const [paymentId, eventIds] of byPayment) {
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
      } catch (err) { failed('rematch', err, { payment_id: paymentId }); }
    }

    // e. Emails. Each step stands alone; a failed read is reported and the next step runs.
    const switchOn = await sendSwitchOnEmails(service);
    const rechecked = await recheckUncheckedRefunds(service).catch((err) => { failed('recheck', err, {}); return null; });
    const retried = await retryUnsentMarks(service).catch((err) => { failed('retry', err, {}); return null; });

    cron.completed({ successCount: totals.finished + totals.dispatched, skippedCount: totals.not_finished, failureCount: totals.errors });
    return NextResponse.json({ ...totals, switch_on_emails: switchOn, rechecked, retried });
  } catch (error) {
    cron.failed(error, { failureCount: totals.errors });
    Sentry.captureException(error, { tags: { cron: 'refund-hourly' } });
    return NextResponse.json({ error: 'Refund hourly check failed' }, { status: 500 });
  }
}
