## 2026-12-25 — Pass-on payment fee: the calculator (slice 1 of 16)

**What changed.** Added `lib/payments/customerFee.ts`, the single pure function that works out the
extra line a customer pays when a shop asks them to cover the payment fee, plus its unit tests in
`lib/payments/__tests__/customer-fee.test.ts` (24 tests, 0 skipped).

**Files.**
- `lib/payments/customerFee.ts` (new)
- `lib/payments/__tests__/customer-fee.test.ts` (new)

**What it affects.** Nothing yet. No existing file is touched, no migration, no setting, and no
code imports the new module, so no payment, payout, receipt or report changes in any way. The
feature it belongs to ships switched off in every country, and no country can be opened in this
slice or the next few.

**What it does.** Given the goods amount, Waaiio's own fee on that goods amount, a gateway's
standard local-card price and the country's rounding unit — all in the currency's smallest unit —
it returns the smallest line, in whole rounding units, that leaves the shop with at least the
goods amount once the gateway has charged on the whole total, the added line included. Waaiio's
percentage is charged on the goods amount only and never on the line. It is pure: no database,
no cache, no clock, no logging, and it never throws; bad or missing settings come back as one of
the failure codes so a caller can let the payment go ahead with no line.

**What could break.** Nothing today, because nothing calls it. The risk this slice exists to
remove is in the slice that wires it up: a payout is the sum of `platform_fees.transaction_amount`
minus fees, so the passed-on fee must stay inside `transaction_amount` while the Waaiio fee is
computed on the goods amount. This module keeps those two amounts separate by construction — the
caller passes the Waaiio fee in, already computed on the goods amount, so the two cannot be
confused in one place. Note also that `calculateFee`'s flat-fee waiver keys off its main `amount`
argument, not `percentageAmount`, so the wiring slice must pass the goods amount as the main
amount rather than reaching for `percentageAmount`.

**Not in this slice.** Settings (shop switch, per-country state and its signed reading), the
payment column, any wiring into a payment start, customer-facing lines, refunds, chargebacks and
reports. Each is its own pull request.
