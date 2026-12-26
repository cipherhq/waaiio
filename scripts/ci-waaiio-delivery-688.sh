#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/waaiio-delivery-688.pg.test.ts
createdb --template=waaiio_release_oracle waaiio_delivery_688_test
npx vitest run lib/__tests__/waaiio-delivery-688.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=waaiio-delivery-688.json
node -e "const r=require('./waaiio-delivery-688.json');if(r.numTotalTests!==16||r.numPassedTests!==16||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 16 passed, 0 skipped');process.exit(1)}console.log('Waaiio Delivery M688: '+r.numPassedTests+' passed, 0 skipped')"
# Rollback proof. The oracle replays this branch, so it already has M688.
# before = oracle + M688 rollback; again = before + M688 + M688 rollback; redo = before + M688 + M688 (re-run).
# Required: again equals before (the rollback is exact) and redo equals the oracle base (M688 re-applies, and a second run changes nothing).
#
# M710 (subscription cancel-refund) sits above M688 and rewrites the same single
# admin_step_up_authorizations_action_type_check constraint, adding one action. M688's reapply
# restates that constraint to its own (pre-M710) list, so redo can never match an oracle that still
# carries M710's action. Exclude M710 from this proof — exactly as M682 excludes M688 — by rolling it
# back on every proof database and on a comparison baseline, so M688 is measured against the catalog
# as it stood before M710.
createdb --template=waaiio_release_oracle m688_oracle_base
psql -q -v ON_ERROR_STOP=1 -d m688_oracle_base -f docs/ops/710-subscription-cancel-refund-rollback.sql
for db in m688_before m688_again m688_redo; do createdb --template=waaiio_release_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/710-subscription-cancel-refund-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/688-waaiio-delivery-alerts-stops-rollback.sql; done
for db in m688_again m688_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/688_waaiio_delivery_alerts_stops.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m688_again -f docs/ops/688-waaiio-delivery-alerts-stops-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m688_redo -f supabase/migrations/688_waaiio_delivery_alerts_stops.sql >/dev/null
test "$(psql -Atd m688_before -c "SELECT to_regprocedure('private.wds_reconcile()') IS NULL AND to_regclass('public.waaiio_delivery_stops') IS NULL AND to_regclass('public.waaiio_delivery_jobs') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE prosrc LIKE '%M688%')")" = "t"
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type||' '||is_nullable FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT indexrelid::regclass::text||' '||md5(pg_get_indexdef(indexrelid)) FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1" \
  "SELECT schemaname||'.'||tablename||' '||policyname||' '||cmd||' '||roles::text||' '||md5(coalesce(qual,'')||coalesce(with_check,'')) FROM pg_policies WHERE schemaname='public' ORDER BY 1" \
  "SELECT c.oid::regclass::text||' '||coalesce(c.relacl::text,'')||' '||c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1"; do
  diff <(psql -Atd m688_before -c "$q") <(psql -Atd m688_again -c "$q")
  diff <(psql -Atd m688_oracle_base -c "$q") <(psql -Atd m688_redo -c "$q")
done
echo "M688 rollback proof: rollback exact, M688 reapplies to the same catalog"
