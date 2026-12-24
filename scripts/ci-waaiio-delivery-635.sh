#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/waaiio-delivery-635.pg.test.ts
createdb --template=waaiio_release_oracle waaiio_delivery_635_test
npx vitest run lib/__tests__/waaiio-delivery-635.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=waaiio-delivery-635.json
node -e "const r=require('./waaiio-delivery-635.json');if(r.numTotalTests!==20||r.numPassedTests!==20||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 20 passed, 0 skipped');process.exit(1)}console.log('Waaiio Delivery M635: '+r.numPassedTests+' passed, 0 skipped')"
# Rollback proof. The oracle replays this branch, so it already has M635.
# before = oracle + M635 rollback; again = before + M635 + M635 rollback; redo = before + M635 + M635 (re-run).
# Required: again equals before (the rollback is exact) and redo equals the oracle (M635 re-applies, and a second run changes nothing).
for db in m635_before m635_again m635_redo; do createdb --template=waaiio_release_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql; done
for db in m635_again m635_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m635_again -f docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m635_redo -f supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql >/dev/null
test "$(psql -Atd m635_before -c "SELECT to_regprocedure('private.wdmp_pending(uuid)') IS NULL AND to_regclass('public.rider_manual_payments_reference_ci') IS NULL AND to_regclass('public.rider_manual_payments_reference') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE prosrc LIKE '%M635%')")" = "t"
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type||' '||is_nullable FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT indexrelid::regclass::text||' '||md5(pg_get_indexdef(indexrelid)) FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1" \
  "SELECT schemaname||'.'||tablename||' '||policyname||' '||cmd||' '||roles::text||' '||md5(coalesce(qual,'')||coalesce(with_check,'')) FROM pg_policies WHERE schemaname='public' ORDER BY 1" \
  "SELECT c.oid::regclass::text||' '||coalesce(c.relacl::text,'')||' '||c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1"; do
  diff <(psql -Atd m635_before -c "$q") <(psql -Atd m635_again -c "$q")
  diff <(psql -Atd waaiio_release_oracle -c "$q") <(psql -Atd m635_redo -c "$q")
done
echo "M635 rollback proof: rollback exact, M635 reapplies to the same catalog"
