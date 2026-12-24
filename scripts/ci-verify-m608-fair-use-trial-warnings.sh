#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/fair-use-trial-scope-608-db.test.ts
createdb --template=waaiio_release_oracle waaiio_m608_test
psql -q -v ON_ERROR_STOP=1 -d waaiio_m608_test -f docs/ops/683-release-gate-rb.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_m608_test -f docs/ops/653-genuine-check-billing-purpose-rollback.sql
npx vitest run lib/__tests__/fair-use-trial-scope-608-db.test.ts --reporter=verbose --reporter=json --outputFile.json=fair-use-trial-scope.json
node -e "const r=require('./fair-use-trial-scope.json');if(r.numTotalTests!==7||r.numPassedTests!==7||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 7 passed, 0 skipped');process.exit(1)}console.log('M608 fair-use trial scope proof: 7 passed, 0 skipped')"
# Rollback proof: again == before (rollback exact); redo == oracle (M608 reapplies cleanly, M683 on top).
for db in m608_before m608_again m608_redo; do createdb --template=waaiio_release_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/683-release-gate-rb.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/653-genuine-check-billing-purpose-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/608-fair-use-trial-scope-rollback.sql; done
for db in m608_again m608_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/608_fair_use_trial_scope.sql >/dev/null; done
psql -q -v ON_ERROR_STOP=1 -d m608_again -f docs/ops/608-fair-use-trial-scope-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m608_redo -f supabase/migrations/653_genuine_check_billing_purpose.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m608_redo -f supabase/migrations/683_reply_fair_use_release_ready.sql >/dev/null
# M686 restates the three fair-use functions (business_reply_status, reply_fair_use_authorize,
# reply_fair_use_problem) after M683; apply it last so redo matches the oracle.
psql -q -v ON_ERROR_STOP=1 -d m608_redo -f supabase/migrations/686_reply_fair_use_per_country_limits.sql >/dev/null
test "$(psql -Atd m608_before -c "SELECT to_regclass('private.feature_trial_starts') IS NULL AND to_regprocedure('private.reply_warning_floor(uuid,boolean,timestamptz,timestamptz)') IS NULL AND to_regprocedure('private.business_reply_status(uuid,timestamptz)') IS NOT NULL")" = t
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner||' '||p.provolatile::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT c.oid::regclass::text||' '||c.relrowsecurity||' '||coalesce(c.relacl::text,'') FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','private') AND c.relkind='r' ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname||' '||tgfoid::regproc::text FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1"; do
  diff <(psql -Atd m608_before -c "$q") <(psql -Atd m608_again -c "$q")
  diff <(psql -Atd waaiio_release_oracle -c "$q") <(psql -Atd m608_redo -c "$q")
done
echo "M608 rollback proof: rollback exact, M608 reapplies to the same catalog"
