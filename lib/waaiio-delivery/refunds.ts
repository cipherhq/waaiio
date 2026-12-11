/**
 * M609 (X8 = B; WD-M5, WD-M16; AT-14): refunds of the Waaiio Delivery part of a payment. Waaiio's own money on its own
 * Paystack (route B1 only): a provider partial refund, never a merchant refund, payout line, fee return or tax.
 *
 *   requestDeliveryRefund  the desk's request (step-up bound in the database), then sent at once
 *   sendDeliveryRefund     claim once → Paystack partial refund → finish from the answer. Paystack's refund API has no
 *                          idempotency key: a second send is prevented by the one-time claim (pending → dispatched),
 *                          and an unknown answer is recorded as ambiguous, never failed, so it is never sent again.
 *   recheckDeliveryRefund  a refund the provider left pending: asked again (read only), finished if it now knows
 *   noticeDeliveryRefund   W-D30 to the customer (free reply inside their window) and a copy to Waaiio, once
 *
 * Every state change is a private.wdm_* definer (payment-row lock shared with goods refunds). The customer template
 * `waaiio_delivery_refund` for a closed window, the desk screen and the daily reconciliation are PR-5.
 */
import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getPaymentGatewayByName } from '@/lib/payments/factory';
import type { RefundOutcome } from '@/lib/payments/types';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { serviceWindowState } from '@/lib/forms/form-send';
import { proactiveSuspensionStatus } from '@/lib/customer-suspension';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';
import { WD_COPY } from './bot-copy';

/** Waaiio's own inbox (the copy to Waaiio, Owner 2026-12-09). Same inbox as the refund emails (lib/payouts/refund-emails.ts). */
const WAAIIO_INBOX = 'hello@waaiio.com';

export type DeliveryRefundStatus = 'pending' | 'dispatched' | 'provider_pending' | 'provider_ambiguous' | 'success' | 'failed';
type Finish = 'success' | 'failed' | 'provider_pending' | 'provider_ambiguous';

/** The provider's answer, as the delivery refund records it. A transport error is never read as failed. */
export function deliveryRefundOutcome(outcome: RefundOutcome): Finish {
  if (outcome === 'terminal_success') return 'success';
  if (outcome === 'terminal_failure') return 'failed';
  if (outcome === 'provider_pending') return 'provider_pending';
  return 'provider_ambiguous';
}

function report(step: string, err: unknown, refundId: string) {
  Sentry.captureException(err instanceof Error ? err : new Error(String(err)), {
    tags: { op: 'waaiio_delivery.refund', step }, extra: { refund_id: refundId },
  });
}

export interface DeliveryRefundRequest {
  requestKey: string; paymentId: string; amount: number; reason: string;
  adminId: string; sessionId: string; stepUpId: string;
}

/** The desk's request. Refusals come back as the database's `wdm_refund_refused: <code>` / step-up errors. */
export async function requestDeliveryRefund(service: SupabaseClient, r: DeliveryRefundRequest) {
  const { data, error } = await service.rpc('svc_wdm_request_delivery_refund', {
    p_request_key: r.requestKey, p_payment_id: r.paymentId, p_amount: r.amount, p_reason: r.reason,
    p_admin_id: r.adminId, p_session_id: r.sessionId, p_step_up_id: r.stepUpId,
  });
  if (error) return { ok: false as const, error };
  const row = data as { refund_id: string; status: DeliveryRefundStatus; amount: number; replay: boolean };
  // A replay of a refund already sent is not sent again (the claim refuses it anyway).
  const sent = row.status === 'pending' ? await sendDeliveryRefund(service, row.refund_id) : { status: row.status };
  return { ok: true as const, refundId: row.refund_id, replay: row.replay, status: sent.status };
}

/** Claim once, ask Paystack for the partial refund, record the answer; on success tell the customer and Waaiio. */
export async function sendDeliveryRefund(service: SupabaseClient, refundId: string): Promise<{ status: DeliveryRefundStatus }> {
  const { data: claim, error } = await service.rpc('svc_wdm_claim_delivery_refund', { p_refund_id: refundId });
  if (error) throw new Error(`delivery refund claim failed: ${error.message}`);
  const c = claim as { claimed: boolean; status?: DeliveryRefundStatus; gateway_reference?: string; amount?: number; currency?: string };
  if (!c.claimed) return { status: c.status ?? 'dispatched' };

  let outcome: RefundOutcome = 'transport_unknown';
  let providerRefundId: string | null = null;
  let providerStatus: string | null = null;
  try {
    const res = await getPaymentGatewayByName('paystack').refundPayment({
      gatewayReference: String(c.gateway_reference), amount: Number(c.amount), currency: String(c.currency),
      // idempotencyKey is passed for gateways that honour one; Paystack ignores it (the claim above is the guard).
      reason: 'Waaiio Delivery refund', idempotencyKey: refundId, metadata: { waaiio_delivery_refund_id: refundId },
    });
    outcome = res.outcome;
    providerRefundId = res.providerRefundId ?? null;
    providerStatus = res.providerStatus ?? null;
  } catch (err) {
    // Sent or not is unknown: recorded as ambiguous, never failed (a failed refund frees the payment for another try).
    report('provider_send', err, refundId);
  }
  return finish(service, refundId, deliveryRefundOutcome(outcome), providerRefundId, providerStatus);
}

/** A refund the provider left pending (with its id): asked again, read only; finished if Paystack now knows. */
export async function recheckDeliveryRefund(service: SupabaseClient, refundId: string): Promise<{ status: DeliveryRefundStatus }> {
  const { data: row, error } = await service.from('waaiio_delivery_refunds')
    .select('status, provider_refund_id').eq('id', refundId).maybeSingle();
  if (error || !row) throw new Error('delivery refund unreadable');
  if (!['provider_pending', 'provider_ambiguous'].includes(row.status) || !row.provider_refund_id) return { status: row.status };
  const answer = await getPaymentGatewayByName('paystack').queryRefundStatus?.(row.provider_refund_id);
  if (!answer) return { status: row.status };
  return finish(service, refundId, deliveryRefundOutcome(answer.outcome), row.provider_refund_id, answer.providerStatus);
}

async function finish(service: SupabaseClient, refundId: string, outcome: Finish, providerRefundId: string | null,
  providerStatus: string | null): Promise<{ status: DeliveryRefundStatus }> {
  const { data, error } = await service.rpc('svc_wdm_finish_delivery_refund', {
    p_refund_id: refundId, p_outcome: outcome, p_provider_refund_id: providerRefundId, p_provider_status: providerStatus,
  });
  if (error) throw new Error(`delivery refund finish failed: ${error.message}`);
  const status = (data as { status: DeliveryRefundStatus }).status;
  if (status === 'success') {
    await noticeDeliveryRefund(service, refundId).catch(err => report('notice', err, refundId));
  }
  return { status };
}

export type DeliveryRefundNotice = 'whatsapp' | 'not_told' | 'already_claimed';

/**
 * W-D30 to the customer and the copy to Waaiio, once (the claim is the database's). The customer gets the free reply
 * only inside their 24-hour window on the shop's channel (billing purpose refund, as every customer refund notice:
 * never counted against the shop); outside it, or when they can't be messaged, Waaiio's copy says so and the desk tells them (the template is
 * PR-5). The copy to Waaiio always goes.
 */
export async function noticeDeliveryRefund(service: SupabaseClient, refundId: string): Promise<DeliveryRefundNotice> {
  const { data, error } = await service.rpc('svc_wdm_claim_delivery_refund_notice', { p_refund_id: refundId });
  if (error) throw new Error(`delivery refund notice claim failed: ${error.message}`);
  const n = data as { claimed: boolean; amount?: number; reference_code?: string; business_id?: string; customer_phone?: string | null;
    payment_id?: string; reason?: string };
  if (!n.claimed) return 'already_claimed';
  const amountMinor = Math.round(Number(n.amount) * 100);
  const text = WD_COPY.refundSent(amountMinor);

  let told: 'whatsapp' | string = 'not_told';
  try {
    told = await tellCustomer(service, String(n.business_id), String(n.customer_phone ?? ''), text);
  } catch (err) {
    report('customer', err, refundId);
    told = 'send_failed';
  }
  const outcome = told === 'whatsapp' ? 'Customer told on WhatsApp.' : `Customer NOT told (${told}): please tell them.`;
  const result = await sendEmail({
    to: WAAIIO_INBOX,
    subject: `Waaiio Delivery refund sent: order ${n.reference_code ?? ''}`.slice(0, 200),
    html: wrap([p(esc(text)), p(esc(`Order ${n.reference_code ?? ''}. Reason: ${n.reason ?? ''}.`)), p(esc(outcome))].join(''), { whyLine: 'none' }), // Waaiio's own inbox
    noRetry: true,
    idempotencyKey: `waaiio-delivery-refund/${refundId}`,
  });
  if (!result.success) report('waaiio_copy', new Error('Waaiio copy not sent'), refundId);
  return told === 'whatsapp' ? 'whatsapp' : 'not_told';
}

async function tellCustomer(service: SupabaseClient, businessId: string, phone: string, text: string): Promise<string> {
  const digits = phone.replace(/\D/g, '');
  if (!digits) return 'no_phone';
  const suspension = await proactiveSuspensionStatus(service, digits);
  if (suspension !== 'clear') return suspension === 'suspended' ? 'suspended' : 'suspension_unknown';
  const resolved = await new ChannelResolver(service).resolveByBusinessId(businessId);
  if (!resolved) return 'no_channel';
  const window = await serviceWindowState(service, resolved.channel.id, digits);
  if (window !== 'open') return window === 'closed' ? 'window_closed' : 'window_unknown';
  await resolved.sender.sendText({ to: digits, text, messageCategory: 'service', noRetry: true, billingPurpose: 'refund' });
  return 'whatsapp';
}
