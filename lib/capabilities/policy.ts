// ═══════════════════════════════════════════════════════
// Capability Policy Resolver
// Pure logic — no DB calls. Safe for server and client contexts.
// ═══════════════════════════════════════════════════════

import {
  type CapabilityId,
  type CapabilityTierRequirements,
  ALL_CAPABILITY_IDS,
  isAdminManagedCapabilityId,
  CAPABILITY_TIER_REQUIREMENTS,
} from '@/lib/capabilities/types';

// ── Internal types ──────────────────────────────────────

type SubscriptionTier = 'free' | 'growth' | 'business';

const TIER_RANK: Record<SubscriptionTier, number> = {
  free: 0,
  growth: 1,
  business: 2,
};

const VALID_CAPABILITY_IDS: ReadonlySet<string> = new Set(
  ALL_CAPABILITY_IDS,
);

function isValidCapabilityId(id: string): id is CapabilityId {
  return VALID_CAPABILITY_IDS.has(id);
}

function isTierSufficient(
  businessTier: SubscriptionTier,
  required: SubscriptionTier | undefined,
): boolean {
  return required !== undefined && TIER_RANK[businessTier] >= TIER_RANK[required];
}

// ── 1. isTrialActive ────────────────────────────────────

/**
 * Returns true only when the business is on the free (Starter) tier AND its
 * feature-trial end date (businesses.feature_trial_ends_at) is strictly in the
 * future. No grace period.
 *
 * Owner decision 2026-11-08: the trial unlocks Pro and Premium features from
 * sign-up. It does not depend on the free messaging credit and never waives
 * the Waaiio fee.
 */
export function isTrialActive(
  tier: string,
  trialEndsAt: string | Date | null | undefined,
): boolean {
  if (tier !== 'free') return false;
  if (trialEndsAt === null || trialEndsAt === undefined) return false;

  const expiresAt =
    trialEndsAt instanceof Date
      ? trialEndsAt.getTime()
      : new Date(trialEndsAt).getTime();

  if (Number.isNaN(expiresAt)) return false;

  return expiresAt > Date.now();
}

/**
 * The tier whose usage limits apply (bookings, orders, tickets, giving,
 * invoices, broadcasts, conversations). During the feature trial a Starter
 * business uses Premium ('business') limits; otherwise its own tier. The fee
 * always stays at the business's own plan rate.
 */
export function getLimitTier(
  tier: string | null | undefined,
  trialEndsAt: string | Date | null | undefined,
): SubscriptionTier {
  const own: SubscriptionTier = tier === 'growth' || tier === 'business' ? tier : 'free';
  return own === 'free' && isTrialActive(own, trialEndsAt) ? 'business' : own;
}

// ── 2. getEffectiveCapabilities ─────────────────────────

export interface ConfiguredCapability {
  capability: string;
  is_enabled: boolean;
  sort_order?: number;
}

export interface GetEffectiveCapabilitiesParams {
  configuredCapabilities: ConfiguredCapability[];
  overrides: string[];
  tier: string;
  /** businesses.feature_trial_ends_at */
  trialEndsAt: string | Date | null;
  /** S10: per-country resolved tier map. Omitted = built-in defaults (unchanged behaviour). */
  tierRequirements?: CapabilityTierRequirements;
}

export interface BlockedCapability {
  capability: CapabilityId;
  reason: string;
}

export interface GetEffectiveCapabilitiesResult {
  /** Capabilities currently allowed by tier/trial/overrides. Subset of selected. */
  effective: CapabilityId[];
  /** All capabilities with is_enabled=true (effective + paused). */
  selected: CapabilityId[];
  /** All capabilities with any row (selected + explicitly disabled). */
  configured: CapabilityId[];
  /** Explicitly disabled capabilities (is_enabled=false). */
  disabled: CapabilityId[];
  /** Selected but currently tier/trial-blocked. */
  blocked: BlockedCapability[];
  /** Alias for blocked — same reference. */
  paused: BlockedCapability[];
}

/**
 * The authoritative capability policy resolver.
 *
 * - configured = every capability with a row (regardless of is_enabled)
 * - effective  = is_enabled=true AND (tier allows OR override OR trial active)
 * - blocked    = is_enabled=true BUT tier blocks AND no override AND trial expired
 * - paused     = identical to blocked
 * - Category defaults are NOT auto-merged for existing configured businesses
 */
export function getEffectiveCapabilities(
  params: GetEffectiveCapabilitiesParams,
): GetEffectiveCapabilitiesResult {
  const { configuredCapabilities, overrides, tier, trialEndsAt } = params;
  const tierRequirements = params.tierRequirements ?? CAPABILITY_TIER_REQUIREMENTS;

  const safeTier = (
    tier === 'free' || tier === 'growth' || tier === 'business'
      ? tier
      : 'free'
  ) as SubscriptionTier;

  const trialActive = isTrialActive(tier, trialEndsAt);
  const overrideSet = new Set(overrides);

  const effective: CapabilityId[] = [];
  const selected: CapabilityId[] = [];
  const configured: CapabilityId[] = [];
  const disabled: CapabilityId[] = [];
  const blocked: BlockedCapability[] = [];

  for (const row of configuredCapabilities) {
    if (!isValidCapabilityId(row.capability)) continue;

    const capId = row.capability as CapabilityId;
    configured.push(capId);

    if (!row.is_enabled) {
      disabled.push(capId);
      continue;
    }

    // is_enabled=true — this is a "selected" capability
    selected.push(capId);

    const hasOverride = overrideSet.has(capId);
    if (isAdminManagedCapabilityId(capId)) {
      if (hasOverride) effective.push(capId);
      else blocked.push({ capability: capId, reason: 'admin_grant_required' });
      continue;
    }
    const required = tierRequirements[capId];
    const tierAllows = isTierSufficient(safeTier, required);

    if (tierAllows || hasOverride || trialActive) {
      effective.push(capId);
    } else {
      const reason =
        safeTier === 'free' && required !== 'free' && trialEndsAt
          ? 'trial_expired'
          : 'tier_required';

      blocked.push({ capability: capId, reason });
    }
  }

  return { effective, selected, configured, disabled, blocked, paused: blocked };
}

// ── 3. canModifyCapability ──────────────────────────────

export interface CanModifyCapabilityParams {
  capabilityId: string;
  requestedState: boolean;
  tier: string;
  /** businesses.feature_trial_ends_at */
  trialEndsAt: string | Date | null;
  overrides: string[];
  /** S10: per-country resolved tier map. Omitted = built-in defaults (unchanged behaviour). */
  tierRequirements?: CapabilityTierRequirements;
}

export interface CanModifyCapabilityResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Write-authorisation check for the capability toggle.
 */
export function canModifyCapability(
  params: CanModifyCapabilityParams,
): CanModifyCapabilityResult {
  const { capabilityId, requestedState, tier, trialEndsAt, overrides } = params;

  if (!isValidCapabilityId(capabilityId)) {
    return { allowed: false, reason: 'unknown_capability' };
  }

  if (isAdminManagedCapabilityId(capabilityId)) {
    return { allowed: false, reason: 'admin_grant_required' };
  }

  if (!requestedState) {
    return { allowed: true };
  }

  const capId = capabilityId as CapabilityId;
  const required = (params.tierRequirements ?? CAPABILITY_TIER_REQUIREMENTS)[capId];

  if (required === 'free') {
    return { allowed: true };
  }

  const safeTier = (
    tier === 'free' || tier === 'growth' || tier === 'business'
      ? tier
      : 'free'
  ) as SubscriptionTier;

  if (isTierSufficient(safeTier, required)) return { allowed: true };
  if (overrides.includes(capId)) return { allowed: true };
  if (isTrialActive(tier, trialEndsAt)) return { allowed: true };

  return { allowed: false, reason: `requires_${required}_tier` };
}

// ── 4. CapabilityAction ─────────────────────────────────

export type CapabilityAction = 'create_new' | 'manage_existing' | 'read_history';

// ── 5. canPerformAction ─────────────────────────────────

export interface CanPerformActionParams {
  action: CapabilityAction;
  capability: CapabilityId;
  effectiveCapabilities: CapabilityId[];
}

export interface CanPerformActionResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Reusable API guard. Ownership/route-level auth is enforced separately.
 */
export function canPerformAction(
  params: CanPerformActionParams,
): CanPerformActionResult {
  const { action, capability, effectiveCapabilities } = params;

  switch (action) {
    case 'create_new': {
      const allowed = effectiveCapabilities.includes(capability);
      return allowed
        ? { allowed: true }
        : { allowed: false, reason: 'capability_not_effective' };
    }
    case 'manage_existing':
    case 'read_history':
      return { allowed: true };
    default: {
      const _exhaustive: never = action;
      return { allowed: false, reason: 'unknown_action' };
    }
  }
}
