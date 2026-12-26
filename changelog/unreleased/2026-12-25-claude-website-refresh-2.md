## 2026-12-25 — Website refresh, part 2: home page and FAQ page

**What changed:** Second of five pull requests that build the website design the Owner agreed on 2026-12-25.

- The home page is new. It opens at night with a headline and a sample chat that change together (orders, bookings, tickets, tables, giving, riders, languages), turns to morning, and follows a shop through the day. A different example opens it on each visit.
- One example lets visitors tap English, Pidgin, Yoruba, Igbo or Hausa and see the bot answer in that language.
- Small icons drift slowly behind three sections of the home page only. "Pause" stops everything that moves, and nothing moves for people who turn motion off.
- FAQ has its own page, `/faq`, with six topics and a search box. The header and footer link to it. Old links to `/#faq` still land on the home page's short list.
- Old home page wording is gone: a dash-heavy style, a business-type count, and FAQ answers that no longer matched the product.
- Online store wording shows only where `NEXT_PUBLIC_SHOP_URL` is set, so it appears by itself when `waaiio.shop` goes live. Own-number wording still follows the own-number switch.
- Both pages name two payment providers, Paystack and Stripe (Owner decision 2026-12-25). An older test asked the home page FAQ to name five. It is replaced by one that allows exactly these two, on both pages and in the data for Google.
- Where the pages say Meta bills for messages on your own number, they also say "Waaiio adds no WhatsApp message fee. Your Waaiio plan and transaction fees still apply." The answer about Waaiio riders names no city and no date.

**Files:** `app/(marketing)/page.tsx`, `app/(marketing)/HomeHero.tsx`, `app/(marketing)/SampleOrders.tsx`, `app/(marketing)/SampleStore.tsx`, `app/(marketing)/home.module.css`, `app/(marketing)/faq/`, `components/marketing/` (`site.module.css`, `ChatSample.tsx`, `IconDrift.tsx`, `SiteIcon.tsx`, `TryWaaiio.tsx` new; `Navbar.tsx` and `Footer.tsx` link to `/faq`; two faint grey texts in `LiveBotDemo.tsx` are darker), `app/(marketing)/layout.tsx` (loads the font's width setting), `app/sitemap.ts`, `public/marketing/`. Removed: `app/(marketing)/HomeClient.tsx` and `components/marketing/HeroAutomationFlow.tsx`, which only the old home page used. Tests: `lib/__tests__/home-page.test.tsx` (new) and the home page suites that read the removed files.

**What it affects:** The home page, `/faq`, and the FAQ link in the header and footer. The test chat is the same one as before in a new place; it is rebuilt in part 4. Sign-in, sign-up, payments, the bot and the dashboard are unchanged.

**What could break:** The language example repeats the bot's own sentences, and a test compares the two, so changing `ordering.welcome_categories` or `ordering.view_categories` in `lib/bot/flows/flow-localization.ts`, or switching a language on or off, means updating `HomeHero.tsx` too. The sample orders page is drawn from the dashboard's styles, not a live copy, so it needs a look when that page is redesigned. The `FAQPage` data for Google moved from the home page to `/faq`.
