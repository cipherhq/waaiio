/**
 * Server-side capability action guard for API routes.
 *
 * Enforces the CapabilityAction contract at the API boundary:
 * - create_new: requires capability to be currently EFFECTIVE
 * - manage_existing: allowed even when paused (for existing obligations)
 * - read_history: always allowed (history is never hidden by pause)
 *
 * The server route hard-codes capability + action. Clients cannot override.
 *
 * Usage:
 *   const guard = await requireCapability(supabase, service, {
 *     businessId, userId, capability: 'scheduling', action: 'create_new',
 *   });
 *   if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });
 *   // proceed with the operation
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { CapabilityId } from '@/lib/capabilities/types';
import {
  type CapabilityAction,
  getEffectiveCapabilities,
  canPerformAction,
  type GetEffectiveCapabilitiesResult,
} from '@/lib/capabilities/policy';
import { getConfiguredCapabilities } from '@/lib/capabilities/service';
import { getLegacyDefaultCapabilities, withLegacyPublicCapabilities } from '@/lib/capabilities/legacy-defaults';
import { resolveFeatureTrialEndsAt } from '@/lib/trial-status';
import { getResolvedTierRequirements } from '@/lib/capabilities/tier-requirements';

// ── Result types ──

export interface CapabilityGuardAllowed {
  allowed: true;
  business: { id: string; status: string; subscription_tier: string; trial_ends_at: string | null; category: string | null };
  resolution: GetEffectiveCapabilitiesResult;
}

export interface CapabilityGuardDenied {
  allowed: false;
  status: number;
  denial: {
    success: false;
    reason: string;
    detail?: string;
    capability?: string;
    action?: string;
  };
}

export type CapabilityGuardResult = CapabilityGuardAllowed | CapabilityGuardDenied;

// ── Guard implementation ──

export async function requireCapability(
  supabase: SupabaseClient,
  service: SupabaseClient,
  params: {
    businessId: string;
    userId: string;
    capability: CapabilityId;
    action: CapabilityAction;
  },
): Promise<CapabilityGuardResult> {
  const { businessId, userId, capability, action } = params;

  // 1. Verify business ownership via authenticated client (RLS-aware)
  const { data: business, error: bizError } = await supabase
    .from('businesses')
    .select('id, status, subscription_tier, trial_ends_at, category, country_code')
    .eq('id', businessId)
    .eq('owner_id', userId)
    .maybeSingle();

  if (bizError) {
    return {
      allowed: false,
      status: 500,
      denial: { success: false, reason: 'authorization_error' },
    };
  }

  if (!business) {
    return {
      allowed: false,
      status: 403,
      denial: { success: false, reason: 'business_not_found' },
    };
  }

  if (business.status === 'suspended') {
    return {
      allowed: false,
      status: 403,
      denial: { success: false, reason: 'business_suspended' },
    };
  }

  // Reject pending (setup-incomplete) businesses for create_new.
  // A pending business has not completed onboarding verification.
  // It must not initiate new customer/payment/messaging activity.
  if (business.status === 'pending' && action === 'create_new') {
    return {
      allowed: false,
      status: 403,
      denial: { success: false, reason: 'business_setup_incomplete', detail: 'complete_onboarding_first' },
    };
  }

  // 2. Load capability rows via service client (bypasses RLS for server reads)
  const capResult = await getConfiguredCapabilities(service, businessId);
  if (!capResult.ok) {
    // DB failure — fail closed
    return {
      allowed: false,
      status: 500,
      denial: { success: false, reason: 'capability_read_error' },
    };
  }

  // 3. Load overrides via service client
  const { data: overrideRows, error: overrideError } = await service
    .from('capability_overrides')
    .select('capability')
    .eq('business_id', businessId);

  if (overrideError) {
    return {
      allowed: false,
      status: 500,
      denial: { success: false, reason: 'override_read_error' },
    };
  }

  const overrides = (overrideRows || []).map(r => r.capability as string);

  // 4. Handle zero-row legacy businesses consistently with bot/dashboard.
  // Uses the shared pure deterministic resolver (no DB, no mutable cache).
  const configuredRows = withLegacyPublicCapabilities(capResult.rows, getLegacyDefaultCapabilities(business.category));

  // Feature-trial clock (set at sign-up, M525); independent of the messaging credit
  const featureTrialEndsAt = await resolveFeatureTrialEndsAt(service, business.id);

  // 6. Resolve effective capabilities using the authoritative policy.
  // S10: per-country tier map (inert until an Owner save sets plan_features; else the built-in constant).
  const tierRequirements = await getResolvedTierRequirements(business.country_code, { useServiceClient: true });
  const resolution = getEffectiveCapabilities({
    configuredCapabilities: configuredRows,
    overrides,
    tier: business.subscription_tier || 'free',
    trialEndsAt: featureTrialEndsAt,
    tierRequirements,
  });

  // 7. Check action permission
  const actionResult = canPerformAction({
    action,
    capability,
    effectiveCapabilities: resolution.effective,
  });

  if (!actionResult.allowed) {
    // Determine helpful detail for client
    const isSelected = resolution.selected.includes(capability);
    const blockedEntry = resolution.blocked.find(b => b.capability === capability);

    let detail = 'capability_not_configured';
    if (isSelected && blockedEntry) {
      detail = blockedEntry.reason; // 'trial_expired' or 'tier_required'
    } else if (isSelected) {
      detail = 'capability_paused';
    }

    return {
      allowed: false,
      status: 403,
      denial: {
        success: false,
        reason: actionResult.reason || 'capability_not_effective',
        detail,
        capability,
        action,
      },
    };
  }

  return {
    allowed: true,
    business,
    resolution,
  };
}

/**
 * Variant that authorizes when ANY of the listed capabilities is effective.
 * Used for routes that serve multiple capability categories (e.g. bookings
 * serve both 'appointment' and 'scheduling' businesses).
 *
 * Resolves entitlement state ONCE, then checks each capability.
 * The server defines the capability list — client cannot influence it.
 */
export async function requireAnyCapability(
  supabase: SupabaseClient,
  service: SupabaseClient,
  params: {
    businessId: string;
    userId: string;
    capabilities: CapabilityId[];
    action: CapabilityAction;
  },
): Promise<CapabilityGuardResult> {
  const { businessId, userId, capabilities, action } = params;

  // 1. Verify business ownership
  const { data: business, error: bizError } = await supabase
    .from('businesses')
    .select('id, status, subscription_tier, trial_ends_at, category, country_code')
    .eq('id', businessId)
    .eq('owner_id', userId)
    .maybeSingle();

  if (bizError) {
    return { allowed: false, status: 500, denial: { success: false, reason: 'authorization_error' } };
  }
  if (!business) {
    return { allowed: false, status: 403, denial: { success: false, reason: 'business_not_found' } };
  }
  if (business.status === 'suspended') {
    return { allowed: false, status: 403, denial: { success: false, reason: 'business_suspended' } };
  }
  if (business.status === 'pending' && action === 'create_new') {
    return { allowed: false, status: 403, denial: { success: false, reason: 'business_setup_incomplete', detail: 'complete_onboarding_first' } };
  }

  // 2. Load capability + override state (single read)
  const capResult = await getConfiguredCapabilities(service, businessId);
  if (!capResult.ok) {
    return { allowed: false, status: 500, denial: { success: false, reason: 'capability_read_error' } };
  }

  const { data: overrideRows, error: overrideError } = await service
    .from('capability_overrides')
    .select('capability')
    .eq('business_id', businessId);

  if (overrideError) {
    return { allowed: false, status: 500, denial: { success: false, reason: 'override_read_error' } };
  }

  const overrides = (overrideRows || []).map(r => r.capability as string);

  // 3. Zero-row legacy fallback
  const configuredRows = withLegacyPublicCapabilities(capResult.rows, getLegacyDefaultCapabilities(business.category));

  // Feature-trial clock (set at sign-up, M525); independent of the messaging credit
  const featureTrialEndsAt = await resolveFeatureTrialEndsAt(service, business.id);

  // 5. Resolve effective capabilities
  // S10: per-country tier map (inert until an Owner save sets plan_features; else the built-in constant).
  const tierRequirements = await getResolvedTierRequirements(business.country_code, { useServiceClient: true });
  const resolution = getEffectiveCapabilities({
    configuredCapabilities: configuredRows,
    overrides,
    tier: business.subscription_tier || 'free',
    trialEndsAt: featureTrialEndsAt,
    tierRequirements,
  });

  // 5. Check if ANY of the listed capabilities passes the action check
  for (const capability of capabilities) {
    const actionResult = canPerformAction({ action, capability, effectiveCapabilities: resolution.effective });
    if (actionResult.allowed) {
      return { allowed: true, business, resolution };
    }
  }

  // None passed — return denial for the first capability
  return {
    allowed: false,
    status: 403,
    denial: {
      success: false,
      reason: 'capability_not_effective',
      detail: 'none_of_required_capabilities_effective',
      capability: capabilities.join(','),
      action,
    },
  };
}

// ── Role-aware capability guard ──

import { resolveBusinessRole, type BusinessRole } from './resolve-role';

export interface CapabilityRoleGuardAllowed {
  allowed: true;
  business: { id: string; status: string; subscription_tier: string; trial_ends_at: string | null; category: string | null };
  role: BusinessRole;
  isOwner: boolean;
  resolution: GetEffectiveCapabilitiesResult;
}

export interface CapabilityRoleGuardDenied {
  allowed: false;
  status: number;
  denial: { success: false; reason: string };
}

export type CapabilityRoleGuardResult = CapabilityRoleGuardAllowed | CapabilityRoleGuardDenied;

/**
 * Capability + role guard for multi-user business routes.
 *
 * Unlike requireCapability (owner-only via RLS), this resolves the user's
 * role from authoritative DB state (businesses.owner_id + business_members)
 * and checks against an allowlist of roles.
 *
 * The server route defines capability, action, AND allowedRoles.
 * Clients cannot influence the role check.
 */
export async function requireCapabilityWithRole(
  service: SupabaseClient,
  params: {
    businessId: string;
    userId: string;
    capability: CapabilityId;
    action: CapabilityAction;
    allowedRoles: BusinessRole[];
  },
): Promise<CapabilityRoleGuardResult> {
  const { businessId, userId, capability, action, allowedRoles } = params;

  // 1. Resolve role from authoritative DB state
  const roleResult = await resolveBusinessRole(service, businessId, userId);
  if (!roleResult.ok) {
    if (roleResult.error === 'db_error') {
      return { allowed: false, status: 500, denial: { success: false, reason: 'authority_read_error' } };
    }
    return { allowed: false, status: 403, denial: { success: false, reason: 'insufficient_permissions' } };
  }

  // 2. Check role against allowed roles
  if (!allowedRoles.includes(roleResult.role)) {
    return { allowed: false, status: 403, denial: { success: false, reason: 'insufficient_permissions' } };
  }

  // 3. Load business (for status + capability checks) via service client
  const { data: business, error: bizError } = await service
    .from('businesses')
    .select('id, status, subscription_tier, trial_ends_at, category, country_code')
    .eq('id', businessId)
    .maybeSingle();

  if (bizError) {
    return { allowed: false, status: 500, denial: { success: false, reason: 'authority_read_error' } };
  }
  if (!business) {
    return { allowed: false, status: 403, denial: { success: false, reason: 'business_not_found' } };
  }

  // 4. Enforce business status (same rules as requireCapability)
  if (business.status === 'suspended') {
    return { allowed: false, status: 403, denial: { success: false, reason: 'business_suspended' } };
  }
  if (business.status === 'pending' && action === 'create_new') {
    return { allowed: false, status: 403, denial: { success: false, reason: 'business_setup_incomplete' } };
  }

  // 5. Resolve effective capabilities (REUSE existing functions)
  const capResult = await getConfiguredCapabilities(service, businessId);
  if (!capResult.ok) {
    return { allowed: false, status: 500, denial: { success: false, reason: 'capability_read_error' } };
  }

  const { data: overrideRows, error: overrideError } = await service
    .from('capability_overrides')
    .select('capability')
    .eq('business_id', businessId);
  if (overrideError) {
    return { allowed: false, status: 500, denial: { success: false, reason: 'override_read_error' } };
  }

  const overrides = (overrideRows || []).map((r: { capability: string }) => r.capability as string);

  // Zero-row legacy fallback
  const configuredRows = withLegacyPublicCapabilities(capResult.rows, getLegacyDefaultCapabilities(business.category));

  // Feature-trial clock (set at sign-up, M525); independent of the messaging credit
  const featureTrialEndsAt = await resolveFeatureTrialEndsAt(service, business.id);

  // S10: per-country tier map (inert until an Owner save sets plan_features; else the built-in constant).
  const tierRequirements = await getResolvedTierRequirements(business.country_code, { useServiceClient: true });
  const resolution = getEffectiveCapabilities({
    configuredCapabilities: configuredRows,
    overrides,
    tier: business.subscription_tier || 'free',
    trialEndsAt: featureTrialEndsAt,
    tierRequirements,
  });

  // 6. Check action permission (canPerformAction)
  const actionResult = canPerformAction({
    action,
    capability,
    effectiveCapabilities: resolution.effective,
  });
  if (!actionResult.allowed) {
    return { allowed: false, status: 403, denial: { success: false, reason: actionResult.reason || 'capability_not_effective' } };
  }

  return {
    allowed: true,
    business,
    role: roleResult.role,
    isOwner: roleResult.isOwner,
    resolution,
  };
}
