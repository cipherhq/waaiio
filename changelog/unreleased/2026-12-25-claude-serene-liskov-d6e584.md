## 2026-12-25 — Bank-transfer sales are recorded in naira, not kobo (M694)

When a shop confirmed a bank transfer for a booking, a stay, an invoice, a campaign donation or a plain payment, the
sale was recorded 100 times too big. A ₦5,000 transfer added ₦500,000 to the Revenue card on the shop's home page, and
Financials and Payouts could not match the sale to its payment, so they showed "—" for its fee and net. The payment
itself and the 0% fee were always right, and order transfers were not affected.

**What changed**
- **`supabase/migrations/694_bank_transfer_sale_major_units.sql`** (new) — re-declares
  `confirm_nonorder_transfer_atomic` from its exact M589 definition. Two lines differ: `platform_fees.transaction_amount`
  is now always the payment's own amount, and the comment above it says so. Same arguments, result, attributes and grants.
- **`docs/ops/694-bank-transfer-sale-major-units-rollback.sql`** (new) — restores the exact M589 function.
- **`supabase/catalog-deltas/694_bank_transfer_sale_major_units.json`** (new, oracle-generated) and the reservation in
  `docs/MIGRATION_REGISTRY.md`.
- **Tests:** `lib/__tests__/transfer-fee-units-db.test.ts` (new, 11 tests on real PostgreSQL with its own step in
  `.github/workflows/ci.yml`; excluded from the main run in `scripts/ci-main-app-tests.sh` because it needs a database);
  a rendered Financials and Payouts case in `app/dashboard/__tests__/refund-fix-merchant.test.tsx`; a route case in
  `lib/__tests__/merchant-recorded-report-routes.test.ts`; and `lib/__tests__/campaign-donations-589-db.test.ts`, where
  the two checks that compare the function's exact text now allow for M694's two lines.

**What it affects** — sales confirmed after the migration is applied: the home page Revenue card, Financials, Payouts and
the payment detail show the real amount. No app code changes, so the migration can be applied before or after a deploy.
Fees, payouts, settlement and both custody routes are unchanged.

**What could break** — the migration refuses to run if the function is not exactly M589's. A later migration that changes
this function must start from M694's text. If a rollback proof ever restates this function, roll M694 back first and
reapply it last.

**Not included** — sales recorded before the migration keep their old value. Correcting them is a separate step that needs
the Owner's approval.
