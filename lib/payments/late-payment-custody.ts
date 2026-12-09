/**
 * Who holds the money of a late payment (late payment requirements r6.1, S4).
 *
 * Decided only from what was stored on the payment when it was created, never
 * from the shop's current payout setting, and without a new provider read:
 * - merchant_split: Paystack split this payment to the shop (#1214 marker, or
 *   the older ACCT_ subaccount evidence).
 * - merchant_own: a Paystack payment made on the shop's own Paystack
 *   connection; the stored connection belongs to the same business and its key
 *   was verified.
 * - waaiio_held: only with positive proof: a Paystack or Stripe payment routed
 *   to Waaiio's own account (platform), with no split evidence and, for Stripe,
 *   no stored destination account or payout connection.
 * - unknown: everything else (Stripe own-account or connect, Flutterwave,
 *   Square, PayPal, legacy rows with no routing, a failed read).
 * Evidence holds ids and rule names only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { derivePaymentRouting } from './payment-routing';
import { isPaystackProviderSplit } from './provider-split';

export type LateCustody = 'merchant_own' | 'merchant_split' | 'waaiio_held' | 'unknown';

export interface LateCustodyDecision {
  custody: LateCustody;
  evidence: Record<string, string>;
}

interface CustodyPayment {
  gateway?: string | null;
  business_id?: string | null;
  metadata?: Record<string, unknown> | null;
  fee_basis?: unknown;
}

export async function decideLateCustody(
  supabase: SupabaseClient,
  payment: CustodyPayment,
): Promise<LateCustodyDecision> {
  const meta = (payment.metadata || {}) as Record<string, unknown>;
  const gateway = payment.gateway || '';

  if (isPaystackProviderSplit({ gateway, metadata: meta })) {
    const evidence: Record<string, string> = { rule: 'paystack_split' };
    if (typeof meta.provider_account_id === 'string') evidence.provider_account_id = meta.provider_account_id;
    return { custody: 'merchant_split', evidence };
  }

  const routing = derivePaymentRouting(payment)
    ?? (meta.payment_origin === 'platform' ? 'platform' : undefined);

  if (routing === 'byo' && gateway === 'paystack') {
    const connectionId = typeof meta.provider_connection_id === 'string' ? meta.provider_connection_id : null;
    if (!connectionId || !payment.business_id) return { custody: 'unknown', evidence: { rule: 'own_account_no_pinned_connection' } };
    try {
      const { data, error } = await supabase.from('business_payment_credentials')
        .select('id, business_id, gateway, verified_at')
        .eq('id', connectionId)
        .maybeSingle();
      if (!error && data && data.business_id === payment.business_id && data.gateway === 'paystack' && data.verified_at) {
        return { custody: 'merchant_own', evidence: { rule: 'own_paystack_connection', connection_id: connectionId } };
      }
      return { custody: 'unknown', evidence: { rule: 'own_account_connection_not_proven' } };
    } catch {
      return { custody: 'unknown', evidence: { rule: 'own_account_read_failed' } };
    }
  }

  // A Stripe "platform" payment can still be a destination charge (direct_split shop with a
  // Stripe payout account): Stripe paid the shop. Its stored account or payout connection is
  // not proof that Waaiio holds the money, so it stays unknown (S4: positive proof only).
  if (routing === 'platform' && gateway === 'stripe'
      && (typeof meta.provider_account_id === 'string' || typeof meta.provider_connection_id === 'string')) {
    return { custody: 'unknown', evidence: { rule: 'stripe_destination_possible' } };
  }

  if (routing === 'platform' && (gateway === 'paystack' || gateway === 'stripe')) {
    return { custody: 'waaiio_held', evidence: { rule: 'platform_account', gateway } };
  }

  return { custody: 'unknown', evidence: { rule: 'no_proof' } };
}
