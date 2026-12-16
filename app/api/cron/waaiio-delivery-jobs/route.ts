/**
 * Waaiio Delivery PR-5a: the per-minute timer for pool jobs (M617). It keeps running while waaiio_delivery_enabled is
 * off, so jobs that already exist finish (default awaiting the Owner's decision): the database starts no new pool work
 * while the switch is off (no release, offer or Accept; private.wdj_on), but the deadlines, the customer's choice, the
 * fee refunds they ask for and the messages still go. With no pool job, a run is one empty list. Each run, inside the
 * time budget:
 *   1. ticks due pool jobs (release, release deadline, the 30-minute rule, desk close, the 2-hour choice default,
 *      goods-back waits) and creates the job of a paid order that has none yet (the order watch normally does);
 *   2. sends the automatic delivery-fee refunds the job's outcome asked for (sendDeliveryRefund: claimed once, sent
 *      once, the customer told with W-D30);
 *   3. sends what the pool outbox holds.
 * Maintenance pauses the release timers in the database itself (AT-20b).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { drainPoolOutbox, waaiioDeliveryOn } from '@/lib/waaiio-delivery/jobs/sender';
import { sendDeliveryRefund } from '@/lib/waaiio-delivery/refunds';

export const maxDuration = 60;

const BUDGET_MS = 45_000;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const started = Date.now();
  try {
    const db = createServiceClient();
    const enabled = await waaiioDeliveryOn(db);
    const { data: due, error: dueErr } = await db.rpc('svc_wdj_due', { p_limit: 200 });
    if (dueErr) throw dueErr;
    let ticked = 0;
    let tickErrors = 0;
    for (const d of (due || []) as Array<{ kind: string; id: string }>) {
      if (Date.now() - started > BUDGET_MS / 3) break;
      const { error } = d.kind === 'order'
        ? await db.rpc('svc_wdj_reconcile', { p_order_id: d.id })
        : await db.rpc('svc_wdj_tick', { p_job_id: d.id });
      if (!error) ticked += 1;
      else {
        tickErrors += 1;
        logger.withContext({ op: 'waaiio_delivery.tick', kind: d.kind, ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Job tick failed');
      }
    }
    const { data: refunds, error: refundErr } = await db.rpc('svc_wdj_pending_refunds', { p_limit: 20 });
    if (refundErr) logger.withContext({ op: 'waaiio_delivery.pending_refunds', ...safeLogErrorContext(refundErr) }).error('[WAAIIO-DELIVERY] Refund list failed');
    let refundsSent = 0;
    for (const id of (refunds || []) as string[]) {
      if (Date.now() - started > (BUDGET_MS * 2) / 3) break;
      try {
        await sendDeliveryRefund(db, id);
        refundsSent += 1;
      } catch (err) {
        logger.withContext({ op: 'waaiio_delivery.auto_refund', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Automatic refund failed');
      }
    }
    const sent = await drainPoolOutbox(db, { limit: 100, budgetMs: Math.max(0, BUDGET_MS - (Date.now() - started)) });
    return NextResponse.json({ enabled, ticked, tickErrors, refundsSent, ...sent });
  } catch (err) {
    logger.withContext({ op: 'waaiio_delivery.cron', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Timer run failed');
    return NextResponse.json({ error: 'Waaiio Delivery run could not complete' }, { status: 503 });
  }
}
