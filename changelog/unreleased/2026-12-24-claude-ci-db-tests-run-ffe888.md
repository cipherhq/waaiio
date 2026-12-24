## 2026-12-24 — Run the database safety suites that only ever SKIPPED in CI (5 of 11)

**What changed.** Five `-db.test.ts` suites that were gated on `TEST_DATABASE_URL`
and never ran against a real database in CI now execute against a fully migrated,
per-suite isolated disposable PostgreSQL, and FAIL rather than silently skip when the
database is missing:

- `lib/__tests__/nb5-secdef-acl-hardening-db.test.ts` (SECURITY DEFINER ACL hardening)
- `lib/__tests__/payment-idempotency-db.test.ts` (payment idempotency contract)
- `lib/__tests__/pricing-lock-countries-db.test.ts`
- `lib/__tests__/acc-198-promo-routing-db.test.ts`
- `lib/engage/__tests__/engage-e1-schema-db.test.ts`

Files and how:
- New CI job `orphan-db-tests` in `.github/workflows/ci.yml`: a disposable PostgreSQL
  service, bootstraps one fully migrated template database with the canonical
  `scripts/ci-bootstrap-test-db.sh`, then runs `scripts/ci-orphan-db-tests.sh` with
  `REQUIRE_PG_TESTS=true`.
- New `scripts/ci-orphan-db-tests.sh`: clones the migrated template once per suite (the
  suites use fixed-UUID fixtures and collide in a shared database), runs each with
  `TEST_DATABASE_URL` set, and asserts zero failed AND zero skipped tests per suite.
- Each of the five suites gains the repo's standard fail-not-skip guard
  (`if (!dbUrl && process.env.REQUIRE_PG_TESTS === 'true') throw …`), matching the
  pattern already used across `*.pg.test.ts`. Local dev still skips when the variable
  is unset.
- `scripts/ci-main-app-tests.sh`: the five suites are added to the `--exclude` list so
  the main-app `npm run test` run no longer invokes them without a database (which made
  them skip silently and test nothing).

**Why.** An audit found that all 200 `*.pg.test.ts` run in CI, but 11 `-db.test.ts`
suites appeared in no PostgreSQL-backed job and were ghost-invoked by the main-app run
without `TEST_DATABASE_URL`, so every `describe` skipped. The standing rule is that
security tests must FAIL, not skip, when their database is missing. These five run
clean against the migrated schema and are wired in now; the other six are addressed
separately (see below).

**What could break.** `ci.yml` grows by one job (~47 lines, ~1.6 KB; file is ~434 KB,
under the 500 KB guard). The job adds one `npm ci` + migration replay (~1–2 min). The
per-suite database isolation means the job creates/drops five short-lived clones.

**Not included (reported for separate follow-up, not wired — would turn CI red if
added, and must not be papered over):** `release-gate-invariants-db.test.ts`
(DB-002 flags new SECURITY DEFINER `digest()` functions missing from the test's
protected-objects registry — needs security review of the new functions, then a
registry update), `acc-244-booking-confirmation-intent-db.test.ts` and
`acc-247-editable-tracking-db.test.ts` (fixtures reference columns the current schema /
CI `auth.users` stub lack — stale fixtures), and `lib/bot/flows/__tests__/analytics-db.test.ts`
(fixture `businesses` INSERT omits NOT NULL `address`). Two of the audit's eleven —
`m466-payout-currency-db.test.ts` (a pure TypeScript unit test despite the `-db`
suffix; already runs in the main-app suite) and `shared-conversation-binding-db.test.ts`
(self-provisions its own PostgreSQL via `initdb`, never reads `TEST_DATABASE_URL`) — are
not `TEST_DATABASE_URL` skips and are out of scope.
