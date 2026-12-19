import type { SupabaseClient } from '@supabase/supabase-js';
import { managedTender } from './web-bank-service';

export type ManagedOffer = {
  id: string; business_id: string; order_id: string; transfer_id: string; revision: number;
  accepted_proof_id: string | null; state: string;
};
const offerFields = 'id,business_id,order_id,transfer_id,revision,accepted_proof_id,state';

export async function managedOffer(service: SupabaseClient, businessId: string, transferId: string): Promise<ManagedOffer | null> {
  const { data, error } = await service.from('web_order_bank_offers').select(offerFields)
    .eq('business_id', businessId).eq('transfer_id', transferId).maybeSingle();
  if (error) throw new Error('Managed transfer lookup unavailable');
  return data as ManagedOffer | null;
}

export async function managedOffers(service: SupabaseClient, businessId: string, transferIds: string[]): Promise<ManagedOffer[]> {
  if (transferIds.length === 0) return [];
  const { data, error } = await service.from('web_order_bank_offers').select(offerFields)
    .eq('business_id', businessId).in('transfer_id', transferIds);
  if (error) throw new Error('Managed transfer lookup unavailable');
  return (data ?? []) as ManagedOffer[];
}

/** An order that belongs to managed authority must never use a legacy transfer action. */
export async function classifyManagedTransfer(service: SupabaseClient, businessId: string, transfer: { id: string; order_id: string | null }) {
  if (!transfer.order_id) return { kind: 'legacy' as const };
  const tender = await managedTender(service, transfer.order_id);
  if (!tender) return { kind: 'legacy' as const };
  const offer = await managedOffer(service, businessId, transfer.id);
  if (!offer || tender.business_id !== businessId || offer.order_id !== tender.order_id) return { kind: 'denied' as const };
  return { kind: 'managed' as const, offer };
}

/** Continue the existing idempotent payment lifecycle only after managed fulfillment is approved. */
export async function resumeManagedFulfillment(service: SupabaseClient, paymentId: string) {
  const { resumeSuccessfulPaymentFinalization } = await import('@/lib/payments/authority');
  const { processSuccessfulPayment } = await import('@/lib/payments/process-success');
  const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
  return resumeSuccessfulPaymentFinalization(service, paymentId, (sb, pay) => processSuccessfulPayment(sb, pay),
    (sb, pay, opts) => sendProactiveConfirmation(sb, pay, { logPrefix: '[MANAGED-TRANSFER]', exactEntityFamily: opts?.exactEntityFamily }));
}
