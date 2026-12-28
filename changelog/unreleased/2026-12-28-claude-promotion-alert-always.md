## 2026-12-28 — Staff alert for every provider event the hourly re-check reports

**What changed:** When the hourly re-check turns a waiting provider refund or dispute into a held one, staff at dispute@waaiio.com are now always emailed. Before, the alert was skipped whenever the event looked as if it had already been alerted when it arrived. On a Waaiio Delivery payment, a refund that arrived during another refund and happened to equal the items part was mistaken for that case, so staff were never told about it. The guess is removed. Each promotion alert is sent under the same idempotency key as the alert sent when the event arrived, so the email service drops a repeat sent within 24 hours.

**Files:** `lib/payments/outside-refund-pickup.ts` (`alertPromotedEvents`; `alertedWhenDeferred` removed), `app/api/cron/refund-hourly/route.ts` (comment only), `lib/payments/__tests__/outside-refund-pickup.test.ts`, `lib/__tests__/outside-refunds.pg.test.ts` (+1 real-PostgreSQL case, two updated), `.github/workflows/ci.yml` (outside refunds count 29 → 30).

**What it affects:** Staff alerts only. No money, payout or database change, and no migration.

**What could break:** An event that was alerted when it arrived and is reported by the re-check more than 24 hours later gets a second email, because the email service keeps idempotency keys for 24 hours only.
