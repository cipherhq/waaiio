import type { SubscriptionTier } from '@/lib/constants';

/**
 * Config snapshot shape expected from platform_config_versions.config_snapshot.
 * Only the fee-relevant keys are required.
 */
export interface FeeConfigSnapshot {
  pricing_tiers?: Record<string, {
    feePercentage?: number;
    feeFlat?: number;
  }>;
  category_fee_rates?: Record<string, {
    feePercentage: number;
  }>;
  /**
   * M689 (S2): optional per-country merchant-sales fee override. Absent by default (inert):
   * when missing, fee resolution is byte-identical to before. When present, a resolved
   * percentage for (country, tier) wins over category_fee_rates and the tier default, but
   * never over a per-business custom override. Separate from countries.pricing.feePercentage.
   */
  country_fee?: CountryFeeConfig;
}

/**
 * M689 (S2) country-fee shape: `by_country[country][tier]` else `default[tier]` else none.
 * Values are percentages (0–100). Keyed by SubscriptionTier (free | growth | business).
 */
export interface CountryFeeConfig {
  default?: Partial<Record<string, number>>;
  by_country?: Record<string, Partial<Record<string, number>>>;
}

/**
 * Shared country-fee resolver (mirrors the SQL `private.country_fee_for_country`): the override
 * percentage for one country + tier, or null for "no override, use the existing precedence".
 * Pure; a missing config / country / tier all resolve to null, so callers stay inert by default.
 */
export function resolveCountryFee(
  countryFee: CountryFeeConfig | null | undefined,
  country: string | null | undefined,
  tier: string,
): number | null {
  if (!countryFee || typeof countryFee !== 'object') return null;
  if (country) {
    const perCountry = countryFee.by_country?.[country]?.[tier];
    if (typeof perCountry === 'number') return perCountry;
  }
  const dflt = countryFee.default?.[tier];
  if (typeof dflt === 'number') return dflt;
  return null;
}

/**
 * Immutable fee basis persisted on the payment row (five keys only).
 * No config_version_id, transaction_category, amount, or currency —
 * those are top-level columns on payments.
 */
export interface FeeBasis {
  payment_routing: 'platform' | 'byo' | 'connect';
  tier: SubscriptionTier;
  /** Recorded for reporting only; never changes the fee (Owner 2026-11-08). */
  is_in_trial: boolean;
  custom_fee_percentage: number | null;
  custom_fee_flat: number | null;
  /**
   * M689 (S2): the business's country, pinned with the basis at initiation so completion resolves
   * the same (country, tier) country-fee override. Optional and absent by default (inert): a basis
   * without it resolves no country override, exactly as before this key existed.
   */
  country?: string | null;
}

export interface FeeResult {
  feePercentage: number;
  feeFlat: number;
  feeTotal: number;
}

/**
 * Pure fee calculator — NO DB calls, NO cache reads.
 *
 * Two modes:
 *   - Pinned (configSnapshot provided): uses immutable snapshot for rate resolution.
 *     For v1 fee-policy-active payments at initiation, finalization, retry, and refund.
 *   - Legacy (configSnapshot = null): caller must provide resolved tier config via overrides.
 *     Used by the getPlatformFees() wrapper for v0 payments.
 *
 * Precedence (pinned mode):
 *   1. Per-business custom override (custom_fee_percentage / custom_fee_flat)
 *   2. Category rate from snapshot (percentage-only)
 *   3. Tier rate from snapshot (percentage fallback)
 *   4. Missing category-specific rate → tier fallback (NOT zero, NOT fail closed)
 *   5. feeFlat: custom_fee_flat is the only v1 flat source (tier flat must be 0)
 *
 * Payment routing does NOT change the fee (Owner decision 2026-11-08): a
 * business that connects its own Stripe/Paystack (BYO) pays the same Waaiio
 * fee as every other route. The former "BYO → 0%" rule is removed.
 *
 * The free trial never waives the fee either (Owner decision 2026-11-08):
 * basis.is_in_trial is recorded for reporting only.
 *
 * Amount and feeFlat are in major currency units (naira/dollars/pounds).
 * Two-decimal precision for v1; legacy rounding preserved for v0 callers.
 */
export function calculateFee(
  amount: number,
  basis: FeeBasis,
  category: string | null,
  configSnapshot: FeeConfigSnapshot | null,
  /** Optional immutable pre-tax amount; gross amount still controls the flat-fee threshold. */
  percentageAmount: number = amount,
): FeeResult {
  if (percentageAmount !== amount && (!Number.isFinite(percentageAmount) || percentageAmount < 0 || percentageAmount > amount)) {
    throw new Error('Invalid pre-tax percentage fee amount');
  }
  // Resolve percentage: custom override > category rate > tier default.
  // No routing or trial waiver (Owner 2026-11-08).
  let feePercentage: number;

  // M689 (S2): per-country override, resolved from the pinned snapshot by (basis.country, tier).
  // Null unless a country_fee value is set (inert), and it never beats a per-business custom override.
  const countryFee = configSnapshot ? resolveCountryFee(configSnapshot.country_fee, basis.country, basis.tier) : null;

  if (typeof basis.custom_fee_percentage === 'number') {
    // Per-business custom override (highest non-zero precedence)
    feePercentage = basis.custom_fee_percentage;
  } else if (countryFee !== null) {
    // Country fee (M689): wins over category and the tier default; absent by default → inert.
    feePercentage = countryFee;
  } else if (configSnapshot && category) {
    // Category rate from pinned snapshot (percentage-only)
    const categoryRate = configSnapshot.category_fee_rates?.[category];
    if (categoryRate && typeof categoryRate.feePercentage === 'number') {
      feePercentage = categoryRate.feePercentage;
    } else {
      // Missing category rate → tier fallback (NOT zero)
      const tierConfig = configSnapshot.pricing_tiers?.[basis.tier];
      if (!tierConfig || typeof tierConfig.feePercentage !== 'number') {
        throw new Error(`Missing tier fee config for tier "${basis.tier}" in pinned snapshot`);
      }
      feePercentage = tierConfig.feePercentage;
    }
  } else if (configSnapshot) {
    // No category but pinned snapshot → tier default
    const tierConfig = configSnapshot.pricing_tiers?.[basis.tier];
    if (!tierConfig || typeof tierConfig.feePercentage !== 'number') {
      throw new Error(`Missing tier fee config for tier "${basis.tier}" in pinned snapshot`);
    }
    feePercentage = tierConfig.feePercentage;
  } else {
    // Legacy mode (no snapshot) — caller should use getPlatformFees wrapper
    throw new Error('calculateFee requires configSnapshot for fee-policy-active payments');
  }

  // 3. Resolve flat fee: custom_fee_flat is the only v1 flat source
  // (v1 global tier feeFlat must be 0 — enforced at config activation)
  const feeFlat = typeof basis.custom_fee_flat === 'number' ? basis.custom_fee_flat : 0;

  // Waive flat fee on micro-transactions (> 10% of amount)
  const effectiveFeeFlat = (feeFlat > 0 && amount > 0 && feeFlat / amount > 0.10) ? 0 : feeFlat;

  // 4. Calculate total with two-decimal precision
  const pctComponent = Math.round(percentageAmount * feePercentage * 100) / 10000;
  const rawTotal = pctComponent + effectiveFeeFlat;
  const feeTotal = Math.round(rawTotal * 100) / 100;

  return { feePercentage, feeFlat: effectiveFeeFlat, feeTotal };
}

/**
 * Validate that a pinned config snapshot is safe for v1 fee policy activation.
 * Returns null on success, or an error message on failure.
 */
export function validateV1Snapshot(
  snapshot: FeeConfigSnapshot,
  tier: SubscriptionTier,
): string | null {
  const tierConfig = snapshot.pricing_tiers?.[tier];
  if (!tierConfig) {
    return `Missing pricing_tiers config for tier "${tier}"`;
  }
  if (typeof tierConfig.feePercentage !== 'number') {
    return `Missing feePercentage for tier "${tier}"`;
  }
  // v1 global tier feeFlat must be exactly 0
  const flat = tierConfig.feeFlat ?? 0;
  if (flat !== 0) {
    return `Non-zero global tier feeFlat (${flat}) for tier "${tier}" — v1 requires 0`;
  }
  return null;
}
