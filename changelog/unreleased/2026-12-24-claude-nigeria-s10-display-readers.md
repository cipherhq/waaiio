## 2026-12-24 — Per-country plan-feature tier requirements: display readers (S10 follow-up)

Threads the S10 per-country tier map through the capability **display** readers so what each surface
shows follows the same resolution the enforcement gates use. **Inert by construction:** with no
`plan_features` config written, every reader resolves to the built-in `CAPABILITY_TIER_REQUIREMENTS`,
so no shown tier, badge or eligibility changes until an authorized Owner save sets a value.

This is the follow-up to the mechanism + enforcement PR (migration 687). It must merge before any
activation/switch-flip so shown tiers match enforced tiers.

### What changed
- **`components/dashboard/DashboardProvider.tsx`** — carries a server-resolved `tierRequirements`
  map (new optional prop, defaulting to the built-in constant) in context, exposed via a new
  `useTierRequirements()` hook.
- **`app/dashboard/layout.tsx`** — resolves `getResolvedTierRequirements(business.country_code)` once
  (hoisted; used by both the enforcement policy and the provider) and passes it to both the normal and
  impersonation `DashboardProvider` renders (impersonation uses the impersonated business's country).
- **Dashboard readers** use the resolved map: `app/dashboard/capabilities/page.tsx`
  (`getRequiredTier` / `canEnableCapability`) and `app/dashboard/settings/tabs/AccountTab.tsx`
  (tier-unlock computations). These have the business country, so they are genuinely per-country today.
- **`app/api/ai-setup/apply/route.ts`, `app/api/ai-setup/chat/route.ts`** — business-scoped readers:
  resolve `getResolvedTierRequirements(biz.country_code, { useServiceClient: true })` from the
  business's own country, like the dashboard surfaces (`country_code` added to the apply route's
  business select; the service client is used because this is server-side). Not a pre-business surface,
  so not subject to the Owner country-source decision below.
- **`shared/capabilities.ts`** — new `preBusinessTierRequirements()` helper: the single global-default
  seam for client surfaces that genuinely have no business/country, with the activation TODO.
- **Pre-business client surfaces** use that helper: `app/(marketing)/pricing/page.tsx`,
  `app/get-started/OnboardingWizard.tsx`, `app/get-started/steps/StepPlan.tsx`,
  `app/get-started/steps/StepFeatures.tsx`.

### What could break / follow-up
- Touches capability display on the dashboard, marketing pricing, onboarding and ai-setup. Because the
  resolved map equals the built-in constant with no config, behaviour is unchanged until activation.
- **Owner product decision (queued):** the country-source for the surfaces that genuinely have no
  business/country — the marketing pricing page and pre-country-selection onboarding steps (viewer geo
  vs onboarding-selected country vs global-default), and how a global `plan_features` block reaches the
  client. Until that decision, `preBusinessTierRequirements()` returns the built-in defaults (inert).
  (ai-setup and the dashboard surfaces are business-scoped and out of this decision.)
- Not activated here (production apply, deploy and any switch-flip remain Owner-gated).
