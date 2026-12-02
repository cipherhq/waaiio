## 2026-12-01 — Welcome-back order message is spaced out, with emojis

- **What changed (Owner-approved text, 2026-12-01):** the message a returning customer gets about their last order is now spaced over several lines, with the shop name in bold and one "•" line per item (up to two, "×qty" when more than one, then "• + N more"), instead of one block of text. With no date it says "🛍️ Last time:". When no item names can be read, the order-reference wording is kept, spaced the same way.
- **Names:** in the shop and item names, WhatsApp formatting characters (`*`, `_`, `~`, backtick) and line breaks become a single space, so a name cannot break the bold or the layout. An item name with nothing left counts as unnamed ("+ N more"). Item names still stop at 40 characters; shop names are shown in full (the database allows 200), and an emoji is never cut in half. The message always fits the 1024-character limit.
- **Files:** `lib/bot/welcome-back-wording.ts` (`buildLastOrderGreeting`).
- **Unchanged:** the buttons, which customers get the message, the `repeat_last_order` flow, the booking, table and giving rebook texts. The message is still inline English and is not sent through a translator.
- **Tests:** `lib/bot/__tests__/welcome-back-last-purchase.test.ts`, `lib/bot/__tests__/language-picker.test.ts` (exact texts).
- **Could break:** a name that uses `_`, `*`, `~` or a backtick on purpose shows a space there in this message only.
