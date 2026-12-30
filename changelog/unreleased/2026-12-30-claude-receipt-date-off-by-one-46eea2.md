## 2026-12-30 — Receipt PDFs no longer show a booking date one day early

- **What changed:**
  - `lib/pdf/receipt-generator.ts`: a date-only value such as a booking's date (`2026-12-30`) is now read as a calendar day. Before, JavaScript read it as midnight UTC and the PDF printed it in the server's local time, so on a machine behind UTC it showed the day before ("Dec 29, 2026"). A small `calendarParts` helper reads date-only values in UTC, as `lib/utils/calendar-date.ts` `formatCalendarDate` already does for invoices. Full timestamps (`created_at`, `paid_at`) are formatted exactly as before.
  - The annual statement uses the same helper to group rows by month, so a booking on the 1st of a month is no longer filed under the month before.
  - New test `lib/pdf/__tests__/receipt-date-timezone.test.ts` renders real receipt, history and annual-statement PDFs under New York, Honolulu, Lagos and Auckland time.
- **What it affects:** the receipt, transaction-history and annual-statement PDFs (WhatsApp receipts, `/api/receipts/generate`, the web-shop receipt download). Invoice, ticket and contract PDFs are unchanged; invoices and tickets already read date-only values safely, and contracts only format full timestamps.
- **What could break:** nothing expected. On a server running in UTC, the output is the same as before. Only date-only values in zones behind UTC change, and they now show the correct day.
