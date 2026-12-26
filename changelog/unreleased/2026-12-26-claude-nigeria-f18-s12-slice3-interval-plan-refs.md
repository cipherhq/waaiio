## 2026-12-26 — Nigeria pricing F18/S12 (slice 3): per-plan-and-interval provider plan refs (inert)

Slice 3 of F18/S12 (requirement S12(e)). Lets the `country_plan_price` commercial-config value carry a
provider plan code per (tier, interval), so a quarterly/annual checkout can pick the plan code that
charges the right amount on the right cadence — Paystack and Stripe take the amount AND cadence from the
plan code, so each interval needs its own code. Fully **inert on merge**: no per-interval code is set, so
a non-month interval resolves to no code and the existing month-only refusals in subscribe/verify/
webhooks and `activate_paid_subscription` are untouched and still reject every non-month charge.

Shape choice (Option A, confirmed by the coordinator): extend the existing M691 `country_plan_price`
structure rather than add a sibling key. The flat `provider_plan_refs` stays the monthly code set; a new
optional `provider_plan_refs_by_interval` sits on the same tier entry. Because `country_plan_price` is
already in every config-snapshot writer's allowlist (M691) and each writer passes the value through
unchanged, this needs **no config-writer rewrite** — so slice 3 shares no in-place-rewrite anchor with
M691/M692/M703/M705 and cannot collide with their merge order.

What changed:
- `supabase/migrations/707_country_plan_price_interval_refs.sql` (new, M707): a single additive
  `CREATE OR REPLACE` of `private.country_plan_price_block_problem` to also accept and validate
  `provider_plan_refs_by_interval` ({ month?|quarter?|year?: { paystack?|stripe?|flutterwave?:
  non-empty string } }). Every pre-existing check is kept verbatim, so M691 values (price + flat refs)
  still pass. SECURITY INVOKER, `search_path` pinned, REVOKEd from PUBLIC/anon/authenticated/service_role
  (re-asserted in an in-migration guard that also proves the new field is accepted and malformed values
  rejected). No config-writer is touched; the sibling `country_plan_price_problem` wrapper is unchanged.
- `docs/ops/707-country-plan-price-interval-refs-rollback.sql` (new): restores the M691 body of the
  block validator, attribute-preserving; wired into the M598 rollback/reapply catalog proof (rolled back
  first, reapplied last).
- `lib/payments/planPrice.ts`: adds the optional `provider_plan_refs_by_interval` field to
  `CountryPlanPriceEntry` and a `resolveProviderPlanRef(entry, interval, provider)` resolver —
  per-interval code if set, else for `'month'` falls back to the flat refs, else null. Null means "no
  code → the caller refuses" (the gate + interval-aware payment paths land in slice 4). No live caller
  yet.
- Tests: `lib/__tests__/country-plan-price-interval-refs.test.ts` (unit — resolver, incl. the inertness
  that a non-month interval with no code is null, never the flat month code) and
  `lib/__tests__/country-plan-price-interval-refs-db.test.ts` (13, pinned in ci.yml, real PostgreSQL 17
  full replay — validator semantics, that no writer was rewritten, an executable save-and-read-back that
  a per-interval value rides through the writers intact, and idempotency). `ci-main-app` excludes the DB
  test; ci.yml runs it as a dedicated step.

What could break: the one shared surface is `private.country_plan_price_block_problem`; the change is
additive (existing values still validate) and the catalog oracle plus the M598 rollback/reapply proof
cover it. No Nigeria values or plan codes are set — activation is Owner-gated and requires all F18/S12
slices merged.

Not in this slice (later slices of F18/S12, in scope, not deferred): interval acceptance in
subscribe/verify/webhooks + amount pinning and recovery (4), monthly credit/limit/agent-pay on longer
cadences (5), cancel refund incl. the past-180-day case (6), and the cadence/discount UI (7).
