/**
 * F39: when a shop marks orders Ready, dispatch runs first (svc_dispatch_reconcile releases or creates the
 * job under the order lock), and today's "ready for pickup" customer text is not sent for an order that now
 * has a live job: the rider is coming, and the customer hears from the dispatch updates instead.
 * Off (returns no ids) while rider_dispatch_enabled is off. Never throws.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';
import { drainDispatchOutbox } from '@/lib/rider-dispatch/outbox';

// A live job (scheduled included), or one just created for a dispatch-eligible order that found no rider yet
// (no_rider: the shop is asked to act; the order is still a delivery, so "ready for pickup" would be wrong).
const DISPATCHED = ['scheduled', 'searching', 'offered', 'accepted', 'picked_up', 'awaiting_code', 'no_rider'];

/** The order ids (of those just marked Ready) whose ready text must not be sent. */
export async function dispatchAfterReady(db: SupabaseClient, businessId: string, orderIds: string[]): Promise<Set<string>> {
  const skip = new Set<string>();
  if (!orderIds.length) return skip;
  try {
    if (!(await riderDispatchOn(db))) return skip;
    for (const id of orderIds) {
      const { error } = await db.rpc('svc_dispatch_reconcile', { p_order_id: id });
      if (error) logger.withContext({ op: 'rider_dispatch.ready_reconcile', ...safeLogErrorContext(error) }).warn('[RIDER-DISPATCH] Reconcile failed');
    }
    const { data, error } = await db.from('delivery_jobs').select('order_id')
      .eq('business_id', businessId).in('order_id', orderIds).in('status', DISPATCHED);
    if (error) {
      // The batch read failed: each order is asked on its own, so one bad read never holds back every
      // order's "ready for pickup" text. An order whose own read fails too is treated as dispatched (the
      // dispatch updates cover it).
      logger.withContext({ op: 'rider_dispatch.ready_jobs_read', ...safeLogErrorContext(error) }).warn('[RIDER-DISPATCH] Ready jobs read failed; reading per order');
      for (const id of orderIds) {
        const one = await db.from('delivery_jobs').select('order_id')
          .eq('business_id', businessId).eq('order_id', id).in('status', DISPATCHED).limit(1);
        if (one.error || (one.data || []).length) skip.add(id);
      }
    } else {
      for (const r of (data || []) as Array<{ order_id: string }>) skip.add(r.order_id);
    }
    if (skip.size) await drainDispatchOutbox(db, { limit: 50, budgetMs: 8_000 });
  } catch (err) {
    logger.withContext({ op: 'rider_dispatch.ready', ...safeLogErrorContext(err) }).error('[RIDER-DISPATCH] Ready step failed');
  }
  return skip;
}
