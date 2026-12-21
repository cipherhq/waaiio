import type { SupabaseClient } from '@supabase/supabase-js';
import type { OutboxRow } from './outbox';
import { logger } from '@/lib/logger';

export function customerDispatchClaim(row: OutboxRow) {
  if (row.kind !== 'customer_on_the_way' || !row.business_id || !row.order_id || !row.job_id || !row.claimed_until) return null;
  return { id: row.id, business: row.business_id, order: row.order_id, job: row.job_id, step: row.step,
    rowRecipient: row.recipient_phone, attempts: row.attempts, lease: row.claimed_until };
}

/** Only the current server-authoritative lease can settle an unfenced notice. */
export async function settleCustomerDispatch(db: SupabaseClient, row: OutboxRow,
  action: 'done' | 'retry' | 'release' | 'exhausted_expired_unfenced', note?: string): Promise<boolean> {
  const claim = customerDispatchClaim(row);
  if (!claim) return false;
  const { data, error } = await db.rpc('svc_dispatch_customer_on_way_settle_unfenced', {
    p_id: claim.id, p_business: claim.business, p_order: claim.order, p_job: claim.job, p_step: claim.step,
    p_recipient: claim.rowRecipient, p_attempts: claim.attempts, p_lease: claim.lease, p_action: action, p_note: note ?? null,
  });
  if (error) logger.warn('[RIDER-DISPATCH] Customer notice claim settlement not verified');
  return !error && data === true;
}

/** Surface stranded fifth claims as uncertain, without a sixth provider attempt. */
export async function settleExpiredCustomerDispatches(db: SupabaseClient, source: 'shop_order' | 'pool_order',
  limit: number, deadline: number): Promise<number> {
  if (Date.now() >= deadline) return 0;
  try {
    const { data, error } = await db.rpc('svc_dispatch_customer_on_way_expired', { p_source: source, p_limit: Math.min(limit,50) });
    if (error || !Array.isArray(data)) return 0;
    let settled = 0;
    for (const row of data as OutboxRow[]) {
      if (Date.now() >= deadline) break;
      if (await settleCustomerDispatch(db, row, 'exhausted_expired_unfenced')) settled++;
    }
    if (settled) logger.withContext({ op: 'customer_dispatch.exhausted', source, count: settled }).warn('[RIDER-DISPATCH] Expired notices closed with unproven outcome');
    return settled;
  } catch {
    logger.warn('[RIDER-DISPATCH] Expired customer notice scan not verified');
    return 0;
  }
}
