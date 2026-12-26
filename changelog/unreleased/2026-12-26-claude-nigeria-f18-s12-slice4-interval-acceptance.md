## 2026-12-26 — Nigeria pricing F18/S12 (slice 4): interval acceptance at activation + interval-aware amount authority

Teaches the paid-activation function and the subscription amount-authority helper about quarter and year
billing intervals, as an inert foundation. Every purchase path — subscribe, the confirmation handlers
(verify and both webhooks) — still accepts only `month`, so no shop can start a non-monthly purchase and
nothing changes for any live country. The widened activation CHECK is pure defence-in-depth and is never
reached in production until a later slice opens a cadence for purchase.

**What changed**
- `supabase/migrations/708_activate_subscription_interval_acceptance.sql` — widens the two interval CHECKs
  inside `activate_paid_subscription` (step 2e payment evidence, step 6a defence-in-depth) from month-only to
  month/quarter/year. Every other line of the M418 body is reproduced verbatim; amount authority stays
  `v_sub.amount` and the period end stays the provider-reported value, so no amount or period logic changes.
  Rollback: `docs/ops/708-activate-subscription-interval-acceptance-rollback.sql`.
- `lib/payments/billingInterval.ts` — adds `intervalMonths` (month 1 / quarter 3 / year 12), a pure helper
  for the amount formula.
- `lib/payments/subscription-expected-price.ts` — `resolveExpectedPlanPrice` takes an optional `interval`
  (default `month`, byte-for-byte the old behaviour) and returns the interval-correct expected amount;
  extracts a pure, exported `expectedIntervalMinor(monthlyMajor, interval, discountPct)`. Non-month amounts
  prepay `intervalMonths` months of the (M691-overridable) monthly price, less the interval discount
  (`quarterly_discount_percentage` / `annual_discount_percentage`, with the M692 per-country override). The
  discounted total is computed with integer-intermediate arithmetic (multiply before dividing) so it floors to
  whole major units — the Owner-approved naira model — without binary-fraction drift dropping a whole unit at
  unusual percentages. This helper is foundation for the purchase-open slice; no production caller passes a
  non-month interval yet.

**What could break**
- A quarter/year payment would now pass activation's interval CHECK, but no path can produce one: subscribe
  and all three confirmation handlers still refuse non-month, so the CHECK is unreachable in production. The
  marketing page still says annual "coming soon"; offered-ness is unchanged.
- The `month` price path is unchanged (rounds to minor units, no discount), so existing monthly billing is
  unaffected.

**What was proven**
- `lib/__tests__/subscription-interval-pricing.test.ts` (pure arithmetic, synthetic amounts),
  `lib/__tests__/activate-subscription-intervals-db.test.ts` (real-PG M708 acceptance + idempotency, own CI
  step), and `lib/__tests__/subscribe-now-db.test.ts` (annual now activates at the DB level; a `'week'` case
  keeps the negative path; the null case is unchanged). M708 is wired into the M598 ci-verify rollback/reapply
  chain and the catalog-oracle delta.

**Not in this slice**
- Opening subscribe / verify / the webhooks to non-month, the per-interval provider plan-code selection
  (`resolveProviderPlanRef`, M707), interval-correct period-end in the confirmation handlers, the amount pin at
  checkout, cancel-refund proration, agent-pay release and admin quarterly/yearly display (later slices). No
  country is enabled.
