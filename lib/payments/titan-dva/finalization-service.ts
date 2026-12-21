/** DVA application worker uses the receipt-derived fee and its exact claim token. */
import type { SupabaseClient } from '@supabase/supabase-js';
import { resumeTitanDvaFinalization, resumeTitanDvaConfirmation, type PaymentLifecycleResult } from '../authority';
import { processSuccessfulPayment } from '../process-success';
import { sendProactiveConfirmation } from '../send-confirmation';

export async function finalizeTitanDvaPayment(
  db: SupabaseClient,
  paymentId: string,
  recovery = false,
): Promise<PaymentLifecycleResult> {
  const stages = { providerPaid: true, businessFinalized: false, customerConfirmed: false };
  try {
    const { data, error } = await db.rpc('svc_dva_claim_finalization', {
      p_payment_id: paymentId, p_recovery: recovery,
    });
    if (!error && data?.reason === 'already_finalized') {
      return await resumeTitanDvaConfirmation(db, paymentId, processSuccessfulPayment,
        (supabase, payment, opts) => sendProactiveConfirmation(supabase, payment, {
          logPrefix: '[DVA-FINALIZATION]', exactEntityFamily: opts?.exactEntityFamily, titanDva: true,
        }));
    }
    if (error || !data?.claimed || typeof data.claim_token !== 'string') {
      return { status: 'processing', retryable: true, reason: 'dva_finalization_not_claimed', stages };
    }
    return await resumeTitanDvaFinalization(db, paymentId, data.claim_token,
      processSuccessfulPayment,
      (supabase, payment, opts) => sendProactiveConfirmation(supabase, payment, {
        logPrefix: '[DVA-FINALIZATION]', exactEntityFamily: opts?.exactEntityFamily, titanDva: true,
      }));
  } catch {
    return { status: 'retryable_failed', retryable: true, reason: 'dva_finalization_retry', stages };
  }
}
