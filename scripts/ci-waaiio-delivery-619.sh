#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/waaiio-delivery-619.pg.test.ts
createdb --template=waaiio_release_oracle waaiio_delivery_619_test
npx vitest run lib/__tests__/waaiio-delivery-619.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=waaiio-delivery-619.json
node -e "const r=require('./waaiio-delivery-619.json');if(r.numTotalTests!==10||r.numPassedTests!==10||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 10 passed, 0 skipped');process.exit(1)}console.log('Waaiio Delivery M619: 10 passed, 0 skipped')"
# Rollback proof. The oracle replays this branch, so it already has M619 (the last migration that touches its objects).
# M624 (rider payouts) restates the settings check M619 also restates, so it is rolled back first and reapplied last.
# before = oracle + M624 rollback + M619 rollback; again = before + M619 + M619 rollback; redo = before + M619 + M624.
# Required: again equals before (the rollback is exact) and redo equals the oracle (M619 applies cleanly after it).
for db in m619_before m619_again m619_redo; do createdb --template=waaiio_release_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/619-waaiio-delivery-rider-signup-switch-rollback.sql; done
for db in m619_again m619_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/619_waaiio_delivery_rider_signup_switch.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m619_again -f docs/ops/619-waaiio-delivery-rider-signup-switch-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m619_redo -f supabase/migrations/624_waaiio_delivery_rider_payouts.sql >/dev/null
# M631 (manual rider payments) is built on M624: rolled back before it, reapplied after it.
psql -q -v ON_ERROR_STOP=1 -d m619_redo -f supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m619_redo -f supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql >/dev/null
test "$(psql -Atd m619_before -c "SELECT NOT EXISTS (SELECT 1 FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_rider_signup_enabled') AND pg_get_functiondef('private.wdr_platform_on()'::regprocedure) NOT LIKE '%rider_signup%'")" = t
test "$(psql -Atd m619_redo -c "SELECT value FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_rider_signup_enabled'")" = false
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1" \
  "SELECT key||' '||value::text||' '||rule FROM public.delivery_operational_settings ORDER BY 1"; do
  diff <(psql -Atd m619_before -c "$q") <(psql -Atd m619_again -c "$q")
  diff <(psql -Atd waaiio_release_oracle -c "$q") <(psql -Atd m619_redo -c "$q")
done
echo "M619 rollback proof: rollback exact, M619 reapplies to the same catalog"
