## 2026-12-24 — Per-country reply fair-use limits (migration 686)

**What changed:** Added an optional `by_country` block to the `reply_fair_use` commercial
config. When a business's country has an entry, its limit keys (monthly free replies by tier,
trial free replies, grace per month) shallow-merge over the existing global settings; a country
with no entry keeps the global settings exactly as before. The payment-step daily cap stays
global-only — enforcement reads it only from the global settings, so `by_country` rejects it.

**Files:**
- `supabase/migrations/686_reply_fair_use_per_country_limits.sql` — adds two private helpers
  (`reply_fair_use_for_country` to resolve settings for a business's country, and
  `reply_fair_use_limits_problem` to validate a limit block allowing `null` as "no limit"),
  extends the config validator `reply_fair_use_problem` to accept and validate `by_country`,
  and resolves the per-country allowance in `reply_fair_use_authorize` (enforcement) and
  `business_reply_status` (dashboard read).
- `supabase/catalog-deltas/686_reply_fair_use_per_country_limits.json` — oracle-generated
  catalog delta (PG17).
- `lib/__tests__/nigeria-reply-limits-db.test.ts` — real-PostgreSQL tests: the merge helper,
  per-country allowance through both the dashboard read and the enforcement path, and the
  validator (accepts `by_country`, rejects malformed entries including a per-country payment-step
  cap, preserves every existing message).
- `.github/workflows/ci.yml` — runs this DB test on disposable PG17 (full migration replay),
  asserting 17 passed / 0 skipped; `scripts/ci-main-app-tests.sh` excludes it from the no-database
  Main App job (like the sibling `-db.test.ts` suites).
- `scripts/ci-verify-m598-fair-use-reply-limits.sh`, `ci-verify-m602-fair-use-warnings.sh`,
  `ci-verify-m608-fair-use-trial-warnings.sh`, `ci-verify-m653-service-billing-purpose.sh` — each
  rollback/redo proof whose redo chain reapplies a fair-use migration now applies migration 686
  last, so the reconstructed catalog matches the oracle after 686 restates the three fair-use
  functions (business_reply_status, reply_fair_use_authorize, reply_fair_use_problem). The other
  full-function-diff verify scripts (m606/m607/m622/m681/m682/m684) neither roll back nor reapply
  those migrations, so they keep the oracle's post-686 definitions and need no change.

**What it affects:** Reply fair-use metering and the config admin schema. Existing global
behaviour is unchanged for every country without a `by_country` entry.

**What could break:** Nothing by itself — this migration adds a merge/validation layer and
changes no stored config. No country-specific limit takes effect until an authorized config
save adds a `by_country` entry (a later, separately-gated step). The validator is stricter
only for the new `by_country` key; all existing config shapes still validate as before.
