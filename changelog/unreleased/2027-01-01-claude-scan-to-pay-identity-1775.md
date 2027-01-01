## 2027-01-01 — Scan to Pay records who holds the money the same way as the shared checkout (#1775)

**What changed:** `app/api/pay-link/pay/route.ts` now sets `payment_origin` using the shared checkout's rule (`lib/bot/flows/shared/payment.ts`): a payment split directly to the merchant's Stripe or Square account is now recorded as the merchant's (`connect`), where before it was recorded as Waaiio's (`platform`). The route also stores `provider_account_id`, taking the account in the same order as the shared checkout. Nothing else in the route changed: the amount, fee, split, provider call and `payment_authority_version` are the same. A Scan to Pay row stays on the old authority path, which is tracked in its own issue.

**Test:** `lib/__tests__/scan-to-pay-identity-parity-1775.test.ts` runs both real checkouts for every custody route (Waaiio-owned Paystack and Stripe, Paystack split, the merchant's own Paystack, Stripe Connect, direct-split Stripe and Square). It checks that both write the same identity, and that payment routing, late-payment custody and saved-card eligibility give both rows the same answer. On main's route it fails 8 of 17.

**What it affects:** Readers of `payment_origin` on Scan to Pay rows: payment routing, late-payment custody and the saved-card offer. Waaiio-owned and Paystack-split payments read the same as before. A direct-split Stripe or Square payment is no longer treated as money Waaiio holds.

**What could break:** Anything that counted a direct-split Scan to Pay payment as Waaiio-held. The shared checkout has always recorded these as `connect`.
