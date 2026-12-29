import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { resolveCountryPlanPrice, type CountryPlanPriceConfig } from '@/lib/payments/planPrice';
import { resolveCountryDiscount, type CountryDiscountConfig } from '@/lib/payments/billingDiscount';
import { resolveCountryIntervals, type CountryIntervalsConfig, type BillingInterval } from '@/lib/payments/billingInterval';
import { expectedIntervalMinor } from '@/lib/payments/subscription-expected-price';
import { resolveCountryFee, type CountryFeeConfig } from '@/lib/payments/calculateFee';

/**
 * Public-safe pricing projection — #270
 *
 * Reads authoritative commercial state via service client and returns
 * an exact allowlisted DTO. No raw config_snapshot, no generic
 * platform_settings rows, no internal fee-policy fields.
 *
 * Fail-closed: returns 503 if any authoritative read fails.
 */

// Category labels for customer-facing presentation
const CATEGORY_LABELS: Record<string, string> = {
  scheduling: 'Appointments & Scheduling',
  reservation: 'Reservations',
  ticketing: 'Events & Tickets',
  ordering: 'Orders & Delivery',
  invoice: 'Invoices',
  giving: 'Donations & Giving',
  payment: 'Payments',
  recurring: 'Recurring Payments',
};

export const revalidate = 60; // ISR — revalidate every 60s

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const countryCode = (searchParams.get('country') || 'NG').toUpperCase().slice(0, 4);

    const supabase = createServiceClient();

    // 1. Read latest effective config snapshot
    const { data: versionRow, error: versionError } = await supabase
      .from('platform_config_versions')
      .select('id, config_snapshot')
      .lte('effective_from', new Date().toISOString())
      .order('effective_from', { ascending: false })
      .limit(1)
      .single();

    if (versionError || !versionRow?.config_snapshot) {
      console.error('[public/pricing] Failed to read config version:', versionError?.message);
      return NextResponse.json(
        { error: 'pricing_unavailable', message: 'Pricing information is temporarily unavailable. Please try again.' },
        { status: 503 },
      );
    }

    const snapshot = versionRow.config_snapshot as Record<string, unknown>;

    // 2. Read the requested country row
    const { data: countryRow, error: countryError } = await supabase
      .from('countries')
      .select('code, name, currency_code, currency_symbol, currency_locale, flag, pricing, payment_gateway')
      .eq('code', countryCode)
      .eq('is_active', true)
      .single();

    if (countryError || !countryRow?.pricing) {
      console.error('[public/pricing] Failed to read country:', countryCode, countryError?.message);
      return NextResponse.json(
        { error: 'pricing_unavailable', message: 'Pricing information is temporarily unavailable for this region.' },
        { status: 503 },
      );
    }

    // 3. Read all active countries for the country picker
    const { data: allCountries, error: countriesError } = await supabase
      .from('countries')
      .select('code, name, currency_code, currency_symbol, currency_locale, flag, pricing, payment_gateway')
      .eq('is_active', true)
      .order('sort_order', { ascending: true });

    if (countriesError || !allCountries?.length) {
      console.error('[public/pricing] Failed to read countries list:', countriesError?.message);
      return NextResponse.json(
        { error: 'pricing_unavailable', message: 'Pricing information is temporarily unavailable.' },
        { status: 503 },
      );
    }

    // 4. Extract ONLY safe fields from snapshot — field-by-field, no spread
    const trialDays = typeof snapshot.trial_days === 'number' ? snapshot.trial_days : null;
    if (trialDays === null) {
      console.error('[public/pricing] trial_days missing or invalid in config snapshot');
      return NextResponse.json(
        { error: 'pricing_unavailable', message: 'Pricing configuration is incomplete.' },
        { status: 503 },
      );
    }

    const baseAnnualDiscount = typeof snapshot.annual_discount_percentage === 'number'
      ? snapshot.annual_discount_percentage
      : null;
    if (baseAnnualDiscount === null) {
      console.error('[public/pricing] annual_discount_percentage missing or invalid in config snapshot');
      return NextResponse.json(
        { error: 'pricing_unavailable', message: 'Pricing configuration is incomplete.' },
        { status: 503 },
      );
    }
    // F18/S12 (M692): a per-country billing-discount override in the config snapshot wins when set,
    // so another country can differ later without code (B5). Inert by default — absent key →
    // resolveCountryDiscount returns null → the base annual_discount_percentage scalar is shown unchanged.
    const discountConfig = (snapshot.country_discount ?? null) as CountryDiscountConfig | null;
    const annualDiscountPercentage =
      resolveCountryDiscount(discountConfig, countryCode, 'annual') ?? baseAnnualDiscount;

    // Extract tier fee presentation from snapshot.pricing_tiers
    const snapshotTiers = snapshot.pricing_tiers as Record<string, Record<string, unknown>> | undefined;
    const tierFees: Record<string, { feePercentage: number }> = {};
    if (snapshotTiers && typeof snapshotTiers === 'object') {
      for (const tier of ['free', 'growth', 'business'] as const) {
        const t = snapshotTiers[tier];
        if (t && typeof t.feePercentage === 'number') {
          tierFees[tier] = { feePercentage: t.feePercentage };
        }
      }
    }
    if (!tierFees.free || !tierFees.growth || !tierFees.business) {
      console.error('[public/pricing] Incomplete tier fee data in config snapshot');
      return NextResponse.json(
        { error: 'pricing_unavailable', message: 'Pricing configuration is incomplete.' },
        { status: 503 },
      );
    }

    // 5. Extract safe category fee rates (percentage only, with labels)
    const rawCategoryRates = snapshot.category_fee_rates as Record<string, Record<string, unknown>> | undefined;
    const categoryFees: Record<string, { label: string; feePercentage: number }> = {};
    if (rawCategoryRates && typeof rawCategoryRates === 'object') {
      for (const [cat, val] of Object.entries(rawCategoryRates)) {
        if (val && typeof val === 'object' && typeof val.feePercentage === 'number' && CATEGORY_LABELS[cat]) {
          categoryFees[cat] = {
            label: CATEGORY_LABELS[cat],
            feePercentage: val.feePercentage,
          };
        }
      }
    }

    // F1 (M691): a per-country plan-price override in the config snapshot wins for display when set,
    // so the pricing page shows exactly what checkout will charge. Inert by default — absent key →
    // resolveCountryPlanPrice returns null → the countries.pricing price is shown unchanged.
    const planPriceConfig = (snapshot.country_plan_price ?? null) as CountryPlanPriceConfig | null;
    // Price display fix (2026-12-29): a per-country Waaiio fee (country_fee, M689) wins for display when
    // set, the same precedence the charge path uses (getPlatformFees / calculateFee), so the fee shown for
    // a country equals the fee charged. Inert by default: absent key → the countries.pricing fee is shown.
    const countryFeeConfig = (snapshot.country_fee ?? null) as CountryFeeConfig | null;

    // 6. Build safe country pricing projection — all 3 tiers required
    const countryPricing = (countryRow.pricing as Record<string, Record<string, unknown>>) || {};
    const safeCountryPricing: Record<string, { price: number; feeFlat: number; feePercentage: number }> = {};
    for (const tier of ['free', 'growth', 'business'] as const) {
      const tp = countryPricing[tier];
      if (tp && typeof tp.price === 'number' && typeof tp.feeFlat === 'number' && typeof tp.feePercentage === 'number') {
        const ov = resolveCountryPlanPrice(planPriceConfig, countryRow.code as string, tier);
        const countryFee = resolveCountryFee(countryFeeConfig, countryRow.code as string, tier);
        safeCountryPricing[tier] = {
          price: ov ? ov.price : tp.price,
          feeFlat: tp.feeFlat,
          feePercentage: countryFee ?? tp.feePercentage,
        };
      }
    }

    // Validate all 3 tiers are present — fail closed if any missing/malformed
    if (!safeCountryPricing.free || !safeCountryPricing.growth || !safeCountryPricing.business) {
      console.error('[public/pricing] Incomplete country pricing for', countryCode, '— missing tier(s)');
      return NextResponse.json(
        { error: 'pricing_unavailable', message: 'Regional pricing data is incomplete.' },
        { status: 503 },
      );
    }

    // 6b. F18/S12 slice 7 (display only): the billing cadences this country may START a purchase on, and
    // the per-cadence term totals to DISPLAY beside the monthly price. The server decides eligibility
    // (resolveCountryIntervals — month-only by default, so this is inert until a country is enabled) and
    // computes the amounts with the SAME expectedIntervalMinor authority the subscribe/verify charge path
    // uses, so the displayed price equals the charged price. Only the REQUESTED country's resolved values
    // are returned (the countries picker below never carries this), so no other country's config leaks.
    const intervalsConfig = (snapshot.country_intervals ?? null) as CountryIntervalsConfig | null;
    const enabledIntervals = resolveCountryIntervals(intervalsConfig, countryCode);

    // Per-interval discount %, resolved exactly like the annual one (per-country override → global default
    // → platform scalar), honouring a 0 override. Mirrors resolvePlanPricing in subscription-expected-price
    // so display == charge. A non-number scalar resolves to 0 (expectedIntervalMinor also fails safe to 0).
    const baseQuarterlyDiscount = typeof snapshot.quarterly_discount_percentage === 'number'
      ? snapshot.quarterly_discount_percentage
      : null;
    const quarterlyDiscountPercentage =
      resolveCountryDiscount(discountConfig, countryCode, 'quarterly') ?? baseQuarterlyDiscount;
    const discountForInterval = (interval: BillingInterval): number =>
      interval === 'year' ? annualDiscountPercentage
      : interval === 'quarter' ? (quarterlyDiscountPercentage ?? 0)
      : 0;

    // Per paid tier, the term total (major units) and saving % for each enabled non-month cadence. Month is
    // shown via country.pricing[tier].price, so only quarter/year extras are added here.
    const billingTiers: Record<string, Partial<Record<BillingInterval, { amountMajor: number; savingPct: number }>>> = {};
    for (const tier of ['growth', 'business'] as const) {
      const monthlyMajor = safeCountryPricing[tier].price;
      const perInterval: Partial<Record<BillingInterval, { amountMajor: number; savingPct: number }>> = {};
      for (const interval of enabledIntervals) {
        if (interval === 'month') continue;
        const pct = discountForInterval(interval);
        perInterval[interval] = {
          amountMajor: expectedIntervalMinor(monthlyMajor, interval, pct) / 100,
          savingPct: pct,
        };
      }
      billingTiers[tier] = perInterval;
    }
    const billing = { enabledIntervals, tiers: billingTiers };

    // 7. Build safe countries list — only include countries with all 3 tier prices
    const safeCountries = allCountries
      .map(c => {
        const p = (c.pricing as Record<string, Record<string, unknown>>) || {};
        const pricing: Record<string, { price: number; feeFlat: number; feePercentage: number }> = {};
        for (const tier of ['free', 'growth', 'business'] as const) {
          const tp = p[tier];
          if (tp && typeof tp.price === 'number' && typeof tp.feeFlat === 'number' && typeof tp.feePercentage === 'number') {
            const ov = resolveCountryPlanPrice(planPriceConfig, c.code as string, tier);
            const countryFee = resolveCountryFee(countryFeeConfig, c.code as string, tier);
            pricing[tier] = { price: ov ? ov.price : tp.price, feeFlat: tp.feeFlat, feePercentage: countryFee ?? tp.feePercentage };
          }
        }
        // Only include countries with complete tier pricing
        if (!pricing.free || !pricing.growth || !pricing.business) return null;
        return {
          code: c.code as string,
          name: c.name as string,
          currencyCode: c.currency_code as string,
          currencySymbol: c.currency_symbol as string,
          currencyLocale: c.currency_locale as string,
          flag: c.flag as string,
          gateway: c.payment_gateway as string,
          pricing,
        };
      })
      .filter((c): c is NonNullable<typeof c> => c !== null);

    if (safeCountries.length === 0) {
      console.error('[public/pricing] No countries with complete pricing found');
      return NextResponse.json(
        { error: 'pricing_unavailable', message: 'No regional pricing available.' },
        { status: 503 },
      );
    }

    // 8. Return exact allowlisted DTO — no extra keys
    return NextResponse.json({
      trialDays,
      annualDiscountPercentage,
      tierFees,
      categoryFees,
      byoFeePolicy: 'The same Waaiio fee applies when you connect your own payment gateway, and payment gateway fees are paid by your business',
      country: {
        code: countryRow.code,
        name: countryRow.name,
        currencyCode: countryRow.currency_code,
        currencySymbol: countryRow.currency_symbol,
        currencyLocale: countryRow.currency_locale,
        flag: countryRow.flag,
        gateway: countryRow.payment_gateway,
        pricing: safeCountryPricing,
        billing,
      },
      countries: safeCountries,
    });
  } catch (error) {
    console.error('[public/pricing] Unexpected error:', error);
    return NextResponse.json(
      { error: 'pricing_unavailable', message: 'Pricing information is temporarily unavailable.' },
      { status: 503 },
    );
  }
}
