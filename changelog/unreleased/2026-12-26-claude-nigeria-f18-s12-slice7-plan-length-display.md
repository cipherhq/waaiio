## 2026-12-26 — F18/S12 slice 7: cadence + discount display UI (display only, inert)

Surfaces the billing-cadence choice (monthly / every 3 months / yearly), its saving and renewal date, wherever a plan price is shown. Display only — the server already decides eligibility and amounts (slices 1–6); no migration, no schema/RLS change, no money movement. Fully inert on merge: every country defaults to month-only (`resolveCountryIntervals` → `['month']`), so no cadence chooser appears and no live shop changes until the Owner-gated activation.

**What changed**
- `app/api/public/pricing/route.ts` — the public pricing DTO now returns, inside the requested `country` object, a `billing` field: the enabled cadences (`resolveCountryIntervals`) and, per paid tier, the term total + saving % for each enabled non-month cadence. Amounts are computed with the same `expectedIntervalMinor` authority the subscribe/verify charge path uses, so the displayed price equals the charged price. Top-level DTO keys are unchanged (7); `billing` is country-scoped and never added to the `countries` picker list, so no other country's config leaks. Keeps ISR + fail-closed 503.
- `app/(marketing)/pricing/page.tsx` — adds a cadence chooser ("Pay monthly / Pay quarterly / Pay yearly") shown only where more than monthly is enabled; shows the per-cadence price, "You save X%", "Renews {date}", a "credit still arrives monthly" note, and the cancel-refund rule (incl. the 180-day fallback) for prepaid cadences. Removes the "Annual billing coming soon" teaser (Q2 = Option A).
- `app/get-started/OnboardingWizard.tsx`, `app/get-started/steps/StepPlan.tsx`, `app/get-started/steps/types.ts` — the onboarding `billingInterval` becomes state defaulting to `month`; `StepPlan` renders the same cadence chooser (paid plans only, where enabled) with the term total, saving, renewal, credit-monthly note and cancel-refund rule, and passes the chosen interval to the existing subscribe/verify calls. If the chosen cadence is not enabled for the current country it falls back to monthly, so the subscribe gate is never handed a refused interval.
- `admin/src/pages/Subscriptions.tsx` — the admin subscription view now labels a `quarter` row correctly: `/qtr` suffix and `amount ÷ 3` MRR normalization (S12(g)), alongside the existing year/month handling.

**Copy note (Owner):** cadence wording follows the Owner's Q1 = Option B decision; the Owner retains final review of the rendered strings before enablement. The cancel-refund wording is owned by slice 6 — reconcile the exact string with slice 6's approved copy before enablement.

**Tests**
- `lib/__tests__/public-pricing-projection.test.ts` — adds slice-7 cadence-billing proofs: inert month-only default, enabled cadences with per-tier term totals equal to `expectedIntervalMinor` (display == charge), per-country interval-discount override, country-scoped billing (no cross-country leak), and top-level keys unchanged. Updates the two tests that encoded the pre-slice-7 monthly-only assumption to the new approved behavior.
- `lib/__tests__/marketing-country-pricing.test.tsx` — adds a rendered proof that the cadence chooser shows the saving + renewal when enabled and never a "coming soon" teaser.

**What could break**
- Any consumer of `/api/public/pricing` that asserts the exact `country` object shape must allow the new optional `country.billing`. Top-level keys are unchanged. The onboarding `billingInterval` is now state (default `month`) rather than a const; it is still never read from a URL param.
