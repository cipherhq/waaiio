## 2026-12-31 — Shop notices sent outside the bot's reply turn go as service messages (#1710, PR A)

**What changed:** 41 free-form WhatsApp sends that a shop makes from the dashboard, a cron job or a payment helper now name `messageCategory: 'service'`. The send guard refuses a shop's message with no category, so before this none of them went out. These include booking status and reschedule notices, reservation cancel and check-in, queue calls, order status, quotes and balance requests, contract resend, bulk send and revoke, event and opt-in invites, poll and survey buttons, reminders, charge-failed notices, waitlist notices and the recurring-payment setup prompts (#1737, second cause). Each billing purpose is copied from the nearest existing send: contract resend and bulk send, the balance-reminder cron and the order balance request use `bill_sent`, as `contracts/send` and `bookings/request-balance` do. Every other send keeps no purpose and is counted as an ordinary reply. No message text changed and no new messages were added.

Two logic fixes ride along:
- **Poll and survey send (#1718):** the customer's chat is moved to the poll or survey only after the send goes out. Before, it was moved first, so a failed send left the customer stuck on a poll they never received.
- **Waitlist Notify:** an entry is marked "notified" only when the WhatsApp message or the email reached the customer. Before, it was marked even when nothing went out.

**Files:** the 27 route and helper files listed in the PR. Tests: `lib/__tests__/message-category-service-1710.test.ts` (new), plus new cases in `lib/__tests__/poll-survey-recipient-rules.test.ts` and `lib/__tests__/customer-email-block-sends.test.ts`. The reviewed allowlist of exempt billing purposes in `lib/__tests__/fair-use-replies-598-handlers.test.ts` gains the four `bill_sent` files, each with its reason. Two tests in `app/api/polls/__tests__/polls-api.test.ts` that pinned the old session-before-send order now expect the fixed order.

**Affects:** the messages above now reach customers inside the 24-hour window, and each counts against the shop's reply allowance like any reply. Outside the window, Meta still refuses free-form text. Template sends are unchanged here and get their Meta category in PR B.

**Could break:** a poll or survey vote tapped in the milliseconds between the message arriving and the chat being moved would reach the customer's previous step. No payment amounts, routing or settlement changed.
