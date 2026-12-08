## 2026-12-07 — Admins are emailed about refund requests stuck "Refund in progress"

- **Decisions (Owner, 2026-12-07):**
  - D3: alert admins when a customer's refund request stays "Refund in progress" (`processing`) for more than 15 minutes.
  - Q1 A: use the existing hourly refund job (the first email comes 15–75 minutes after the claim).
  - Q2 A: one email, then about one a day while it stays stuck. No database change.
  - Q3: approved words. Subject "Refund stuck in progress: <shop>". Text: 'A refund request from <shop> for <amount> has shown "Refund in progress" for more than 15 minutes. Check the payment in Admin, Payments and finish it by hand.' When the payment has no valid currency, the amount reads "<amount> (currency not recorded)".
- **What changed:**
  - **`lib/payments/refund-approval-notify.ts`:** new `sendStuckRefundRequestAlerts` and `stuckRequestAlert`.
    - Reads requests with status `processing` and `reviewed_at` (the claim time) more than 15 minutes ago, oldest first, 25 at most.
    - Sends one email each to the admin inbox (the same address and path as N24), keyed `refund-request-stuck/<request>/<claim>`. The provider keeps a key for 24 hours, so a still-stuck approval is emailed about once a day, and a new approval is a new alert.
    - No customer data, link or token. Read only: it never changes a request, refund, fee or payout. Errors are reported to Sentry and never thrown.
    - The currency check reuses `currencyKey` from `lib/admin/platform-money.ts`.
  - **`app/api/cron/refund-hourly/route.ts`:** new step f, before the switch-on email run, inside the time budget. Failures count in `errors`, and the answer gains `stuck_requests_alerted`.
  - Not used: `public.alerts`, because shop owners can read their own shop's rows there.
- **Tests:**
  - New `lib/__tests__/refund-request-stuck-alert.test.ts` (unit, 9).
  - `lib/__tests__/refund-hourly-check.pg.test.ts` (real PostgreSQL, the real hourly route) goes from 29 to 32. It covers both custody routes (a Waaiio-held sale and a split shop's connected sale), with a row snapshot proving nothing changed. It also covers the 14- versus 16-minute boundary, other statuses, a repeat run, "currency not recorded", and a failed send.
  - **CI:** that step's exact count goes from 29 to 32.
- **What could break:** nothing in the money paths, which are untouched. If the admin inbox gets too many emails, the cause is many genuinely stuck requests; each one needs a manual fix.
