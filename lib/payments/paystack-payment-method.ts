import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { normalizePaystackChannel } from './payment-channels';
import { isTitanDvaPayment } from './titan-dva/payment-marker';

export interface PaystackMethodObservation {
  reference: string;
  amount: number;
  currency: string;
  method: string;
}

/** Method evidence requires the provider's returned reference and explicit channel. */
export function observePaystackMethod(data: Record<string, unknown>, reference: string): PaystackMethodObservation | undefined {
  const method = normalizePaystackChannel(data.channel);
  if (!method || data.reference !== reference || !reference || typeof data.amount !== 'number'
    || !Number.isSafeInteger(data.amount) || data.amount <= 0
    || typeof data.currency !== 'string' || !/^[A-Za-z]{3}$/.test(data.currency)) return undefined;

  return { reference, amount: data.amount / 100, currency: data.currency.toUpperCase(), method };
}

type Payment = Record<string, unknown>;

function eligible(payment: Payment, observed: PaystackMethodObservation): boolean {
  const version = payment.payment_authority_version;
  return typeof payment.id === 'string' && !!payment.id
    && typeof payment.business_id === 'string' && !!payment.business_id
    && payment.gateway === 'paystack' && payment.gateway_reference === observed.reference
    && payment.amount === observed.amount && payment.currency === observed.currency
    && payment.confirmation_terminal_reason == null && !isTitanDvaPayment(payment.metadata)
    && ((payment.status === 'pending' && (version === null || version === 0 || version === 1))
      || (payment.status === 'success' && version === 1));
}

/** Reporting-only enrichment. Never changes an existing method or money state. */
export async function persistPaystackMethod(
  supabase: SupabaseClient,
  payment: Payment,
  observed: PaystackMethodObservation | undefined,
): Promise<void> {
  if (!observed || !normalizePaystackChannel(observed.method) || !eligible(payment, observed) || payment.payment_method !== null) return;

  try {
    const version = payment.payment_authority_version as number | null;
    let update = supabase.from('payments').update({ payment_method: observed.method })
      .eq('id', payment.id).eq('business_id', payment.business_id)
      .eq('gateway', 'paystack').eq('gateway_reference', observed.reference)
      .eq('amount', observed.amount).eq('currency', observed.currency)
      .is('confirmation_terminal_reason', null).is('payment_method', null);
    // Current authority may become paid concurrently; that same scoped
    // payment can still gain metadata. Legacy success remains excluded.
    update = version === 1 ? update.in('status', ['pending', 'success']) : update.eq('status', 'pending');
    update = version === null ? update.is('payment_authority_version', null) : update.eq('payment_authority_version', version);
    const { data, error } = await update.select('id');
    if (error) throw error;
    if (data?.length === 1) return;

    // A concurrent legitimate writer may have filled the field. Re-read the
    // exact identity; never retry against a moved or newly terminal payment.
    const { data: current, error: readError } = await supabase.from('payments')
      .select('id,business_id,gateway,gateway_reference,amount,currency,status,payment_authority_version,confirmation_terminal_reason,payment_method,metadata')
      .eq('id', payment.id).eq('business_id', payment.business_id).maybeSingle();
    if (!readError && current && eligible(current, observed)
      && current.payment_authority_version === version && current.payment_method != null) return;

    logger.warn('[PAYSTACK] Payment method not recorded; payment state changed or was unavailable');
  } catch {
    // Reporting failures cannot obscure or prevent verified money/fulfillment.
    // A later authoritative Verify or signed webhook can fill the missing field.
    logger.warn('[PAYSTACK] Payment method enrichment failed');
  }
}
