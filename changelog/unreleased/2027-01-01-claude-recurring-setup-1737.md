## 2027-01-01 — "Set Up Recurring" works after a payment on the shared number (#1737)

**What was wrong:** after a customer paid for a monthly Giving item on the shared number, the "what next" menu offered **Set Up Recurring**. Tapping it sent the button's id to the business directory search ("No businesses found for 'recurring_setup:…'"), because after the payment the chat no longer had a business. The recurring handler only ran when the chat had one. So no recurring payment could be set up from WhatsApp, the only place it can start. Found in the staging end-to-end test on 2026-12-31.

**What changed:**
- `lib/bot/bot.service.ts`:
  - A recurring-offer tap (`recurring_setup`, `recurring_freq`, `recurring_consent`, `recurring_decline`) on a chat with no business now takes the business from the offer itself (`recurring_setup_intents.business_id`), before the directory search can see it.
  - Only the customer the offer was made to can use it: the chat's user, or else the profile found by the sender's phone, must equal the offer's `user_id`. Any other tap (another customer's offer, an unknown id, no known customer) is dropped with no reply and no change.
  - The offer's shop then gets the same checks as every other business-scoped path: an inactive or messaging-suspended shop, or one that blocked this customer, gets no recurring setup (silently).
  - A shop that has moved to its own number gets the existing one fixed moved-shop reply (at most once per customer and shop in 24 hours), as on every other shared-number path, and no recurring setup.
  - A verified tap the recurring engine cannot handle gets the engine's own existing error reply ("Something went wrong with the recurring setup. Please try again."), never silence or a search.
  - The existing recurring handler moved unchanged into one private method, `handleRecurringTap`. The old place (chat with a business) and the new early check both call it.
- The second blocker in the issue (setup messages refused for `missing_message_category`) was already fixed on `main` by #1710 (`lib/payments/recurring-setup.ts` now sends as `service`). The staging test ran on an older release.
- New test: `lib/bot/__tests__/recurring-tap-no-business-1737.test.ts` (12 tests through the real `handleMessage`).

**What it affects:** only recurring-offer taps on a chat with no business, mostly on the shared number. Chats that already have a business behave as before. No new message is sent: the customer now gets the recurring setup replies they were meant to get, instead of the directory's "No businesses found".

**What could break:** a recurring tap from a customer whose phone has no profile, and whose chat has no user, is now silently dropped instead of searched. That customer could not complete the setup anyway, because the recurring handler already requires a matching user.
