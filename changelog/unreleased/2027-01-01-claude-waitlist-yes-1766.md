## 2027-01-01 — Waitlist "yes" no longer writes a status the database refuses (#1766)

**What was wrong:** when a customer answered "yes" (or "yeah", "yep") to "a spot has opened up", the bot updated their waitlist entry to `status: 'confirmed'`. The `waitlist_entries` status CHECK from migration 020 allows only `waiting`, `notified`, `converted` and `expired`, and no later migration widens it. So the update always failed and the entry stayed `notified`, while the customer went on into booking as normal. Found by both reviewers of #1753.

**What changed:**
- `lib/bot/bot.service.ts` (waitlist yes/no handler): the failing update is removed. On "yes" the entry stays `notified` on purpose, the state `markWaitlistConverted` (`lib/waitlist/auto-notify.ts`, called from `lib/payments/process-success.ts`) looks for to mark it `converted` when the booking is paid. "No" still sets `expired`, as before.
- Tests:
  - new `lib/bot/__tests__/waitlist-yes-status-1766.test.ts` (3 tests through the real `handleMessage`; the mock table refuses any status outside the M020 CHECK, as Postgres does);
  - `lib/__tests__/custom-flow-botservice-routing.test.ts` test 5 now expects the entry to stay `notified` (its in-memory table had no CHECK, so it asserted the refused write);
  - `lib/__tests__/own-number-shared-bot-db.test.ts` counts one database call fewer for "waitlist yes".

**What it affects:** nothing the customer or shop sees. The entry's stored state is what it always really was (`notified`), and one failing database call per "yes" is gone. The reply, the booking re-entry, "no", and conversion on payment are unchanged.

**What could break:** nothing that worked before. Any code expecting a waitlist entry in `confirmed` could never have found one, because the database refused that value.
