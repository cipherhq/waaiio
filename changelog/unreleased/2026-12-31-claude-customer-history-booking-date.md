## 2026-12-31 — Show booking days correctly in the customer's transaction history

- **What changed:** the merchant dashboard's customer panel (Transaction History) showed each booking one day early for merchants whose browser is behind UTC. The `get_customer_history` RPC returns a booking's day as its SQL `DATE` cast to midnight, and the page read that as an instant in the viewer's zone. Booking rows are now shown as their calendar day in every zone. Order and payment rows are real timestamps and still follow the viewer's zone. The merchant's locale is unchanged. Found by reviewer A on PR #1697.
- **Files:** `app/dashboard/customers/page.tsx` (one call), `lib/utils/calendar-date.ts` (new `formatHistoryEventDate`), new test `lib/__tests__/customer-history-date-timezone.test.ts` (New York, Honolulu, Lagos, Auckland).
- **Affects:** only the date text on booking rows of the customer panel's Transaction History. No migration, RPC, payment or bot change.
- **Could break:** nothing expected. A booking value that is not a midnight cast falls back to the old instant display.
