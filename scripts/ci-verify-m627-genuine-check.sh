#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/genuine-check-tables-627.pg.test.ts
createdb --template=waaiio_release_oracle waaiio_genuine_check_627_test
# M684 added public.genuine_warranty_registrations, whose composite foreign keys reference
# genuine_product_lines and genuine_item_codes. The M627 suite drops all nine phase 1 tables,
# and DROP TABLE without CASCADE is refused while a dependent foreign key exists, so M684 is
# rolled back first -- it is newer than every migration unwound below, so it unwinds first.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/684-genuine-warranty-storage-rollback.sql
# Remove the pristine M649 rollout layer before historical Verify tests.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/656-genuine-ceiling-alerts-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/655-genuine-dashboard-authority-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/654-genuine-report-authority-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/653-genuine-check-billing-purpose-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/652-genuine-verify-keyword-exclusion-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/649-genuine-rollout-maintenance-rollback.sql
# Remove the empty M648 discard layer before historical dependency rollback.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/648-genuine-invalid-record-checkpoint-rollback.sql
# Remove the empty M646 checkpoint layer before historical dependency rollback.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/646-genuine-worker-checkpoints-rollback.sql
# Remove the empty M645 app facade before historical dependency rollback.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/645-genuine-service-authority-rollback.sql
# Historical rollback proof: remove the empty dependent M642 and M641 layers first.
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/642-genuine-check-v2-authority-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d waaiio_genuine_check_627_test -f docs/ops/641-genuine-code-batch-authority-rollback.sql
npx vitest run lib/__tests__/genuine-check-tables-627.pg.test.ts --testTimeout=120000 --reporter=verbose --reporter=json --outputFile.json=genuine-check-tables-627.json
node -e "const r=require('./genuine-check-tables-627.json');if(r.numTotalTests!==18||r.numPassedTests!==18||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 18 passed, 0 skipped');process.exit(1)}console.log('Genuine check M627: 18 passed, 0 skipped')"
