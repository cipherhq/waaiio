## 2026-12-25 — Pass-on payment fee: the country settings and the signed reading (slice 2 of 16)

**What changed.** Migration 703 adds an optional `customer_fee` key to the versioned commercial
config. Per country it holds whether the country is open, the standard local-card price of its
gateway, the rounding unit for the fee line, the example sale the settings page works from, which
money routes are open, and the written reading of that country's rules. It also holds one global
emergency stop that turns the fee line off in every country at once.

The rule this slice exists to enforce: **a country cannot be stored as open unless its reading's
verdict is exactly `allowed` and every field of that reading is filled in.** The check lives in the
validator that runs inside every config-snapshot writer, so the admin page is not the gate — no
writer and no direct call can open a country without a complete allowed reading, and recording a
`not_allowed` or `unclear` reading closes the country in the same save. The resolver checks the
verdict again on every read, so a row that somehow said open without an allowed verdict would still
be treated as closed.

A **passed review date never closes a country.** It is a reminder for staff. `customer_fee_review_due`
exists for the admin screen to show "Review due", and the open check deliberately does not consult it.

**Files.**
- `supabase/migrations/703_customer_fee_country_settings.sql` (new) — five validators, three
  resolvers and a date helper, all in `private`, SECURITY INVOKER, IMMUTABLE, `search_path = ''`,
  REVOKEd from PUBLIC/anon/authenticated/service_role; the key threaded through the five
  config-snapshot writers by the same in-place, attribute-preserving, idempotent rewrite
  M598/M687/M689/M691/M692 used, with a closing sweep that fails the migration if any snapshot
  writer would drop the key.
- `supabase/catalog-deltas/703_customer_fee_country_settings.json` (new) — oracle-generated.
- `docs/ops/703-customer-fee-country-settings-rollback.sql` (new), wired into the catalog
  rollback/re-apply proof in `scripts/ci-verify-m598-fair-use-reply-limits.sh` (rolled back first,
  re-applied last).
- `lib/payments/customerFeeSettings.ts` (new) — the TypeScript mirror of the same shape and the same
  three rules, for the settings screens and the server reader that follow.
- `lib/__tests__/customer-fee-settings-db.test.ts` (new, 23 tests, 0 skipped) and
  `lib/payments/__tests__/customer-fee-settings.test.ts` (new, 14 tests, 0 skipped).
- `.github/workflows/ci.yml` — a step that runs the database proof on the full migration replay and
  fails unless 23 pass and 0 skip; `scripts/ci-main-app-tests.sh` excludes it from the main suite,
  as it does every `-db.test.ts`.
- `app/api/admin/platform-settings/commercial/route.ts` — `customer_fee:` added to the allowed
  validation-error prefixes, so a refused save shows the reason instead of "Internal server error".

**What it affects.** Nothing changes on merge. The migration writes no `customer_fee` value
anywhere, and an absent key, an absent country and an absent `open` all mean closed, so the fee line
reaches no shop and no customer in any country. Opening a country needs an authorized settings save,
which needs its signed reading first. The existing config keys, their validators and the fee
calculator are untouched; `validate_fee_basis`, `bind_merchant_tax_fee_980` and the fee readers are
not changed, and the tests assert that.

**Two deliberate differences, so a reviewer reads them as decisions.**
1. **Not added to the cached settings reader.** Unlike M689/M691/M692 this key is *not* added to
   `lib/platformSettings.ts`. The emergency stop must take effect on the very next payment start, and
   that reader's cache can be 60 seconds stale, so a payment start must read the versioned settings
   directly. The uncached server reader arrives with the wiring slice.
2. **No reading is stored here.** Recording a country's reading is a settings save against live data,
   not a schema change: it needs authorization for that environment, and a reading's sources and
   reasoning are private and must not enter a public repository. The mechanism ships; the readings
   are entered through the admin settings writer.

**What could break.** The in-place rewrite of the five config writers is the sharp edge: if the
anchor text were wrong, a writer could silently stop carrying a key and a save would drop it. The
migration guards that three ways — an exactly-once anchor-match count per function, an assertion that
namespace, security, config, owner and ACL are unchanged, and a closing sweep over every function
that inserts into `platform_config_versions` — and the database test re-checks all three against the
real chain. Verified locally on PostgreSQL 17 against the full replay: the rollback is exact (the
rolled-back catalog has none of the new functions and no writer mentions the key), re-applying the
migration gives a catalog byte-identical to the oracle, and both the migration and the rollback are
idempotent.

**Not in this slice.** The shop's own switch and its API, the settings screen and the dashboard
notice, the payment column and the basis key, any wiring into a payment start, customer-facing
lines, refunds, chargebacks, invoices and reports. Each is its own pull request.
