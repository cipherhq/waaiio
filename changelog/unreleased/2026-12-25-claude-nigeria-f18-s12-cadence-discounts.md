## 2026-12-25 — Nigeria pricing F18/S12: quarterly discount scalar + per-country billing-discount mechanism (inert)

Adds the inert configuration mechanism for prepaid-plan (quarterly/annual) billing discounts, mirroring
the F1 per-country plan-price pattern (#1561) and the S2 per-country fee engine (#1560). Mechanism only —
no values are set, no behaviour changes on merge; billing-cadence activation and the behavioural lifting
of the month-only subscription rule remain downstream, Owner-gated steps.

**What changed**
- **New migration `supabase/migrations/692_country_billing_discount.sql`** — two jobs, both inert:
  (1) seeds a new `quarterly_discount_percentage` platform setting (default 5, integer 0–100), mirroring
  `annual_discount_percentage` (M216); (2) adds an optional `country_discount` key to the versioned
  commercial config with two SECURITY INVOKER validators (`private.country_discount_problem`,
  `private.country_discount_block_problem`; `search_path=''`, REVOKEd from PUBLIC/anon/authenticated/
  service_role), threaded through the five config-snapshot writers (`guard_commercial_settings`,
  `_save_commercial_config_impl`, `_save_messaging_config_impl`, `switch_country_provider`,
  `save_provider_plan_refs`) via the same in-place, attribute-preserving, idempotent rewrite M598/M687/
  M689/M691 used. No SQL resolver, no fee-function change.
- **`docs/ops/692-country-billing-discount-rollback.sql`** — reverses every M692 rewrite, drops the two
  validators and removes the seed; wired into `scripts/ci-verify-m598-fair-use-reply-limits.sh`
  (rolled back first, reapplied last) so the catalog rollback/reapply proof stays exact.
- **`lib/payments/billingDiscount.ts`** (new) — `resolveCountryDiscount(config, country, interval)`:
  returns the per-country override, else the global default, else `null`. `null` means "use the
  platform_settings scalar for that interval exactly". A value is valid only as an integer in [0, 100]
  (0 = no discount); anything else fails closed to the scalar.
- **`lib/platformSettings.ts`** — adds the `quarterly_discount_percentage` scalar (type, fallback 5,
  loader, `getQuarterlyDiscount`/`getQuarterlyDiscountSync` getters) and the `country_discount` config
  key (type, fallback null, loader).
- **`app/api/public/pricing/route.ts`** — threads `resolveCountryDiscount` for the annual discount
  display: the per-country override wins when set, defaulting to the snapshot's `annual_discount_percentage`.
- Tests: `lib/__tests__/country-billing-discount.test.ts` (unit) and
  `lib/__tests__/country-billing-discount-db.test.ts` (full-replay PG17, 13 tests, pinned in
  `.github/workflows/ci.yml`; added to the `scripts/ci-main-app-tests.sh` exclude list).
- `supabase/catalog-deltas/692_country_billing_discount.json` (oracle-generated).

**What it affects** — nothing at runtime on merge. No `country_discount` value is written, so
`resolveCountryDiscount` returns `null` on every path and the public pricing reader shows today's
`annual_discount_percentage` (20) unchanged; the seeded quarterly 5 has no live reader yet. The admin
tunables page (F11) and the later quarterly-display wiring will read the seeded scalar.

**What could break** — the five config-snapshot writers are rewritten in place; the migration asserts
namespace/security/config/owner/ACL are preserved and that every snapshot writer carries the key, and the
CI rollback proof asserts the rewrite reverses exactly. If a future migration rewrites the same writers,
it must append after `country_discount` and roll back before it, as M692 does relative to M691.

**Out of scope (downstream, not this PR)** — lowering the seeded annual discount for activation; adding
`quarterly_discount_percentage` to the config-snapshot scalar allowlist (quarterly is not displayed yet,
month-only rule still in force); the `quarter` billing-interval CHECK, Paystack per-interval plan codes,
amount/expiry/renewal-by-interval, cancel-refund step-up and admin cadence display. The carried-forward
F1 activation-checklist items (Stripe override-ref gap; existing-subscriber renewal read) are unchanged.
