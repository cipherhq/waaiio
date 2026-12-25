import { createClient } from '@/lib/supabase/client';
import { createServiceClient } from '@/lib/supabase/service';
import {
  PRICING_TIERS,
  BROADCAST_LIMITS,
  CONVERSATION_LIMITS,
  TRIAL_DAYS,
  BOOKING_DEFAULTS,
  type SubscriptionTier,
} from '@/lib/constants';
import type { PlanFeaturesConfig } from '@/shared/capabilities';
import type { CountryFeeConfig } from '@/lib/payments/calculateFee';
import type { CountryPlanPriceConfig } from '@/lib/payments/planPrice';
import type { CountryDiscountConfig } from '@/lib/payments/billingDiscount';
import type { CountryIntervalsConfig } from '@/lib/payments/billingInterval';

// ── Types ──

export interface PricingTierConfig {
  feePercentage: number;
  feeFlat: number;
  maxBookings: number;
  whitelabel: boolean;
}

export interface BroadcastLimitConfig {
  maxBroadcasts: number;
  maxRecipients: number;
}

export interface BookingDefaultsConfig {
  maxPartySize: number;
  maxAdvanceDays: number;
  reminderHours: number[];
}

export interface PlatformSettings {
  pricing_tiers: Record<SubscriptionTier, PricingTierConfig>;
  broadcast_limits: Record<SubscriptionTier, BroadcastLimitConfig>;
  conversation_limits: Record<SubscriptionTier, number>;
  trial_days: number;
  booking_defaults: BookingDefaultsConfig;
  /** Annual billing discount percentage (e.g., 20 = 20% off). Admin-configurable. */
  annual_discount_percentage: number;
  /** F18/S12 (M692): quarterly (every-3-months) billing discount percentage (e.g., 5 = 5% off). Admin-configurable, integer 0–100. */
  quarterly_discount_percentage: number;
  /** Hours before a pending bank transfer expires (default: 24) */
  transfer_expiry_hours: number;
  /** Days a new business must wait before payouts are eligible (default: 7) */
  payout_cooling_period_days: number;
  /** Minimum payout amount per country in whole (major) currency units, not cents (e.g. ₦5,000 = 5000, $25 = 25) */
  minimum_payout: Record<string, number>;
  /** Max transactions per day before flagging for fraud review (default: 50) */
  fraud_velocity_threshold: number;
  /** Default platform fee percentage when no tier-specific override exists (default: 2.5) */
  default_platform_fee_percent: number;
  /** Bot messages allowed per phone per minute (default: 20) */
  bot_rate_limit_per_minute: number;
  /** Max businesses a single user can create (default: 20) */
  max_businesses_per_user: number;
  /** Minimum OCR confidence to accept a receipt match (default: 0.7) */
  ocr_confidence_threshold: number;
  /** Days before an invoice token expires (default: 30) */
  invoice_expiry_days: number;
  /** Hours before a contract signing link expires (default: 72) */
  contract_signing_hours: number;
  /** Minutes for soft abuse cooldown after gibberish (default: 5) */
  abuse_cooldown_soft_minutes: number;
  /** Minutes for hard abuse cooldown after profanity (default: 30) */
  abuse_cooldown_hard_minutes: number;
  /** Monthly payout limits per verification level (in local currency minor units) */
  payout_verification_limits: Record<string, number>;
  /** Minimum amount for bank transfer option per country in major currency units (e.g. ₦10,000). Null = not configured (bank transfer disabled until admin sets via save_commercial_config). */
  minimum_bank_transfer: Record<string, number> | null;
  /** Whether new public account creation is allowed. Defaults to false (closed before launch). */
  signup_open: boolean;
  /** Paid bot replies per customer, per business, per UTC day (default: 50). A business may set its own, clamped by the max below. */
  customer_daily_reply_limit: number;
  /** Highest daily per-customer limit a business may set (default: 500) */
  customer_daily_reply_limit_max: number;
  /** Identical messages in a row that still get a reply; later repeats are ignored (default: 3) */
  customer_repeat_message_limit: number;
  /** #1175 S21: when merchants with an authenticator start being asked for the code (ISO time). Null = not set, so the code step is off. */
  two_step_start_date: string | null;
  /** S10: per-country plan-feature overrides (capability -> tier). Null = none set, so built-in CAPABILITY_TIER_REQUIREMENTS apply unchanged. */
  plan_features: PlanFeaturesConfig | null;
  /** S2 (M689): per-country merchant-sales fee overrides (tier -> pct). Null = none set, so today's fee precedence applies unchanged. */
  country_fee: CountryFeeConfig | null;
  /** F1 (M691): per-country plan-price overrides (tier -> { price, provider_plan_refs? }). Null = none set, so countries.pricing applies unchanged. */
  country_plan_price: CountryPlanPriceConfig | null;
  /** F18/S12 (M692): per-country billing-discount overrides (interval -> pct). Null = none set, so the annual/quarterly scalars apply unchanged. */
  country_discount: CountryDiscountConfig | null;
  /** F18/S12 (M693): per-country enabled billing intervals (gate for new purchases). Null = none set, so every country is month-only. */
  country_intervals: CountryIntervalsConfig | null;
}

// ── Sentinel Utility ──

const INFINITY_SENTINEL = 999999999;

/** Convert the DB sentinel 999999999 to JS Infinity */
export function parseInfinity(val: number): number {
  return val >= INFINITY_SENTINEL ? Infinity : val;
}

/** Deep-convert all sentinel values in an object to Infinity */
function convertSentinels<T>(obj: T): T {
  if (typeof obj === 'number') return parseInfinity(obj) as unknown as T;
  if (Array.isArray(obj)) return obj.map(convertSentinels) as unknown as T;
  if (obj && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      result[k] = convertSentinels(v);
    }
    return result as T;
  }
  return obj;
}

// ── Hardcoded Fallback ──

function buildFallback(): PlatformSettings {
  return {
    pricing_tiers: {
      free: { feePercentage: PRICING_TIERS.free.feePercentage, feeFlat: PRICING_TIERS.free.feeFlat, maxBookings: PRICING_TIERS.free.maxBookings, whitelabel: PRICING_TIERS.free.whitelabel },
      growth: { feePercentage: PRICING_TIERS.growth.feePercentage, feeFlat: PRICING_TIERS.growth.feeFlat, maxBookings: PRICING_TIERS.growth.maxBookings, whitelabel: PRICING_TIERS.growth.whitelabel },
      business: { feePercentage: PRICING_TIERS.business.feePercentage, feeFlat: PRICING_TIERS.business.feeFlat, maxBookings: PRICING_TIERS.business.maxBookings, whitelabel: PRICING_TIERS.business.whitelabel },
    },
    broadcast_limits: {
      free: { ...BROADCAST_LIMITS.free },
      growth: { ...BROADCAST_LIMITS.growth },
      business: { ...BROADCAST_LIMITS.business },
    },
    conversation_limits: { ...CONVERSATION_LIMITS },
    trial_days: TRIAL_DAYS,
    booking_defaults: { ...BOOKING_DEFAULTS, reminderHours: [...BOOKING_DEFAULTS.reminderHours] },
    annual_discount_percentage: 20,
    quarterly_discount_percentage: 5,
    transfer_expiry_hours: 24,
    payout_cooling_period_days: 7,
    minimum_payout: { NG: 5000, US: 25, GB: 20, CA: 25, GH: 50 },
    fraud_velocity_threshold: 50,
    default_platform_fee_percent: 2.5,
    bot_rate_limit_per_minute: 20,
    max_businesses_per_user: 20,
    ocr_confidence_threshold: 0.7,
    invoice_expiry_days: 30,
    contract_signing_hours: 72,
    abuse_cooldown_soft_minutes: 5,
    abuse_cooldown_hard_minutes: 30,
    payout_verification_limits: { unverified: 0, basic: 500000, standard: 2000000, full: 999999999 },
    minimum_bank_transfer: null,
    signup_open: false,
    customer_daily_reply_limit: 50,
    customer_daily_reply_limit_max: 500,
    customer_repeat_message_limit: 3,
    two_step_start_date: null,
    plan_features: null,
    country_fee: null,
    country_plan_price: null,
    country_discount: null,
    country_intervals: null,
  };
}

// ── Two-step start date (#1175 S21) ──

/** Platform setting key for the two-step start date. Written only by the admin rollout route. */
export const TWO_STEP_START_KEY = 'two_step_start_date';

let twoStepCache: { startsAt: number | null; malformed: boolean; at: number } | null = null;
const TWO_STEP_CACHE_TTL = 30_000;

/**
 * Whether merchants with an authenticator must give the code now (S9, S21).
 * Read with the service client: anon and authenticated users cannot read this
 * key (M421 policy). Cached 30 seconds per server instance.
 *
 * Fails closed: if the read fails, the last known value is used; with none
 * known, the code step is on. A value that is not a date also counts as on.
 * Only an absent key (cleared by the admin rollout route) turns it off.
 */
export async function isTwoStepRequiredNow(now: number = Date.now()): Promise<boolean> {
  if (!twoStepCache || now - twoStepCache.at >= TWO_STEP_CACHE_TTL) {
    try {
      const { data, error } = await createServiceClient()
        .from('platform_settings')
        .select('value')
        .eq('key', TWO_STEP_START_KEY)
        .maybeSingle();
      if (error) throw error;
      const raw = data?.value;
      if (raw === undefined || raw === null) {
        twoStepCache = { startsAt: null, malformed: false, at: now };
      } else {
        const t = typeof raw === 'string' ? Date.parse(raw) : NaN;
        twoStepCache = { startsAt: Number.isFinite(t) ? t : null, malformed: !Number.isFinite(t), at: now };
      }
    } catch {
      if (!twoStepCache) return true;
    }
  }
  if (twoStepCache.malformed) return true;
  return twoStepCache.startsAt !== null && now >= twoStepCache.startsAt;
}

/** Clear the two-step cache (after the rollout route writes the key, and in tests). */
export function invalidateTwoStepCache(): void {
  twoStepCache = null;
}

// ── Cache ──

let cache: PlatformSettings | null = null;
let cacheTime = 0;
const CACHE_TTL = 60_000;

function isFresh(): boolean {
  return cache !== null && Date.now() - cacheTime < CACHE_TTL;
}

// ── Loader ──

/**
 * Async: fetch platform_settings from DB, populate cache.
 * Pass `useServiceClient: true` from server-side API routes
 * to bypass RLS (though a public SELECT policy also exists).
 */
export async function loadPlatformSettings(
  opts?: { useServiceClient?: boolean },
): Promise<PlatformSettings> {
  if (isFresh()) return cache!;

  try {
    const supabase = opts?.useServiceClient ? createServiceClient() : createClient();
    const { data, error } = await supabase
      .from('platform_settings')
      .select('key, value')
      .in('key', [
        'pricing_tiers', 'broadcast_limits', 'conversation_limits', 'trial_days',
        'booking_defaults', 'annual_discount_percentage', 'quarterly_discount_percentage',
        'transfer_expiry_hours', 'payout_cooling_period_days', 'minimum_payout',
        'fraud_velocity_threshold', 'default_platform_fee_percent', 'bot_rate_limit_per_minute',
        'max_businesses_per_user', 'ocr_confidence_threshold', 'invoice_expiry_days',
        'contract_signing_hours', 'abuse_cooldown_soft_minutes', 'abuse_cooldown_hard_minutes',
        'payout_verification_limits', 'minimum_bank_transfer', 'signup_open',
        'customer_daily_reply_limit', 'customer_daily_reply_limit_max', 'customer_repeat_message_limit',
        'plan_features', 'country_fee', 'country_plan_price', 'country_discount', 'country_intervals',
        TWO_STEP_START_KEY,
      ]);

    if (error) throw error;

    const fallback = buildFallback();
    const map = new Map((data ?? []).map((r: { key: string; value: unknown }) => [r.key, r.value]));

    cache = {
      pricing_tiers: map.has('pricing_tiers')
        ? convertSentinels(map.get('pricing_tiers') as Record<SubscriptionTier, PricingTierConfig>)
        : fallback.pricing_tiers,
      broadcast_limits: map.has('broadcast_limits')
        ? convertSentinels(map.get('broadcast_limits') as Record<SubscriptionTier, BroadcastLimitConfig>)
        : fallback.broadcast_limits,
      conversation_limits: map.has('conversation_limits')
        ? convertSentinels(map.get('conversation_limits') as Record<SubscriptionTier, number>)
        : fallback.conversation_limits,
      trial_days: map.has('trial_days')
        ? (map.get('trial_days') as number)
        : fallback.trial_days,
      booking_defaults: map.has('booking_defaults')
        ? (map.get('booking_defaults') as BookingDefaultsConfig)
        : fallback.booking_defaults,
      annual_discount_percentage: map.has('annual_discount_percentage')
        ? (map.get('annual_discount_percentage') as number)
        : fallback.annual_discount_percentage,
      quarterly_discount_percentage: map.has('quarterly_discount_percentage')
        ? (map.get('quarterly_discount_percentage') as number)
        : fallback.quarterly_discount_percentage,
      transfer_expiry_hours: map.has('transfer_expiry_hours')
        ? (map.get('transfer_expiry_hours') as number)
        : fallback.transfer_expiry_hours,
      payout_cooling_period_days: map.has('payout_cooling_period_days')
        ? (map.get('payout_cooling_period_days') as number)
        : fallback.payout_cooling_period_days,
      minimum_payout: map.has('minimum_payout')
        ? (map.get('minimum_payout') as Record<string, number>)
        : fallback.minimum_payout,
      fraud_velocity_threshold: map.has('fraud_velocity_threshold')
        ? (map.get('fraud_velocity_threshold') as number)
        : fallback.fraud_velocity_threshold,
      default_platform_fee_percent: map.has('default_platform_fee_percent')
        ? (map.get('default_platform_fee_percent') as number)
        : fallback.default_platform_fee_percent,
      bot_rate_limit_per_minute: map.has('bot_rate_limit_per_minute')
        ? (map.get('bot_rate_limit_per_minute') as number)
        : fallback.bot_rate_limit_per_minute,
      max_businesses_per_user: map.has('max_businesses_per_user')
        ? (map.get('max_businesses_per_user') as number)
        : fallback.max_businesses_per_user,
      ocr_confidence_threshold: map.has('ocr_confidence_threshold')
        ? (map.get('ocr_confidence_threshold') as number)
        : fallback.ocr_confidence_threshold,
      invoice_expiry_days: map.has('invoice_expiry_days')
        ? (map.get('invoice_expiry_days') as number)
        : fallback.invoice_expiry_days,
      contract_signing_hours: map.has('contract_signing_hours')
        ? (map.get('contract_signing_hours') as number)
        : fallback.contract_signing_hours,
      abuse_cooldown_soft_minutes: map.has('abuse_cooldown_soft_minutes')
        ? (map.get('abuse_cooldown_soft_minutes') as number)
        : fallback.abuse_cooldown_soft_minutes,
      abuse_cooldown_hard_minutes: map.has('abuse_cooldown_hard_minutes')
        ? (map.get('abuse_cooldown_hard_minutes') as number)
        : fallback.abuse_cooldown_hard_minutes,
      payout_verification_limits: map.has('payout_verification_limits')
        ? (map.get('payout_verification_limits') as Record<string, number>)
        : fallback.payout_verification_limits,
      minimum_bank_transfer: map.has('minimum_bank_transfer')
        ? (map.get('minimum_bank_transfer') as Record<string, number>)
        : null,
      signup_open: map.has('signup_open')
        ? (map.get('signup_open') as boolean)
        : false,
      customer_daily_reply_limit: map.has('customer_daily_reply_limit')
        ? (map.get('customer_daily_reply_limit') as number)
        : fallback.customer_daily_reply_limit,
      customer_daily_reply_limit_max: map.has('customer_daily_reply_limit_max')
        ? (map.get('customer_daily_reply_limit_max') as number)
        : fallback.customer_daily_reply_limit_max,
      customer_repeat_message_limit: map.has('customer_repeat_message_limit')
        ? (map.get('customer_repeat_message_limit') as number)
        : fallback.customer_repeat_message_limit,
      two_step_start_date: typeof map.get(TWO_STEP_START_KEY) === 'string'
        ? (map.get(TWO_STEP_START_KEY) as string)
        : fallback.two_step_start_date,
      plan_features: map.has('plan_features')
        ? (map.get('plan_features') as PlanFeaturesConfig)
        : fallback.plan_features,
      country_fee: map.has('country_fee')
        ? (map.get('country_fee') as CountryFeeConfig)
        : fallback.country_fee,
      country_plan_price: map.has('country_plan_price')
        ? (map.get('country_plan_price') as CountryPlanPriceConfig)
        : fallback.country_plan_price,
      country_discount: map.has('country_discount')
        ? (map.get('country_discount') as CountryDiscountConfig)
        : fallback.country_discount,
      country_intervals: map.has('country_intervals')
        ? (map.get('country_intervals') as CountryIntervalsConfig)
        : fallback.country_intervals,
    };
    cacheTime = Date.now();
    return cache;
  } catch {
    // On error, keep stale cache or return fallback
    return cache ?? buildFallback();
  }
}

/** Sync: return cached settings or hardcoded fallback (never fetches) */
export function getPlatformSettingsSync(): PlatformSettings {
  return cache ?? buildFallback();
}

/**
 * Get annual discount multiplier (e.g., 0.8 for 20% off).
 * Reads from platform_settings (admin-configurable).
 * Use sync version for client-side, async for server-side.
 */
export function getAnnualDiscountSync(): { multiplier: number; percentage: number } {
  const settings = getPlatformSettingsSync();
  const pct = settings.annual_discount_percentage;
  return { multiplier: (100 - pct) / 100, percentage: pct };
}

export async function getAnnualDiscount(opts?: { useServiceClient?: boolean }): Promise<{ multiplier: number; percentage: number }> {
  const settings = await loadPlatformSettings(opts);
  const pct = settings.annual_discount_percentage;
  return { multiplier: (100 - pct) / 100, percentage: pct };
}

/**
 * Fail safe for the quarterly discount reader: a bad stored value (negative, > 100, non-integer, NaN,
 * non-number) must never yield a negative or NaN multiplier. Clamp to a whole integer in [0, 100];
 * anything unusable falls back to 0 (no discount). The DB guard (M692) refuses bad writes, so this is
 * defence in depth for already-stored or externally-written values.
 */
function clampDiscountPct(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, Math.trunc(v))) : 0;
}

/**
 * Get quarterly (every-3-months) discount multiplier (e.g., 0.95 for 5% off). F18/S12 (M692).
 * Reads from platform_settings (admin-configurable). Use sync version for client-side, async for server-side.
 */
export function getQuarterlyDiscountSync(): { multiplier: number; percentage: number } {
  const settings = getPlatformSettingsSync();
  const pct = clampDiscountPct(settings.quarterly_discount_percentage);
  return { multiplier: (100 - pct) / 100, percentage: pct };
}

export async function getQuarterlyDiscount(opts?: { useServiceClient?: boolean }): Promise<{ multiplier: number; percentage: number }> {
  const settings = await loadPlatformSettings(opts);
  const pct = clampDiscountPct(settings.quarterly_discount_percentage);
  return { multiplier: (100 - pct) / 100, percentage: pct };
}

/** Clear cache — call after admin edits to platform_settings */
export function invalidatePlatformSettingsCache(): void {
  cache = null;
  cacheTime = 0;
}
