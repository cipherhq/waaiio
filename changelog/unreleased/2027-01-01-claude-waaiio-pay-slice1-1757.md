## 2027-01-01 — Waaiio Pay slice 1: table codes, table bills and bill payments (schema only, inert) (#1757)

**What changed:** Migration M723 adds the database groundwork for Waaiio Pay (pay at the table), slice 1 of the #1757 build plan. Nothing writes to it yet, so no existing order, alert or stale-order result changes.
- New tables, all with RLS: owners can read their own rows and admins can read them through `has_admin_role`, nobody can read anyone else's, and there are no writes from anon, authenticated or service_role.
  - `public.table_codes`: one QR token of at least 128 bits per table, with one live code per table.
  - `public.table_bills`: one open bill per table, totals stored as `numeric(20,2)`, and the amount paid never above the total.
  - `public.table_bill_payments`: one row per share payment, with a UNIQUE `payment_id` and hold/paid rules.
- `orders` gains four nullable columns: `table_bill_id` (the bill must belong to the order's business), `table_orderer_first_name`, and a separate `table_accepted_at`/`_by`. A CHECK and a fields guard keep them apart from pay on delivery (M606 is untouched).
- Two in-place rewrites, with every attribute kept:
  - `cancel_stale_order_atomic` never cancels an order on a table bill;
  - `capture_merchant_notification` queues no "sale" alert for one.

**Files:**
- `supabase/migrations/723_waaiio_pay_table_bills.sql`;
- `docs/ops/723-waaiio-pay-table-bills-rollback.sql`, which refuses while table-bill data exists and can be re-run;
- `supabase/catalog-deltas/723_waaiio_pay_table_bills.json`, from the PG17 oracle;
- `lib/__tests__/waaiio-pay-table-bills-723-db.test.ts`, real PostgreSQL with its own CI step;
- the rollback chains in `own-number-objects-565-db`, `own-number-transfer-hold-595`, `pod-order-state-606`, `scan-to-pay-merchant-alert-721-db` and `scripts/ci-verify-m606-pay-on-delivery-stage-1.sh`, plus the 640 and 644 CI steps. These now roll M723 back first and reapply it last;
- CI wiring in `.github/workflows/ci.yml` and `scripts/ci-main-app-tests.sh`.

**What it affects:** the two rewritten functions, but only for orders with `table_bill_id` set, and nothing sets it yet. Every other order behaves exactly as before.

**What could break:**
- Rolling back M640, M606, M595 or M721 without rolling M723 back first would drop M723's change. The rollback chains now do it in that order.
- A later change to either function must keep M723's block, or its drift guard and rollback refuse.
