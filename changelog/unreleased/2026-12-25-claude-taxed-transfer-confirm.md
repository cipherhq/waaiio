## 2026-12-25 — A shop can confirm a bank transfer for a sale that has a tax record (M701)

When a sale had a stored tax record, pressing Confirm on its bank transfer always answered "Failed to confirm transfer" and
recorded nothing. This includes every Nigerian invoice saved from the dashboard, even when the shop charges no tax, because
those invoices store a 0% tax record. Bookings and orders have one when the shop charges tax.

**Cause** — `private.record_direct_tax_payment_980` (M532) moved its payment from `pre_dispatch` straight to
`provider_confirmed`. The state rule on `public.payments` (`guard_fee_policy_immutability`, M644) allows only `pre_dispatch`,
then `dispatched`, then `provider_confirmed`, so the database refused it and the whole confirmation was undone.

**What changed**
- **`supabase/migrations/701_taxed_bank_transfer_confirm.sql`** (new) — re-declares that function from its exact M532
  definition with one added line: after the fee is bound, the payment steps to `dispatched`. The existing update then
  completes it in the same transaction. The state rule itself is not changed, because it protects every payment.
- **`docs/ops/701-taxed-bank-transfer-confirm-rollback.sql`** (new) — restores the exact M532 function.
- **`supabase/catalog-deltas/701_taxed_bank_transfer_confirm.json`** (new, oracle-generated) and the reservation in
  `docs/MIGRATION_REGISTRY.md`.
- **Tests:** `lib/__tests__/taxed-transfer-confirm-db.test.ts` (new, 35 tests on real PostgreSQL through the dashboard
  route, with its own step in `.github/workflows/ci.yml`; excluded from the main run in `scripts/ci-main-app-tests.sh` because
  it needs a database); `lib/tax/__tests__/finance-authority-db.test.ts` builds its fixture with M701 as well, so it checks the
  live function; one outdated comment in `lib/__tests__/invoice-transfer-amount-received-db.test.ts`.

**What it affects** — bookings, invoices and orders with a tax record, paid by bank transfer, when no online payment is still
open for the same sale. The payment carries its share of the tax, and Waaiio's fee on it stays 0%. No app code changes, so the
migration can be applied before or after a deploy.

**What could break** — the migration refuses to run if the function is not exactly M532's. A later migration that changes this
function must start from M701's text (fingerprint in `docs/MIGRATION_REGISTRY.md`).

**Not included** — a sale whose online payment link is still unfinished is refused as before. Checking that link first, and
clearer messages for the shop, follow in separate PRs.
