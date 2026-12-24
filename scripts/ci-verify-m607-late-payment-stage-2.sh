#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/late-payments-607-db.test.ts
createdb --template=waaiio_pre_titan_oracle waaiio_late_payments_607_test
npx vitest run lib/__tests__/late-payments-607-db.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=late-payments-607.json
node -e "const r=require('./late-payments-607.json');if(r.numTotalTests!==20||r.numPassedTests!==20||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 20 passed, 0 skipped');process.exit(1)}console.log('Late payment M607 catalog: 20 passed, 0 skipped')"
# Rollback proof (as M602/M608). The oracle replays this branch, so it already has M607.
# before = oracle + rollback; again = before + M607 + rollback; redo = before + M607.
# Required: again equals before (the rollback is exact) and redo equals the oracle (M607 applies cleanly after it).
for db in m607_before m607_again m607_redo; do createdb --template=waaiio_pre_titan_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/607-late-payment-stage2-rollback.sql; done
for db in m607_again m607_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/607_late_payment_stage2.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m607_again -f docs/ops/607-late-payment-stage2-rollback.sql
test "$(psql -Atd m607_before -c "SELECT to_regprocedure('private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)') IS NULL AND to_regprocedure('public.svc_record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)') IS NULL AND to_regprocedure('private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)') IS NOT NULL")" = t
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner||' '||p.provolatile::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1"; do
  diff <(psql -Atd m607_before -c "$q") <(psql -Atd m607_again -c "$q")
  diff <(psql -Atd waaiio_pre_titan_oracle -c "$q") <(psql -Atd m607_redo -c "$q")
done
echo "M607 rollback proof: rollback exact, M607 reapplies to the same catalog"
