## 2026-12-26 — F18/S12 slice 5: open the billing-interval purchase path (quarter/year), inert

**What changed.** The subscription purchase path can now accept a non-month billing interval end-to-end,
but only where a country enables it and a per-interval provider plan code is configured. Inert by default
(no country enables non-month and no per-interval codes are set), so the monthly path is unchanged.

- `lib/payments/billingInterval.ts` — re-added `billingPeriodEndFrom(start, interval)`: month keeps the
  long-standing fixed 30-day window byte-for-byte; quarter/year add 3/12 calendar months (UTC, pure).
- `app/api/onboarding/subscribe/route.ts` — the old blanket month-only refusal is replaced by the
  per-country interval gate (`isIntervalEnabled`, M705). Paystack and Stripe select the per-interval
  provider plan code (`resolveProviderPlanRef`, M707) and charge the server-recomputed interval amount
  (`resolveExpectedPlanPrice`); the interval and an `expected_amount_minor` price-lock record are written
  to provider metadata. Month stays byte-for-byte. **Flutterwave stays month-only** (its per-interval ref
  resolves null → the existing "plan not configured" refusal); its durable-intent machinery is untouched.
- `app/api/onboarding/verify/route.ts` — accepts any known interval (month/quarter/year) from the
  server-set, provider-held metadata; refuses unknown/missing. The **server recompute is the amount
  authority** for the interval the evidence carries (never the metadata price-lock), and the subscription
  term end is interval-correct. Stripe month is unchanged.
- `app/api/payments/stripe-webhook/route.ts`, `app/api/payments/webhook/route.ts` — the subscription
  activation (Stripe checkout) and renewal (Paystack) paths record the real interval and an
  interval-correct period end; non-month amounts are governed by the same server recompute. The Paystack
  renewal reads the interval from the subscription row (a renewal charge carries no checkout metadata).

**Known gap (deferred by design).** Flutterwave cadence is deferred to the slice where a Flutterwave
country needs it; Flutterwave remains month-only this slice, refusing any non-month subscribe. This is
intentional, not an omission — there is no reachable half-built non-month path on Flutterwave.

**What it affects.** Subscription checkout, onboarding verification, and the two subscription webhooks.
No migration: the DB interval CHECKs were already widened (M705 for subscriptions, M708 for
`activate_paid_subscription`); the amount price-lock rides provider metadata, not a new column.

**What could break.** The monthly path is the risk surface. It is kept byte-for-byte (separate code
branch; amount and 30-day term unchanged) and is covered by the existing month tests, which stay green.
Non-month is inert until a country and per-interval codes are configured, and until the Owner-gated
switch-on.
