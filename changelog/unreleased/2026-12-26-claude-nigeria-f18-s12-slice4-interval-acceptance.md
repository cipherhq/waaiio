## 2026-12-26 — Nigeria pricing F18/S12 (slice 4): interval acceptance + interval-aware amount authority

Lets the subscription amount authority and the paid-activation function handle quarter and year billing
intervals, not only month. Inert: which cadences a country may start a purchase on is still gated by
`country_intervals` (M705, off by default), so nothing changes for any live country until an Owner enables it.

**What changed**
- `lib/payments/billingInterval.ts` — adds `intervalMonths` (month 1 / quarter 3 / year 12), a pure helper.
- `lib/payments/subscription-expected-price.ts` — `resolveExpectedPlanPrice` takes an optional `interval`
  (default `month`, byte-for-byte the old behaviour) and now returns the interval-correct expected amount;
  extracts a pure, exported `expectedIntervalMinor(monthlyMajor, interval, discountPct)`. Non-month amounts
  prepay `intervalMonths` months of the (M691-overridable) monthly price, less the interval discount
  (`quarterly_discount_percentage` / `annual_discount_percentage`, with the M692 per-country override), and the
  discounted total is truncated to whole major units to the merchant's benefit.
- `app/api/onboarding/verify/route.ts` — the Stripe and Paystack paths accept a known billing interval
  (month/quarter/year) from the payment evidence and record it, instead of refusing anything but month; the
  server-side amount check is now interval-aware. The gate (which cadences may START) is enforced at checkout
  initiation, not re-judged here, per `billingInterval.ts`.
- `supabase/migrations/708_activate_subscription_interval_acceptance.sql` — widens the two interval CHECKs
  inside `activate_paid_subscription` (step 2e payment evidence, step 6a defence-in-depth) from month-only to
  month/quarter/year. Every other line of the M418 body is reproduced verbatim; no amount or period logic
  changes (the amount authority stays `v_sub.amount` and the period end stays provider-reported). Rollback:
  `docs/ops/708-activate-subscription-interval-acceptance-rollback.sql`.
- Tests: `lib/__tests__/subscription-interval-pricing.test.ts` (pure arithmetic, synthetic amounts),
  `lib/__tests__/activate-subscription-intervals-db.test.ts` (real-PG M708 acceptance + idempotency, own CI
  step), and updated `onboarding-verify-plan-price.test.ts` for the new accept-and-validate behaviour. M708 is
  wired into the M598 ci-verify rollback/reapply chain and the catalog-oracle delta.

**What could break**
- A quarter/year payment now passes activation's interval CHECK. It stays unreachable in production until a
  country enables intervals AND a non-month checkout can be opened — the subscribe/webhook initiation side and
  the per-interval provider plan code land in a follow-up push once M707 is on `main`. The marketing page still
  says annual "coming soon"; offered-ness is unchanged.
- The `month` price path is unchanged (rounds to minor units, no discount), so existing monthly billing is
  unaffected.

**Not in this slice**
- Opening the subscribe route / webhooks to non-month, the per-interval provider plan-code selection
  (`resolveProviderPlanRef`, M707), cancel-refund proration, agent-pay release and admin quarterly/yearly
  display (later slices). No country is enabled.
