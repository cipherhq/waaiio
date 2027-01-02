## 2027-01-01 — Merchant overrides on waitlist steps now apply

**What changed:** The flow editor saves a step override under the flow the step belongs to (for the waitlist steps, flow type `waitlist`). When a booking step moved on to `waitlist_join` (the "no dates" and "class full" Join Waitlist taps), the bot loaded the next step's overrides under the session's main flow (`scheduling`), so a merchant's setting on the waitlist steps never applied. Moving into the waitlist join or name step now reads the `waitlist` rows. When an override makes the bot bypass the waitlist ask's own "already asked" check, the ask's display and its next step also clear the one-time join marker, so it cannot skip a later visit.

**What starts applying (merchants' saved but until now inactive overrides):** only on two waitlist steps, when the bot moves into them from a booking:
- Join Waitlist (`waitlist_join`): skip / require / custom prompt
- Collect Name (`waitlist_collect_name`): skip / require / custom prompt. A skip is honoured only when the customer's name is already known (from the chat or their profile); otherwise the name question is asked as usual, so the confirmation never says "undefined" and the entry always has a name (Owner decision, 2027-01-01). The rule holds both when the bot moves into the name step and when the customer replies at it: a name the customer types is always kept. It also applies when the customer opens the waitlist from the menu (`capability-selection.flow.ts:93`, which starts at `waitlist_join`). There the `waitlist` rows already applied before this change.

Waitlist Confirmation (`waitlist_confirm`) keeps reading the main flow's overrides, as before. Its prompt writes the waitlist entry, and a Custom or Skip override replaces that prompt, so switching it on would confirm a customer who was never enrolled (review finding on this PR; tests cover both overrides).

Nothing else changes. Overrides saved on steps of the other separate flows (crowdfunding, invoice, loyalty, feedback, chat) stay inactive on this path, as before.

**Files:** `lib/bot/flows/executor.ts` (`nextStepOverrideFlowType`, used by the next-step override lookup; a step's optional `allowSkipOverride` is consulted before a skip override, both on the move into the step and on the reply turn), `lib/bot/flows/types.ts` (the optional `allowSkipOverride` hook), `lib/bot/flows/waitlist.flow.ts` (marker cleared in `waitlist_join` prompt and next; comment corrected; `allowSkipOverride` on `waitlist_collect_name`), `lib/bot/flows/__tests__/waitlist-override-lookup.test.ts` (new).

**What could break:** A merchant who saved an override on a waitlist step and never saw it work will now see it take effect.
