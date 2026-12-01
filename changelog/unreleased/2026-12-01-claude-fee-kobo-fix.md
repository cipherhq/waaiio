## 2026-12-01 — Paystack's fee is recorded to the kobo

- **What changed:** Paystack's fee was rounded to a whole unit before it was recorded (25750 kobo became 258 instead of 257.50), so a payout could be up to 50 kobo out either way. New payments record the exact fee (`lib/payments/provider-adapters.ts`, `lib/payments/authority.ts`). The columns and the claim RPC already take two decimals (M529), so there is no migration.
- **Payments already sealed at the rounded fee keep it.** If one is replayed with the exact fee, the claim is sent once more with the rounded value, only when the stored value is exactly that. Any other difference is still `fee_conflict`.
- **Owner decision (2026-12-01):** fix the rounding before the release; new payments only, historical rows are not rewritten.
- **Not changed:** Waaiio's fee, custody on both routes, split amounts, refunds, Financials, and the Stripe, Flutterwave, PayPal and Square fee paths.
- **Tests:** `lib/payments/__tests__/verified-fee-persistence-762.test.ts`, `lib/payments/__tests__/provider-adapters.test.ts`, `lib/tax/__tests__/precision-db.test.ts`.
- **Could break:** code from before this change rejects (`fee_conflict`) a payment sealed at a fraction and not yet finished, so check for those before rolling back (query in the PR). The payment is picked up again by the 4-hourly reconciliation once this code is live.
