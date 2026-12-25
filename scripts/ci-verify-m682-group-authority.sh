#!/usr/bin/env bash
# M682 Waaiio Verify enterprise group authority (#1385 slice A2): the full-replay PostgreSQL 17
# suite with its zero-skip receipt, then the rollback-exactness proof.
#
# Called by the CI job "Catalog oracle (PostgreSQL 17)", which has already built the
# migration-replayed template database waaiio_release_oracle. The body lives here rather than
# inline in .github/workflows/ci.yml because that file is within ~1.5 KB of GitHub's hard 500 KB
# workflow-file limit, and one more inline step makes the whole workflow unrunnable.
#
# Defaults match that job. Override PGHOST/PGPORT/PGUSER/PGPASSWORD to run it against a local
# disposable PostgreSQL 17 that already holds the same template.
set -euo pipefail

: "${PGHOST:=localhost}" "${PGPORT:=5432}" "${PGUSER:=postgres}" "${PGPASSWORD:=postgres}"
export PGHOST PGPORT PGUSER PGPASSWORD
export GENUINE_GROUP_682_TEST_DATABASE_URL="postgresql://$PGUSER:$PGPASSWORD@$PGHOST:$PGPORT/waaiio_genuine_group_682_test"
export TESTED_COMMIT_SHA="$(git rev-parse HEAD)"

test -f lib/__tests__/genuine-group-authority-682.pg.test.ts
test -f supabase/migrations/682_genuine_group_authority.sql
test -f docs/ops/682-genuine-group-authority-rollback.sql

createdb --template=waaiio_release_oracle waaiio_genuine_group_682_test
npx vitest run lib/__tests__/genuine-group-authority-682.pg.test.ts --testTimeout=180000 \
  --reporter=verbose --reporter=json --outputFile.json=genuine-group-authority-682.json

node - <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync('genuine-group-authority-682.json', 'utf8'));
const tests = report.testResults.flatMap(suite => suite.assertionResults || []);
if (!report.success || tests.length !== 30 || tests.some(test => test.status !== 'passed')
    || report.numPendingTests || report.numTodoTests || report.numFailedTests) {
  throw new Error('Expected all 30 Verify M682 PostgreSQL tests to pass without skips');
}
const receipt = { sha: process.env.TESTED_COMMIT_SHA, file: 'lib/__tests__/genuine-group-authority-682.pg.test.ts',
  passed: tests.length, skipped: 0, database: 'full migration-replayed disposable PostgreSQL 17' };
fs.writeFileSync('genuine-group-authority-682.receipt.json', JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt));
NODE

# Rollback proof. The oracle replays M682, so the template already has it.
# before = oracle + rollback; again = before + M682 + rollback; redo = before + M682.
# Required: again equals before (the rollback is exact, step-up CHECK included) and redo equals
# the oracle (M682 reapplies cleanly on top of its own rollback).
#
# M688 (Waaiio Delivery PR-5b) sits above M682 and rewrites the same single
# admin_step_up_authorizations_action_type_check constraint, adding two delivery actions. M682's
# reapply restates that constraint to its own (pre-M688) list, so redo can never match an oracle
# that still carries M688's actions. Exclude M688 from this proof — exactly as the titan verifies
# use waaiio_pre_titan_oracle — by rolling it back on every proof database and on a comparison
# baseline, so M682 is measured against the catalog as it stood before M688.
createdb --template=waaiio_release_oracle m682_oracle_base
psql -q -v ON_ERROR_STOP=1 -d m682_oracle_base -f docs/ops/688-waaiio-delivery-alerts-stops-rollback.sql
for db in m682_before m682_again m682_redo; do
  createdb --template=waaiio_release_oracle "$db"
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/688-waaiio-delivery-alerts-stops-rollback.sql
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/682-genuine-group-authority-rollback.sql
done
for db in m682_again m682_redo; do
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/682_genuine_group_authority.sql >/dev/null
done
psql -q -v ON_ERROR_STOP=1 -d m682_again -f docs/ops/682-genuine-group-authority-rollback.sql

for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type||' '||is_nullable||' '||coalesce(column_default,'') FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname||' '||md5(pg_get_triggerdef(oid)) FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1"; do
  diff <(psql -Atd m682_before -c "$q") <(psql -Atd m682_again -c "$q")
  diff <(psql -Atd m682_oracle_base -c "$q") <(psql -Atd m682_redo -c "$q")
done
echo "M682 rollback proof: rollback exact, M682 reapplies to the same catalog"
