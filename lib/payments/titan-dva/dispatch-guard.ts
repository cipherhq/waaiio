import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Serialize a new ordinary order payment with the authoritative DVA receipt
 * decision. When supplied, the durable payment ID is claimed in the same
 * transaction; non-order payment callers retain their existing state machine.
 */
export async function admitOrderPaymentDispatch(
  db: SupabaseClient,
  businessId: string | undefined,
  orderId: string,
  paymentId?: string,
): Promise<boolean> {
  if (!businessId) return false;
  try {
    const {data, error} = await db.rpc('svc_dva_admit_order_payment_dispatch', {
      p_business_id: businessId, p_order_id: orderId, p_payment_id: paymentId ?? null,
    });
    return !error && data?.status === 'authorized';
  } catch { return false; }
}
