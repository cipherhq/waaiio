## 2026-12-01 — Recurring records are written only by the service role

- **What changed:** migration 566 limits writes on `customer_subscriptions` to the service role, in the same way as M558 did for other tables. Reads are unchanged. `app/api/recurring/manage/route.ts` now resumes only a paused plan and pauses only an active one, checked before any provider call, with the admin page's wording; a resume is saved only if the plan is still paused.
- **Owner decisions (2026-12-01):** the resume check is in this change; a paused plan whose customer asked to cancel can still be resumed, as before.
- **Not changed:** cancel (any status, repeat cancel included), dashboard buttons, customer bot, web link, admin actions, sign-up, renewals, fees, refunds, custody routes, rows. No app path used a browser session to write this table.
- **Tests:** `lib/__tests__/recurring-record-writes-566.pg.test.ts` (security-acl-tests), `recurring-record-writes-566-db.test.ts` (Catalog oracle, exact count 11), `recurring-record-writers-566.test.ts`, `app/api/recurring/__tests__/manage-status.test.ts`, `app/dashboard/recurring/__tests__/recurring-page.test.tsx`.
- **Release:** the migration can be applied before or after the app. Table grants differ per environment, so a read-only measurement and a `lock.json` entry may be needed after each apply, as for M558.
- **What could break:** anything that writes this table with a browser session (none found). A stale dashboard page can now show a refusal instead of changing a plan.
