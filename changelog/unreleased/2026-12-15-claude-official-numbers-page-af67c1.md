## 2026-12-15 — Public "Our official WhatsApp numbers" page

**What changed:** new public page `/official-numbers` listing Waaiio's four own WhatsApp numbers (Nigeria, United Kingdom, United States, Canada) so customers can check a number before replying to someone claiming to be Waaiio. No Ghana number (Ghana is not active). Also lists the two team support-chat lines (shared constant, also used by /contact). Linked from the site footer (Legal column) and added to the sitemap.

**Files:** `lib/official-whatsapp-numbers.ts` (one exported constant), `app/(marketing)/official-numbers/page.tsx`, `components/marketing/Footer.tsx`, `app/sitemap.ts`, test `app/(marketing)/official-numbers/__tests__/official-numbers.test.tsx`.

**Affects:** marketing site only. No database, bot, payment or API change.

**What could break:** nothing functional. If a Waaiio number changes, edit the constant (and the test).
