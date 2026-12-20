#!/usr/bin/env bash
# Run the same financial lifecycle suite on the isolated production-shaped PG17 database.
set -euo pipefail
export TITAN_DVA_662_PRODUCTION_VARIANT=1
export TITAN_DVA_662_TEST_DATABASE_URL="${TITAN_DVA_662_TEST_DATABASE_URL%/*}/waaiio_titan_dva_662_prod_test"
createdb --template=waaiio_release_oracle_m662_production waaiio_titan_dva_662_prod_test
for rollback in 665-titan-dva-staging-administration 664-titan-dva-notice-authority 663-titan-dva-refund-ledger; do
  psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_662_prod_test -f "docs/ops/${rollback}-rollback.sql"
done
npx vitest run lib/__tests__/titan-dva-payable-662.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=titan-dva-payable-662-production-variant.json
node - <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync('titan-dva-payable-662-production-variant.json', 'utf8'));
const tests = report.testResults.flatMap(suite => suite.assertionResults || []);
if (!report.success || tests.length !== 8 || tests.some(test => test.status !== 'passed') || report.numPendingTests || report.numTodoTests || report.numFailedTests) throw new Error('Expected all 8 M662 production variant PostgreSQL tests to pass without skips');
const receipt = { sha: process.env.TESTED_COMMIT_SHA, file: 'lib/__tests__/titan-dva-payable-662.pg.test.ts', passed: tests.length, skipped: 0, database: 'production-shaped migration-replayed disposable PostgreSQL17' };
fs.writeFileSync('titan-dva-payable-662-production-variant.receipt.json', JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt));
NODE
