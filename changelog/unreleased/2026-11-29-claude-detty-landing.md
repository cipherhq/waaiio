## 2026-11-29 — Detty December landing page for ads

- **What changed:** new public page `/detty` that matches the December ad and sends people to the existing sign-up form (`/get-started`). No Meta Pixel or other ad tracking was added.
- **Files:** `app/(marketing)/detty/page.tsx`, `lib/__tests__/detty-landing.test.tsx`.
- **Affects:** only the new page. It is noindex and not in the sitemap or menus; no existing page, sign-up step, bot, payment or database code changed.
- **What could break:** if sign-up is closed (`signup_open` off), its buttons lead to `/launch`, as every sign-up link does. The page says Starter has no monthly fee; change the wording if that plan rule ever changes.
