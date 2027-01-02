#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/pod-order-state-606.pg.test.ts
test -f lib/__tests__/pod-status-guard-606-routes.pg.test.ts
createdb --template=waaiio_release_oracle waaiio_pod_606_test
psql -q -v ON_ERROR_STOP=1 -d waaiio_pod_606_test -f docs/ops/673-refund-recovery-lease-fence-rollback.sql
createdb --template=waaiio_release_oracle waaiio_pod_606_routes_test
npx vitest run lib/__tests__/pod-order-state-606.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=pod-order-state-606.json
node -e "const r=require('./pod-order-state-606.json');if(r.numTotalTests!==17||r.numPassedTests!==17||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 17 passed, 0 skipped');process.exit(1)}console.log('Pay on delivery M606 database: 17 passed, 0 skipped')"
TEST_DATABASE_URL="$ROUTES_DATABASE_URL" npx vitest run lib/__tests__/pod-status-guard-606-routes.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=pod-status-guard-606-routes.json
node -e "const r=require('./pod-status-guard-606-routes.json');if(r.numTotalTests!==8||r.numPassedTests!==8||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 8 passed, 0 skipped');process.exit(1)}console.log('Pay on delivery M606 routes: 8 passed, 0 skipped')"
# Rollback proof. The oracle replays this branch, so it already has M606.
# before = oracle + rollback; again = before + M606 + rollback; redo = before + M606.
# Required: again equals before (the rollback is exact) and redo equals the oracle (M606 applies cleanly after it).
for db in m606_before m606_again m606_redo; do
  createdb --template=waaiio_release_oracle "$db"
  # M727 rewrote cancel_order_immediate in place after M640 and builds on M723: rolled back first, reapplied last.
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/727-waaiio-pay-table-ordering-rollback.sql
  # M723 rewrote cancel_stale_order_atomic in place after M640, so it is rolled back next and reapplied before M727.
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/723-waaiio-pay-table-bills-rollback.sql
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/673-refund-recovery-lease-fence-rollback.sql
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/711-customer-fee-web-shop-card-rollback.sql
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/651-web-bank-provider-credential-fence-rollback.sql
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/650-web-bank-proof-maintenance-rollback.sql
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/647-web-bank-service-authority-rollback.sql
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/644-web-bank-proof-authority-rollback.sql
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/640-web-bank-tender-authority-rollback.sql
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/606-pod-unpaid-order-protection-rollback.sql
done
for db in m606_again m606_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/606_pod_unpaid_order_protection.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m606_again -f docs/ops/606-pod-unpaid-order-protection-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m606_redo -f supabase/migrations/640_web_bank_tender_authority.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m606_redo -f supabase/migrations/644_web_bank_proof_authority.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m606_redo -f supabase/migrations/647_web_bank_service_authority.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m606_redo -f supabase/migrations/650_web_bank_proof_maintenance.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m606_redo -f supabase/migrations/651_web_bank_provider_credential_fence.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m606_redo -f supabase/migrations/673_refund_recovery_lease_fence.sql >/dev/null
# M711 rewrote the M647/M651 prepare chain and the status function in place; the rollback above removed
# it, so the redo must re-apply it to reach today's catalog (#1608@r6 S3.1c).
psql -q -v ON_ERROR_STOP=1 -d m606_redo -f supabase/migrations/711_customer_fee_web_shop_card.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m606_redo -f supabase/migrations/723_waaiio_pay_table_bills.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m606_redo -f supabase/migrations/727_waaiio_pay_table_ordering.sql >/dev/null
test "$(psql -Atd m606_before -c "SELECT to_regclass('private.pod_status_marks') IS NULL AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'payment_due')")" = t
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1"; do
  diff <(psql -Atd m606_before -c "$q") <(psql -Atd m606_again -c "$q")
  diff <(psql -Atd waaiio_release_oracle -c "$q") <(psql -Atd m606_redo -c "$q")
done
echo "M606 rollback proof: rollback exact, M606 reapplies to the same catalog"
