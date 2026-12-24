#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/waaiio-delivery-617.pg.test.ts
createdb --template=waaiio_release_oracle waaiio_delivery_617_test
npx vitest run lib/__tests__/waaiio-delivery-617.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=waaiio-delivery-617.json
node -e "const r=require('./waaiio-delivery-617.json');if(r.numTotalTests!==59||r.numPassedTests!==59||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 59 passed, 0 skipped');process.exit(1)}console.log('Waaiio Delivery M617: 59 passed, 0 skipped')"
# Rollback proof. The oracle replays this branch, so it already has M617.
# before = oracle + M624, M617 rollbacks; again = before + M617 + M617 rollback; redo = before + M617 + M617 (re-run) + M624.
# Required: again equals before (the rollback is exact) and redo equals the oracle (M617 re-applies, and a second run changes nothing).
for db in m617_before m617_again m617_redo; do createdb --template=waaiio_pre_titan_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/622-late-payment-tell-and-close-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/617-waaiio-delivery-desk-rollback.sql; done
for db in m617_again m617_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/617_waaiio_delivery_desk.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m617_again -f docs/ops/617-waaiio-delivery-desk-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m617_redo -f supabase/migrations/617_waaiio_delivery_desk.sql >/dev/null
# M622 (late payment L4) restates the step-up list M617 sets: rolled back first, reapplied last.
psql -q -v ON_ERROR_STOP=1 -d m617_redo -f supabase/migrations/622_late_payment_tell_and_close.sql >/dev/null
# M624 (rider payouts) is built on M617: rolled back first in every database, reapplied last in redo.
psql -q -v ON_ERROR_STOP=1 -d m617_redo -f supabase/migrations/624_waaiio_delivery_rider_payouts.sql >/dev/null
# M631 (manual rider payments) is built on M624: rolled back before it, reapplied after it.
psql -q -v ON_ERROR_STOP=1 -d m617_redo -f supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m617_redo -f supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql >/dev/null
test "$(psql -Atd m617_before -c "SELECT to_regclass('public.waaiio_delivery_jobs') IS NULL AND to_regprocedure('public.svc_wdj_desk(uuid,text,uuid,uuid,text,jsonb)') IS NULL AND to_regprocedure('private.dispatch_reconcile_s1(uuid)') IS NULL AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname='delivery_jobs_source_check')) NOT LIKE '%pool_order%'")" = t
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type||' '||is_nullable FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT indexrelid::regclass::text||' '||md5(pg_get_indexdef(indexrelid)) FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1" \
  "SELECT schemaname||'.'||tablename||' '||policyname||' '||cmd||' '||roles::text||' '||md5(coalesce(qual,'')||coalesce(with_check,'')) FROM pg_policies WHERE schemaname='public' ORDER BY 1" \
  "SELECT c.oid::regclass::text||' '||coalesce(c.relacl::text,'')||' '||c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1"; do
  diff <(psql -Atd m617_before -c "$q") <(psql -Atd m617_again -c "$q")
  diff <(psql -Atd waaiio_pre_titan_oracle -c "$q") <(psql -Atd m617_redo -c "$q")
done
echo "M617 rollback proof: rollback exact, M617 reapplies to the same catalog"
