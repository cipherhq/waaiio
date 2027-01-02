## 2027-01-02 — "Add to calendar" link uses the environment's own site (#1821)

**What changed:** **`lib/calendar/generate-links.ts`** (`getCalendarLinksText`). Booking and reservation confirmations carry an "Add to calendar" link. Its address was fixed on `https://www.waaiio.com/cal/…`, so on staging it opened production. It now uses `NEXT_PUBLIC_APP_URL`, read when the message is built, with surrounding spaces and any trailing slash trimmed. It falls back to `https://www.waaiio.com`, the same pattern other customer links use.

**Tests:** new `lib/__tests__/calendar-link-env-domain-1821.test.ts` (9 cases; 2 fail on the old code):
- staging links open staging;
- production is unchanged;
- with no app URL set, it falls back to www.waaiio.com;
- a trailing slash doesn't double up;
- spaces around the value are trimmed;
- a blank or slash-only value falls back to `https://www.waaiio.com`;
- no date or time still gives no link.

**Affects:** the calendar link in the scheduling and reservation bot confirmations and in the payment confirmation (`send-confirmation.ts`).

**What could break:** nothing on production, where `NEXT_PUBLIC_APP_URL` is www.waaiio.com. The `/cal/<ref>` route is in the same app on every environment.
