## 2026-12-25 — Per-country plan price override (inert)

Adds a per-country override for the monthly plan price (and the matching provider plan codes), read
at checkout, at the renewal/verify price check and on the public pricing page. **Inert on merge**:
the override returns no value until a `country_plan_price` configuration value is set, so every
country keeps exactly today's `countries.pricing` price and plan refs. The `countries` table is left
untouched, and no per-country value is written for any live business here; activation is a separate,
authorized configuration change (which also carries the deferred read of what existing subscribers
pay at renewal).

**What changed**

- `supabase/migrations/691_country_plan_price_per_country.sql` — new `country_plan_price` config key
  with two validators (`private.country_plan_price_block_problem`, `private.country_plan_price_problem`);
  threads the key through the five config-snapshot writers (so a save persists it) and validates it on
  the save path. Mirrors the inert, attribute-preserving, idempotent pattern of M687/M689. Plan price
  is read only in TypeScript, so this migration adds no SQL resolver and touches no fee function.
- `docs/ops/691-country-plan-price-rollback.sql` — rollback for M691 (strips the five writer rewrites
  and the save-path validation block, drops the two validators), wired into
  `scripts/ci-verify-m598-fair-use-reply-limits.sh` (rolled back first, reapplied last) because that
  proof reapplies M598, which also rewrites the commercial-config writers. No other full-catalog proof
  reapplies a writer M691 rewrites, so none else needs wiring.
- `lib/payments/planPrice.ts` — the shared TS resolver `resolveCountryPlanPrice` and the
  `CountryPlanPriceConfig` shape (`{ default?, by_country? }` → per tier `{ price, provider_plan_refs? }`).
- `lib/platformSettings.ts` — loads and exposes `country_plan_price` on `PlatformSettings` (null when unset).
- `lib/payments/subscription-expected-price.ts`, `app/api/onboarding/subscribe/route.ts`,
  `app/api/public/pricing/route.ts` — the three price readers consult the override (price, and provider
  plan refs on checkout so the Paystack plan code matches the amount), falling through to the
  `countries.pricing` value when unset.
- `lib/__tests__/country-plan-price.test.ts` (7 unit tests) and
  `lib/__tests__/country-plan-price-db.test.ts` (12 tests, real PostgreSQL 17 full replay) — resolver
  semantics, inertness, validators, the writer threading, a real admin save-through-writer, idempotency.
- `.github/workflows/ci.yml`, `scripts/ci-main-app-tests.sh`, `supabase/catalog-deltas/691_*.json` —
  a dedicated disposable-PG step for the DB test, its exclusion from the Main App suite, and the
  oracle-generated catalog delta for M691.

**What it affects**

Checkout, renewal/verify price authority and the public pricing page now consult the override before
the `countries.pricing` price. Inert until a `country_plan_price` value is set, so no behaviour changes
on merge.

**What could break**

If activation ever set a price override without the matching provider plan refs, Paystack would charge
the plan code's own amount rather than the override (Paystack takes the amount from the plan). The
override therefore carries `provider_plan_refs`, and the checkout reader prefers them; activation must
set both together. No other path is affected while the key is absent.
