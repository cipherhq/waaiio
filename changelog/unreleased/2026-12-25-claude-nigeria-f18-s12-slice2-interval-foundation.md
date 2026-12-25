## 2026-12-25 — Nigeria pricing F18/S12 (slice 2): billing-interval foundation + per-country interval gate (inert)

Slice 2 of F18/S12. Lays the server-side foundation for quarterly/annual billing, fully **inert on
merge** — nothing can be bought on a non-monthly interval yet, because the existing month-only refusals
in subscribe/verify/webhooks and `activate_paid_subscription` (M418) are untouched and no path reads the
new gate.

What changed:
- `supabase/migrations/693_country_billing_intervals.sql` (new, M693):
  (0) widens `subscriptions.billing_interval` CHECK from `('month','year')` (M215) to add `'quarter'`;
  (1) two validators (`private.country_intervals_problem` / `_list_problem`), SECURITY INVOKER,
      `search_path` pinned, REVOKEd from PUBLIC/anon/authenticated/service_role;
  (2) threads an optional `country_intervals` key through the five commercial-config writers (M691-style
      attribute-preserving in-place rewrite), validated on save. Anchored on M691's `country_plan_price`
      entry, so it is independent of M692's (slice 1) merge order.
- `docs/ops/693-country-billing-intervals-rollback.sql` (new): reverses the writer rewrites, drops the
  validators, and restores the M215 CHECK; wired into the M598 rollback/reapply catalog proof.
- `lib/payments/billingInterval.ts` (new): `resolveCountryIntervals(config, country)` /
  `isIntervalEnabled`. `'month'` is always allowed; a missing/malformed/unreadable config, or a country
  with no valid list, is month-only (fails closed). No live caller yet (wired in slice 4).
- `lib/platformSettings.ts`: loads the new `country_intervals` config key (null fallback).
- Tests: `lib/__tests__/country-billing-intervals.test.ts` (unit) and
  `lib/__tests__/country-billing-intervals-db.test.ts` (13, pinned in ci.yml, real PostgreSQL 17 full
  replay). `ci-main-app` excludes the DB test; ci.yml runs it as a dedicated step.

Gate contract (for later slices): the gate decides **new purchases only**; the chosen interval and
expected amount are pinned server-side at checkout initiation, so switching an interval off never
strands an in-flight payment or a renewal. Those paths land in slices 3–4.

What could break: the CHECK widening and the writer rewrites touch shared config-writer functions and
the `subscriptions` constraint; the catalog oracle and the M598 rollback/reapply proof cover both. No
Nigeria values or plan codes are set — activation is Owner-gated and requires all F18/S12 slices merged.

Not in this slice (later slices of F18/S12, in scope, not deferred): interval acceptance in
subscribe/verify/webhooks + amount pinning and recovery (3–4), per-plan-and-interval provider plan codes
(3), monthly credit/limit/agent-pay on longer cadences (5), cancel refund incl. the past-180-day case
(6), and the cadence/discount UI (7).
