/**
 * Merchant WhatsApp broadcast cost estimate (#1358).
 *
 * This estimates what a MERCHANT is charged to broadcast, which must match what
 * billing actually charges on a send. Per M461 (cross-border billing, still in
 * force through M608), `authorize_message_send` resolves the currency and rate
 * from the BUSINESS's country — not the recipient's — and charges that one rate
 * in the business's currency for every message, regardless of where each
 * recipient is. So the estimate is: one country → one currency → one rate ×
 * recipient count (the same resolution `lib/messaging/low-balance-alerts`
 * `billingCurrencyAndRate` performs).
 *
 * This is NOT the admin broadcast estimate: admin broadcasts are Waaiio-paid and
 * priced per recipient country (`lib/admin-broadcast/whatsapp.ts:estimateCost`).
 * Pure and read-only: it computes a figure and charges nothing. The real charge
 * still happens at send; this is advisory (Meta's rate can differ), so callers
 * label it "estimated".
 */

import { billingCurrencyAndRate } from '@/lib/messaging/low-balance-alerts';

export interface BroadcastCostEstimate {
  /** The business's billing currency for this rate. */
  currency: string;
  /** Per-message cost (minor units) at the business-country rate. */
  perMessageMinor: number;
  recipients: number;
  /** perMessageMinor × recipients. */
  totalMinor: number;
}

/**
 * The merchant-charged estimate at the business-country rate, in the business's
 * currency. Null when the business country has no priced rate (or no/ambiguous
 * currency) — the caller then shows "estimate unavailable" rather than a wrong
 * total.
 */
export function estimateBroadcastCost(
  pricing: Parameters<typeof billingCurrencyAndRate>[0],
  businessCountry: string | null,
  category: 'marketing' | 'utility',
  recipients: number,
): BroadcastCostEstimate | null {
  if (!businessCountry) return null;
  const rate = billingCurrencyAndRate(pricing, businessCountry, category);
  if (!rate || rate.cost === null) return null;
  const count = Math.max(0, recipients);
  return { currency: rate.currency, perMessageMinor: rate.cost, recipients: count, totalMinor: rate.cost * count };
}
