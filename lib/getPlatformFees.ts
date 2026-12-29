import { loadPlatformSettings, type PlatformSettings } from '@/lib/platformSettings';
import { resolveCountryFee } from '@/lib/payments/calculateFee';
import type { SubscriptionTier } from '@/lib/constants';

/**
 * Legacy (v0) async fee calculator — reads tier config from DB-backed
 * platform_settings (with 60s cache and hardcoded fallback).
 *
 * For fee_policy_version=0 payments only. V1 payments use calculateFee()
 * from @/lib/payments/calculateFee with a pinned config snapshot.
 *
 * @param amount   Transaction amount in major currency units (naira/dollars/pounds)
 * @param tier     Business subscription tier
 * @param _isInTrial Kept for call-site compatibility. Owner decision 2026-11-08:
 *                  the free trial never waives the Waaiio fee.
 * @returns Fee breakdown: feePercentage, feeFlat, feeTotal (major currency units)
 */
export async function getPlatformFees(
  amount: number,
  tier: SubscriptionTier,
  _isInTrial: boolean,
  overrides?: { feePercentage?: number | null; feeFlat?: number | null },
  /** M689 (S2): the business's country. Resolves a per-country fee override; null/absent → inert (today's tier default). */
  country?: string | null,
): Promise<{ feePercentage: number; feeFlat: number; feeTotal: number }> {
  const settings = await loadPlatformSettings({ useServiceClient: true });
  const tierConfig = settings.pricing_tiers[tier];

  // M689 (S2): per-country override beats the tier default but never a per-business custom override.
  // Null unless a country_fee value is set, so this is inert by default.
  const countryFee = resolveCountryFee(settings.country_fee, country, tier);

  // Use per-business custom overrides if provided, else a country fee if set, otherwise tier defaults
  const feePercentage = typeof overrides?.feePercentage === 'number'
    ? overrides.feePercentage
    : (countryFee !== null ? countryFee : tierConfig.feePercentage);
  const feeFlat = typeof overrides?.feeFlat === 'number' ? overrides.feeFlat : tierConfig.feeFlat;

  // Waive flat fee on micro-transactions to protect small merchants
  // If flat fee would be more than 10% of the transaction, skip it
  const effectiveFeeFlat = (feeFlat > 0 && amount > 0 && feeFlat / amount > 0.10) ? 0 : feeFlat;
  // Round to the cent/kobo, the same way as v1 calculateFee (Owner decision 2026-11-18).
  // Whole-unit rounding charged $2.00 instead of $1.50 on $50 at 3%.
  const pctComponent = Math.round(amount * feePercentage * 100) / 10000;
  const feeTotal = Math.round((pctComponent + effectiveFeeFlat) * 100) / 100;

  return { feePercentage, feeFlat: effectiveFeeFlat, feeTotal };
}

/**
 * The live Waaiio fee % to SHOW for a plan in a country (price display fix, 2026-12-29), by the same
 * precedence getPlatformFees charges with: a per-country fee (country_fee) wins, else the tier fee.
 * Per-business custom fees and category rates are not included; callers word it as the plan rate.
 */
export function liveTierFeePercentage(
  settings: Pick<PlatformSettings, 'country_fee' | 'pricing_tiers'>,
  country: string | null | undefined,
  tier: SubscriptionTier,
): number {
  return resolveCountryFee(settings.country_fee, country, tier) ?? settings.pricing_tiers[tier].feePercentage;
}
