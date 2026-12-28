## 2026-12-28 — Payment fee shop notice: no double sending, shop page tidy, page dates (still switched off)

**What changed**
- Two sends for the same country at the same moment now tell each shop once. Each shop's "started" record for a send attempt has a fixed id worked out from the shop, country, opening date and attempt number, so a second run trying the same attempt is refused by the database and skips that shop (listed as "started with no result"). No migration.
- The admin panel's Send button is disabled and reads "Sending…" from the press until the run answers, security check included; Check is locked meanwhile. A security check that ended in an error frees it again.
- The shop's own Notifications page no longer lists the notice's bookkeeping rows (the shop gets the notice as an email and a dashboard alert) and asks only for the columns it shows. The record a shop's owner can read keeps a plain reason ("email: not sent", "alert: not saved"), never the provider's or database's own words; staff still see the full reason in the run's answer.
- Terms and Refund policy "Last updated" now show the later of the page's own last change (2026-12-26) and the payment fee switch date, instead of the switch date even when it is earlier.
- Tests: two sends at once and retries (PostgreSQL), the Send lock (panel), the shop page query, Terms 5.6 when the own-number section shows, and the page dates. New exact-count, zero-skip CI steps for the public words (27), the shop page (1), the notice panel (7) and the notice PostgreSQL suite (10, now in its own step instead of the shared isolated job).

**Files**
- `lib/payments/customerFeeNotice.ts`, `admin/src/components/CustomerFeeNoticePanel.tsx`, `app/dashboard/notifications/page.tsx`
- `lib/payments/customerFeePublicWords.ts`, `app/(marketing)/terms/page.tsx`, `app/(marketing)/refund-policy/page.tsx`
- `lib/__tests__/customer-fee-announcement.pg.test.ts`, `lib/__tests__/customer-fee-public-wording.test.tsx`, `lib/__tests__/customer-fee-notice-shop-page.test.tsx` (new), `admin/src/__tests__/customer-fee-notice-panel.test.tsx`
- `.github/workflows/ci.yml`, `scripts/ci-isolated-pg-tests.sh`; the #1636 fragment's "What could break" line is corrected

**Affects**
- Admin staff only for sending, which is still refused while the public words are off. The shop Notifications page leaves out only rows marked as the payment fee notice; no shop has any yet.

**What could break**
- The Notifications page now names its columns; a future column the page wants to show must be added to its select.
