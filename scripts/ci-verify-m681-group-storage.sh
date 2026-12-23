#!/usr/bin/env bash
# M681 Waaiio Verify enterprise group storage (#1385 slice A1): the full-replay PostgreSQL 17
# suite with its zero-skip receipt, then the rollback-exactness proof.
#
# Called by the CI job "Catalog oracle (PostgreSQL 17)", which has already built the
# migration-replayed template database waaiio_release_oracle. The body lives here rather than
# inline in .github/workflows/ci.yml because that file is within ~2 KB of GitHub's hard 500 KB
# workflow-file limit, and one more inline step makes the whole workflow unrunnable.
#
# Defaults match that job. Override PGHOST/PGPORT/PGUSER/PGPASSWORD to run it against a local
# disposable PostgreSQL 17 that already holds the same template.
set -euo pipefail

: "${PGHOST:=localhost}" "${PGPORT:=5432}" "${PGUSER:=postgres}" "${PGPASSWORD:=postgres}"
export PGHOST PGPORT PGUSER PGPASSWORD
export GENUINE_GROUP_681_TEST_DATABASE_URL="postgresql://$PGUSER:$PGPASSWORD@$PGHOST:$PGPORT/waaiio_genuine_group_681_test"
export TESTED_COMMIT_SHA="$(git rev-parse HEAD)"

test -f lib/__tests__/genuine-group-tables-681.pg.test.ts
test -f supabase/migrations/681_genuine_group_tables.sql
test -f docs/ops/681-genuine-group-tables-rollback.sql

createdb --template=waaiio_release_oracle waaiio_genuine_group_681_test
npx vitest run lib/__tests__/genuine-group-tables-681.pg.test.ts --testTimeout=120000 \
  --reporter=verbose --reporter=json --outputFile.json=genuine-group-tables-681.json

node - <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync('genuine-group-tables-681.json', 'utf8'));
const tests = report.testResults.flatMap(suite => suite.assertionResults || []);
if (!report.success || tests.length !== 17 || tests.some(test => test.status !== 'passed')
    || report.numPendingTests || report.numTodoTests || report.numFailedTests) {
  throw new Error('Expected all 17 Verify M681 PostgreSQL tests to pass without skips');
}
const receipt = { sha: process.env.TESTED_COMMIT_SHA, file: 'lib/__tests__/genuine-group-tables-681.pg.test.ts',
  passed: tests.length, skipped: 0, database: 'full migration-replayed disposable PostgreSQL 17' };
fs.writeFileSync('genuine-group-tables-681.receipt.json', JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt));
NODE

# Rollback proof. The oracle replays M681, so the template already has it.
# before = oracle + rollback; again = before + M681 + rollback; redo = before + M681.
# Required: again equals before (the rollback is exact) and redo equals the oracle (M681 reapplies cleanly).
for db in m681_before m681_again m681_redo; do
  createdb --template=waaiio_release_oracle "$db"
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/681-genuine-group-tables-rollback.sql
done
for db in m681_again m681_redo; do
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/681_genuine_group_tables.sql >/dev/null
done
psql -q -v ON_ERROR_STOP=1 -d m681_again -f docs/ops/681-genuine-group-tables-rollback.sql

for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type||' '||is_nullable||' '||coalesce(column_default,'') FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname||' '||md5(pg_get_triggerdef(oid)) FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1"; do
  diff <(psql -Atd m681_before -c "$q") <(psql -Atd m681_again -c "$q")
  diff <(psql -Atd waaiio_release_oracle -c "$q") <(psql -Atd m681_redo -c "$q")
done
echo "M681 rollback proof: rollback exact, M681 reapplies to the same catalog"
