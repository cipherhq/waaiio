## 2026-12-27 — Nigeria F16: Starter quiet-shop owner warning emails (inert)

Adds the two owner-facing emails for the Starter quiet-shop pause (F19/M713): a 7-day
warning before the WhatsApp bot pauses, and an on-day "now paused" notice. Copy is
Owner-approved word-for-word (2026-12-27) and names no month figure (the dormancy window
is a per-country setting). No new migration — this reuses the M713 DB support that shipped
with #1622. Inert: nothing sends until the Owner switches dormancy on for a country.

**What changed**
- `lib/notifications/starter-dormancy-notices.ts` (new): `dispatchDormancyNotices(db, asOf?)`
  lists `due_dormancy_owner_notices()`, resolves each shop's owner email (`businesses.owner_id`
  → `profiles.email`), sends the right `businessNotificationEmail` (warning_7day / paused_day)
  with a dashboard CTA, then stamps `record_dormancy_notice(..., p_window => '0')` once-ever per
  (shop, kind, episode). Send-then-stamp with a stable idempotencyKey: a failed send is left
  unstamped and retried next daily run (not lost), and the provider dedups any overlap. Returns
  `{sent, skipped, failed}` and never throws. `asOf` is test-only; the cron omits it so the DB's
  own `now()` is the single source of time.
- `app/api/cron/reply-price-notices/route.ts`: folds `dispatchDormancyNotices(createServiceClient())`
  into this existing daily cron (08:20), isolated in its own try/catch and reported under
  `dormancy` in the JSON. No new `vercel.json` cron path (the cron list is already at the cap).
- `lib/notifications/__tests__/starter-dormancy-notices-db.test.ts` (new, 4 tests): the real
  helper against real PostgreSQL 17 (full migration replay) through a service-role client shim,
  only the email provider mocked. Proves the 7-day and on-day emails each go to the owner once
  with the exact approved wording + dashboard link; a disabled country sends nothing; a shop with
  no owner email is skipped without being stamped.
- `.github/workflows/ci.yml`: a dedicated exact-count gate step for the new -db test
  (4 passed, 0 skipped) on its own template-cloned database.
- `scripts/ci-main-app-tests.sh`: excludes the new -db test from the no-database unit job.

**Affects**
- The reply-price-notices daily cron now also dispatches dormancy owner emails. The two crons
  are independent: a dormancy failure is caught and never affects the reply-price run.
- No schema change (reuses M713). No country has a dormancy window set, so
  `due_dormancy_owner_notices()` returns nothing and this helper sends nothing in production
  until the Owner's gated per-country activation. The copy avoids any month/cost figure.

**What could break**
- If a country's dormancy window were switched on before this ships, no owner emails would be
  sent (only the bot pause + customer pointer from F19 would run); this closes that gap.
- A persistent `record_dormancy_notice` failure after a successful send would re-list the notice
  next run; the stable idempotencyKey makes the provider dedup it, so no double delivery.
