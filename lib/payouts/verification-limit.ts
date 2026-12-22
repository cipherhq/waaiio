import { type SupabaseClient } from '@supabase/supabase-js';
import { getVerificationTiers, type CountryCode, type VerificationLevel } from '@/lib/constants';
import { getCountry, loadCountries } from '@/lib/countries';

export interface VerificationLimitResult {
  allowed: boolean;
  /** Limit in minor currency units (kobo/cents/pesewas) */
  limit: number;
  /** Amount already used this month in minor units */
  used: number;
  /** Remaining capacity in minor units */
  remaining: number;
  reason?: string;
}

/**
 * Check whether a business can receive a payout of `payoutAmountMinor`
 * without exceeding its monthly verification-tier limit.
 *
 * All amounts are in minor currency units (kobo, cents, pesewas).
 * Tier limits from countries.verification_tiers are in MAJOR units
 * and are converted to minor (×100) internally.
 *
 * The monthly total includes payouts with status: approved, processing, paid.
 * The current payout (if it already has a DB row) is excluded via `excludePayoutId`.
 *
 * This read-only preflight avoids unnecessary step-up prompts. M678 makes
 * the decisive check against current configured country tiers under the
 * database's per-business accounting lock for both approvals and claims.
 */
export async function checkVerificationLimit(
  supabase: SupabaseClient,
  businessId: string,
  payoutAmountMinor: number,
  excludePayoutId?: string,
  payoutCurrency?: string,
): Promise<VerificationLimitResult> {
  if (!Number.isSafeInteger(payoutAmountMinor) || payoutAmountMinor < 0) {
    return { allowed: false, limit: 0, used: 0, remaining: 0, reason: 'Payout amount is invalid' };
  }

  // 1. Load business verification level and country
  const { data: biz, error: businessError } = await supabase
    .from('businesses')
    .select('verification_level, payout_limit_monthly, country_code')
    .eq('id', businessId)
    .single();

  if (businessError || !biz) {
    return { allowed: false, limit: 0, used: 0, remaining: 0, reason: 'Business not found' };
  }

  const level = (biz.verification_level || 'unverified') as VerificationLevel;
  const cc = (biz.country_code || 'NG') as CountryCode;

  // Ensure DB-backed countries cache is populated for getVerificationTiers
  await loadCountries().catch(() => {});

  const tiers = getVerificationTiers(cc);
  const tierEntry = tiers[level];

  // No tier entry → payouts held
  if (!tierEntry) {
    return { allowed: false, limit: 0, used: 0, remaining: 0, reason: `No verification tier for level "${level}"` };
  }

  const limitMajor = tierEntry.limit;
  if (typeof limitMajor !== 'number' || !Number.isFinite(limitMajor) || limitMajor < 0 || !Number.isSafeInteger(Math.round(limitMajor * 100))) {
    return { allowed: false, limit: 0, used: 0, remaining: 0, reason: 'Verification limit is invalid' };
  }

  // Limit of 0 → payouts held
  if (limitMajor === 0) {
    return { allowed: false, limit: 0, used: 0, remaining: 0, reason: 'Verification level does not allow payouts' };
  }

  // Unlimited (999_999_999+ in major units)
  if (limitMajor >= 999_999_999) {
    return { allowed: true, limit: limitMajor, used: 0, remaining: limitMajor };
  }

  // Verification tiers are denominated in the business country's local
  // currency. Never convert or sum foreign/unknown amounts implicitly.
  const localCurrency = getCountry(cc)?.currency_code;
  if (!localCurrency || !payoutCurrency || payoutCurrency !== localCurrency) {
    return { allowed: false, limit: limitMajor * 100, used: 0, remaining: 0,
      reason: 'Payout currency cannot be evaluated against the local-currency verification limit' };
  }

  // Convert major-unit limit to minor units (kobo/cents/pesewas)
  const limitMinor = Math.round(limitMajor * 100);

  // 2. Sum this month's approved + processing + paid payouts for the business
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

  let query = supabase
    .from('business_payouts')
    .select('net_amount, currency')
    .eq('business_id', businessId)
    .in('status', ['approved', 'processing', 'paid'])
    .gte('created_at', monthStart);

  if (excludePayoutId) {
    query = query.neq('id', excludePayoutId);
  }

  const { data: payouts, error: usageError } = await query;
  if (usageError || !Array.isArray(payouts) || payouts.some(p =>
    p.currency !== localCurrency || p.net_amount == null ||
    !Number.isFinite(Number(p.net_amount)) || Number(p.net_amount) < 0 ||
    !Number.isSafeInteger(Math.round(Number(p.net_amount) * 100)))) {
    return { allowed: false, limit: limitMinor, used: 0, remaining: 0,
      reason: 'Verification limit usage requires currency reconciliation or could not be loaded' };
  }

  // net_amount is stored in major units → convert to minor
  const usedMinor = (payouts || []).reduce((sum, p) => sum + Math.round(Number(p.net_amount) * 100), 0);
  if (!Number.isSafeInteger(usedMinor) || !Number.isSafeInteger(usedMinor + payoutAmountMinor)) {
    return { allowed: false, limit: limitMinor, used: 0, remaining: 0, reason: 'Verification limit usage requires reconciliation' };
  }
  const remaining = limitMinor - usedMinor;
  const wouldExceed = usedMinor + payoutAmountMinor > limitMinor;

  if (wouldExceed) {
    return {
      allowed: false,
      limit: limitMinor,
      used: usedMinor,
      remaining: Math.max(0, remaining),
      reason: `Monthly payout limit exceeded: used ${usedMinor} + requested ${payoutAmountMinor} > limit ${limitMinor}`,
    };
  }

  return { allowed: true, limit: limitMinor, used: usedMinor, remaining: remaining - payoutAmountMinor };
}
