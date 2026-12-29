import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';

/**
 * Ace drafts switches and monthly limits (#1641 S6, F31). Stored in
 * platform_settings under `ace_drafts`, edited by an aal2 admin, never
 * public-readable (it also carries the per-model prices for the spend view).
 *
 * The reader FAILS CLOSED: a missing key, a bad shape or any read error means
 * Ace drafts are off. It never falls back to a stale "on" (unlike
 * loadPlatformSettings, which keeps its last cache on a read error).
 */
export const ACE_SETTINGS_KEY = 'ace_drafts';
export const ACE_PLANS = ['free', 'growth', 'business'] as const;
export type AcePlan = (typeof ACE_PLANS)[number];
export const ACE_SKILL_IDS = ['custom_flow', 'broadcast_message'] as const;
export type AceSkillId = (typeof ACE_SKILL_IDS)[number];
/** Ids written to ace_draft_log.skill (M714 CHECK): the draft skills plus the setup assistant's two calls. */
export type AceLogSkill = AceSkillId | 'setup_chat' | 'photo_reader';

export const ACE_MAX_MONTHLY_LIMIT = 10_000;
/** Owner Q2-A starting numbers. Also the setup chat/photo reader limits while no setting is saved. */
export const DEFAULT_ACE_MONTHLY_LIMITS: Readonly<Record<AcePlan, number>> = Object.freeze({ free: 3, growth: 30, business: 100 });

export interface AceSkillSwitch {
  enabled: boolean;
  /** Plans (subscription_tier) that may use the skill. Empty = none. */
  plans: AcePlan[];
  /** ISO country codes that may use the skill. Empty = every country. */
  countries: string[];
}

export interface AceModelPrice {
  /** Price per million input tokens, in US dollars. Set by the Owner; never in code. */
  input: number;
  /** Price per million output tokens, in US dollars. */
  output: number;
}

export interface AceDraftsSettings {
  enabled: boolean;
  skills: Partial<Record<AceSkillId, AceSkillSwitch>>;
  monthly_limits: Record<AcePlan, number>;
  /** Per-model prices for the admin spend estimate. Optional. */
  prices?: Record<string, AceModelPrice>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isLimit = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= ACE_MAX_MONTHLY_LIMIT;
const isPrice = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000;

/** Strict shape check. Used by the reader and by the admin write route. Returns null for any bad value. */
export function parseAceDraftsSettings(value: unknown): AceDraftsSettings | null {
  if (!isRecord(value) || typeof value.enabled !== 'boolean' || !isRecord(value.skills) || !isRecord(value.monthly_limits)) return null;
  if (Object.keys(value).some(key => !['enabled', 'skills', 'monthly_limits', 'prices'].includes(key))) return null;

  const limits = value.monthly_limits;
  if (Object.keys(limits).length !== ACE_PLANS.length || !ACE_PLANS.every(plan => isLimit(limits[plan]))) return null;

  const skills: Partial<Record<AceSkillId, AceSkillSwitch>> = {};
  for (const [id, raw] of Object.entries(value.skills)) {
    if (!(ACE_SKILL_IDS as readonly string[]).includes(id) || !isRecord(raw)) return null;
    if (Object.keys(raw).some(key => !['enabled', 'plans', 'countries'].includes(key))) return null;
    if (typeof raw.enabled !== 'boolean' || !Array.isArray(raw.plans) || !Array.isArray(raw.countries)) return null;
    if (!raw.plans.every(plan => (ACE_PLANS as readonly unknown[]).includes(plan)) || new Set(raw.plans).size !== raw.plans.length) return null;
    if (raw.countries.length > 300 || !raw.countries.every(code => typeof code === 'string' && /^[A-Z]{2}$/.test(code))) return null;
    skills[id as AceSkillId] = { enabled: raw.enabled, plans: [...raw.plans] as AcePlan[], countries: [...raw.countries] as string[] };
  }

  let prices: Record<string, AceModelPrice> | undefined;
  if (value.prices !== undefined) {
    if (!isRecord(value.prices) || Object.keys(value.prices).length > 20) return null;
    prices = {};
    for (const [model, raw] of Object.entries(value.prices)) {
      if (!/^[a-z0-9][a-z0-9.\-]{0,99}$/.test(model) || !isRecord(raw) || Object.keys(raw).length !== 2
        || !isPrice(raw.input) || !isPrice(raw.output)) return null;
      prices[model] = { input: raw.input, output: raw.output };
    }
  }

  return {
    enabled: value.enabled,
    skills,
    monthly_limits: { free: limits.free as number, growth: limits.growth as number, business: limits.business as number },
    ...(prices ? { prices } : {}),
  };
}

const CACHE_TTL_MS = 60_000;
let cached: { at: number; value: AceDraftsSettings | null } | null = null;

/**
 * Current settings, or null (= Ace drafts off). Cached up to 60 s per server
 * instance (F34). A read error is not cached as "on": it returns null.
 */
export async function readAceDraftsSettings(): Promise<AceDraftsSettings | null> {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  try {
    const { data, error } = await createServiceClient()
      .from('platform_settings')
      .select('value')
      .eq('key', ACE_SETTINGS_KEY)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const value = parseAceDraftsSettings(data?.value);
    if (data && !value) logger.error('[ACE] ace_drafts setting has a bad shape; Ace drafts are off');
    cached = { at: Date.now(), value };
    return value;
  } catch (err) {
    logger.error('[ACE] ace_drafts setting could not be read; Ace drafts are off:', (err as Error).message);
    cached = null;
    return null;
  }
}

/** Clear the cache (admin save, tests). */
export function invalidateAceDraftsSettings(): void {
  cached = null;
}

export const asAcePlan = (tier: string | null | undefined): AcePlan =>
  (ACE_PLANS as readonly string[]).includes(String(tier)) ? (tier as AcePlan) : 'free';

/**
 * Monthly Ace allowance for a shop. Read from subscription_tier, not the
 * trial: a trial shop is always on Starter (`free`), so it gets Starter's
 * number (Owner Q3-B, a deliberate exception for Ace only).
 */
export function aceMonthlyLimit(settings: AceDraftsSettings | null, tier: string | null | undefined): number {
  const plan = asAcePlan(tier);
  return settings ? settings.monthly_limits[plan] : DEFAULT_ACE_MONTHLY_LIMITS[plan];
}

/** Whether a draft skill is switched on for this shop (S6). Null settings = off. */
export function aceSkillEnabled(settings: AceDraftsSettings | null, skill: AceSkillId, tier: string | null | undefined, country: string | null | undefined): boolean {
  if (!settings?.enabled) return false;
  const entry = settings.skills[skill];
  if (!entry?.enabled || !entry.plans.includes(asAcePlan(tier))) return false;
  return entry.countries.length === 0 || entry.countries.includes(String(country ?? '').toUpperCase());
}
