#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/genuine-check-billing-653.pg.test.ts
export TESTED_COMMIT_SHA=$(git rev-parse HEAD)
createdb --template=waaiio_release_oracle waaiio_genuine_billing_653_test
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_billing_653_test -f docs/ops/656-genuine-ceiling-alerts-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_billing_653_test -f docs/ops/655-genuine-dashboard-authority-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_billing_653_test -f docs/ops/654-genuine-report-authority-rollback.sql
npx vitest run lib/__tests__/genuine-check-billing-653.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=genuine-check-billing-653.json
node - <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync('genuine-check-billing-653.json', 'utf8'));
const tests = report.testResults.flatMap(suite => suite.assertionResults || []);
if (!report.success || tests.length !== 20 || tests.some(test => test.status !== 'passed') || report.numPendingTests || report.numTodoTests || report.numFailedTests) throw new Error('Expected 20 M653 tests passed, zero skipped');
const receipt = { sha: process.env.TESTED_COMMIT_SHA, file: 'lib/__tests__/genuine-check-billing-653.pg.test.ts', passed: tests.length, skipped: 0, database: 'full migration-replayed disposable PostgreSQL 17' };
fs.writeFileSync('genuine-check-billing-653-receipt.json', JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt));
NODE
for db in m653_before m653_again m653_redo; do createdb --template=waaiio_release_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/653-genuine-check-billing-purpose-rollback.sql; done
for db in m653_again m653_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/653_genuine_check_billing_purpose.sql >/dev/null; done
# M686 restates reply_fair_use_authorize (and the two other fair-use functions) after M653; apply it
# to redo only (not again, which proves the M653 rollback is exact) so the catalog matches the oracle.
psql -q -v ON_ERROR_STOP=1 -d m653_redo -f supabase/migrations/686_reply_fair_use_per_country_limits.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m653_again -f docs/ops/653-genuine-check-billing-purpose-rollback.sql
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type||' '||is_nullable||' '||coalesce(column_default,'') FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname||' '||md5(pg_get_triggerdef(oid)) FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1"; do
  diff <(psql -Atd m653_before -c "$q") <(psql -Atd m653_again -c "$q")
  diff <(psql -Atd waaiio_release_oracle -c "$q") <(psql -Atd m653_redo -c "$q")
done
echo "M653 rollback proof: rollback exact, M653 reapplies to the same catalog"
