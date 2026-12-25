## 2026-12-25 — Website refresh, part 1: shared header, menu, footer and lettering

**What changed:** First of five pull requests that build the website design the Owner agreed on 2026-12-25. Every public page gets the same purple header, a phone menu that opens under it, a wider and easier-to-read footer, and one typeface (Mona Sans).

- Header links are now Features, Pricing, FAQ and Help. Directory and White Label move to the footer. Directory had no other link on the site, so it is new in the footer.
- The button reads "Start free" and stays in the header on phones, so the bar fixed to the bottom of phone screens is gone.
- The phone menu closes on Escape and returns focus to its button. The keyboard focus ring is yellow on purple and black areas, where the old purple ring could not be seen.
- The footer sentence no longer claims "20+ capabilities".

**Files:** `components/marketing/Navbar.tsx`, `components/marketing/MobileMenu.tsx`, `components/marketing/Footer.tsx`, `components/marketing/PrivacyChoicesButton.tsx`, `app/(marketing)/layout.tsx`, `tailwind.config.ts` (adds the `site` colours), `lib/__tests__/marketing-shell.test.tsx` (new), `lib/__tests__/homepage-452.test.ts` and `lib/__tests__/seo-metadata.test.ts` (updated), `docs/review/website-refresh-2026-12-25/` (before and after pictures).

**What it affects:** Public marketing pages only. Sign-in, sign-out, the announcement strip and the WhatsApp button link are unchanged. Page contents are not restyled yet; those come in the next parts, and the Delivery and FAQ page links ship with their pages.

**What could break:** Pages clear the fixed header with their own top padding, and the header is a little taller on wide screens (72px; phones stay at 64px). `MobileMenu` sits exactly 64px down, so the two must change together. The `menu-open` body class is now used only by the dashboard sidebar.
