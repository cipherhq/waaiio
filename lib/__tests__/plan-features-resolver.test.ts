/**
 * S10 per-country plan-features resolver — pure TypeScript tests.
 *
 * `resolveCapabilityTierRequirements` is the one shared TS lookup that mirrors the SQL
 * `private.plan_feature_tier_for_country`. It must: return the built-in map unchanged when no
 * config is given (the state on merge); apply global `default` then per-country `by_country`
 * overrides; only move self-service capabilities; and never touch admin-managed ones.
 */
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_TIER_REQUIREMENTS,
  preBusinessTierRequirements,
  resolveCapabilityTierRequirements,
  resolveRequiredTier,
  type PlanFeaturesConfig,
} from '@/shared/capabilities';

describe('resolveCapabilityTierRequirements', () => {
  it('returns the built-in defaults unchanged when no config is given (inert on merge)', () => {
    expect(resolveCapabilityTierRequirements()).toEqual(CAPABILITY_TIER_REQUIREMENTS);
    expect(resolveCapabilityTierRequirements('NG', null)).toEqual(CAPABILITY_TIER_REQUIREMENTS);
    expect(resolveCapabilityTierRequirements('NG', {})).toEqual(CAPABILITY_TIER_REQUIREMENTS);
  });

  it('preBusinessTierRequirements (the client pre-business display seam) is inert today', () => {
    // No plan_features reaches the client yet, so pre-business surfaces show the built-in defaults.
    expect(preBusinessTierRequirements()).toEqual(CAPABILITY_TIER_REQUIREMENTS);
    expect(preBusinessTierRequirements(null)).toEqual(CAPABILITY_TIER_REQUIREMENTS);
    // When a global default is supplied it applies it, with NO country dimension (global-default only).
    const pf: PlanFeaturesConfig = { default: { feedback: 'growth' }, by_country: { NG: { feedback: 'business' } } };
    expect(preBusinessTierRequirements(pf).feedback).toBe('growth'); // default applied, by_country ignored
  });

  it('applies the global default override to every country', () => {
    const pf: PlanFeaturesConfig = { default: { feedback: 'growth', poll: 'growth' } };
    expect(resolveCapabilityTierRequirements('US', pf).feedback).toBe('growth');
    expect(resolveCapabilityTierRequirements('NG', pf).poll).toBe('growth');
  });

  it('applies the per-country override over the global default', () => {
    const pf: PlanFeaturesConfig = { default: { feedback: 'growth' }, by_country: { NG: { feedback: 'business' } } };
    expect(resolveCapabilityTierRequirements('NG', pf).feedback).toBe('business'); // per-country wins
    expect(resolveCapabilityTierRequirements('US', pf).feedback).toBe('growth');   // default for others
  });

  it('leaves capabilities with no override at their built-in tier', () => {
    const pf: PlanFeaturesConfig = { default: { feedback: 'growth' } };
    const resolved = resolveCapabilityTierRequirements('NG', pf);
    expect(resolved.broadcast).toBe(CAPABILITY_TIER_REQUIREMENTS.broadcast);
    expect(resolved.chat).toBe(CAPABILITY_TIER_REQUIREMENTS.chat);
  });

  it('ignores unknown capability ids and invalid tier values (defensive; SQL also validates)', () => {
    const pf = { default: { not_a_cap: 'growth', feedback: 'enterprise' } } as unknown as PlanFeaturesConfig;
    const resolved = resolveCapabilityTierRequirements('NG', pf);
    expect(resolved).not.toHaveProperty('not_a_cap');
    expect(resolved.feedback).toBe(CAPABILITY_TIER_REQUIREMENTS.feedback); // invalid tier ignored
  });

  it('never moves an admin-managed capability', () => {
    const pf = { default: { genuine_check: 'growth' } } as unknown as PlanFeaturesConfig;
    const resolved = resolveCapabilityTierRequirements('NG', pf) as Record<string, unknown>;
    expect(resolved.genuine_check).toBeUndefined();
  });

  it('does not mutate the built-in constant', () => {
    const before = CAPABILITY_TIER_REQUIREMENTS.feedback;
    resolveCapabilityTierRequirements('NG', { default: { feedback: 'business' } });
    expect(CAPABILITY_TIER_REQUIREMENTS.feedback).toBe(before);
  });
});

describe('resolveRequiredTier', () => {
  it('resolves a single capability per country', () => {
    const pf: PlanFeaturesConfig = { by_country: { NG: { feedback: 'business' } } };
    expect(resolveRequiredTier('feedback', 'NG', pf)).toBe('business');
    expect(resolveRequiredTier('feedback', 'US', pf)).toBe(CAPABILITY_TIER_REQUIREMENTS.feedback);
  });
  it('returns undefined for an admin-managed capability', () => {
    expect(resolveRequiredTier('genuine_check', 'NG', null)).toBeUndefined();
  });
});
