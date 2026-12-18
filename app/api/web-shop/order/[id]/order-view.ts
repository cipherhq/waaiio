import type { ShopProduct } from '@/lib/shop/public-shop';
import type { WebCartItem } from '@/lib/shop/web-shop-types';

/**
 * Pure helpers shared by the web order routes (#1201 step 2): the order page API, cancel,
 * receipt and "Order again". No database or network calls, so the rules can be tested alone.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The order UUID is the only credential for the public order routes, so reject anything else early. */
export function isOrderId(id: unknown): id is string {
  return typeof id === 'string' && UUID_RE.test(id);
}

/** WS-OP2: the last 4 digits of the delivery phone only. */
export function phoneLast4(phone: string | null | undefined): string {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : '';
}

/**
 * WS-OP2: the first line of the delivery address only. A one-line address is cut at its first
 * comma ("12 Allen Ave, Ikeja, Lagos" → "12 Allen Ave"), so a forwarded order link does not show
 * the full street, area and city of a typed single-line address.
 */
export function maskAddress(address: string | null | undefined): string {
  const text = String(address || '').trim();
  if (!text) return '';
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length > 1) return lines[0];
  const comma = text.indexOf(',');
  return (comma > 0 ? text.slice(0, comma) : text).trim();
}

/**
 * What one provider check says about a pending payment, for the cancel paths (WS-O2/WS-O5).
 * - paid: the provider holds a successful charge (reconcile already ran the normal success path).
 * - unpaid: nothing was charged and nothing can still settle from this attempt; safe to cancel.
 *   An open, unpaid Stripe Checkout session counts as unpaid: if the customer pays it after the
 *   cancel, that is a late payment, handled by the existing late-payment path (Owner, Q13).
 * - in_flight: the provider reports a charge still being processed; wait, then decide.
 * - error: the provider could not be read; never cancel on a guess.
 */
export type ProviderCheck = 'paid' | 'unpaid' | 'in_flight' | 'error';

export interface ReconcileOutcome {
  providerOutcome: 'verified' | 'not_paid' | 'retryable_error' | 'config_error' | 'skipped';
  providerReason?: string;
}

const IN_FLIGHT_RE = /^(paystack_status_indeterminate: (pending|ongoing|processing|queued|send_otp|send_pin|send_birthday|send_phone|send_address|open_url)|stripe_pi_indeterminate: (processing|requires_action|requires_capture|requires_confirmation)|flutterwave_status_indeterminate: pending|square_status_indeterminate: (pending|approved))$/i;
const STRIPE_OPEN_UNPAID = 'stripe_checkout_indeterminate: status=open payment_status=unpaid';

export function classifyProviderCheck(r: ReconcileOutcome): ProviderCheck {
  switch (r.providerOutcome) {
    case 'verified': return 'paid';
    case 'not_paid': return 'unpaid';
    // Skipped = already settled by another path (terminal, or a late-payment record). The cancel
    // RPC's own payment fence is the final word, so let it decide.
    case 'skipped': return 'unpaid';
    case 'retryable_error': {
      const reason = String(r.providerReason || '');
      if (reason === STRIPE_OPEN_UNPAID) return 'unpaid';
      if (IN_FLIGHT_RE.test(reason)) return 'in_flight';
      return 'error';
    }
    default: return 'error';
  }
}

/** Combine the checks for every pending payment of one order: paid wins, then error, then in-flight. */
export function combineChecks(checks: ProviderCheck[]): ProviderCheck {
  if (checks.includes('paid')) return 'paid';
  if (checks.includes('error')) return 'error';
  if (checks.includes('in_flight')) return 'in_flight';
  return 'unpaid';
}

/** WS-O2: unpaid web orders are released after 30 minutes. */
export const WEB_ORDER_HOLD_MINUTES = 30;

export function isPastHold(createdAt: string | null | undefined, now: Date = new Date()): boolean {
  const t = Date.parse(String(createdAt || ''));
  return Number.isFinite(t) && now.getTime() - t >= WEB_ORDER_HOLD_MINUTES * 60_000;
}

/** Statuses that mean the shop has the money and is (or was) fulfilling the order. */
const PAID_ORDER_STATUSES = new Set(['confirmed', 'processing', 'shipped', 'ready', 'delivered', 'paid_pending_approval']);

export function isPaidOrderStatus(status: string | null | undefined): boolean {
  return PAID_ORDER_STATUSES.has(String(status || ''));
}

export interface StoredLine {
  product_id: string | null;
  variant_id: string | null;
  quantity: number;
  addons: Array<{ id?: string; quantity?: number }> | null;
  products: { name: string } | null;
}

/**
 * Rebuild one past order line from today's shop (WS-OP3). Returns the cart line at today's price,
 * or null when it cannot be bought online today: gone, not on sale today, out of stock, WhatsApp-only
 * (price on request, negotiable or quote add-on), a size no longer offered, an add-on no longer
 * offered, or a required add-on the old line does not have. No promo is carried.
 */
export function refillLine(line: StoredLine, product: ShopProduct | undefined): WebCartItem | null {
  if (!product || product.cart.mode === 'whatsapp') return null;
  const facts = product.cart;
  let price = facts.basePrice;
  let variantLabel: string | undefined;
  if (facts.variants.length > 0 || line.variant_id) {
    const v = facts.variants.find(x => x.id === line.variant_id);
    if (!v) return null;
    price = v.price;
    variantLabel = v.label;
  }
  if (!(price > 0)) return null;

  const wanted = Array.isArray(line.addons) ? line.addons : [];
  const addons: NonNullable<WebCartItem['addons']> = [];
  for (const w of wanted) {
    const a = facts.addons.find(x => x.id === w.id);
    if (!a) return null;
    let qty = a.priceType === 'per_unit' ? Math.max(a.minQuantity, Math.floor(Number(w.quantity) || 1)) : 1;
    if (a.maxQuantity != null) qty = Math.min(qty, a.maxQuantity);
    addons.push({ id: a.id, name: a.name, price: a.price, quantity: qty });
  }
  if (facts.addons.some(a => a.isRequired && !addons.some(x => x.id === a.id))) return null;

  return {
    product_id: product.id,
    name: product.name,
    quantity: Math.max(facts.minOrderQty, Math.floor(Number(line.quantity) || 1)),
    price,
    variant_id: line.variant_id || undefined,
    variant_label: variantLabel,
    image_url: product.images[0] || null,
    addons: addons.length > 0 ? addons : undefined,
    min_order_qty: facts.minOrderQty,
  };
}
