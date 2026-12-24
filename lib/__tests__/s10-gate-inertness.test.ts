/**
 * S10 inert-by-construction proof at the capability gates (Nigeria pricing build).
 *
 * The per-country plan-features mechanism routes the authoritative gates through a resolved
 * tier-requirement map. The merge-safety invariant is: a gate that is handed the map resolved from
 * NO config (which equals the built-in CAPABILITY_TIER_REQUIREMENTS) must behave EXACTLY as a gate
 * that passes no map at all. These pure tests prove that for the two authoritative gates
 * (getEffectiveCapabilities, canModifyCapability) across every tier and trial state, with emphasis
 * on the money/capability gates (payment, ordering) and the features S10 may later move
 * (feedback, poll). With no Owner config written, `resolveCapabilityTierRequirements` returns the
 * constant (see plan-features-resolver.test.ts), so wiring a reader is a no-op until activation.
 */
import { describe, expect, it } from 'vitest';
import { getEffectiveCapabilities, canModifyCapability } from '@/lib/capabilities/policy';
import { getUserFacingCapabilities } from '@/lib/bot/handlers/flow-routing';
import { CAPABILITY_TIER_REQUIREMENTS, resolveCapabilityTierRequirements } from '@/shared/capabilities';

// Every capability gated at a threaded enforcement site. The ONLY change each site makes is to
// pass `tierRequirements` (the map resolved from the business country); so if the gate returns an
// identical result for that capability with the default-resolved map vs no map, the site is inert.
// Capability → enforcement site(s):
//   payment, ordering, scheduling, staff → api-guard.ts (requireCapability / requireCapabilityWithRole),
//                                           lib/bot/flows/shared/capability-guard.ts, app/dashboard/layout.tsx,
//                                           app/api/capabilities/menu-order + configure
//   recurring            → lib/payments/recurring-offer.ts, app/api/giving/save/route.ts
//   promo_verification   → lib/promotions/customer-pickup.ts
//   ticketing            → lib/whatsapp-forms/registration.ts
//   giving               → lib/bot/custom-flow/handoff.ts
//   feedback, poll, broadcast, chat → movable/display + menu gates
const CONFIGURED = [
  { capability: 'payment', is_enabled: true },
  { capability: 'ordering', is_enabled: true },
  { capability: 'chat', is_enabled: true },
  { capability: 'feedback', is_enabled: true },
  { capability: 'poll', is_enabled: true },
  { capability: 'scheduling', is_enabled: true },
  { capability: 'recurring', is_enabled: true },
  { capability: 'promo_verification', is_enabled: true },
  { capability: 'ticketing', is_enabled: true },
  { capability: 'giving', is_enabled: true },
  { capability: 'broadcast', is_enabled: true },   // growth
  { capability: 'staff', is_enabled: true },        // business
];
const TIERS = ['free', 'growth', 'business'] as const;
const FUTURE = new Date(Date.now() + 86_400_000).toISOString(); // active trial
const PAST = new Date(Date.now() - 86_400_000).toISOString();   // expired trial

// The map resolved from no config — what every S10 reader passes on merge (inert).
const DEFAULT_MAP = resolveCapabilityTierRequirements('NG', null);

describe('S10 getEffectiveCapabilities is inert with the default-resolved map', () => {
  it('the no-config resolved map is identical to the built-in constant', () => {
    expect(DEFAULT_MAP).toEqual(CAPABILITY_TIER_REQUIREMENTS);
  });
  for (const tier of TIERS) {
    for (const [label, trialEndsAt] of [['no trial', null], ['active trial', FUTURE], ['expired trial', PAST]] as const) {
      it(`matches the no-map result for ${tier} / ${label}`, () => {
        const params = { configuredCapabilities: CONFIGURED, overrides: [], tier, trialEndsAt };
        const noMap = getEffectiveCapabilities(params);
        const withDefaultMap = getEffectiveCapabilities({ ...params, tierRequirements: DEFAULT_MAP });
        expect(withDefaultMap).toEqual(noMap);
      });
    }
  }
  it('is inert even with an override list present', () => {
    const params = { configuredCapabilities: CONFIGURED, overrides: ['broadcast'], tier: 'free', trialEndsAt: null };
    expect(getEffectiveCapabilities({ ...params, tierRequirements: DEFAULT_MAP }))
      .toEqual(getEffectiveCapabilities(params));
  });
});

// The WhatsApp bot authoritative sites all resolve the same policy and then project it:
//   lib/bot/bot.service.ts :2785 (new-conversation menu/routing), :1802 (session-resume + CAS-007
//   revocation), :6287 (Verify/genuine_check path), and lib/bot/dedicated-voice.ts (voice-provider +
//   chat-media eligibility). Each now passes `tierRequirements` into getEffectiveCapabilities and the
//   menu/voice paths read getUserFacingCapabilities(effective). The inertness claim for those sites:
//   with the default-resolved map, BOTH the full effective set AND its user-facing projection are
//   byte-identical to the no-map result — so the bot menu, revocation and voice are unchanged.
describe('S10 bot.service + dedicated-voice sites are inert with the default-resolved map', () => {
  for (const tier of TIERS) {
    for (const [label, trialEndsAt] of [['no trial', null], ['active trial', FUTURE], ['expired trial', PAST]] as const) {
      it(`effective set and user-facing projection match the no-map result for ${tier} / ${label}`, () => {
        const params = { configuredCapabilities: CONFIGURED, overrides: [], tier, trialEndsAt };
        const noMap = getEffectiveCapabilities(params).effective;
        const withDefaultMap = getEffectiveCapabilities({ ...params, tierRequirements: DEFAULT_MAP }).effective;
        expect(withDefaultMap).toEqual(noMap); // full set (menu/routing + CAS-007 revocation)
        expect(getUserFacingCapabilities(withDefaultMap)).toEqual(getUserFacingCapabilities(noMap)); // menu + voice
      });
    }
  }
});

describe('S10 canModifyCapability is inert with the default-resolved map', () => {
  for (const capabilityId of ['payment', 'ordering', 'scheduling', 'recurring', 'promo_verification', 'ticketing', 'giving', 'feedback', 'poll', 'broadcast', 'staff']) {
    for (const tier of TIERS) {
      it(`matches the no-map decision for ${capabilityId} / ${tier}`, () => {
        const params = { capabilityId, requestedState: true, tier, trialEndsAt: null, overrides: [] as string[] };
        expect(canModifyCapability({ ...params, tierRequirements: DEFAULT_MAP }))
          .toEqual(canModifyCapability(params));
      });
    }
  }
});
