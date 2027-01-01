## 2027-01-01 — Merchant overrides on waitlist steps now apply

**What changed:** The flow editor saves a step override under the flow the step belongs to (for the waitlist steps, flow type `waitlist`). When a booking step moved on to `waitlist_join` (the "no dates" and "class full" Join Waitlist taps), the bot loaded the next step's overrides under the session's main flow (`scheduling`), so a merchant's "require" or "skip" on the waitlist ask never applied. The executor now loads a next step's overrides under the flow it was found in, as it already did for the current step. When an override makes the bot bypass the waitlist ask's own "already asked" check, the ask's display and its next step also clear the one-time join marker, so it cannot skip a later visit.

**Files:** `lib/bot/flows/executor.ts` (next-step override lookup), `lib/bot/flows/waitlist.flow.ts` (marker cleared in `waitlist_join` prompt and next; comment corrected), `lib/bot/flows/__tests__/waitlist-override-lookup.test.ts` (new).

**What it affects:** Steps reached from another flow while the session moves forward: the waitlist steps and the other steps of separate flows (feedback, crowdfunding, loyalty, invoice, chat). Merchant overrides saved for those steps in the flow editor now apply when the bot moves into them, the same as when the customer replies on them. Steps in the session's own flow are unchanged.

**What could break:** A merchant who saved an override on one of those steps and never saw it work will now see it take effect.
