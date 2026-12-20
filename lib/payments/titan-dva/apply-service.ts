import type { SupabaseClient } from '@supabase/supabase-js';
import { rpcWithLockRetry } from '../late-payment-record';
import { processTitanDvaNotice } from './notice-service';
import { finalizeTitanDvaPayment } from './finalization-service';

export interface TitanDvaReceiptClaim {
  transferId: string;
  eventId: string;
  claimToken: string;
}

/** Apply the durable receipt, then acknowledge its exact webhook claim. */
export async function applyTitanDvaReceipt(db: SupabaseClient, claim: TitanDvaReceiptClaim, sweep = false): Promise<boolean> {
  const { transferId, eventId, claimToken } = claim;
  const release = async () => {
    try { await db.rpc('fail_webhook_event', { p_event_id: eventId, p_claim_token: claimToken, p_error: 'dva_apply_retry' }); }
    catch { /* Recovery may reclaim the durable receipt after the M362 lease. */ }
  };
  try {
    let result = await rpcWithLockRetry(db, 'svc_dva_apply_verified_transfer', { p_transfer_id: transferId });
    if (result.error || !result.data) {
      result = await rpcWithLockRetry(db, 'svc_dva_review_failed_apply', {
        p_transfer_id: transferId,
        p_reason: result.error?.message === 'dva_stage1_unexpected' ? 'stage1_unexpected' : 'could_not_apply',
        p_sweep: sweep,
      });
    }
    if (result.error || !result.data) { await release(); return false; }
    const completed = await db.rpc('svc_dva_complete_receipt_claim', {
      p_transfer_id: transferId, p_event_id: eventId, p_claim_token: claimToken,
    });
    if (completed.error || completed.data !== true) { await release(); return false; }
    // Business finalization has its own durable lease/recovery path. A failed
    // finalization never rewrites the independently committed receipt or claim.
    if (result.data.status === 'applied' && typeof result.data.payment_id === 'string') {
      await finalizeTitanDvaPayment(db, result.data.payment_id);
    }
    if (result.data.status === 'late' && typeof result.data.late_payment_id === 'string') {
      try { await processTitanDvaNotice(db, result.data.late_payment_id); } catch { /* Durable notice sweep retries. */ }
    }
    return true;
  } catch {
    await release();
    return false;
  }
}

/** Recovery has the same M362 token fence; no provider call or receipt recreation. */
export async function recoverTitanDvaWork(db: SupabaseClient, domain: 'test' | 'live', integrationId: number) {
  const { data, error } = await db.rpc('svc_dva_list_recovery', {
    p_domain: domain, p_integration_id: integrationId, p_limit: 5,
  });
  if (error || !Array.isArray(data?.receipts) || !Array.isArray(data?.payments)) throw new Error('dva_recovery_unavailable');
  let receipts = 0;
  let payments = 0;
  for (const item of data.receipts) {
    if (typeof item?.transfer_id !== 'string' || typeof item?.event_id !== 'string') continue;
    const { data: claim, error: claimError } = await db.rpc('claim_webhook_event', {
      p_event_id: item.event_id, p_gateway: 'paystack', p_event_type: 'charge.success',
    });
    if (claimError || !claim?.claimed || typeof claim.claim_token !== 'string') continue;
    if (await applyTitanDvaReceipt(db, { transferId: item.transfer_id, eventId: item.event_id, claimToken: claim.claim_token }, true)) receipts++;
  }
  for (const item of data.payments) {
    if (typeof item?.payment_id !== 'string') continue;
    const result = await finalizeTitanDvaPayment(db, item.payment_id, true);
    if (result.stages.businessFinalized) payments++;
  }
  return { receipts, payments };
}
