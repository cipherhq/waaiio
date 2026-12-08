## 2026-12-08 — Two own-number database tests stop failing at random

**What changed:** Test files only. `lib/__tests__/own-number-s5-chat-timeout-db.test.ts` made its 13-digit test phones from a slice of the clock plus a counter, but the slice cut the counter off, so two chats made in the same millisecond got the same phone and the insert failed with a duplicate key. Phones now come from a random start for the run plus a counter, so each call in a run gets a different phone. `lib/__tests__/own-number-leave-change-596.pg.test.ts` ("goes back to the shared number") read `clock_timestamp()` as a JavaScript Date, which drops PostgreSQL's microseconds. A connect audit row in that same millisecond then counted as after the transfer, and the 7-day hold came out 7 ms early. The test now reads the time as text, so PostgreSQL gets back the exact microsecond value. The assertion is unchanged: the hold must end exactly 7 days after the leave.

**What it affects:** CI only (the S5 chat-timeout step and the M596 leave-and-change step). No app code, migration or product behaviour changes. Test counts stay 25 and 64.

**What could break:** Nothing in the app. The two tests now fail only if the code under test is wrong.
