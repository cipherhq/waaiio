import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { getEntityBalance } from '@/lib/payments/entity-balance';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';

/**
 * What a tapped pay link shows, worked out from its payment and the thing it pays for.
 *
 * Read-only: tapping changes nothing, because chat apps preview links. A state is named only
 * when the records say so; every doubt or error is `unavailable`, the general page.
 */

/** platform_settings key. Only the value `true` turns the states on. */
export const PAY_LINK_STATES_KEY = 'pay_link_states';

export type PayLinkThing = 'order' | 'booking' | 'ticket' | 'stay' | 'invoice';
export type PayLinkState =
  | { state: 'already_paid' | 'timed_out' | 'stripe_timed_out' | 'refunded' }
  | { state: 'paid_another_way' | 'closed'; thing: PayLinkThing };

export type PayLinkResult =
  | { kind: 'open'; payment: { gateway: string; metadata: unknown } }
  | { kind: 'closed'; state: PayLinkState; businessName: string; whiteLabel: boolean }
  | { kind: 'unavailable' };

const UNAVAILABLE: PayLinkResult = { kind: 'unavailable' };
const STRIPE_EXPIRED = ['expired', 'provider_terminal_expired'];

const PAYMENT_COLUMNS = 'id, business_id, status, gateway, gateway_status, finalization_completed_at, deleted_at, '
  + 'booking_id, order_id, invoice_id, reservation_id, metadata';

interface PaymentRow {
  id: string;
  business_id: string | null;
  status: string;
  gateway: string;
  gateway_status: string | null;
  finalization_completed_at: string | null;
  deleted_at: string | null;
  booking_id: string | null;
  order_id: string | null;
  invoice_id: string | null;
  reservation_id: string | null;
  metadata: unknown;
}

interface SiblingRow {
  status: string;
  gateway_status: string | null;
  amount: number | string | null;
  refund_amount: number | string | null;
}

interface Thing {
  label: PayLinkThing;
  closed: boolean;
  /** The invoice itself says it is paid. Other things are judged by their balance. */
  invoicePaid: boolean;
  balanceOf: { bookingId?: string; orderId?: string; reservationId?: string } | null;
  siblings: SiblingRow[];
}

/** Missing, off or unreadable: false, and the gate works exactly as without states. */
export async function payLinkStatesOn(supabase: SupabaseClient): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from('platform_settings').select('value').eq('key', PAY_LINK_STATES_KEY).maybeSingle();
    return !error && data?.value === true;
  } catch {
    return false;
  }
}

export async function resolvePayLink(supabase: SupabaseClient, paymentId: string): Promise<PayLinkResult> {
  try {
    const { data, error } = await supabase
      .from('payments').select(PAYMENT_COLUMNS).eq('id', paymentId).maybeSingle<PaymentRow>();
    if (error) throw error;
    if (!data || data.deleted_at) return UNAVAILABLE;

    const thing = await loadThing(supabase, data);
    if (thing === 'doubt') return UNAVAILABLE;

    const state = await stateOf(supabase, data, thing);
    if (state === 'unavailable') return UNAVAILABLE;
    if (state === 'open') return { kind: 'open', payment: { gateway: data.gateway, metadata: data.metadata } };

    const { data: business, error: businessError } = await supabase
      .from('businesses').select('name, is_whitelabel').eq('id', data.business_id).maybeSingle();
    if (businessError) throw businessError;
    const businessName = (business?.name as string | undefined)?.trim();
    if (!businessName) return UNAVAILABLE;
    return { kind: 'closed', state, businessName, whiteLabel: business?.is_whitelabel === true };
  } catch (err) {
    logger.withContext({ op: 'pay-link.state', ...safeLogErrorContext(err) }).error('[PAY-LINK] State lookup failed');
    return UNAVAILABLE;
  }
}

/** The first matching rule wins; the order is part of the contract. */
async function stateOf(
  supabase: SupabaseClient, payment: PaymentRow, thing: Thing | null,
): Promise<PayLinkState | 'open' | 'unavailable'> {
  // Waaiio is not certain about this payment, or another payment for the same thing is under review
  if (payment.status === 'pending' && payment.gateway_status !== 'pending') return 'unavailable';
  if (thing?.siblings.some(s => s.gateway_status?.startsWith('review_required:'))) return 'unavailable';

  if (payment.status === 'refunded') return { state: 'refunded' };
  if (payment.status === 'success') {
    return payment.finalization_completed_at && !thing?.closed ? { state: 'already_paid' } : 'unavailable';
  }
  if (payment.status !== 'pending' && payment.status !== 'failed') return 'unavailable';

  if (thing?.closed) {
    return thing.label === 'order' && payment.gateway_status === 'stale_order_cancelled'
      ? { state: 'timed_out' }
      : { state: 'closed', thing: thing.label };
  }
  if (thing && await paidAnotherWay(supabase, thing)) return { state: 'paid_another_way', thing: thing.label };

  if (payment.status === 'pending') return 'open';
  return payment.gateway === 'stripe' && STRIPE_EXPIRED.includes(payment.gateway_status ?? '')
    ? { state: 'stripe_timed_out' }
    : 'unavailable';
}

/**
 * What the payment pays for: null when it has no such thing (donation, stand-alone, recurring
 * setup), `'doubt'` when its records disagree. A campaign is never the thing, so one donor's
 * payment never affects another donor's link.
 */
async function loadThing(supabase: SupabaseClient, payment: PaymentRow): Promise<Thing | null | 'doubt'> {
  const metadata = (payment.metadata || {}) as Record<string, unknown>;
  if (metadata.type === 'recurring_setup') return null;

  const metadataOrderId = (metadata.order_id as string | null | undefined) || null;
  if (payment.order_id && metadataOrderId && payment.order_id !== metadataOrderId) return 'doubt';
  const { booking_id: bookingId, reservation_id: reservationId, invoice_id: invoiceId } = payment;
  const orderId = payment.order_id || metadataOrderId;

  const ids = [bookingId, orderId, reservationId, invoiceId].filter(Boolean);
  if (ids.length === 0) return null;
  if (ids.length > 1) return 'doubt';
  const id = ids[0] as string;

  const [table, columns] = orderId ? ['orders', 'id, business_id, status, deleted_at']
    : bookingId ? ['bookings', 'id, business_id, status, deleted_at, flow_type']
      : reservationId ? ['reservations', 'id, business_id, status']
        : ['invoices', 'id, business_id, status'];
  const { data, error } = await supabase.from(table).select(columns).eq('id', id).maybeSingle<{
    id: string; business_id: string | null; status: string; deleted_at?: string | null; flow_type?: string | null;
  }>();
  if (error) throw error;
  if (!data?.business_id || data.business_id !== payment.business_id) return 'doubt';

  // Other payments of this business for the same thing
  let query = supabase.from('payments').select('status, gateway_status, amount, refund_amount')
    .eq('business_id', data.business_id).neq('id', payment.id);
  if (orderId) {
    const safeId = sanitizeFilterValue(data.id);
    query = query.or(`order_id.eq.${safeId},metadata->>order_id.eq.${safeId}`);
  } else {
    query = query.eq(bookingId ? 'booking_id' : reservationId ? 'reservation_id' : 'invoice_id', data.id);
  }
  const { data: siblings, error: siblingsError } = await query.returns<SiblingRow[]>();
  if (siblingsError) throw siblingsError;

  return {
    label: orderId ? 'order' : reservationId ? 'stay' : invoiceId ? 'invoice'
      : data.flow_type === 'ticketing' ? 'ticket' : 'booking',
    closed: data.status === 'cancelled' || !!data.deleted_at,
    invoicePaid: !!invoiceId && data.status === 'paid',
    balanceOf: orderId ? { orderId: data.id } : bookingId ? { bookingId: data.id }
      : reservationId ? { reservationId: data.id } : null,
    siblings: siblings ?? [],
  };
}

/** Only the real balance decides, and only money this business received; any doubt is "no". */
async function paidAnotherWay(supabase: SupabaseClient, thing: Thing): Promise<boolean> {
  if (!thing.balanceOf) return thing.invoicePaid;
  const received = thing.siblings
    .filter(s => s.status === 'success')
    .reduce((sum, s) => sum + Math.max(0, Number(s.amount || 0) - Number(s.refund_amount || 0)), 0);
  if (received <= 0) return false;
  const balance = await getEntityBalance(supabase, thing.balanceOf);
  return !!balance && balance.totalAmount > 0 && balance.balanceDue === 0 && received >= balance.totalAmount;
}
