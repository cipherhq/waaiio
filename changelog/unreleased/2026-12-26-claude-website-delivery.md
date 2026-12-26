## 2026-12-26 — Website: a Delivery page, and Delivery in the menu

**What changed**
- New public page `/delivery`. It tells shops how to send paid orders to their own riders on WhatsApp: the four steps, what the shop controls, what Waaiio does not do, and five questions. It says the shop has to add its riders and switch this on.
- The question "Will Waaiio provide riders?" has the Owner's answer, the same as on the FAQ page: "Not yet. Shops arrange their own delivery today." The page names no city and no date for Waaiio's own riders.
- The sample chats are drawn from the bot's own message code, so they change when the bot's words change.
- "Delivery" is in the top menu, the phone menu, the footer and the sitemap. The home page's rider section now links to the new page instead of the FAQ.

**Files**
- `app/(marketing)/delivery/page.tsx`, `app/(marketing)/delivery/delivery.module.css`
- `components/marketing/FaqItem.tsx` (one question that opens; moved out of the FAQ page so both pages use it), `components/marketing/ChatSample.tsx` (shows the bot's bold words)
- `app/(marketing)/faq/FaqList.tsx`, `app/(marketing)/page.tsx`, `app/sitemap.ts`, `components/marketing/Navbar.tsx`, `components/marketing/Footer.tsx`
- Tests: `lib/__tests__/delivery-page.test.tsx` (new), and the menu, home and page-title tests

**What it affects**
- Public website only. No change to orders, riders, payments, the dashboard or the bot.

**What could break**
- `lib/rider-dispatch/whatsapp-copy.ts` now also feeds a public page. A change to those rider or customer messages shows on the website too.
- If the rules for riders change (paid in full first, Pro and Premium, one job to every free rider on duty), the words on this page must change with them.
