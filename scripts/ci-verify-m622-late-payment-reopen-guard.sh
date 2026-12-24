#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/late-payment-reopen-db.test.ts
test -f lib/__tests__/late-payment-hand-close-db.test.ts
createdb --template=waaiio_release_oracle waaiio_late_payment_reopen_test
createdb --template=waaiio_pre_titan_oracle waaiio_late_payment_hand_close_test
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/waaiio_late_payment_reopen_test npx vitest run lib/__tests__/late-payment-reopen-db.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=late-payment-reopen-622.json
node -e "const r=require('./late-payment-reopen-622.json');if(r.numTotalTests!==12||r.numPassedTests!==12||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 12 passed, 0 skipped');process.exit(1)}console.log('Late payment reopen guard M622: 12 passed, 0 skipped')"
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/waaiio_late_payment_hand_close_test npx vitest run lib/__tests__/late-payment-hand-close-db.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=late-payment-hand-close-622.json
node -e "const r=require('./late-payment-hand-close-622.json');if(r.numTotalTests!==28||r.numPassedTests!==28||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 28 passed, 0 skipped');process.exit(1)}console.log('Late payment hand-close M622: 28 passed, 0 skipped')"
# Rollback proof (as M607). The oracle replays this branch, so it already has M622.
# before = oracle + rollback; again = before + M622 + rollback; redo = before + M622.
# Required: again equals before (the rollback is exact) and redo equals the oracle (M622 applies cleanly after it).
for db in m622_before m622_again m622_redo; do createdb --template=waaiio_pre_titan_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/622-late-payment-tell-and-close-rollback.sql; done
for db in m622_again m622_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/622_late_payment_tell_and_close.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m622_again -f docs/ops/622-late-payment-tell-and-close-rollback.sql
test "$(psql -Atd m622_before -c "SELECT to_regprocedure('private.late_payment_hand_close(uuid,text,text,date,text,uuid,text,uuid)') IS NULL AND to_regprocedure('public.svc_late_payment_hand_close(uuid,text,text,date,text,uuid,text,uuid)') IS NULL AND to_regprocedure('private.late_payment_claim_notice(uuid,text)') IS NOT NULL")" = t
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner||' '||p.provolatile::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1"; do
  diff <(psql -Atd m622_before -c "$q") <(psql -Atd m622_again -c "$q")
  diff <(psql -Atd waaiio_pre_titan_oracle -c "$q") <(psql -Atd m622_redo -c "$q")
done
echo "M622 rollback proof: rollback exact, M622 reapplies to the same catalog"
