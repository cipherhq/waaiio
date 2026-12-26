## 2026-12-26 — Pass the payment fee on to its customer: the server works it out and books it (slice 6a)

The first slice that computes anything. Requirements: issue #1598 at revision r2, both requirements
reviewers approved and the Owner approved its Business and Functional sections. Still inert: no
country carries an allowed reading, so this adds no line to any payment and changes nothing a shop
or customer can see.

**What changed**

- `lib/payments/customerFeeWriter.ts` (new): decides whether ONE payment carries the line, and asks
  the existing calculator for it. It returns either "not eligible" with no code (the switch is off,
  the country is shut, the route is closed, the shop charges tax, the payment is an excluded kind —
  the ordinary case for every shop today, and not a failure) or a code (the settings could not be
  read or do not make sense), in which case the payment goes ahead WITHOUT the line and staff are
  told. It never throws and never blocks a customer.
- `lib/payments/customerFeeShop.ts`: the goods amount is now a parameter
  (`computeCustomerFeeForGoods`), so one chain serves both the shop's worked example and a real
  payment. `buildCustomerFeeExample` is that function at the country's example sale; its behaviour
  is unchanged. No second calculator was written — the arithmetic already existed from slice 2.
- `lib/bot/flows/shared/payment.ts`: asks the writer at the start of a payment, pins the figure and
  its agreeing `fee_basis` key in the SAME insert as the amount (or neither), and charges the
  customer the sale plus the line. `opts.amount`/`feeBaseAmount` remains the basis Waaiio's own fee
  is worked out on; the new `chargedAmount` is what the provider charges and what the row stores.
- `lib/payments/process-success.ts`: at completion the fee is worked out on the sale price while
  `platform_fees.transaction_amount` keeps the whole amount charged. A legacy (v0) payment is asked
  about its own row rather than assumed to be bare.
- `lib/observability/report-failure.ts`: new `customer_fee` area, added in both the type and the
  allowed-areas set.
- `.github/workflows/ci.yml`: two new steps, each a bare `test -f` plus an exact count with no
  skips, so deleting either new test file fails the build.

**What could break, and what holds it**

The dangerous line is in `process-success.ts`: `transaction_amount` feeds a shop's payout
(`662_*.sql:111`), so lowering it to the sale price — the way Waaiio Delivery correctly does with
its own money — would leave the line the customer paid sitting with Waaiio instead of reaching the
shop. `lib/payments/__tests__/customer-fee-fee-row.test.ts` asserts both halves on one inserted
row; that mutation was measured to fail three of its seven cases, and "never take the line off"
to fail two.

Every other payment start is untouched: the writer refuses anything but a v1 payment, so the pay
links, recurring setup, saved cards and the managed web-shop card behave exactly as before. They
are slice 6b.

Figures in the new tests are invented. No country price or plan rate appears in them.
