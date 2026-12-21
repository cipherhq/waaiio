#!/usr/bin/env bash
# Run one migration suite against the full catalog oracle template, and emit an
# exact checked-test receipt. Database URL is supplied by the CI step.
set -euo pipefail

database=$1
file=$2
prefix=$3
expected=$4

test -f "$file"
export TESTED_COMMIT_SHA=$(git rev-parse HEAD)
createdb --template=waaiio_release_oracle "$database"
if [[ -n "${ORACLE_PREDECESSOR_ROLLBACK:-}" ]]; then
  while IFS= read -r rollback; do
    psql -q -v ON_ERROR_STOP=1 -d "$database" -f "$rollback"
  done <<< "$ORACLE_PREDECESSOR_ROLLBACK"
fi
npx vitest run "$file" --testTimeout=60000 --reporter=verbose --reporter=json --outputFile.json="$prefix.json"
node - "$file" "$prefix" "$expected" <<'NODE'
const fs = require('node:fs');
const [file, prefix, expected] = process.argv.slice(2);
const report = JSON.parse(fs.readFileSync(`${prefix}.json`, 'utf8'));
const tests = report.testResults.flatMap(suite => suite.assertionResults || []);
if (!report.success || tests.length !== Number(expected) || tests.some(test => test.status !== 'passed') || report.numPendingTests || report.numTodoTests || report.numFailedTests) {
  throw new Error(`Expected all ${expected} PostgreSQL tests in ${file} to pass without skips`);
}
const receipt = { sha: process.env.TESTED_COMMIT_SHA, file, passed: tests.length, skipped: 0, database: 'full migration-replayed disposable PostgreSQL17' };
fs.writeFileSync(`${prefix}.receipt.json`, JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt));
NODE
