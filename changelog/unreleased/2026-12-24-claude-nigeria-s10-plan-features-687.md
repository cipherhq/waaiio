## 2026-12-24 — Per-country plan-feature tier requirements (migration 687, S10 mechanism + enforcement)

Adds the per-country capability tier-requirement mechanism and threads it through every
authoritative capability gate. **Inert by construction:** no per-country override is written
anywhere on merge, so every gate keeps today's behaviour until an authorized Owner save sets a
value. This changes no shown prices or limits and flips nothing on for any live business.

### What changed
- **`supabase/migrations/687_plan_features_per_country.sql`** — new `private.plan_features_problem`
  and `private.plan_features_tier_block_problem` validators and the `private.plan_feature_tier_for_country`
  resolver; the five commercial-config snapshot writers (`guard_commercial_settings`,
  `_save_commercial_config_impl`, `_save_messaging_config_impl`, `switch_country_provider`,
  `save_provider_plan_refs`) gain `plan_features` in their key allowlists via the idempotent
  M598-style DO-block; rejects admin-managed capabilities and invalid tiers/country codes; `REVOKE`
  on the three new helpers. Applying 687 writes no config value.
- **`shared/capabilities.ts`** — `resolveCapabilityTierRequirements(country, planFeatures)` and
  `resolveRequiredTier`, starting from the built-in constant and applying `default` then
  `by_country[country]` (self-service only). No config → returns the constant unchanged.
- **`lib/platformSettings.ts`** — `plan_features` on `PlatformSettings` (null when unset); the loader
  stays fail-safe (returns the fallback, i.e. no overrides, on any error).
- **`lib/capabilities/tier-requirements.ts`** — `getResolvedTierRequirements(country)` server loader;
  never throws (the settings loader is fail-safe) → the built-in constant on any failure.
- **`lib/capabilities/types.ts`, `lib/capabilities/policy.ts`** — `getRequiredTier`,
  `canEnableCapability`, `getEffectiveCapabilities` and `canModifyCapability` take an optional
  resolved-tier map, defaulting to the built-in constant, so existing callers are unchanged.
- **12 enforcement gates threaded** to resolve `getResolvedTierRequirements(business.country_code)`
  and pass it in: `lib/capabilities/api-guard.ts` (×3), `lib/payments/recurring-offer.ts`,
  `lib/promotions/customer-pickup.ts`, `lib/bot/custom-flow/handoff.ts`,
  `lib/bot/flows/shared/capability-guard.ts`, `lib/whatsapp-forms/registration.ts`,
  `app/dashboard/layout.tsx`, `app/api/giving/save/route.ts`,
  `app/api/capabilities/menu-order/route.ts`, `app/api/capabilities/configure/route.ts`.
  `country_code` was added to the business select where it was not already projected
  (`LEGACY_BUSINESS_FIELDS` already carries it).

### Tests / CI
- `lib/__tests__/s10-gate-inertness.test.ts` — the default-resolved map produces a byte-identical
  gate result to passing no map, across every enforcement-site capability and tier/trial state.
- `lib/__tests__/plan-features-resolver.test.ts` — pure resolver behaviour.
- `lib/__tests__/country-plan-settings-db.test.ts` — real PostgreSQL 17 validator/resolver/save path;
  excluded from the no-DB Main App job and run in its own catalog-oracle step.
- `supabase/catalog-deltas/687_plan_features_per_country.json` — oracle-generated.

### What could break / follow-up
- Affects the capability gates and the commercial-config writers. Because the resolved map equals the
  built-in constant with no config, and the loader cannot throw, behaviour is unchanged until
  activation. Not activated here (production apply, deploy and any switch-flip remain Owner-gated).
- **Tracked follow-up (not dropped):** the S10 *display* readers (marketing pricing, dashboard
  settings/capabilities, ai-setup, onboarding) are a separate PR. That PR must merge before any
  activation so shown tiers match enforced tiers; until then everything is inert and consistent on the
  built-in defaults, so there is no mismatch pre-activation. The pre-business/anonymous country-source
  is a queued Owner product decision for that PR.
