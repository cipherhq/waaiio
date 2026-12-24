#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/genuine-batch-authority-641.pg.test.ts
export TESTED_COMMIT_SHA=$(git rev-parse HEAD)
createdb --template=waaiio_release_oracle waaiio_genuine_batch_authority_641_test
# Remove the pristine M649 rollout layer before historical Verify tests.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/656-genuine-ceiling-alerts-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/655-genuine-dashboard-authority-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/654-genuine-report-authority-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/653-genuine-check-billing-purpose-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/652-genuine-verify-keyword-exclusion-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/649-genuine-rollout-maintenance-rollback.sql
# Remove the empty M648 discard layer before historical dependency rollback.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/648-genuine-invalid-record-checkpoint-rollback.sql
# Remove the empty M646 checkpoint layer before historical dependency rollback.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/646-genuine-worker-checkpoints-rollback.sql
# Remove the empty M645 app facade before historical dependency rollback.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/645-genuine-service-authority-rollback.sql
# Historical M641 authority/grant/rollback proof uses its exact boundary.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_batch_authority_641_test -f docs/ops/642-genuine-check-v2-authority-rollback.sql
npx vitest run lib/__tests__/genuine-batch-authority-641.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=genuine-batch-authority-641.json
node - <<'NODE'
const fs = require('node:fs');
const report = JSON.parse(fs.readFileSync('genuine-batch-authority-641.json', 'utf8'));
const tests = report.testResults.flatMap(suite => suite.assertionResults || []);
if (!report.success || tests.length !== 27 || tests.some(test => test.status !== 'passed') || report.numPendingTests || report.numTodoTests || report.numFailedTests) throw new Error('Expected all 27 Verify M641 PostgreSQL tests to pass without skips');
const receipt = { sha: process.env.TESTED_COMMIT_SHA, file: 'lib/__tests__/genuine-batch-authority-641.pg.test.ts', passed: tests.length, skipped: 0, database: 'full migration-replayed disposable PostgreSQL17' };
fs.writeFileSync('genuine-batch-authority-641.receipt.json', JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt));
NODE
