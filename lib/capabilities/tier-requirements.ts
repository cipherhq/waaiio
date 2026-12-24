// ═══════════════════════════════════════════════════════
// Resolved capability tier requirements (S10)
//
// The one server-side lookup that turns the effective commercial config's `plan_features`
// (per-country capability → tier overrides) into a resolved tier-requirement map for a business's
// country. Mirrors the SQL `private.plan_feature_tier_for_country`. With no config set — the state
// on merge — it returns the built-in CAPABILITY_TIER_REQUIREMENTS unchanged, so every reader keeps
// today's behaviour until an authorized Owner save writes a `plan_features` value.
//
// Server-only: the browser never resolves tiers itself; it receives the resolved map via props.
// ═══════════════════════════════════════════════════════

import { loadPlatformSettings } from '@/lib/platformSettings';
import {
  resolveCapabilityTierRequirements,
  type CapabilityTierRequirements,
} from '@/shared/capabilities';

/**
 * Resolve the capability tier-requirement map for a business country.
 * @param country the business's `country_code` (null/undefined → global defaults only)
 */
export async function getResolvedTierRequirements(
  country?: string | null,
  opts?: { useServiceClient?: boolean },
): Promise<CapabilityTierRequirements> {
  const settings = await loadPlatformSettings(opts);
  return resolveCapabilityTierRequirements(country, settings.plan_features);
}
