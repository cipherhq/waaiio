#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/waaiio-delivery-609.pg.test.ts
createdb --template=waaiio_release_oracle waaiio_delivery_609_test
npx vitest run lib/__tests__/waaiio-delivery-609.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=waaiio-delivery-609.json
node -e "const r=require('./waaiio-delivery-609.json');if(r.numTotalTests!==36||r.numPassedTests!==36||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 36 passed, 0 skipped');process.exit(1)}console.log('Waaiio Delivery M609: 36 passed, 0 skipped')"
# Rollback proof. The oracle replays this branch, so it already has M609.
# before = oracle + M609 rollback; again = before + M609 + M609 rollback; redo = before + M609 + M609 (re-run).
# Required: again equals before (the rollback is exact) and redo equals the oracle (M609 re-applies, and a second run changes nothing).
for db in m609_before m609_again m609_redo; do createdb --template=waaiio_pre_titan_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/622-late-payment-tell-and-close-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/617-waaiio-delivery-desk-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/609-waaiio-delivery-money-rollback.sql; done
for db in m609_again m609_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/609_waaiio_delivery_money.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m609_again -f docs/ops/609-waaiio-delivery-money-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m609_redo -f supabase/migrations/609_waaiio_delivery_money.sql >/dev/null
# M617 (the desk) is built on M604/M605/M609 and wraps M599/M613 functions: rolled back first, reapplied last.
psql -q -v ON_ERROR_STOP=1 -d m609_redo -f supabase/migrations/617_waaiio_delivery_desk.sql >/dev/null
# M622 (late payment L4) restates the step-up list M609 pins: rolled back first, reapplied last.
psql -q -v ON_ERROR_STOP=1 -d m609_redo -f supabase/migrations/622_late_payment_tell_and_close.sql >/dev/null
# M624 (rider payouts) is built on M609/M617: rolled back first, reapplied last.
psql -q -v ON_ERROR_STOP=1 -d m609_redo -f supabase/migrations/624_waaiio_delivery_rider_payouts.sql >/dev/null
# M631 (manual rider payments) is built on M624: rolled back before it, reapplied after it.
psql -q -v ON_ERROR_STOP=1 -d m609_redo -f supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m609_redo -f supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql >/dev/null
# M689 rewrites validate_fee_basis (and the five config writers) in place after M609. This redo reapplies
# M609 but not M689, so reapply M689 last to restore validate_fee_basis to the oracle form (the writers and
# bind are never rolled back here, so M689's marker-guarded rewrite skips them).
psql -q -v ON_ERROR_STOP=1 -d m609_redo -f supabase/migrations/689_country_fee_per_country.sql >/dev/null
# M709 adds one more optional fee_basis key in place, after M689. The same reasoning: this redo
# restores validate_fee_basis through M609 and M689, so M709 is reapplied last to bring it back to
# the oracle's form. Its column and trigger are untouched by the rollbacks above, and the rewrite is
# marker-guarded, so this is a no-op for everything except the fee-basis key.
psql -q -v ON_ERROR_STOP=1 -d m609_redo -f supabase/migrations/709_customer_fee_payment_column.sql >/dev/null
test "$(psql -Atd m609_before -c "SELECT to_regclass('public.waaiio_delivery_ledger') IS NULL AND to_regprocedure('public.svc_wdm_record_collected(uuid)') IS NULL AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='payments' AND column_name='waaiio_delivery_amount') AND pg_get_functiondef('public.validate_fee_basis()'::regprocedure) NOT LIKE '%waaiio_delivery_amount%'")" = t
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1" \
  "SELECT schemaname||'.'||tablename||' '||policyname||' '||cmd||' '||roles::text||' '||md5(coalesce(qual,'')||coalesce(with_check,'')) FROM pg_policies WHERE schemaname='public' ORDER BY 1" \
  "SELECT c.oid::regclass::text||' '||coalesce(c.relacl::text,'')||' '||c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1"; do
  diff <(psql -Atd m609_before -c "$q") <(psql -Atd m609_again -c "$q")
  diff <(psql -Atd waaiio_pre_titan_oracle -c "$q") <(psql -Atd m609_redo -c "$q")
done
echo "M609 rollback proof: rollback exact, M609 reapplies to the same catalog"
