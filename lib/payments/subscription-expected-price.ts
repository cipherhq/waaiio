/**
 * Server-side price authority for a Waaiio plan payment.
 *
 * Mirrors the pricing used by `app/api/onboarding/subscribe/route.ts` when it
 * creates a checkout: the business's country chooses the currency
 * (`resolveCountryGateway`), and `countries.pricing[plan].price` (major units,
 * the monthly price) is the plan price, with the F1 (M691) per-country override
 * applied when set. The optional `interval` scales that monthly price to the
 * billing cadence — month (default, unchanged), quarter (×3) or year (×12) —
 * less the F18/S12 interval discount; there are no trials or promo codes.
 *
 * `app/api/onboarding/verify/route.ts` uses this to check a provider payment
 * against the real plan price for the payment's billing interval before any
 * subscription row is written, so the stored subscription amount is never
 * copied from an unchecked payment.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveCountryGateway } from '@/lib/payments/gateway-resolver';
import { resolveCountryPlanPrice } from '@/lib/payments/planPrice';
import { resolveCountryDiscount } from '@/lib/payments/billingDiscount';
import { intervalMonths, type BillingInterval } from '@/lib/payments/billingInterval';
import { loadPlatformSettings } from '@/lib/platformSettings';

export type ExpectedPlanPrice =
  | { ok: true; amountMinor: number; currency: string }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The expected amount, in minor units, for one billing interval of a plan whose monthly price is
 * `monthlyMajor` (major units). F18/S12(f):
 *   - month: the pre-F18 behaviour exactly — round the monthly price to whole minor units, no discount.
 *   - quarter/year: prepay `intervalMonths` months, less `discountPct`, then truncate the discounted total
 *     to whole MAJOR units (to the merchant's benefit — the Owner-approved naira model) before converting
 *     to minor. A bad `discountPct` (non-finite, out of range) fails safe to 0 so it can never widen or
 *     invert the discount.
 * Pure and config-free, so the arithmetic is unit-tested on synthetic numbers.
 */
export function expectedIntervalMinor(monthlyMajor: number, interval: BillingInterval, discountPct: number): number {
  if (interval === 'month') {
    return Math.round(monthlyMajor * 100);
  }
  const pct = typeof discountPct === 'number' && Number.isFinite(discountPct)
    ? Math.min(100, Math.max(0, Math.trunc(discountPct)))
    : 0;
  // Integer-intermediate: multiply before dividing so the discount is applied without binary-fraction
  // drift (a `(1 - pct/100)` factor could nudge an exact result just under an integer and drop a whole
  // major unit at unusual percentages). Still floors to whole major units, to the merchant's benefit.
  return Math.floor((monthlyMajor * intervalMonths(interval) * (100 - pct)) / 100) * 100;
}

export async function resolveExpectedPlanPrice(
  service: SupabaseClient,
  businessId: string,
  plan: string,
  interval: BillingInterval = 'month',
): Promise<ExpectedPlanPrice> {
  const { data: biz, error: bizErr } = await service
    .from('businesses')
    .select('country_code')
    .eq('id', businessId)
    .single();
  if (bizErr || !biz?.country_code) {
    return { ok: false, reason: 'business_country_unavailable' };
  }

  const countryCode = biz.country_code as string;
  const gatewayResult = await resolveCountryGateway(service, countryCode);
  if (!gatewayResult.gateway) {
    return { ok: false, reason: gatewayResult.reason };
  }

  const { data: countryRow, error: countryErr } = await service
    .from('countries')
    .select('pricing')
    .eq('code', countryCode)
    .eq('is_active', true)
    .single();
  if (countryErr || !countryRow || !isRecord(countryRow.pricing)) {
    return { ok: false, reason: 'regional_pricing_unavailable' };
  }

  const tierPricing = countryRow.pricing[plan];
  if (!isRecord(tierPricing) || typeof tierPricing.price !== 'number' || tierPricing.price <= 0) {
    return { ok: false, reason: 'plan_pricing_unavailable' };
  }

  // F1 (M691): a per-country plan-price override wins when set, so the checked amount matches what
  // subscribe charges. Inert by default — null unless a country_plan_price value is set, then it
  // falls straight through to the countries.pricing price.
  const settings = await loadPlatformSettings({ useServiceClient: true });
  const override = resolveCountryPlanPrice(settings.country_plan_price, countryCode, plan);
  const effectivePrice = override ? override.price : tierPricing.price;

  // F18/S12(f): interval-aware expected amount. 'month' is byte-for-byte the pre-F18 behaviour; the
  // longer cadences prepay `intervalMonths` months of the (overridden) monthly price, less the interval
  // discount. month → 0 discount. The discounted multi-month total is truncated to whole MAJOR units, to
  // the merchant's benefit (the Owner-approved naira model; enabling a subunit currency is a future Owner
  // decision — F18 is NG-first and other countries stay month-only until set). Inert until a country's
  // intervals are enabled: no non-month purchase can start otherwise.
  // The interval discount: a per-country override (M692) wins over the platform scalar, which is the
  // default. month carries no discount. The clamp/fail-safe lives in expectedIntervalMinor.
  let discountPct = 0;
  if (interval !== 'month') {
    const label = interval === 'year' ? 'annual' : 'quarterly';
    const overridePct = resolveCountryDiscount(settings.country_discount, countryCode, label);
    const scalarPct = label === 'annual'
      ? settings.annual_discount_percentage
      : settings.quarterly_discount_percentage;
    discountPct = overridePct ?? scalarPct;
  }

  return {
    ok: true,
    amountMinor: expectedIntervalMinor(effectivePrice, interval, discountPct),
    currency: gatewayResult.currency.toUpperCase(),
  };
}
