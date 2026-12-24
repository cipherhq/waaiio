#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/waaiio-delivery-631.pg.test.ts
createdb --template=waaiio_release_oracle waaiio_delivery_631_test
npx vitest run lib/__tests__/waaiio-delivery-631.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=waaiio-delivery-631.json
node -e "const r=require('./waaiio-delivery-631.json');if(r.numTotalTests!==24||r.numPassedTests!==24||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 24 passed, 0 skipped');process.exit(1)}console.log('Waaiio Delivery M631: 24 passed, 0 skipped')"
# Rollback proof. The oracle replays this branch, so it already has M631.
# before = oracle + M631 rollback; again = before + M631 + M631 rollback; redo = before + M631 + M631 (re-run).
# Required: again equals before (the rollback is exact) and redo equals the oracle (M631 re-applies, and a second run changes nothing).
for db in m631_before m631_again m631_redo; do createdb --template=waaiio_release_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql; done
for db in m631_again m631_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m631_again -f docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m631_redo -f supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m631_redo -f supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql >/dev/null
test "$(psql -Atd m631_before -c "SELECT to_regclass('public.rider_manual_payments') IS NULL AND to_regprocedure('public.svc_wdmp_rider(uuid)') IS NULL AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='rider_payouts_status_check' AND pg_get_constraintdef(oid) LIKE '%paid_manually%')")" = t
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type||' '||is_nullable FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT indexrelid::regclass::text||' '||md5(pg_get_indexdef(indexrelid)) FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1" \
  "SELECT schemaname||'.'||tablename||' '||policyname||' '||cmd||' '||roles::text||' '||md5(coalesce(qual,'')||coalesce(with_check,'')) FROM pg_policies WHERE schemaname='public' ORDER BY 1" \
  "SELECT c.oid::regclass::text||' '||coalesce(c.relacl::text,'')||' '||c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1"; do
  diff <(psql -Atd m631_before -c "$q") <(psql -Atd m631_again -c "$q")
  diff <(psql -Atd waaiio_release_oracle -c "$q") <(psql -Atd m631_redo -c "$q")
done
echo "M631 rollback proof: rollback exact, M631 reapplies to the same catalog"
