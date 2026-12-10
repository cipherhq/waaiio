/**
 * Rider dispatch slice C: the per-minute timer (S8, S26). Off (one setting read) while rider_dispatch_enabled
 * is off. Each run, inside the time budget:
 *   1. ticks jobs that are due (release at release_at, offer timeouts, delivery-code timeouts);
 *   2. ticks shifts (23-hour reminder, 24-hour end, removed / blocked / suspended / plan / dispatch off);
 *   3. queues the customer check-in for windows closing in 15–20 minutes (F74);
 *   4. sends what the outbox holds.
 * Maintenance postpones dispatch work in the database functions themselves.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';
import { drainDispatchOutbox } from '@/lib/rider-dispatch/outbox';
import { queueCheckIns } from '@/lib/rider-dispatch/customer-updates';

export const maxDuration = 60;

const BUDGET_MS = 45_000;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const started = Date.now();
  try {
    const db = createServiceClient();
    if (!(await riderDispatchOn(db))) return NextResponse.json({ enabled: false });
    const { data: due, error: dueErr } = await db.rpc('svc_dispatch_due_jobs', { p_limit: 200 });
    if (dueErr) throw dueErr;
    let ticked = 0;
    let tickErrors = 0;
    for (const jobId of (due || []) as string[]) {
      if (Date.now() - started > BUDGET_MS / 3) break;
      const { error } = await db.rpc('svc_dispatch_tick_job', { p_job_id: jobId });
      if (!error) ticked += 1;
      else {
        tickErrors += 1;
        logger.withContext({ op: 'rider_dispatch.tick_job', ...safeLogErrorContext(error) }).error('[RIDER-DISPATCH] Job tick failed');
      }
    }
    const { data: shifts, error: shiftsErr } = await db.rpc('svc_dispatch_tick_shifts');
    if (shiftsErr) logger.withContext({ op: 'rider_dispatch.tick_shifts', ...safeLogErrorContext(shiftsErr) }).error('[RIDER-DISPATCH] Shift tick failed');
    const resolver = new ChannelResolver(db);
    // Check-ins get at most a third of the run, so the drain always has time left.
    const checkIns = await queueCheckIns(db, resolver, Date.now(), BUDGET_MS / 3);
    const sent = await drainDispatchOutbox(db, { limit: 100, budgetMs: Math.max(5_000, BUDGET_MS - (Date.now() - started)), resolver });
    return NextResponse.json({ enabled: true, ticked, tickErrors, shiftsEnded: shifts ?? 0, checkIns, ...sent });
  } catch (err) {
    logger.withContext({ op: 'rider_dispatch.cron', ...safeLogErrorContext(err) }).error('[RIDER-DISPATCH] Timer run failed');
    return NextResponse.json({ error: 'Rider dispatch run could not complete' }, { status: 503 });
  }
}
