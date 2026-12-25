## 2026-12-25 — Nigeria pricing F18/S12 (slice 1): quarterly discount scalar + per-country billing-discount mechanism (inert)

Adds the inert configuration mechanism for prepaid-plan (quarterly/annual) billing discounts, mirroring
the F1 per-country plan-price pattern (#1561) and the S2 per-country fee engine (#1560). This is **slice 1
of F18/S12** — mechanism only, no values set, no behaviour change on merge. The remaining billing-cadence
behaviour (interval acceptance, provider plan codes, webhooks, cancel refund, UI) is built in later slices
of this same pricing build; only activation (live plan codes, NG values, switching it on) is Owner-gated.

**What changed**
- **New migration `supabase/migrations/692_country_billing_discount.sql`** — two jobs, both inert:
  (1) seeds a new `quarterly_discount_percentage` platform setting (default 5, integer 0–100) and
  classifies it as a commercial key — added to `v_commercial_keys` in every config writer and to both
  admin COMMERCIAL_KEYS lists — so it is writable only through the versioned, step-up-protected save
  (the `guard_commercial_settings` ownership gate refuses any direct write of a commercial key), and on
  that save path `_save_commercial_config_impl` validates its integer 0–100 range via the new
  `private.discount_percentage_problem` validator, exactly as it validates `country_discount`;
  (2) adds an optional `country_discount` key to the versioned
  commercial config with two SECURITY INVOKER validators (`private.country_discount_problem`,
  `private.country_discount_block_problem`; `search_path=''`, REVOKEd from PUBLIC/anon/authenticated/
  service_role), threaded through the five config-snapshot writers (`guard_commercial_settings`,
  `_save_commercial_config_impl`, `_save_messaging_config_impl`, `switch_country_provider`,
  `save_provider_plan_refs`) via the same in-place, attribute-preserving, idempotent rewrite M598/M687/
  M689/M691 used. No SQL resolver, no fee-function change.
- **`docs/ops/692-country-billing-discount-rollback.sql`** — reverses every M692 rewrite, drops the three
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
  `lib/__tests__/country-billing-discount-db.test.ts` (full-replay PG17, 18 tests, pinned in
  `.github/workflows/ci.yml`; added to the `scripts/ci-main-app-tests.sh` exclude list) — the latter now
  also proves quarterly is classified commercial in every writer, that its 0–100 range is enforced on the
  versioned save, and that a direct write of it is refused by the guard's ownership gate. `issue-509`
  asserts the generic admin route refuses quarterly;
  `public-pricing-projection` adds a handler test for the override → default → scalar → 0 chain.
- `supabase/catalog-deltas/692_country_billing_discount.json` (oracle-generated).

**What it affects** — no pricing or displayed behaviour changes on merge. The migration does write one
new `platform_settings` row (the `quarterly_discount_percentage` seed) and adds the commercial-key
protection above, so from merge that key is writable only through the versioned save (a direct write of a
commercial key is refused by the guard's ownership gate) and an out-of-range value is refused on that save
path. No `country_discount` value is written, so `resolveCountryDiscount` returns
`null` on every path and the public pricing reader shows today's `annual_discount_percentage` unchanged;
the seeded quarterly value has no live reader yet. The admin tunables page (F11) and the later
quarterly-display wiring will read the seeded scalar. (Asymmetry, by design: `annual_discount_percentage`
has no equivalent integer 0–100 guard yet — adding one is a stated precondition of the interval-charging
slice, with its own test and activation-checklist entry.)

**What could break** — the five config-snapshot writers are rewritten in place; the migration asserts
namespace/security/config/owner/ACL are preserved and that every snapshot writer carries the key, and the
CI rollback proof asserts the rewrite reverses exactly. If a future migration rewrites the same writers,
it must append after `country_discount` and roll back before it, as M692 does relative to M691.

**Not built in this slice (later slices of F18/S12 — in scope for this build, NOT deferred; only activation
is Owner-gated)** — the `quarter` billing-interval CHECK; subscribe/verify month-only guards; Paystack
per-plan-and-interval plan codes; both webhooks; `activate_paid_subscription`; amount/expiry/renewal/
price-lock by interval; monthly granting of credit, limits and agent pay on longer cadences; the
cancel-refund path (incl. the past-180-day case); and the cadence/discount UI (pricing, checkout, admin).
Each later slice keeps non-monthly intervals refused server-side until activation. **Activation-only
(Owner-gated):** lowering the seeded annual discount, setting NG values and live plan codes, any staging/
production write, switching it on. The carried-forward F1 activation-checklist items (Stripe override-ref
gap; existing-subscriber renewal read) are unchanged.
