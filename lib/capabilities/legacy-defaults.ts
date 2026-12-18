/**
 * Pure deterministic legacy-default capability resolver.
 *
 * For businesses with zero configured capability rows (legacy businesses
 * that were never explicitly configured through onboarding).
 *
 * This is the SINGLE source of truth for zero-row fallback behavior.
 * Used by: API guard, dashboard DashboardProvider, bot getEnabledCapabilities.
 *
 * Rules:
 * - No database calls
 * - No mutable runtime cache
 * - Same input always produces same result
 * - Does NOT auto-enable newly-added defaults for already-configured businesses
 *
 * @module server-only (no browser Supabase, no client state)
 */

import { CATEGORY_DEFAULT_CAPABILITIES, isAdminManagedCapabilityId, isSelfServiceCapabilityId, type CapabilityId } from '@/lib/capabilities/types';

/**
 * Get the default capabilities for a zero-row legacy business.
 * Returns the static category defaults or ['scheduling'] as final fallback.
 */
export function getLegacyDefaultCapabilities(category: string | null | undefined): CapabilityId[] {
  if (category && CATEGORY_DEFAULT_CAPABILITIES[category]) {
    return CATEGORY_DEFAULT_CAPABILITIES[category].filter(isSelfServiceCapabilityId);
  }
  return ['scheduling'] as CapabilityId[];
}

/** A managed grant is independent of the merchant's configured public catalog.
 * Only the existence of public rows (including disabled ones) suppresses legacy defaults. */
export function withLegacyPublicCapabilities(
  rows: Array<{ capability: string; is_enabled: boolean; sort_order: number }>,
  defaults: readonly CapabilityId[],
): Array<{ capability: string; is_enabled: boolean; sort_order: number }> {
  if (rows.some(row => !isAdminManagedCapabilityId(row.capability))) return rows;
  const publicRows = defaults.filter(isSelfServiceCapabilityId).map((capability, sort_order) => ({ capability, is_enabled: true, sort_order }));
  return [...publicRows, ...rows.filter(row => isAdminManagedCapabilityId(row.capability))];
}
