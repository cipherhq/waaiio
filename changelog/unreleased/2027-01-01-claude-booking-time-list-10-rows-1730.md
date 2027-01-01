## 2027-01-01 — Bot booking time list stays within WhatsApp's 10-row limit (#1730)

**Problem:** when a booking date had 10 or more open times, the bot's time list had the first 10 times plus "Change Date", which is 11 rows. WhatsApp allows 10, so the sender dropped "Change Date". Times after the 10th were never listed at all; the customer could only type them.

**What changed:**
- `lib/bot/flows/scheduling.flow.ts`, step `select_time`: the times now page with the shared booking list pager (`bookingListRows` / `bookingPageSelection`), which the service, staff and add-on lists already use.
  - A page holds up to 8 times, plus the existing "More Options →" row and, from the second page, the previous-page row. This is existing localized copy, so nothing new is added in any language.
  - "Change Date" stays the last row on every page.
  - Nine or fewer times look exactly as before.
- The page is kept in `session_data._time_list_page`. It is cleared when a time is chosen, when "Change Date" is tapped, and when a new date is picked (`select_date`), so each date starts on page one.
- Tests: new `lib/__tests__/booking-time-list-paging-1730.test.ts`. `lib/__tests__/bot-unavailable-dates-919.test.ts` asserted the old first-10 layout for a 24-hour business; it now asserts the first page.

**Affects:** the time step for scheduling, appointment and table bookings (shared `select_time`). Typed times, availability rules (`openTimesForDate` / `checkTimeOpen`), the fully-booked buttons, table photos and what happens after a time is chosen are unchanged.

**Could break:** a page tap from an old message after times changed shows the nearest valid page (the pager clamps). Sessions in progress when this ships have no page key and start on page one.
