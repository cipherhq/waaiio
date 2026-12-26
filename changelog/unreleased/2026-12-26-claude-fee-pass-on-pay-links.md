## 2026-12-26 — Pass-on payment fee: payment links charge and store the line (6b)

A payment link now gets the same rule as a bot checkout (F28 of the approved contract): where a
shop has switched the fee on, the customer pays the sale price plus the line, and the row records
both. Still inert: no country carries an allowed reading, so no link charges a line anywhere.

**What changed**

- `app/api/pay-link/pay/route.ts`: asks the writer the bot checkout already uses — no second
  calculator — then charges and stores the figure it is told. The row keeps the whole charge in
  `amount`, the line in `customer_fee_amount`, and the same line in a minimal `fee_basis` so
  completion can take it back off before working Waaiio's own fee out.
- `lib/payments/customerFeeWriter.ts`: new `customerFeePolicyStillCurrent`, which re-reads the
  settings immediately before the row is written and answers false on any doubt — a read that
  fails, a feature switched off, a version that has moved. The route drops the line and charges the
  sale price when it answers false. The three remaining payment starts have the same window and
  will close it the same way.
- `lib/__tests__/customer-fee-pay-link.test.ts` (new, 8 cases): the actual route handler.
- `.github/workflows/ci.yml`: a step for the new file, and the fee-row step's count follows, 7 → 9.

**The v0 question, and why the answer is safe**

A pay-link row carries no pinned fee policy (`fee_policy_version` 0). It now carries the line
anyway, in the column plus a minimal basis, rather than the path being converted to a pinned
payment (CTO decision, 2026-12-26). Traced rather than assumed: a pay-link payment completes
through the same chain as a checkout payment — the webhook, `processPaystackChargeSuccess`,
`reconcilePayment`, `processSuccessfulPayment`, `recordPlatformFee` — and the completion path
already reads the column for a row with no pinned policy. Two new cases in
`customer-fee-fee-row.test.ts` prove a v0 row with a line lands the money exactly where a v1 one
does: the same stored amount, the same sale price left with the shop, and the same shrink in the
fee, each path applying its own rate to the sale rather than to the sale plus the line.

**What could break, and what holds it**

The two amounts a link deals in must never disagree: the webhook refuses a payment whose provider
amount does not match the stored one, so a disagreement strands a customer's payment rather than
quietly taking the wrong money. Measured: storing the sale price while charging the total fails 3
of the 8 cases, charging the sale price while storing the total fails 2, skipping the settings
re-check fails 2, and dropping the fee basis key fails 1.

Recurring setup is deliberately NOT wired: F27 excludes repeat payments outright.

Figures in the tests are invented. No country price or plan rate appears.
