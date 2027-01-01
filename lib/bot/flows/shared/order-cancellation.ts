import type { FlowContext, ValidationResult } from '../types';
import { getFlowCopy } from '../flow-localization';
import { managedTender, uuidPattern } from '@/lib/shop/web-bank-service';
import { phoneDigits } from '@/lib/waaiio-delivery/checkout';
import { checkDvaPaymentForOrder, lateIvePaidForOrder, lateIvePaidMessage, LATE_IVE_PAID_RETRY } from '@/lib/payments/late-payment-ive-paid';

type CancelReason = 'customer_cancel' | 'saved_card_cancelled';
type ScopedOrder = {
  id: string;
  business_id: string;
  user_id: string | null;
  bot_session_id: string | null;
  delivery_phone: string | null;
  reference_code: string;
  channel: string | null;
  payment_due: string | null;
};

type CancelOutcome =
  | { kind: 'cancelled' | 'already_cancelled' | 'confirmed'; text: string }
  | { kind: 'preserved'; text: string; hold?: boolean };

function unavailable(ctx: FlowContext): CancelOutcome {
  return { kind: 'preserved', text: getFlowCopy(ctx.copyLang, 'nav.cancel_retry') };
}

/** Only a live, version-matched private WhatsApp session may identify the order.
 * The existing cancellation RPC is still the locked order/payment authority. */
async function readScope(ctx: FlowContext, orderId: string): Promise<ScopedOrder | null> {
  const session = ctx.session;
  const businessId = ctx.business?.id;
  const sender = phoneDigits(ctx.from);
  if (!businessId || !uuidPattern.test(businessId) || businessId !== session.business_id
    || !uuidPattern.test(orderId) || orderId !== session.session_data.order_id
    || !uuidPattern.test(session.id) || !Number.isSafeInteger(session.version) || session.version < 0
    || !['process_order', 'await_order_payment'].includes(session.current_step)
    || !sender || (session.user_id !== null && !uuidPattern.test(session.user_id))) return null;

  const { data: order, error } = await ctx.supabase.from('orders')
    .select('id,business_id,user_id,bot_session_id,delivery_phone,reference_code,channel,payment_due')
    .eq('id', orderId).eq('business_id', businessId).maybeSingle();
  if (error || !order || order.id !== orderId || order.business_id !== businessId
    || typeof order.reference_code !== 'string' || !order.reference_code
    || order.payment_due !== null || (order.channel !== 'whatsapp'
      && !(order.channel === null && order.bot_session_id === session.id))) return null;

  if (order.user_id !== null) {
    if (order.user_id !== session.user_id) return null;
  } else if (order.bot_session_id !== session.id || phoneDigits(order.delivery_phone || '') !== sender) {
    return null;
  }
  // The managed-tender classifier is authoritative even while its rollout is off.
  if (await managedTender(ctx.supabase, orderId)) return null;

  // The last read is the current session, never a cached or client-supplied locator.
  const { data: live, error: sessionError } = await ctx.supabase.from('bot_sessions')
    .select('id,business_id,user_id,whatsapp_number,version,is_active,expires_at,current_step,session_data')
    .eq('id', session.id).eq('business_id', businessId).eq('version', session.version).eq('is_active', true)
    .maybeSingle();
  if (sessionError || !live || live.id !== session.id || live.business_id !== businessId
    || live.user_id !== session.user_id || live.version !== session.version || live.is_active !== true
    || live.current_step !== session.current_step || live.session_data?.order_id !== orderId
    || phoneDigits(live.whatsapp_number || '') !== sender
    || !(Date.parse(live.expires_at) > Date.now())) return null;

  return order as ScopedOrder;
}

/** Checkout exposure cannot be disproved by a missing gateway reference alone.
 * The synthetic saved-card locator is not a provider checkout URL. */
async function mayHaveExposedCheckout(ctx: FlowContext, order: ScopedOrder): Promise<boolean> {
  const ref = ctx.session.session_data.payment_reference;
  const savedReference = `${order.reference_code}-saved`;
  const referenceUncertain = typeof ref === 'string' && !!ref && ref !== savedReference;

  try {
    const { data, error } = await ctx.supabase.from('payments')
      .select('id,order_id,business_id,payment_method,metadata')
      .eq('business_id', order.business_id)
      .or(`order_id.eq.${order.id},metadata->>order_id.eq.${order.id}`)
      .limit(100);
    if (error || !Array.isArray(data) || data.length >= 100) return true;
    return referenceUncertain || data.some(row => {
      if (row.business_id !== order.business_id || (row.order_id !== order.id && row.metadata?.order_id !== order.id)) return true;
      // Any actual checkout URL or unknown/non-saved-card history warrants the approved caution.
      if (row.metadata?.checkout_url) return true;
      return row.payment_method !== 'saved_card' || row.metadata?.saved_method !== true;
    });
  } catch {
    return true;
  }
}

/** No provider precheck is implied here. Preserve current DVA/late review,
 * check the live scope again, and honor the canonical RPC's actual result. */
async function cancelOrder(ctx: FlowContext, reason: CancelReason, successText: string): Promise<CancelOutcome> {
  const orderId = ctx.session.session_data.order_id;
  if (typeof orderId !== 'string') return unavailable(ctx);
  let order: ScopedOrder | null;
  let caution: boolean;
  let result: { data: unknown; error: unknown };
  try {
    order = await readScope(ctx, orderId);
    if (!order) return unavailable(ctx);
    const dva = await checkDvaPaymentForOrder(ctx.supabase, {
      orderId, businessId: order.business_id, customerId: order.user_id,
    });
    const late = await lateIvePaidForOrder(ctx.supabase, orderId, order.business_id);
    const cautionResult = !dva && !late ? await mayHaveExposedCheckout(ctx, order) : false;
    const live = await readScope(ctx, orderId);
    if (!live || live.user_id !== order.user_id || live.bot_session_id !== order.bot_session_id
      || live.delivery_phone !== order.delivery_phone || live.channel !== order.channel
      || live.reference_code !== order.reference_code) return unavailable(ctx);
    // A known review takes precedence over finalized DVA copy. A failed lookup
    // must not authorize cancellation or be represented as known payment review.
    const answer = late || dva;
    if (answer) {
      if ('error' in answer) {
        return { kind: 'preserved', text: LATE_IVE_PAID_RETRY };
      }
      if (answer.confirmed) return { kind: 'confirmed', text: lateIvePaidMessage(answer) };
      return { kind: 'preserved', text: lateIvePaidMessage(answer), hold: true };
    }
    if (ctx.session.session_data._late_payment_recorded || ctx.session.session_data._payment_retry_blocked) {
      return { kind: 'preserved', text: "We're still verifying your previous payment. Tap *I've Paid* to check again." };
    }

    caution = cautionResult;
    result = await ctx.supabase.rpc('cancel_order_immediate', { p_order_id: orderId, p_reason: reason });
  } catch {
    return unavailable(ctx);
  }

  if (result.error || !result.data || typeof result.data !== 'object') return unavailable(ctx);
  const outcome = result.data as { cancelled?: unknown; reason?: unknown };
  if (outcome.cancelled === true) {
    const text = caution
      ? `❌ Order *${order.reference_code}* is cancelled.\n\n⚠️ Please don't use the old payment link.\n💬 If you have just paid, contact *${ctx.business!.name || 'the business'}* with your receipt.`
      : successText;
    try {
      await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(text) });
    } finally {
      // Existing rules and sequences fire only on the actual winning cancellation.
      const { fireCustomerOrderCancelled } = await import('@/lib/bot/automation/order-status-automation');
      await fireCustomerOrderCancelled(ctx.supabase, order.business_id, ctx.business!.name || '', orderId,
        { cancelled: true }, async (to, text) => { await ctx.sender.sendText({ to, text }); });
    }
    return { kind: 'cancelled', text };
  }
  if (outcome.cancelled !== false) return unavailable(ctx);
  if (outcome.reason === 'cancelled') return { kind: 'already_cancelled',
    text: `Your order *${order.reference_code}* was already cancelled.${caution ? " Please don't use the old payment link." : ''}` };
  if (outcome.reason === 'confirmed') return { kind: 'confirmed', text: `Your order *${order.reference_code}* is already confirmed! Send *Hi* to start a new order.` };
  if (outcome.reason === 'has_successful_payment' || outcome.reason === 'paid_pending_approval') {
    return { kind: 'preserved', text: "Your order is being processed. Tap *I've Paid* to check again." };
  }
  if (['processing', 'ready', 'shipped', 'delivered'].includes(String(outcome.reason))) {
    return { kind: 'preserved', text: `Your order *${order.reference_code}* is already being processed. Please contact the business for help.` };
  }
  return unavailable(ctx);
}

export async function explicitOrderCancellation(
  ctx: FlowContext, reason: CancelReason, successText: string, successAction: 'cancel' | 'cancelled',
): Promise<ValidationResult> {
  // A failed validation normally re-runs a payment prompt, and a successful
  // validation may use merchant branch overrides. This explicit action only answers.
  ctx.orderCancellationTurn = reason === 'saved_card_cancelled' ? 'saved_card' : 'explicit';
  const outcome = await cancelOrder(ctx, reason, successText);
  if (outcome.kind === 'preserved') {
    if (outcome.hold) {
      ctx.session.session_data._payment_retry_blocked = true;
      ctx.session.session_data._late_payment_recorded = true;
    }
    return { valid: false, persistSessionDataOnFailure: Boolean(outcome.hold), errorMessage: outcome.text };
  }
  if (outcome.kind !== 'cancelled') await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(outcome.text) });
  return { valid: true, data: { _action: outcome.kind === 'confirmed' ? 'already_confirmed' : successAction } };
}

/** Current saved-card cancellation consumes just its intent and recovers at the existing payment step. */
export async function explicitSavedCardCancellation(ctx: FlowContext): Promise<string | null> {
  const result = await explicitOrderCancellation(ctx, 'saved_card_cancelled',
    'Order cancelled. Send *Hi* to start over.', 'cancelled');
  delete ctx.session.session_data._saved_card_cancelled;
  if (result.valid) {
    Object.assign(ctx.session.session_data, result.data);
    return null;
  }
  await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(result.errorMessage || getFlowCopy(ctx.copyLang, 'nav.cancel_retry')) });
  return 'await_order_payment';
}
