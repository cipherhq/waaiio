## 2027-01-01 — Waitlist: one "join?" question, not two (#1714 comment)

**What was wrong:** when every date of a service was full, the booking flow's date step asked "no dates available… join the waitlist?" with a **Join Waiting List** button. The tap moved the customer to the waitlist's first step, which asked the same question again ("We're currently fully booked at X. Would you like to join the waitlist?"). Only the second tap reached the name question. Found in the staging end-to-end test on 2026-12-31.

**What changed:**
- `lib/bot/flows/waitlist.flow.ts`: the `waitlist_join` step now has a `skipIf`. When the customer has already tapped Join on the date step (`_join_waitlist`), it records the join (`waitlist_action: 'join'`), clears the marker and goes on to the name question.
  - The marker is used once, so "back" or a later visit asks as before.
  - Joining from the menu never sets it and still gets its one question.
  - A merchant "require" override on the step still shows the question, because the executor checks overrides before `skipIf`.
- New test: `lib/bot/flows/__tests__/waitlist-first-tap.test.ts` (real `FlowExecutor` with the real scheduling and waitlist steps).

**What it affects:** only customers who tap Join on the "no dates" offer. They get one message fewer, and no new wording. The booking flow itself (`scheduling.flow.ts`) is unchanged.

**What could break:** a merchant "custom" prompt on `waitlist_join` is no longer shown on this path, because the customer already answered the booking flow's question. It is still shown when joining from the menu.
