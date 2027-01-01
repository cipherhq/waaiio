## 2026-12-31 — Waitlist Notify claims each entry before sending, and checks `count` (#1710 follow-up)

**What changed (`app/api/waitlist/notify/route.ts`):**
- Before sending, each entry is switched from waiting to notified, but only while it is still waiting. If another Notify request got there first, the entry is skipped. Two Notify taps at once therefore can't both message the same customer. Before, both requests read the same waiting list, both sent, and then both marked the entry notified.
- If nothing reaches the customer, or the send throws after the claim, the entry goes back to waiting with no notified time, as #1747 intended. The put-back only changes the row if it still has this request's notified time. If the put-back itself fails, it is tried once more. If it fails again, an error naming the entry is logged, because the entry then shows as notified although nobody was told (Graphify finding).
- `count` must be a whole number from 1 to 50, or the request gets a 400. If it's left out, the first 5 are told, as before. The dashboard always sends 5.

**Tests:** new `lib/__tests__/waitlist-notify-claim-1710.test.ts`, 18 tests. On main, 10 fail: the race test, the claim-before-send test and the eight bad `count` values.

**Affects:** the dashboard waitlist's Notify and Notify All buttons only. No message wording changed and no new messages were added.

**Could break:** a caller sending `count: 0`, a string or more than 50 now gets a 400. Before, `0` quietly meant 5. For the moment while a send is in flight, the entry already shows as notified.

**Not changed:** the waitlist auto-notify cron (`lib/waitlist/auto-notify.ts`) still sends first and updates afterwards, without the same check. It's left for a separate follow-up.
