#!/usr/bin/env bash
# M684 Waaiio Verify warranty and registration storage (#1383 phase 2 slice 1): the full-replay
# PostgreSQL 17 suite with its zero-skip receipt, then the rollback-exactness proof.
#
# Called by the CI job "Catalog oracle (PostgreSQL 17)", which has already built the
# migration-replayed template database waaiio_release_oracle. The body lives here rather than
# inline in .github/workflows/ci.yml, following scripts/ci-verify-m681-group-storage.sh: PR #1545
# moved 21 step bodies out of that file for the same reason, and keeping new bodies out of it is
# what preserves the headroom that change bought.
#
# No artifact upload step accompanies this one. The receipt is printed below and survives in the
# job log, which is where reviewers read it.
#
# Defaults match that job. Override PGHOST/PGPORT/PGUSER/PGPASSWORD to run it against a local
# disposable PostgreSQL 17 that already holds the same template.
set -euo pipefail

: "${PGHOST:=localhost}" "${PGPORT:=5432}" "${PGUSER:=postgres}" "${PGPASSWORD:=postgres}"
export PGHOST PGPORT PGUSER PGPASSWORD
export GENUINE_WARRANTY_684_TEST_DATABASE_URL="postgresql://$PGUSER:$PGPASSWORD@$PGHOST:$PGPORT/waaiio_genuine_warranty_684_test"
export TESTED_COMMIT_SHA="$(git rev-parse HEAD)"

test -f lib/__tests__/genuine-warranty-684.pg.test.ts
test -f supabase/migrations/684_genuine_warranty_storage.sql
test -f docs/ops/684-genuine-warranty-storage-rollback.sql

createdb --template=waaiio_release_oracle waaiio_genuine_warranty_684_test
npx vitest run lib/__tests__/genuine-warranty-684.pg.test.ts --testTimeout=120000 \
  --reporter=verbose --reporter=json --outputFile.json=genuine-warranty-684.json

node - <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync('genuine-warranty-684.json', 'utf8'));
const tests = report.testResults.flatMap(suite => suite.assertionResults || []);
if (!report.success || tests.length !== 13 || tests.some(test => test.status !== 'passed')
    || report.numPendingTests || report.numTodoTests || report.numFailedTests) {
  throw new Error('Expected all 13 Verify M684 PostgreSQL tests to pass without skips');
}
const receipt = { sha: process.env.TESTED_COMMIT_SHA, file: 'lib/__tests__/genuine-warranty-684.pg.test.ts',
  passed: tests.length, skipped: 0, database: 'full migration-replayed disposable PostgreSQL 17' };
fs.writeFileSync('genuine-warranty-684.receipt.json', JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt));
NODE

# Rollback proof. The oracle replays M684, so the template already has it.
# before = oracle + rollback; again = before + M684 + rollback; redo = before + M684.
# Required: again equals before (the rollback is exact) and redo equals the oracle (M684 reapplies cleanly).
for db in m684_before m684_again m684_redo; do
  createdb --template=waaiio_release_oracle "$db"
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/684-genuine-warranty-storage-rollback.sql
done
for db in m684_again m684_redo; do
  psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/684_genuine_warranty_storage.sql >/dev/null
done
psql -q -v ON_ERROR_STOP=1 -d m684_again -f docs/ops/684-genuine-warranty-storage-rollback.sql

# The index query is additional to the M681 set: M684 creates three indexes, and its rollback
# drops the table that carries them, so their absence and return are part of what must match.
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type||' '||is_nullable||' '||coalesce(column_default,'') FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname||' '||md5(pg_get_triggerdef(oid)) FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1" \
  "SELECT schemaname||'.'||indexname||' '||md5(indexdef) FROM pg_indexes WHERE schemaname IN ('public','private') ORDER BY 1" \
  "SELECT c.oid::regclass::text||' rls='||c.relrowsecurity||' forced='||c.relforcerowsecurity||' '||coalesce(c.relacl::text,'') FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','private') AND c.relkind='r' ORDER BY 1"; do
  diff <(psql -Atd m684_before -c "$q") <(psql -Atd m684_again -c "$q")
  diff <(psql -Atd waaiio_release_oracle -c "$q") <(psql -Atd m684_redo -c "$q")
done
echo "M684 rollback proof: rollback exact, M684 reapplies to the same catalog"
