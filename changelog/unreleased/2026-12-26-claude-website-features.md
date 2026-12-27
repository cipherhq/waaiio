## 2026-12-26 — Features page rebuilt to the agreed design

- **What changed:** the Features page now lists what a business can do in five groups (Bookings, Selling, Getting paid, Keeping customers, Running the shop), in plain words, with a Pro or Premium label where a plan is needed. It replaces cards that claimed things the app does not do or that were out of date, such as checking customers' identity, removing all Waaiio branding, webhooks for bookings and orders, and a full audit trail.
- **Files:** `app/(marketing)/features/page.tsx`, `app/(marketing)/features/features.module.css` (new), `components/marketing/SiteIcon.tsx` (13 more icons), `components/marketing/Footer.tsx` (the Ordering and Ticketing links now go to the Selling group).
- **Plan labels** come from `CAPABILITY_TIER_REQUIREMENTS` in `shared/capabilities.ts`, the list the dashboard uses. Team logins, voice notes and languages are not in that list, so their labels are written by hand and a test compares them with the limits the app enforces.
- **Online store:** that row shows only when `NEXT_PUBLIC_SHOP_URL` is set, the same as on the home and FAQ pages.
- **What it affects:** the public Features page and two footer links. No change to pricing, plans or the dashboard.
- **What could break:** links from other sites to `/features#scheduling`, `#payments` and `#engagement` still work. Moving a feature to another plan changes its label here, and `lib/__tests__/features-page.test.tsx` then needs the agreed list updated.
