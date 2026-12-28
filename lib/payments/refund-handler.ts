/**
 * Refund execution handler (#232).
 *
 * 6-state model: pending → provider_pending | provider_ambiguous
 *                         → provider_success_unfinalized → success
 *                         → failed
 * plus the approval gate (M573, refund fix PR 5): a shop's first sending that
 * would leave it owing Waaiio becomes awaiting_approval; an admin approves it
 * (back to pending, sent at once) or declines it (declined, final).
 *
 * Provider outcome classification drives state transitions:
 *   terminal_success → provider_success_unfinalized → finalize
 *   terminal_failure → failed
 *   provider_pending → provider_pending (await reconciliation)
 *   transport_unknown → provider_ambiguous
 *
 * Token-bound recovery for interrupted Tier-1 dispatches.
 * Service_role for all execution-ledger writes.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/service';
import { getPaymentGatewayByName } from './factory';
import type { PaymentGatewayName } from '@/lib/constants';
import type { RefundOutcome, RefundResult } from './types';
import { parseTaxRefundSelection, parseTaxRefundRequestId, type TaxRefundSelection } from '@/lib/tax/refund-selection';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { decryptToken } from '@/lib/encryption';
import { isTitanDvaPayment } from './titan-dva/payment-marker';
import { dispatchTitanDvaRefund, recoverTitanDvaRefund } from './titan-dva/refund-service';
import { isPaystackProviderSplit } from './provider-split';
import { rebuildStoppedPayouts } from '@/lib/payouts/rebuild';
import { onRefundAccepted } from '@/lib/payouts/refund-emails';
import { outsideEventOpen, OUTSIDE_EVENT_OPEN_ADMIN, OUTSIDE_EVENT_OPEN_MERCHANT, OUTSIDE_EVENT_CHECK_FAILED } from './outside-refund-guard';

// Valid durable refund states stored in the database
const VALID_REFUND_STATES = new Set<RefundState>([
  'pending', 'provider_pending', 'provider_ambiguous',
  'provider_success_unfinalized', 'success', 'failed',
  'awaiting_approval', 'declined',
]);

/** Refunds still open on a payment (the active-refund unique index's statuses). */
const OPEN_REFUND_STATES = ['pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'];

/** N30 (approved words): a refund an admin declined. */
export const REFUND_NOT_APPROVED = 'Not approved';

// Tier-1: proven provider-side idempotent replay (Stripe 24h, PayPal documented)
const TIER1_GATEWAYS = new Set<string>(['stripe', 'paypal']);

interface ProcessRefundOpts {
  supabase: SupabaseClient;
  paymentId: string;
  businessId: string;
  amount: number;
  reason?: string;
  taxSelection?: TaxRefundSelection;
  requestId?: string;
  dvaRequestId?: string;
  initiatedBy: string;
  initiatedByRole: 'business' | 'admin';
}

/**
 * Canonical 6-state refund domain vocabulary.
 * Each state maps to the durable refunds.status or pre-dispatch condition:
 *   pending                       — refund row exists but not yet dispatched / claim loser
 *   provider_pending              — provider accepted, awaiting settlement
 *   provider_ambiguous            — outcome unknown (transport error, persistence failure)
 *   provider_success_unfinalized  — provider confirmed success, local finalization incomplete
 *   success                       — fully finalized
 *   failed                        — terminal failure (validation or provider)
 *   awaiting_approval             — held by the gate for an admin (nothing sent)
 *   declined                      — an admin declined it (final, nothing sent)
 */
export type RefundState =
  | 'pending'
  | 'provider_pending'
  | 'provider_ambiguous'
  | 'provider_success_unfinalized'
  | 'success'
  | 'failed'
  | 'awaiting_approval'
  | 'declined';

export interface ProcessRefundResult {
  success: boolean;
  refundId?: string;
  returnId?: string;
  zeroValueReturn?: boolean;
  isDirectSplit?: boolean;
  errorMessage?: string;
  state: RefundState;
  /**
   * True only when errorMessage is the provider's own reason for refusing the
   * refund (B12). Every other errorMessage is Waaiio's own text, never shown to
   * an admin as the provider's reason (refund fix PR 6b).
   */
  providerReason?: boolean;
}

/**
 * Read the durable refund status from the database.
 * Used to ensure API responses reflect the actual persisted state,
 * not the code branch that was executing when a failure occurred.
 *
 * SAFETY: If the durable state cannot be established (DB error, missing row,
 * unknown status), fail safe to 'provider_ambiguous' — never terminal 'failed'.
 * An unknown state after provider dispatch may still have succeeded;
 * representing it as 'failed' would be a false terminal claim.
 */
export async function readDurableRefundState(
  service: ReturnType<typeof createServiceClient>,
  refundId: string,
): Promise<RefundState> {
  try {
    const { data, error } = await service.from('refunds').select('status').eq('id', refundId).single();
    if (error || !data) return 'provider_ambiguous';
    const status = data.status as string | undefined;
    if (status && VALID_REFUND_STATES.has(status as RefundState)) return status as RefundState;
    // Unrecognized status value in DB → ambiguous, not failed
    return 'provider_ambiguous';
  } catch {
    // DB query exception → ambiguous, not failed
    return 'provider_ambiguous';
  }
}

export async function processRefund(opts: ProcessRefundOpts): Promise<ProcessRefundResult> {
  const { supabase, paymentId, businessId, amount, reason, initiatedBy, initiatedByRole } = opts;
  const service = createServiceClient();

  // ── 1. Load + validate payment ──
  const { data: payment, error: paymentErr } = await supabase
    .from('payments')
    .select('id, amount, waaiio_delivery_amount, currency, refund_amount, status, gateway, gateway_reference, booking_id, invoice_id, campaign_id, order_id, reservation_id, business_id, metadata, tax_allocation')
    .eq('id', paymentId)
    .single();
  if (paymentErr || !payment) return { success: false, errorMessage: 'Payment not found', state: 'failed' };
  if (payment.status !== 'success' && payment.status !== 'refunded')
    return { success: false, errorMessage: `Payment status "${payment.status}" is not refundable`, state: 'failed' };

  // Chargeback pickup F17: no new refund while a provider refund or dispute is open on this
  // payment (staff resolve it first). Read through the service client; a failed read refuses.
  // Zero-amount returns move no money and are not blocked.
  if (amount > 0) {
    const open = await outsideEventOpen(service, paymentId, ['reported']);
    if (open !== 'none') {
      const errorMessage = open === 'error' ? OUTSIDE_EVENT_CHECK_FAILED
        : initiatedByRole === 'admin' ? OUTSIDE_EVENT_OPEN_ADMIN : OUTSIDE_EVENT_OPEN_MERCHANT;
      return { success: false, errorMessage, state: 'failed' };
    }
  }

  // The DVA owner reservation uses the source transfer, not the synthetic payment reference.
  if (isTitanDvaPayment(payment.metadata)) return processDvaOwnerRefund(service, opts, payment);

  // Owner decision 2026-11-30: no new refund of a payment Paystack split to the merchant may
  // leave Waaiio's account. Amount 0 (a return with no money) and bad amounts fall through.
  if (amount > 0 && isPaystackProviderSplit(payment) && (!payment.business_id || payment.business_id === businessId)) {
    const blocked = await guardSplitRefund(service, opts);
    if (blocked) return blocked;
  }

  if (payment.tax_allocation) {
    if (payment.business_id !== businessId || !Number.isFinite(amount) || amount < 0) {
      return { success: false, errorMessage: 'Invalid tax refund request', state: 'failed' };
    }
    let selection: TaxRefundSelection | undefined; let requestId: string | undefined;
    try {
      selection = parseTaxRefundSelection(opts.taxSelection);
      requestId = parseTaxRefundRequestId(opts.requestId, selection);
    } catch {
      return { success: false, errorMessage: 'Invalid tax refund selection or request ID', state: 'failed' };
    }
    const { data: business } = await supabase.from('businesses').select('payout_mode').eq('id', businessId).single();
    const isDirectSplit = business?.payout_mode === 'direct_split';
    const { data: reserved, error } = await service.rpc('reserve_merchant_tax_refund_980', {
      p_payment_id: paymentId, p_business_id: businessId, p_amount: amount,
      p_selection: selection ?? null, p_request_id: requestId ?? null,
      p_reason: reason ?? null, p_initiated_by: initiatedBy, p_initiated_by_role: initiatedByRole,
    });
    if (error || !reserved?.taxable) {
      return { success: false, errorMessage: 'Refund could not be reserved. Check the remaining payment amount and selected items.', state: 'failed' };
    }
    if (reserved.zero_value) return { success: true, zeroValueReturn: true, returnId: reserved.return_id, isDirectSplit, state: 'success' };
    if (!reserved.refund_id) return { success: false, errorMessage: 'Refund reservation missing', state: 'failed' };
    if (reserved.reused) {
      if (reserved.status === 'success') return { success: true, refundId: reserved.refund_id, isDirectSplit, state: 'success' };
      if (reserved.status === 'failed') return { success: false, refundId: reserved.refund_id, isDirectSplit, errorMessage: 'Previous refund failed; use a new request ID after review.', state: 'failed' };
      // A replayed request whose refund an admin declined: N30, not "already being processed".
      if (reserved.status === 'declined') return { success: false, refundId: reserved.refund_id, isDirectSplit, errorMessage: REFUND_NOT_APPROVED, state: 'declined' };
      return resumeExistingRefund(service, paymentId, payment, isDirectSplit);
    }
    return dispatchAndFinalize(service, reserved.refund_id, null, payment, isDirectSplit);
  }
  if (opts.taxSelection || opts.requestId) {
    return { success: false, errorMessage: 'Item selection requires a payment with a tax snapshot', state: 'failed' };
  }

  // F54: amounts compared in minor units (never floats), so the last refund of a part-refunded sale is exact.
  const { data: completedRefunds } = await service.from('refunds').select('amount').eq('payment_id', paymentId).eq('status', 'success');
  const ledgerRefundedMinor = (completedRefunds || []).reduce((s, r) => s + Math.round(Number(r.amount) * 100), 0);
  // M609: the Waaiio Delivery part is Waaiio's money, never part of a merchant refund (a "full" refund is the goods).
  // The database refuses more than the goods too (refunds_waaiio_delivery_goods_cap).
  const goodsMinor = Math.round(Number(payment.amount) * 100) - Math.round(Number(payment.waaiio_delivery_amount ?? 0) * 100);
  const remainingMinor = goodsMinor - ledgerRefundedMinor;
  const remaining = remainingMinor / 100;
  const amountMinor = Math.round(amount * 100);

  if (!(amountMinor > 0)) return { success: false, errorMessage: 'Refund amount must be greater than 0', state: 'failed' };
  if (amountMinor > remainingMinor) return { success: false, errorMessage: `Refund amount (${amount}) exceeds remaining refundable amount (${remaining})`, state: 'failed' };
  if (payment.business_id && payment.business_id !== businessId) return { success: false, errorMessage: 'Business ID does not match the payment record', state: 'failed' };

  const { data: business } = await supabase.from('businesses').select('payout_mode').eq('id', businessId).single();
  const isDirectSplit = business?.payout_mode === 'direct_split';
  const refundType = amountMinor >= remainingMinor ? 'full' : 'partial';
  const metadata = payment.metadata as Record<string, unknown> | null;

  // ── 2. Create or resume refund record ──
  const { data: refundRecord, error: insertErr } = await service
    .from('refunds')
    .insert({
      payment_id: paymentId, business_id: businessId, amount: amountMinor / 100, reason: reason || null,
      status: 'pending', gateway: payment.gateway, refund_type: refundType,
      is_direct_split: isDirectSplit, initiated_by: initiatedBy, initiated_by_role: initiatedByRole,
      connect_account_id: (metadata?.connect_account_id as string) || null,
      provider_connection_id: (metadata?.provider_connection_id as string) || null,
    })
    .select('id')
    .single();

  if (insertErr?.code === '23505') {
    return resumeExistingRefund(service, paymentId, payment, isDirectSplit);
  }
  if (insertErr || !refundRecord) return { success: false, errorMessage: 'Failed to create refund record', state: 'failed' };

  // ── 3. Dispatch ──
  return dispatchAndFinalize(service, refundRecord.id, null, payment, isDirectSplit);
}

const DVA_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Preserve the exact ordinary refund state and sale side effects after DVA authority. */
async function dvaRefundResult(service: ReturnType<typeof createServiceClient>, refundId: string): Promise<ProcessRefundResult> {
  const state = await readDurableRefundState(service, refundId);
  if (state === 'success' || state === 'failed') {
    try { await rebuildStoppedPayouts(service, { refundId }); } catch { /* Durable state remains authoritative. */ }
  }
  if (PROVIDER_ACCEPTED.has(state)) {
    try { await onRefundAccepted(service, refundId); } catch { /* Email marks permit recovery. */ }
  }
  if (state === 'declined') return { success: false, refundId, isDirectSplit: false, state: 'declined', errorMessage: REFUND_NOT_APPROVED };
  const success = state === 'success' || state === 'awaiting_approval';
  return { success, refundId, isDirectSplit: false, state: state, ...(success ? {} : {
    errorMessage: state === 'failed' ? 'Refund failed' : 'Account-number refund is awaiting confirmation',
  }) };
}

async function runDvaLedger(
  service: ReturnType<typeof createServiceClient>, ledgerId: string, refundId: string, mode: 'dispatch' | 'recover' | 'read',
): Promise<ProcessRefundResult> {
  if (mode === 'dispatch') await dispatchTitanDvaRefund(service, ledgerId);
  else if (mode === 'recover') await recoverTitanDvaRefund(service, ledgerId);
  return dvaRefundResult(service, refundId);
}

/** Existing standard DVA rows enter only the scoped source-ledger authority. */
async function runExistingDvaRefund(
  service: ReturnType<typeof createServiceClient>, refundId: string, mode: 'dispatch' | 'recover',
): Promise<ProcessRefundResult> {
  try {
    const { data, error } = await service.rpc('svc_dva_lookup_standard_refund', { p_refund_id: refundId });
    if (!error && data?.status === 'found' && data.refund_id === refundId && typeof data.ledger_id === 'string'
      && DVA_UUID.test(data.ledger_id)) {
      const nextMode = data.state === 'reserved' ? (mode === 'dispatch' ? 'dispatch' : 'read')
        : ['returned', 'refund_failed', 'declined'].includes(data.state) ? 'read' : 'recover';
      return runDvaLedger(service, data.ledger_id, refundId, nextMode);
    }
  } catch { /* Do not fall through to a generic refund or provider reference. */ }
  return { success: false, refundId, errorMessage: 'Account-number refund could not be checked', state: await readDurableRefundState(service, refundId) };
}

/** M664 repeats owner, tenant, custody, exact receipt, and amount checks under lock. */
async function processDvaOwnerRefund(
  service: ReturnType<typeof createServiceClient>, opts: ProcessRefundOpts, payment: Record<string, unknown>,
): Promise<ProcessRefundResult> {
  const metadata = payment.metadata as Record<string, unknown> | null;
  const transferId = metadata?.dva_transfer_id;
  const amountKobo = Math.round(opts.amount * 100);
  if (opts.initiatedByRole !== 'business' || payment.business_id !== opts.businessId || payment.gateway !== 'paystack'
    || payment.currency !== 'NGN' || metadata?.payment_origin !== 'platform' || typeof transferId !== 'string'
    || !DVA_UUID.test(transferId) || !Number.isSafeInteger(amountKobo) || amountKobo <= 0 || amountKobo / 100 !== opts.amount
    || (opts.reason != null && typeof opts.reason !== 'string')) {
    return { success: false, state: 'failed', errorMessage: 'Account-number refund authority required' };
  }
  let selection: TaxRefundSelection | undefined;
  let requestId: string | undefined;
  try {
    selection = parseTaxRefundSelection(opts.taxSelection);
    requestId = parseTaxRefundRequestId(opts.dvaRequestId ?? opts.requestId, selection);
  } catch {
    return { success: false, state: 'failed', errorMessage: 'Invalid refund selection or request ID' };
  }
  if (!requestId || (selection && !payment.tax_allocation)) return { success: false, state: 'failed', errorMessage: 'Valid refund request ID and selection required' };
  try {
    const { data, error } = await service.rpc('svc_dva_reserve_owner_refund', {
      p_transfer_id: transferId, p_business_id: opts.businessId, p_request_id: requestId,
      p_amount_kobo: amountKobo, p_owner_id: opts.initiatedBy,
      p_reason: opts.reason?.trim() || 'Merchant requested refund', p_tax_selection: selection ?? null,
    });
    if (error || !data) return { success: false, state: 'provider_ambiguous', errorMessage: 'Refund request could not be checked; retry this request' };
    if (data.status === 'active_refund') return { success: false, state: 'provider_ambiguous', errorMessage: 'A refund for this payment is already being processed' };
    if (typeof data.ledger_id !== 'string' || !DVA_UUID.test(data.ledger_id)
      || typeof data.refund_id !== 'string' || !DVA_UUID.test(data.refund_id)) {
      return { success: false, state: 'failed', errorMessage: 'Refund could not be reserved. Check the remaining payment amount and selected items.' };
    }
    if (data.status === 'reserved') return runDvaLedger(service, data.ledger_id, data.refund_id, 'dispatch');
    if (['returning', 'provider_unclear', 'verified_processed', 'review'].includes(data.status)) {
      return runDvaLedger(service, data.ledger_id, data.refund_id, 'recover');
    }
    return runDvaLedger(service, data.ledger_id, data.refund_id, 'read');
  } catch {
    return { success: false, state: 'provider_ambiguous', errorMessage: 'Refund request could not be checked; retry this request' };
  }
}

function splitRefundMessage(role: unknown): string {
  return role === 'admin'
    ? 'Refund blocked: Paystack split this payment to the merchant. The merchant must refund the customer directly.'
    : "Waaiio can't send refunds for this payment yet, because Paystack split it to your account. Please refund the customer directly.";
}

/**
 * Returns a refusal, or null when today's path applies: finishing a refund already sent to
 * Paystack, or the record-only direct_split refund. Nothing new is sent either way.
 */
async function guardSplitRefund(
  service: ReturnType<typeof createServiceClient>,
  opts: ProcessRefundOpts,
): Promise<ProcessRefundResult | null> {
  const unverified: ProcessRefundResult = { success: false, errorMessage: 'Refund status could not be checked. Please try again.', state: 'provider_ambiguous' };

  const { data: open, error: openErr } = await service
    .from('refunds')
    .select('id, status, dispatched_at, amount, is_direct_split')
    .eq('payment_id', opts.paymentId)
    .in('status', OPEN_REFUND_STATES)
    .limit(1).maybeSingle();
  if (openErr) return unverified;

  if (open) {
    const sent = !!open.dispatched_at || open.status !== 'pending';
    // Today's path finishes it with all its own checks (the open row blocks a second refund,
    // and the taxed reservation still compares request and items). Sending anew is stopped below.
    if (sent || open.is_direct_split === true) return null;
    return { success: false, refundId: open.id, errorMessage: splitRefundMessage(opts.initiatedByRole), state: 'failed' };
  }

  const { data: business, error: bizErr } = await service.from('businesses').select('payout_mode').eq('id', opts.businessId).single();
  if (bizErr || !business) return unverified;
  if (business.payout_mode === 'direct_split') return null; // record-only, no provider call
  return { success: false, errorMessage: splitRefundMessage(opts.initiatedByRole), state: 'failed' };
}

/** Resume an existing non-terminal refund. */
async function resumeExistingRefund(
  service: ReturnType<typeof createServiceClient>,
  paymentId: string, payment: Record<string, unknown>, isDirectSplit: boolean,
): Promise<ProcessRefundResult> {
  const { data: existing } = await service
    .from('refunds')
    .select('id, status, gateway, dispatched_at, amount, provider_refund_id, recovery_token, recovery_dispatch_token, is_direct_split, provider_connection_id, connect_account_id, gateway_response')
    .eq('payment_id', paymentId)
    .in('status', OPEN_REFUND_STATES)
    .limit(1).maybeSingle();

  if (!existing) return { success: false, errorMessage: 'A refund for this payment is already being processed', state: 'failed' };
  if (isTitanDvaPayment(payment.metadata)) return runExistingDvaRefund(service, existing.id, existing.status === 'pending' && !existing.dispatched_at ? 'dispatch' : 'recover');
  // Waiting for an admin's approval (read from the row, never from a claim flag): nothing is sent.
  if (existing.status === 'awaiting_approval') {
    return { success: true, refundId: existing.id, isDirectSplit, state: 'awaiting_approval' };
  }
  const isTier1 = TIER1_GATEWAYS.has(existing.gateway || '');

  // provider_success_unfinalized → finalize locally, NO provider call
  if (existing.status === 'provider_success_unfinalized') {
    return finalizeOnly(service, existing.id, isDirectSplit);
  }

  // provider_pending → attempt reconciliation via provider query
  if (existing.status === 'provider_pending' && existing.provider_refund_id) {
    return reconcileAndFinalize(service, existing, payment, isDirectSplit);
  }

  // provider_ambiguous → Tier-1 recover+re-dispatch; Tier-2 fail closed
  if (existing.status === 'provider_ambiguous') {
    if (!isTier1) return { success: false, refundId: existing.id, isDirectSplit, errorMessage: 'Refund outcome unknown — requires manual reconciliation (non-replay-safe gateway)', state: 'provider_ambiguous' };
    return recoverOrdinaryRefund(service, existing, payment, isDirectSplit, 'ambiguous', false);
  }

  // pending + dispatched (interrupted) → Tier-1 token-bound recovery; Tier-2 → ambiguous
  if (existing.status === 'pending' && existing.dispatched_at) {
    if (isTier1) {
      return recoverOrdinaryRefund(service, existing, payment, isDirectSplit, 'interrupted', false);
    }
    // Tier-2: mark ambiguous
    // Merged with what the provider already answered, never replaced.
    const previous = (existing.gateway_response && typeof existing.gateway_response === 'object' && !Array.isArray(existing.gateway_response))
      ? existing.gateway_response as Record<string, unknown> : {};
    await service.from('refunds').update({ status: 'provider_ambiguous', gateway_response: { ...previous, error: 'interrupted_dispatch_tier2' } }).eq('id', existing.id);
    return { success: false, refundId: existing.id, isDirectSplit, errorMessage: 'Interrupted refund — requires manual reconciliation', state: 'provider_ambiguous' };
  }

  // pending + undispatched → dispatch normally
  if (existing.status === 'pending' && !existing.dispatched_at) {
    return dispatchAndFinalize(service, existing.id, null, payment, isDirectSplit);
  }

  // Catchall: return the actual durable state, not 'failed'
  // e.g. provider_pending without provider_refund_id — still provider_pending, not failed
  const durableState = (VALID_REFUND_STATES.has(existing.status as RefundState) ? existing.status : 'failed') as RefundState;
  return { success: false, refundId: existing.id, isDirectSplit, errorMessage: 'A refund for this payment is already being processed', state: durableState };
}

/** Resume the existing ordinary provider authority with a durable attempt fence. */
async function recoverOrdinaryRefund(
  service: ReturnType<typeof createServiceClient>,
  existing: Record<string, unknown>, payment: Record<string, unknown>, isDirectSplit: boolean,
  mode: 'interrupted' | 'ambiguous', hourly: boolean,
): Promise<ProcessRefundResult> {
  const refundId = existing.id as string;
  const unchanged = async (message: string): Promise<ProcessRefundResult> => ({
    success: false, refundId, isDirectSplit, errorMessage: message,
    state: await readDurableRefundState(service, refundId),
  });
  if (existing.is_direct_split === true) {
    const { data, error } = await service.rpc(mode === 'interrupted' ? 'recover_interrupted_dispatch' : 'recover_ambiguous_refund', { p_refund_id: refundId });
    const rec = data as { recovered?: boolean; recovery_token?: string } | null;
    if (error || !rec?.recovered || !rec.recovery_token) return unchanged('Refund recovery could not be claimed');
    return dispatchAndFinalize(service, refundId, rec.recovery_token, payment, isDirectSplit);
  }
  const { data, error } = await service.rpc('svc_claim_refund_recovery_673', {
    p_refund_id: refundId, p_business_id: payment.business_id, p_payment_id: payment.id,
    p_prior: existing.recovery_dispatch_token ?? null, p_mode: mode, p_hourly: hourly,
  });
  const claim = data as { claimed?: boolean; token?: string; scope?: Record<string, unknown> } | null;
  if (error || claim?.claimed !== true || !claim.token || !claim.scope) return unchanged('Refund recovery could not be claimed');
  const token = claim.token;
  const scope = claim.scope;
  let authorized = false;
  const authorizePost = async (): Promise<number | null> => {
    const started = performance.now();
    const guard = await service.rpc('svc_guard_refund_recovery_673', { p_refund_id: refundId, p_token: token, p_scope: scope });
    const current = guard.data as { allowed?: boolean; remaining_ms?: number } | null;
    if (guard.error || current?.allowed !== true || typeof current.remaining_ms !== 'number') return null;
    const deadline = started + current.remaining_ms;
    if (!Number.isFinite(deadline) || deadline - performance.now() < 20_000) return null;
    authorized = true;
    return deadline;
  };
  let result: RefundResult;
  try {
    if (!TIER1_GATEWAYS.has(scope.gateway as string) || scope.business_id !== payment.business_id || scope.payment_id !== payment.id
        || scope.gateway_reference !== payment.gateway_reference || scope.currency !== payment.currency) {
      return unchanged('Refund recovery payment scope changed');
    }
    const gateway = getPaymentGatewayByName(scope.gateway as PaymentGatewayName);
    result = await gateway.refundPayment({
      gatewayReference: scope.gateway_reference as string,
      amount: Number(scope.amount), currency: scope.currency as string,
      reason: (scope.reason as string | null) || undefined,
      connectAccountId: (scope.destination as string | null) || undefined,
      idempotencyKey: refundId,
      recovery: { paymentAmount: Number(scope.payment_amount), destination: scope.destination as string | null, authorizePost },
    });
  } catch {
    result = { success: false, outcome: 'transport_unknown' };
  }
  // A resolution/guard failure has no evidence of a provider refund outcome.
  const { data: recorded, error: recordError } = await service.rpc('svc_record_refund_recovery_673', {
    p_refund_id: refundId, p_token: token, p_scope: scope,
    p_outcome: authorized ? result.outcome : 'transport_unknown',
    p_provider_id: authorized ? result.providerRefundId ?? null : null,
    p_provider_status: authorized ? result.providerStatus ?? null : null,
    p_gateway_reference: authorized ? result.gatewayRefundReference ?? null : null,
    p_response: authorized ? result.gatewayResponse ?? null : null,
  });
  const committed = recorded as { recorded?: boolean; state?: RefundState } | null;
  if (recordError || committed?.recorded !== true) return unchanged('Refund recovery result requires verification');
  if (committed.state === 'provider_success_unfinalized') return finalizeOnly(service, refundId, isDirectSplit);
  if (committed.state === 'provider_pending') {
    await onRefundAccepted(service, refundId);
    return { success: false, refundId, isDirectSplit, state: 'provider_pending', errorMessage: 'Refund accepted by provider — awaiting completion' };
  }
  if (committed.state === 'failed') {
    await rebuildStoppedPayouts(service, { refundId });
    return { success: false, refundId, isDirectSplit, state: 'failed', errorMessage: result.errorMessage || 'Gateway refund failed',
      ...(result.errorMessage ? { providerReason: true } : {}) };
  }
  if (committed.state === 'provider_ambiguous') return { success: false, refundId, isDirectSplit, state: 'provider_ambiguous', errorMessage: 'Refund outcome unknown' };
  return unchanged('Refund outcome unknown');
}

/** Finalize a provider_success_unfinalized refund without calling the provider. */
async function finalizeOnly(service: ReturnType<typeof createServiceClient>, refundId: string, isDirectSplit: boolean): Promise<ProcessRefundResult> {
  const { data: finResult, error: finErr } = await service.rpc('finalize_refund_execution', { p_refund_id: refundId });
  if (finErr) return { success: false, refundId, isDirectSplit, errorMessage: 'Re-finalization failed', state: 'provider_success_unfinalized' };
  const fr = finResult as Record<string, unknown>;
  const finalized = !!fr?.finalized;
  if (finalized) {
    await rebuildStoppedPayouts(service, { refundId });
    // Finished by a later path (resume, the hourly job): its emails, once each (marks).
    await onRefundAccepted(service, refundId);
  }
  return { success: finalized, refundId, isDirectSplit, state: finalized ? 'success' : 'provider_success_unfinalized' };
}

/**
 * Reconcile an unfinished refund by querying the provider, then finalize if terminal.
 * provider_pending moves through reconcile_pending_refund; provider_ambiguous (the
 * hourly job's read only, refund fix PR 7a) through svc_reconcile_ambiguous_refund.
 * Nothing is sent to the provider here.
 */
async function reconcileAndFinalize(
  service: ReturnType<typeof createServiceClient>,
  existing: Record<string, unknown>, payment: Record<string, unknown>, isDirectSplit: boolean,
): Promise<ProcessRefundResult> {
  const refundId = existing.id as string;
  if (isTitanDvaPayment(payment.metadata)) return runExistingDvaRefund(service, refundId, 'recover');
  // Any path that changes nothing reports the refund's own unchanged state.
  const ambiguous = existing.status === 'provider_ambiguous';
  const unchangedState: RefundState = ambiguous ? 'provider_ambiguous' : 'provider_pending';
  try {
    const gatewayName = (existing.gateway as string) || 'paystack';
    const gateway = getPaymentGatewayByName(gatewayName as PaymentGatewayName);
    if (!gateway.queryRefundStatus) {
      return { success: false, refundId, isDirectSplit, errorMessage: 'Gateway does not support refund status query', state: unchangedState };
    }
    // Resolve credential from the persisted provider_connection_id (same as original dispatch)
    let byoSecretKey: string | undefined;
    // The same connected account the send used: the refund row's own, unless its credential names one.
    let connectAccountId: string | undefined = (existing.connect_account_id as string | null) || undefined;
    const providerConnId = existing.provider_connection_id as string | undefined;
    if (providerConnId) {
      const { data: cred } = await service
        .from('business_payment_credentials')
        .select('secret_key, connect_account_id')
        .eq('id', providerConnId).eq('is_active', true).maybeSingle();
      if (!cred) {
        return { success: false, refundId, isDirectSplit, errorMessage: 'Payment credential not found for reconciliation', state: unchangedState };
      }
      // Stored encrypted at rest; a decrypt failure throws into the catch below (stays pending).
      if (cred.secret_key) byoSecretKey = decryptToken(cred.secret_key);
      if (cred.connect_account_id) connectAccountId = cred.connect_account_id;
    }

    const statusResult = await gateway.queryRefundStatus(existing.provider_refund_id as string, {
      byoSecretKey,
      connectAccountId,
    });

    const reconcileRpc = ambiguous ? 'svc_reconcile_ambiguous_refund' : 'reconcile_pending_refund';
    if (statusResult.outcome === 'terminal_success') {
      const { data: rec, error: recErr } = await service.rpc(reconcileRpc, { p_refund_id: refundId, p_provider_status: statusResult.providerStatus, p_terminal_outcome: 'terminal_success' });
      if (!recErr && (rec as { reconciled?: boolean } | null)?.reconciled === false) {
        return { success: false, refundId, isDirectSplit, errorMessage: 'Refund moved meanwhile', state: await readDurableRefundState(service, refundId) };
      }
      if (recErr) {
        logger.error(`[REFUND] Reconciliation persistence failed for terminal success ${refundId}: ${recErr.message}`);
        return { success: false, refundId, isDirectSplit, errorMessage: 'Reconciliation persistence failed — refund remains pending, safe to retry', state: unchangedState };
      }
      return finalizeOnly(service, refundId, isDirectSplit);
    }
    if (statusResult.outcome === 'terminal_failure') {
      const { data: rec, error: recErr } = await service.rpc(reconcileRpc, { p_refund_id: refundId, p_provider_status: statusResult.providerStatus, p_terminal_outcome: 'terminal_failure' });
      if (!recErr && (rec as { reconciled?: boolean } | null)?.reconciled === false) {
        return { success: false, refundId, isDirectSplit, errorMessage: 'Refund moved meanwhile', state: await readDurableRefundState(service, refundId) };
      }
      if (recErr) {
        logger.error(`[REFUND] Reconciliation persistence failed for terminal failure ${refundId}: ${recErr.message}`);
        return { success: false, refundId, isDirectSplit, errorMessage: 'Reconciliation persistence failed — refund remains pending, safe to retry', state: unchangedState };
      }
      await rebuildStoppedPayouts(service, { refundId });
      return { success: false, refundId, isDirectSplit, errorMessage: 'Provider confirmed refund failure', state: 'failed' };
    }
    // Still pending (or still unknown) — no mutation
    return { success: false, refundId, isDirectSplit, errorMessage: 'Refund still pending at provider', state: unchangedState };
  } catch (err) {
    // Query transport failure — remain provider_pending, no mutation
    logger.warn(`[REFUND] Reconciliation query failed for ${refundId}: ${err}`);
    return { success: false, refundId, isDirectSplit, errorMessage: 'Reconciliation query failed — refund remains pending', state: unchangedState };
  }
}

/** States in which the provider has accepted the refund. */
const PROVIDER_ACCEPTED = new Set<RefundState>(['success', 'provider_pending', 'provider_success_unfinalized']);

/**
 * Send and finalize, then the emails of a refund the provider has accepted
 * (refund fix PR 6a/7a): W13 or N32 when it created or deepened a debt (F62),
 * and N14 once when it was approved. The emails never change the outcome.
 */
async function dispatchAndFinalize(
  service: ReturnType<typeof createServiceClient>,
  refundId: string, recoveryToken: string | null,
  payment: Record<string, unknown>, isDirectSplit: boolean,
): Promise<ProcessRefundResult> {
  if (isTitanDvaPayment(payment.metadata)) return runExistingDvaRefund(service, refundId, recoveryToken ? 'recover' : 'dispatch');
  const result = await sendAndFinalize(service, refundId, recoveryToken, payment, isDirectSplit);
  if (result.refundId && PROVIDER_ACCEPTED.has(result.state)) await onRefundAccepted(service, result.refundId);
  return result;
}

/** Dispatch a refund attempt and finalize on terminal success. */
async function sendAndFinalize(
  service: ReturnType<typeof createServiceClient>,
  refundId: string, recoveryToken: string | null,
  payment: Record<string, unknown>, isDirectSplit: boolean,
): Promise<ProcessRefundResult> {
  if (isTitanDvaPayment(payment.metadata)) return { success: false, refundId, errorMessage: 'Account-number refund authority required', state: await readDurableRefundState(service, refundId) };

  // #736: Direct bank transfers cannot be provider-refunded — platform never held funds.
  // merchant_obligation refunds should never reach dispatch, but guard here as defense-in-depth.
  if (payment.gateway === 'direct') {
    logger.error('[REFUND] Blocked provider dispatch for direct/bank-transfer payment:', refundId);
    return { success: false, refundId, errorMessage: 'Direct transfers cannot be provider-refunded', state: 'failed' as RefundState };
  }

  // Second guard: whatever led here, a split payment is never newly sent to Paystack.
  if (isPaystackProviderSplit(payment)) {
    const { data: row, error: rowErr } = await service
      .from('refunds').select('is_direct_split, initiated_by_role').eq('id', refundId).single();
    if (rowErr || !row) return { success: false, refundId, errorMessage: 'Refund status could not be checked. Please try again.', state: 'provider_ambiguous' };
    if (row.is_direct_split !== true) {
      return { success: false, refundId, errorMessage: splitRefundMessage(row.initiated_by_role), state: 'failed' };
    }
  }

  // Atomic dispatch claim (token-bound if recovering), with the approval gate on
  // (M573). The database gates only a shop's first sending (no token, not yet
  // approved, role read from the row), so admin refunds and recoveries are as before.
  const { data: claimResult, error: claimError } = await service.rpc('claim_refund_dispatch', {
    p_refund_id: refundId,
    p_recovery_token: recoveryToken || null,
    p_gate: true,
  });
  if (claimError) {
    // Not "not claimed": the claim did not run (its transaction rolled back). Report
    // the durable state, which is still what it was before the call.
    logger.withContext({ op: 'refund.claim', refundId, ...safeLogErrorContext(claimError) }).error('[REFUND] Claim RPC failed');
    const durableState = await readDurableRefundState(service, refundId);
    // The answer may have been lost after the gate committed: read the row, as for "not claimed".
    if (durableState === 'awaiting_approval') return { success: true, refundId, isDirectSplit, state: 'awaiting_approval' };
    if (durableState === 'declined') return { success: false, refundId, isDirectSplit, errorMessage: REFUND_NOT_APPROVED, state: 'declined' };
    return { success: false, refundId, isDirectSplit, errorMessage: 'The refund could not be started. Please try again.', state: durableState };
  }
  const claim = (claimResult as Array<Record<string, unknown>>)?.[0];
  if (claim?.awaiting_approval === true) {
    // Held by the gate: it would leave the shop owing Waaiio. Nothing was sent.
    return { success: true, refundId, isDirectSplit, state: 'awaiting_approval' };
  }
  if (!claim?.claimed) {
    // Read the actual durable state — another caller may have advanced it
    const durableState = await readDurableRefundState(service, refundId);
    if (durableState === 'provider_success_unfinalized') return finalizeOnly(service, refundId, isDirectSplit);
    // A refund already waiting (a re-claim says awaiting_approval = false): still waiting.
    if (durableState === 'awaiting_approval') return { success: true, refundId, isDirectSplit, state: 'awaiting_approval' };
    if (durableState === 'declined') return { success: false, refundId, isDirectSplit, errorMessage: REFUND_NOT_APPROVED, state: 'declined' };
    return { success: false, refundId, errorMessage: 'Failed to claim refund for dispatch', state: durableState };
  }

  // Read immutable request parameters from the refund row
  const { data: refRow } = await service
    .from('refunds').select('amount, gateway, refund_type, reason, connect_account_id, provider_connection_id, is_direct_split')
    .eq('id', refundId).single();
  if (!refRow) return { success: false, refundId, errorMessage: 'Refund row not found after claim', state: 'failed' };

  if (refRow.is_direct_split) {
    const { error: dsErr } = await service.from('refunds')
      .update({ status: 'provider_success_unfinalized', gateway_refund_reference: 'direct_split', provider_status: 'direct_split' })
      .eq('id', refundId);
    if (dsErr) return { success: false, refundId, isDirectSplit: true, errorMessage: 'Failed to record direct split state', state: 'failed' };
  } else {
    const gatewayName = (refRow.gateway || 'paystack') as PaymentGatewayName;
    const gateway = getPaymentGatewayByName(gatewayName);

    // Resolve BYO credential from trusted boundary (business_payment_credentials)
    let byoSecretKey: string | undefined;
    let connectAccountId: string | undefined = refRow.connect_account_id || undefined;
    if (refRow.provider_connection_id) {
      const { data: cred } = await service
        .from('business_payment_credentials')
        .select('secret_key, connect_account_id, connection_type')
        .eq('id', refRow.provider_connection_id)
        .eq('is_active', true)
        .maybeSingle();
      if (!cred) {
        // Credential missing/deactivated — fail closed to reconciliation
        const { error: ambErr } = await service.from('refunds')
          .update({ status: 'provider_ambiguous', gateway_response: { error: 'credential_not_found' } })
          .eq('id', refundId);
        if (ambErr) logger.error(`[REFUND] Credential missing AND state write failed: ${refundId}`);
        return { success: false, refundId, isDirectSplit, errorMessage: 'Payment credential not found or deactivated — requires reconciliation', state: 'provider_ambiguous' };
      }
      if (cred.secret_key) {
        // Stored encrypted at rest; the gateway needs the plaintext key.
        try {
          byoSecretKey = decryptToken(cred.secret_key);
        } catch {
          const { error: ambErr } = await service.from('refunds')
            .update({ status: 'provider_ambiguous', gateway_response: { error: 'credential_decrypt_failed' } })
            .eq('id', refundId);
          if (ambErr) logger.error(`[REFUND] Credential decrypt failed AND state write failed: ${refundId}`);
          return { success: false, refundId, isDirectSplit, errorMessage: 'Payment credential could not be read — requires reconciliation', state: 'provider_ambiguous' };
        }
      }
      if (cred.connect_account_id) connectAccountId = cred.connect_account_id;
    }

    const result = await gateway.refundPayment({
      gatewayReference: payment.gateway_reference as string,
      // F54: always the refund's own exact amount, never the provider's default (which for a
      // part-refunded sale may not be the remaining amount).
      amount: Math.round(Number(refRow.amount) * 100) / 100,
      currency: ((payment.currency as string) || 'NGN'),
      reason: refRow.reason || undefined,
      connectAccountId,
      byoSecretKey,
      idempotencyKey: refundId,
    });

    // Persist provider refund ID + status — FAIL-SAFE: if this write fails,
    // the row stays pending+dispatched; Tier-1 can safely re-dispatch, Tier-2 requires reconciliation.
    if (result.providerRefundId || result.providerStatus) {
      const { error: refPersistErr } = await service.from('refunds').update({
        provider_refund_id: result.providerRefundId || null,
        provider_status: result.providerStatus || null,
        gateway_refund_reference: result.gatewayRefundReference || result.providerRefundId || null,
        gateway_response: result.gatewayResponse || null,
      }).eq('id', refundId);
      if (refPersistErr) {
        logger.error(`[REFUND] Provider reference persistence failed for ${refundId}: ${refPersistErr.message}`);
        // FAIL-SAFE: do not continue with state transition — reference needed for reconciliation
        return { success: false, refundId, isDirectSplit, errorMessage: 'Provider reference persistence failed — requires recovery', state: 'provider_ambiguous' };
      }
    }

    // Outcome-based state transition — every write is checked
    const outcome: RefundOutcome = result.outcome;

    if (outcome === 'terminal_success') {
      const { error: durErr } = await service.from('refunds')
        .update({ status: 'provider_success_unfinalized' }).eq('id', refundId);
      if (durErr) {
        logger.error(`[REFUND] Provider success but durability write failed: ${refundId}`);
        // Return the actual durable state — the write failed, so DB is still pending+dispatched
        const durableState = await readDurableRefundState(service, refundId);
        return { success: false, refundId, isDirectSplit, errorMessage: 'Provider refund succeeded but state update failed — will be recovered', state: durableState };
      }
    } else if (outcome === 'terminal_failure') {
      const { error: failErr } = await service.from('refunds')
        .update({ status: 'failed' }).eq('id', refundId);
      if (failErr) {
        logger.error(`[REFUND] Failed state write failed: ${refundId}`);
        // FAIL-SAFE: row stays pending+dispatched; reconciliation required
        return { success: false, refundId, isDirectSplit, errorMessage: 'Provider failure confirmed but state persistence failed — requires recovery', state: 'provider_ambiguous' };
      }
      await rebuildStoppedPayouts(service, { refundId });
      return { success: false, refundId, isDirectSplit, errorMessage: result.errorMessage || 'Gateway refund failed', state: 'failed',
        ...(result.errorMessage ? { providerReason: true } : {}) };
    } else if (outcome === 'provider_pending') {
      const { error: pendErr } = await service.from('refunds')
        .update({ status: 'provider_pending' }).eq('id', refundId);
      if (pendErr) {
        logger.error(`[REFUND] Provider pending state write failed: ${refundId}`);
        // FAIL-SAFE: row stays pending+dispatched; reconciliation required
        return { success: false, refundId, isDirectSplit, errorMessage: 'Provider accepted but state persistence failed — requires recovery', state: 'provider_ambiguous' };
      }
      return { success: false, refundId, isDirectSplit, errorMessage: 'Refund accepted by provider — awaiting completion', state: 'provider_pending' };
    } else {
      // transport_unknown → provider_ambiguous
      const { error: ambErr } = await service.from('refunds')
        .update({ status: 'provider_ambiguous' }).eq('id', refundId);
      if (ambErr) {
        logger.error(`[REFUND] Ambiguous state write failed: ${refundId}`);
        // FAIL-SAFE: row stays pending+dispatched; reconciliation required
        return { success: false, refundId, isDirectSplit, errorMessage: 'Outcome unknown and state persistence failed — requires recovery', state: 'provider_ambiguous' };
      }
      return { success: false, refundId, isDirectSplit, errorMessage: 'Refund outcome unknown', state: 'provider_ambiguous' };
    }
  }

  // ── Finalize ──
  const { data: finalizeResult, error: finalizeErr } = await service.rpc('finalize_refund_execution', { p_refund_id: refundId });
  if (finalizeErr) {
    logger.withContext({ op: 'refund.finalize', ...safeLogErrorContext(finalizeErr) }).error(`[REFUND] Finalization RPC failed for ${refundId}`);
    return { success: false, refundId, isDirectSplit, errorMessage: 'Refund processed but finalization failed — will be retried', state: 'provider_success_unfinalized' };
  }
  const finResult = finalizeResult as Record<string, unknown>;
  const finalized = !!finResult?.finalized;
  // A payout this refund stopped is rebuilt now that it has finished (F42).
  if (finalized) await rebuildStoppedPayouts(service, { refundId });
  // If finalization didn't complete, return the durable state (provider_success_unfinalized)
  // — never downgrade to 'failed', which is for true terminal failures only
  return { success: finalized, refundId, isDirectSplit, state: finalized ? 'success' : 'provider_success_unfinalized' };
}

/**
 * Send a refund an admin has just approved (F68): it is pending again with
 * approved_at set, so the gate lets it through. If this fails or crashes, the
 * refund stays approved and unsent: the shop's "Refund" again sends it (and the
 * hourly job, PR 7). Only an approved, never-sent refund is sent here.
 */
export async function dispatchApprovedRefund(refundId: string): Promise<ProcessRefundResult> {
  const service = createServiceClient();
  const { data: row, error } = await service.from('refunds')
    .select('id, payment_id, business_id, status, approved_at, dispatched_at')
    .eq('id', refundId).single();
  if (error || !row) return { success: false, refundId, errorMessage: 'Refund not found', state: 'provider_ambiguous' };
  if (row.status !== 'pending' || !row.approved_at || row.dispatched_at) {
    const rowState = (VALID_REFUND_STATES.has(row.status as RefundState) ? row.status : 'provider_ambiguous') as RefundState;
    return { success: rowState === 'success', refundId, errorMessage: 'This refund is not an approved refund waiting to be sent', state: rowState };
  }
  const { data: payment, error: payErr } = await service.from('payments')
    .select('id, amount, currency, refund_amount, status, gateway, gateway_reference, booking_id, invoice_id, campaign_id, order_id, reservation_id, business_id, metadata, tax_allocation')
    .eq('id', row.payment_id).single();
  if (payErr || !payment) return { success: false, refundId, errorMessage: 'Payment not found', state: 'pending' };
  if (isTitanDvaPayment(payment.metadata)) return runExistingDvaRefund(service, refundId, 'dispatch');
  const { data: business } = await service.from('businesses').select('payout_mode').eq('id', row.business_id).single();
  return dispatchAndFinalize(service, refundId, null, payment, business?.payout_mode === 'direct_split');
}

/**
 * The hourly job's step for one unfinished refund (refund fix PR 7a, F50):
 * provider_pending with a provider id: asked and finished; confirmed but not
 * recorded: finalized; outcome unknown with a provider id: asked (read only)
 * and finished if the provider now knows. Nothing is ever sent again here, and
 * refunds waiting for approval, declined, or without a provider id are left as
 * they are (the unknown ones are listed for admins, N26).
 */
export async function finishUnfinishedRefund(refundId: string): Promise<ProcessRefundResult> {
  const service = createServiceClient();
  const { data: existing, error } = await service.from('refunds').select('*').eq('id', refundId).single();
  if (error || !existing) return { success: false, refundId, errorMessage: 'Refund not found', state: 'failed' };
  const { data: payment } = await service.from('payments')
    .select('id, amount, currency, refund_amount, status, gateway, gateway_reference, booking_id, invoice_id, campaign_id, order_id, reservation_id, business_id, metadata, tax_allocation')
    .eq('id', existing.payment_id).single();
  if (!payment) return { success: false, refundId, errorMessage: 'Payment not found', state: existing.status as RefundState };
  if (isTitanDvaPayment(payment.metadata)) return runExistingDvaRefund(service, refundId, 'recover');
  const { data: business } = await service.from('businesses').select('payout_mode').eq('id', existing.business_id).single();
  const isDirectSplit = business?.payout_mode === 'direct_split';
  if (existing.status === 'provider_success_unfinalized') return finalizeOnly(service, refundId, isDirectSplit);
  if ((existing.status === 'provider_pending' || existing.status === 'provider_ambiguous') && existing.provider_refund_id) {
    return reconcileAndFinalize(service, existing, payment, isDirectSplit);
  }
  return { success: false, refundId, isDirectSplit, errorMessage: 'Nothing the hourly job can finish', state: existing.status as RefundState };
}

/** How long a provider remembers a refund's idempotency key (recover_interrupted_dispatch, M355). */
const REPLAY_WINDOW_MS = 23 * 3600 * 1000;

/**
 * An approved refund whose send was cut off (refund fix PR 7a; F52, F68; the
 * coordinator's change to R4 for approved refunds only): claimed for sending
 * (dispatched_at set) more than 15 minutes ago, still 'pending', and no provider
 * answer saved.
 * - Tier 1 (replay-safe), within 23 hours of dispatched_at: resumed through
 *   recover_interrupted_dispatch (its atomic lease, so one worker at most) and sent
 *   again with the same refund id as the idempotency key: the provider returns the
 *   first result, never a second refund.
 * - Tier 1 past those 23 hours, or Tier 2: never sent again; marked outcome-unknown
 *   so it is listed for admins (N26). The update is conditional on 'pending' with a
 *   claim, so a send finishing elsewhere is never overwritten.
 * - A provider refund id already saved (the provider answered; saving its status
 *   failed): never sent again; outcome-unknown with the id kept, so the provider
 *   read finishes it.
 * Refunds the shop started (not approved) are never resent by the job: their
 * recovery stays the shop's "Refund" (resumeExistingRefund), as R4 says.
 */
export async function settleCutOffApprovedRefund(refundId: string): Promise<ProcessRefundResult> {
  const service = createServiceClient();
  const { data: row, error } = await service.from('refunds')
    .select('id, payment_id, business_id, status, gateway, approved_at, dispatched_at, provider_refund_id, recovery_dispatch_token, is_direct_split, gateway_response').eq('id', refundId).single();
  if (error || !row) return { success: false, refundId, errorMessage: 'Refund not found', state: 'pending' };
  if (row.status !== 'pending' || !row.approved_at || !row.dispatched_at) {
    return { success: false, refundId, errorMessage: 'Not a cut-off approved refund', state: row.status as RefundState };
  }
  // Paystack DVA interrupted sends belong to the receipt ledger, not the generic Tier-2 writer.
  if (row.gateway === 'paystack') {
    const { data: payment, error: paymentError } = await service.from('payments')
      .select('id,business_id,metadata').eq('id', row.payment_id).single();
    if (paymentError || !payment || payment.business_id !== row.business_id) {
      return { success: false, refundId, errorMessage: 'Payment could not be checked', state: await readDurableRefundState(service, refundId) };
    }
    if (isTitanDvaPayment(payment.metadata)) return runExistingDvaRefund(service, refundId, 'recover');
  }
  // Outcome unknown, kept with whatever the provider already answered (merged, never replaced).
  const markUnknown = async (reason: string): Promise<ProcessRefundResult> => {
    const { data: moved, error: upErr } = await service.rpc('svc_mark_refund_unknown_673', {
      p_refund_id: refundId, p_business_id: row.business_id, p_payment_id: row.payment_id,
      p_prior: row.recovery_dispatch_token ?? null, p_provider_id: row.provider_refund_id ?? null,
      p_reason: reason,
    });
    if (upErr || moved !== true) return { success: false, refundId, errorMessage: 'Refund could not be marked unknown', state: await readDurableRefundState(service, refundId) };
    return { success: false, refundId, errorMessage: 'Interrupted refund — requires manual reconciliation', state: 'provider_ambiguous' };
  };
  // The provider answered with a refund id, but saving its status failed: never sent again. It
  // becomes outcome-unknown with its id kept, so the job's provider read (step a) finishes it.
  if (row.provider_refund_id) return markUnknown('status_write_failed_after_provider_answer');
  const tier1 = TIER1_GATEWAYS.has((row.gateway as string) || '');
  if (tier1 && Date.now() - Date.parse(row.dispatched_at as string) < REPLAY_WINDOW_MS) {
    const { data: payment, error: payErr } = await service.from('payments')
      .select('id, amount, currency, refund_amount, status, gateway, gateway_reference, booking_id, invoice_id, campaign_id, order_id, reservation_id, business_id, metadata, tax_allocation')
      .eq('id', row.payment_id).single();
    if (payErr || !payment) return { success: false, refundId, errorMessage: 'Payment not found', state: 'pending' };
    const { data: business } = await service.from('businesses').select('payout_mode').eq('id', row.business_id).single();
    return recoverOrdinaryRefund(service, row, payment, business?.payout_mode === 'direct_split', 'interrupted', true);
  }
  return markUnknown(tier1 ? 'replay_window_expired' : 'interrupted_dispatch_tier2');
}
