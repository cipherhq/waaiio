/**
 * Waaiio Delivery money (requirements r3.1 PR-3: WD-M1, WD-M3, WD-M5, WD-M6 with Q6 = A, WD-M10; NR1, NR2).
 *
 * Server only. One payment carries the goods and the delivery. The delivery part (payments.waaiio_delivery_amount)
 * is Waaiio's money: it is read from the order's Waaiio Delivery record (M604), never from the client, and the
 * database (M609 payment guard) refuses any payment of such an order that does not carry exactly that part, on
 * any route other than Waaiio's own Paystack in NGN (custody route B1).
 *
 * Waaiio's fee is charged on the goods only (WD-M3): every fee site passes goodsAmount(...) as the fee base.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** The order's Waaiio Delivery record, as the payment needs it. */
export interface DeliveryPin {
  quoteId: string;
  feeMinor: number;
  currency: string;
  status: string;
  /** The delivery part in the unit of payments.amount (naira). */
  deliveryAmount: number;
}

export type DeliveryPinResult = { ok: true; pin: DeliveryPin | null } | { ok: false };

/**
 * The Waaiio Delivery record of an order, or null when the order has none. { ok: false } when it cannot be read:
 * callers must then refuse to create a payment (fail closed), because the database would refuse it anyway.
 */
export async function loadDeliveryPin(supabase: SupabaseClient, orderId: string | null | undefined): Promise<DeliveryPinResult> {
  if (!orderId) return { ok: true, pin: null };
  const { data, error } = await supabase
    .from('waaiio_delivery_orders')
    .select('quote_id, fee_minor, currency, status')
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) return { ok: false };
  if (!data) return { ok: true, pin: null };
  const feeMinor = Number(data.fee_minor);
  if (!Number.isSafeInteger(feeMinor) || feeMinor <= 0 || !data.quote_id) return { ok: false };
  return {
    ok: true,
    pin: {
      quoteId: String(data.quote_id), feeMinor, currency: String(data.currency), status: String(data.status),
      deliveryAmount: deliveryAmountFromMinor(feeMinor),
    },
  };
}

/** Kobo to naira, exact to two places. */
export function deliveryAmountFromMinor(feeMinor: number): number {
  return Math.round(feeMinor) / 100;
}

/** The goods part of a payment: the amount Waaiio's fee is charged on (WD-M3). */
export function goodsAmount(amount: number, deliveryAmount: number | null | undefined): number {
  if (!deliveryAmount) return amount;
  return Math.round((amount - deliveryAmount) * 100) / 100;
}

/** Why a payment for a Waaiio Delivery order cannot be made on this route (AT-11c), or null when it can. */
export function deliveryRouteRefusal(p: {
  pin: DeliveryPin; gateway: string; currency: string; split?: boolean; byo?: boolean; connect?: boolean;
}): string | null {
  if (p.pin.status !== 'awaiting_payment') return 'delivery_already_paid';
  if (p.gateway !== 'paystack') return 'route_not_supported';
  if ((p.currency || '').toUpperCase() !== 'NGN' || p.pin.currency !== 'NGN') return 'route_not_supported';
  if (p.split || p.byo || p.connect) return 'route_not_supported';
  return null;
}

/**
 * The exact split of one provider fee between goods and delivery (Q6 = A, NR2), mirroring the database's
 * private.wdm_split_gateway_fee: goods share = round(fee × goods / amount, 2), delivery share = fee − goods share.
 */
export function splitGatewayFee(amount: number, deliveryAmount: number, fee: number): { goods: number; delivery: number } {
  const goods = Math.round((fee * (amount - deliveryAmount) / amount) * 100) / 100;
  return { goods, delivery: Math.round((fee - goods) * 100) / 100 };
}
