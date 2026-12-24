#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/waaiio-delivery-624.pg.test.ts
createdb --template=waaiio_release_oracle waaiio_delivery_624_test
npx vitest run lib/__tests__/waaiio-delivery-624.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=waaiio-delivery-624.json
node -e "const r=require('./waaiio-delivery-624.json');if(r.numTotalTests!==27||r.numPassedTests!==27||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 27 passed, 0 skipped');process.exit(1)}console.log('Waaiio Delivery M624: 27 passed, 0 skipped')"
# Rollback proof. The oracle replays this branch, so it already has M624.
# before = oracle + M624 rollback; again = before + M624 + M624 rollback; redo = before + M624 + M624 (re-run).
# Required: again equals before (the rollback is exact) and redo equals the oracle (M624 re-applies, and a second run changes nothing).
for db in m624_before m624_again m624_redo; do createdb --template=waaiio_release_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql; done
for db in m624_again m624_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/624_waaiio_delivery_rider_payouts.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m624_again -f docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m624_redo -f supabase/migrations/624_waaiio_delivery_rider_payouts.sql >/dev/null
# M631 (manual rider payments) is built on M624: rolled back before it, reapplied after it.
psql -q -v ON_ERROR_STOP=1 -d m624_redo -f supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m624_redo -f supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql >/dev/null
test "$(psql -Atd m624_before -c "SELECT to_regclass('public.rider_payouts') IS NULL AND to_regprocedure('public.svc_wdp_summary()') IS NULL AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='earnings_payout') AND NOT EXISTS (SELECT 1 FROM public.delivery_operational_settings WHERE key='payout_platform_daily_cap_minor')")" = t
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type||' '||is_nullable FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT indexrelid::regclass::text||' '||md5(pg_get_indexdef(indexrelid)) FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1" \
  "SELECT schemaname||'.'||tablename||' '||policyname||' '||cmd||' '||roles::text||' '||md5(coalesce(qual,'')||coalesce(with_check,'')) FROM pg_policies WHERE schemaname='public' ORDER BY 1" \
  "SELECT c.oid::regclass::text||' '||coalesce(c.relacl::text,'')||' '||c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1"; do
  diff <(psql -Atd m624_before -c "$q") <(psql -Atd m624_again -c "$q")
  diff <(psql -Atd waaiio_release_oracle -c "$q") <(psql -Atd m624_redo -c "$q")
done
echo "M624 rollback proof: rollback exact, M624 reapplies to the same catalog"
