## 2027-01-01 — Scan to Pay joins the shared payment path (#1760)

**Owner-approved requirements:** #1760 r6. Scan to Pay (`/pay/<token>`) now works like the other paid capabilities, on both custody routes in `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md`.

**What changed:**
- **Checkout** (`app/api/pay-link/pay/route.ts`): the payment is routed by the shared routing authority (`resolvePaymentRoutingAuthority`), the same one the bot and web checkouts use; the provider split, own-key and Connect details go to the provider and are stored on the payment. If routing cannot be resolved, the page says payment is not available and nothing is charged. A typed email is stored for the receipt.
- **Fee** (`lib/payments/process-success.ts`, `authority.ts`, `reconcile.ts`): a Scan to Pay payment gets one platform fee row through the shared writer, with the payment's own business. A payment with no business is a critical error, never a silent skip.
- **Notices** (`lib/payments/send-confirmation.ts`, `terminal-effects.ts`, `lib/email/templates.ts`): the shop gets its in-app notice and email inside the Stage 3 manifest; the customer gets the approved emailed receipt only when they typed an email. The customer never gets a WhatsApp message from this path.
- **Shop WhatsApp alert** (M721 `supabase/migrations/721_scan_to_pay_merchant_alert.sql`, rollback `docs/ops/721-scan-to-pay-merchant-alert-rollback.sql`): an in-place rewrite of `capture_merchant_notification()` adds one case: a finalized payment with no linked entity whose payment link belongs to the payment's own business gets the existing 'payment' alert. Owner, ACL, search path and the four triggers are unchanged; the rollback restores the M511 body exactly.
- **Total revenue** (`app/api/payouts/balance/route.ts`): Scan to Pay sales (paid and refunded, like the other sales) are counted; a failed read returns an error instead of a wrong total.

**Tests:** `lib/__tests__/scan-to-pay-routing-fee.test.ts`, `app/dashboard/payouts/__tests__/total-revenue-scan-to-pay.test.ts`, and three real-PostgreSQL files with their own CI steps: `scan-to-pay-fee-settlement-db.test.ts`, `scan-to-pay-confirmation-db.test.ts`, `scan-to-pay-merchant-alert-721-db.test.ts`. Two existing balance-route test mocks gained the new read.

**What could break:** the pay-link checkout now depends on the routing authority (fail closed); the balance route now reads Scan to Pay payments; `capture_merchant_notification()` is rewritten in place (later in-place rewrites of it must start from the M721 body).
