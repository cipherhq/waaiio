## 2026-12-31 — WhatsApp free-form messages use the approved emoji style

**What changed:** The plain WhatsApp texts the bot and the crons write themselves (not Meta templates) now use the Owner-approved house style: a leading emoji, and the next step on its own line (👉 for "send / type / try again", 💬 for "contact"). The words, placeholders and number of messages are unchanged.

- **In-chat replies (one rule, applied mechanically):** errors ⚠️, cancellations ❌, "No problem" 👍, "not found" 🔍, expired ⏰, limit reached ⚠️ + 💬, promo verified ✅ + 🏷️, wrong PIN ⚠️ + 🔐, and one-line questions by what they ask (👤 name, 📅 date, 🔢 number, 📍 location). Button titles, list rows and merchant-typed text are untouched.
- **Copy keys in `lib/bot/flows/flow-localization.ts`:** the same emoji in all 8 languages; only the line break is added to translations, and only where the translation has the same two sentences. Translated words are unchanged.
- **Standalone notices:** quote expiry, recurring-setup expired/pending, recurring charge failed, late-payment chat text, waitlist joined, loyalty points, chat hand-off, order cancelled with caution, card removed, session expired, queue position, and the copy keys `notification.waitlist_slot_open`, `booking_cancelled`, `queue_reopened`, `checked_in`, `no_show`.

**Files:** `lib/bot/flows/flow-localization.ts`, bot flows and handlers under `lib/bot/`, `lib/payments/{notify-charge-failed,late-payment-words,recurring-setup,saved-card-offer}.ts`, `app/api/cron/{quote-expiry,subscription-reminders}/route.ts`, and the tests that assert these texts.

**Not changed:** `refund.rejected` (it is also the email subject and body), the payout nudge and refund-decision texts (email only) and the merchant alert-paused notices (dashboard and email). No "Powered by" label was added to notices (an open Owner question). Emails, dashboard alerts, the web return page, and Meta templates are unchanged.

**What could break:** any code or test that matches on the old exact wording. Callers were checked with `git grep`; no runtime code matches on these texts. SMS fallbacks already remove decorative emoji. Business and platform translation overrides are keyed by copy key and keep their own text.
