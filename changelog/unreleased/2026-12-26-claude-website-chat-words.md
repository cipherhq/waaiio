## 2026-12-26 — The practice chat's booking summary uses the bot's own title

Follow-up from the review of PR #1593.

- **What changed:** in the "Book a salon" practice chat, the summary was headed "Appointment Summary". The real bot heads it with the shop type's own title, so for a salon it says "Appointment Confirmed Summary". The practice chat now builds that title from the same setting as the bot, so it follows the bot if the setting changes.
- **File:** `components/marketing/practice-chats.ts` (one line).
- **Tests:** the table in `lib/__tests__/practice-chat.test.tsx` that compares the practice chat with the bot's code now also holds the other typed lines the review listed (47 in all), and looks for each one in the chat it belongs to.
- **What it affects:** the practice chat on the home and Delivery pages only. The bot is unchanged.
- **What could break:** changing one of those lines in the bot fails the test until the practice chat is changed with it. That is the point of the table.
