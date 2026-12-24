#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/titan-dva-foundation-658.pg.test.ts
export TESTED_COMMIT_SHA=$(git rev-parse HEAD)
createdb --template=waaiio_release_oracle waaiio_titan_dva_658_test
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/673-refund-recovery-lease-fence-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/672-titan-dva-confirmation-provenance-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/671-titan-dva-fee-held-recovery-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/670-titan-dva-account-ready-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/665-titan-dva-staging-administration-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/664-titan-dva-notice-authority-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/663-titan-dva-refund-ledger-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/662-titan-dva-payable-exclusion-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/661-titan-dva-finalization-claim-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/660-titan-dva-apply-authority-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_titan_dva_658_test -f docs/ops/659-titan-dva-verified-receipts-rollback.sql
npx vitest run lib/__tests__/titan-dva-foundation-658.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=titan-dva-foundation-658.json
node - <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync('titan-dva-foundation-658.json', 'utf8'));
const tests = report.testResults.flatMap(suite => suite.assertionResults || []);
if (!report.success || tests.length !== 9 || tests.some(test => test.status !== 'passed') || report.numPendingTests || report.numTodoTests || report.numFailedTests) throw new Error('Expected all 9 Titan M658 PostgreSQL tests to pass without skips');
const receipt = { sha: process.env.TESTED_COMMIT_SHA, file: 'lib/__tests__/titan-dva-foundation-658.pg.test.ts', passed: tests.length, skipped: 0, database: 'full migration-replayed disposable PostgreSQL17' };
fs.writeFileSync('titan-dva-foundation-658.receipt.json', JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt));
NODE
