#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════
# Run the database safety suites that previously only ever SKIPPED in CI.
#
# These `-db.test.ts` suites are gated on TEST_DATABASE_URL. They were
# invoked by the main-app `npm run test` run without a database, so every
# `describe` skipped and they tested nothing (they are excluded from
# scripts/ci-main-app-tests.sh now). This runner executes each against its
# own isolated, fully migrated PostgreSQL database and FAILS (never skips).
#
# Each suite gets its own clone of the migrated template database because
# the suites use fixed UUID fixtures and would otherwise collide if they
# shared one database.
#
# Requires (set by the orphan-db-tests job in .github/workflows/ci.yml):
#   - a reachable PostgreSQL with PGHOST/PGPORT/PGUSER/PGPASSWORD exported
#   - a template database `waaiio_orphan_src` with all migrations applied
#   - REQUIRE_PG_TESTS=true so a missing database is a hard failure, not a skip
# ═══════════════════════════════════════════════════════════════════
set -euo pipefail

: "${REQUIRE_PG_TESTS:?REQUIRE_PG_TESTS must be true so suites fail, never skip}"

FILES=(
  lib/__tests__/nb5-secdef-acl-hardening-db.test.ts
  lib/__tests__/payment-idempotency-db.test.ts
  lib/__tests__/pricing-lock-countries-db.test.ts
  lib/__tests__/acc-198-promo-routing-db.test.ts
  lib/engage/__tests__/engage-e1-schema-db.test.ts
)

LOGDIR=/tmp/orphan-db-logs
mkdir -p "$LOGDIR"
overall=0

for f in "${FILES[@]}"; do
  test -f "$f"
  db="orphan_$(echo "$f" | tr -cs 'a-zA-Z0-9' '_')"
  psql -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS $db;" \
                                     -c "CREATE DATABASE $db TEMPLATE waaiio_orphan_src;"
  json="$LOGDIR/$db.json"
  TEST_DATABASE_URL="postgresql://${PGUSER}:${PGPASSWORD}@${PGHOST}:${PGPORT}/$db" \
    npx vitest run "$f" --reporter=verbose --reporter=json --outputFile.json="$json" || true
  if ! node - "$json" "$f" <<'NODE'
const fs = require('node:fs');
const [, , json, file] = process.argv;
let report;
try { report = JSON.parse(fs.readFileSync(json, 'utf8')); }
catch { console.error(`❌ ${file}: no JSON report — the suite crashed before producing results`); process.exit(1); }
const skipped = (report.numPendingTests || 0) + (report.numTodoTests || 0);
if (!report.success || report.numFailedTests > 0 || skipped > 0 || report.numTotalTests === 0) {
  console.error(`❌ ${file}: pass=${report.numPassedTests} fail=${report.numFailedTests} skip=${skipped} total=${report.numTotalTests}`);
  process.exit(1);
}
console.log(`✅ ${file}: ${report.numPassedTests} passed, 0 skipped`);
NODE
  then
    overall=1
  fi
  psql -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS $db;" || true
done

if [ "$overall" -ne 0 ]; then
  echo "❌ One or more orphaned DB suites failed or skipped. Zero silent skips allowed."
  exit 1
fi
echo "✅ All orphaned DB suites executed against real PostgreSQL (zero skipped)."
