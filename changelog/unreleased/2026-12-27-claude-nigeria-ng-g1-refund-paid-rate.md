## 2026-12-27 — NG-G1: cancel-refund prorates at the rate PAID, not the current price

**What changed.** The subscription cancel route now computes the prepaid cancel-refund's monthly rate from
the original charge's stored amount, instead of re-resolving the current plan price at cancel time.

- `app/api/subscriptions/cancel/route.ts`: the prepaid-charge read now also selects `amount`; the
  monthly refund rate passed to `open_subscription_cancel_refund_request` is
  `floor(subscription_payments.amount / (100 * intervalMonths(interval)))` — the paid term total
  (`amount` is MINOR units, migration 171) divided across the prepaid months, floored to whole major
  units to the merchant's benefit. Dropped the `resolveDiscountedMonthlyRate` call (and its import);
  added `intervalMonths` from `lib/payments/billingInterval`.
- `lib/__tests__/subscription-owner-downgrade-route.test.ts`: the service mock now supports `.in()` /
  `.limit()` and a distinct `prepaid` fixture for the prepaid read; added three cases — a year cancel and
  a quarter cancel that assert the refund rate equals `floor(amount / (100 * months))` from the paid
  charge (synthetic amounts) with no pricing fixture present, and a no-prepaid case that opens no
  request.

**Why.** Owner Q14 (approved requirements r6/r26): a cancel refund prorates at "the discounted monthly
rate the shop actually PAID." The previous code re-resolved the CURRENT price, so if a country's price
changed between purchase and cancel (exactly what the Nigeria pricing activation does) the refund would
be computed at the wrong rate. Pre-enablement gate NG-G1 from the launch-scope review.

**Affects.** The prepaid cancel-refund branch only (quarter/year terms), which is **inert in production**
— no country has quarter/year enabled yet (the interval gate is off by default), so no refund request can
be opened today. Applies to NG and, once enabled, US/UK/CA yearly. No migration; the refund RPC and
`subscription_refunds` are unchanged. Monthly cancels are unaffected (the branch never fires for them).
`resolveDiscountedMonthlyRate` / `discountedMonthlyMajor` remain defined and unit-tested in
`subscription-expected-price.ts`; they simply no longer drive the refund rate.

**What could break.** If `subscription_payments.amount` were ever stored in major units (it is not — the
verify route inserts `amountSmallest`, and migration 171 declares it in the smallest currency unit) the
rate would be off by 100×; a regression test pins the two expected rates. The floor guarantees
`monthly_rate * months_remaining <= paid total`, so no over-refund.
