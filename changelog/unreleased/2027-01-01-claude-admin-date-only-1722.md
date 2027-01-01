## 2027-01-01 — Admin shows date-only values on the stored day in every time zone (#1722)

**What changed:** `admin/src/lib/formatters.ts`. `fmtDate` now shows a plain `YYYY-MM-DD` string (a SQL DATE) as that calendar day, using the existing `fmtCalendarDate`. Before, `new Date('2027-01-01')` was read as midnight UTC and shown in the admin's own time zone, so admins west of UTC (the Americas) saw every such date one day early. Timestamps and `Date` objects are shown exactly as before, in the viewer's time zone.

**Affects:** every admin page that passes a date-only value (SQL DATE) to `fmtDate`: Bookings (`date`), Businesses payout history and Reseller Payouts (`period_start`/`period_end`), Fee Invoices (period and `due_date`), Campaigns (`end_date`), Tickets (the event's `date`, shown as `event_date`) and WhatsApp Customers (transaction `date` when it is a booking date). Timestamp values, such as Fee Invoice line-item `date` (a fee's `created_at`) and Subscriptions periods, are unchanged. Admins at or east of UTC see no change.

**Tests:** `admin/src/lib/__tests__/formatters.test.ts` checks date-only values in New York, Los Angeles, UTC, Lagos and Kiritimati (UTC+14), and that timestamps still follow the viewer's zone. The western cases fail on the old code.

**What could break:** an invalid date-only string such as `2027-02-30` falls back to the old handling, so it prints as before.
