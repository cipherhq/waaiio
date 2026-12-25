## 2026-12-25 — An invoice paid by bank transfer shows the money received (M700)

When a shop confirmed a customer's bank transfer for an invoice, the invoice was marked Paid but showed nothing received.
A ₦5,000 invoice was Paid with ₦0, and Financials counted ₦0 for it. If part had been paid online first, only that part
was counted, and the customer's invoice said both "Paid" and "Balance Due".

**What changed**
- **`supabase/migrations/700_invoice_transfer_amount_received.sql`** (new) — re-declares
  `confirm_nonorder_transfer_atomic` from its exact M694 definition with five added lines. After the invoice is marked
  paid, the payment goes through `apply_invoice_payment`, the step every online invoice payment already uses. If it is
  not counted, nothing is kept: the transfer stays pending and the shop can press Confirm again.
- **`docs/ops/700-invoice-transfer-amount-received-rollback.sql`** (new) — restores the exact M694 function.
- **`supabase/catalog-deltas/700_invoice_transfer_amount_received.json`** (new, oracle-generated) and the reservation in
  `docs/MIGRATION_REGISTRY.md`.
- **Tests:** `lib/__tests__/invoice-transfer-amount-received-db.test.ts` (new, 20 tests on real PostgreSQL with its own
  step in `.github/workflows/ci.yml`; excluded from the main run in `scripts/ci-main-app-tests.sh` because it needs a
  database); a rendered customer-page case in `lib/__tests__/invoice-calendar-dates-ui.test.tsx`; and the checks in
  `lib/__tests__/transfer-fee-units-db.test.ts` and `lib/__tests__/campaign-donations-589-db.test.ts` that compare this
  function's exact text, which now roll M700 back first and reapply it last.

**What it affects** — invoice transfers confirmed after the migration is applied: the invoice, its PDF, Financials and the
fee summary show the real amount. No app code changes, so the migration can be applied before or after a deploy. The
payment, Waaiio's 0% bank-transfer fee, payouts and both custody routes are unchanged.

**What could break** — the migration refuses to run if the function is not exactly M694's. A later migration that changes
this function must start from M700's text. To undo M694, roll M700 back first. If a customer pays an invoice twice, by
transfer and online, both payments now show and the PDF's balance goes below zero, as it already does for two online
payments.

**Not included** — invoices confirmed before the migration keep their old amount. Correcting them is a separate step that
needs the Owner's approval.
