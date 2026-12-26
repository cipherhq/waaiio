## 2026-12-26 — Website: a practice chat that looks and talks like the real one

**What changed**
- "Try the chat" on the home page is now drawn like WhatsApp on a phone, matched to pictures of the real bot. Visitors can order food, follow a delivery, book a salon or buy a ticket, by tapping or by typing.
- Beside it, "Meanwhile, at the shop" shows what the owner sees at each step.
- After the pretend payment, ticket buyers see their tickets and can open them full size.
- The Delivery page has the same chat, starting with a delivery. It replaces two still conversations.
- The bot's words come from the bot's own copy. Lines the bot builds inside its flows are checked against those flows by a test.
- The old demo (`LiveBotDemo`) is removed. Its wording was made up and had drifted from the bot.

**Files**
- `components/marketing/PracticeChat.tsx`, `PracticeChat.module.css` and `practice-chats.ts` (new); `components/marketing/LiveBotDemo.tsx` (removed)
- `components/marketing/ChatSample.tsx` (also shows the bot's italics and link look)
- `app/(marketing)/page.tsx`, `app/(marketing)/delivery/page.tsx`, `app/(marketing)/delivery/delivery.module.css`
- `public/marketing/sample-ticket-*.webp` (seven sample tickets for a made-up event)
- Tests: `lib/__tests__/practice-chat.test.tsx` (new, replaces the two `live-bot-demo` files), the Delivery, home, Ghana and own-number tests, and the browser smoke test in `e2e/marketing.spec.ts`

**What it affects**
- Public website only. Nothing in the practice chat is sent, booked or charged, and it makes no network calls. No change to the bot, orders, bookings, payments or the dashboard.

**What could break**
- A change to the bot's English copy (`flow-localization.ts`) or the customer messages in `rider-dispatch/whatsapp-copy.ts` now shows on the website too.
- Changing one of the typed lines inside the ordering, booking or ticket flows fails `practice-chat.test.tsx` until the practice chat is changed to match.
