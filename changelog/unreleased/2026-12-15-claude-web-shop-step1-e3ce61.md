## 2026-12-15 — Web shop step 1: read-only shop at /s/<slug> and product pages (#1201)

**What changed:**
- New public page `waaiio.com/s/<slug>`, in the Owner-approved look (2026-12-15).
  - White page, hairline borders, no shadows or gradients, regular and medium weights only, dark mode.
  - Centred header: round logo (or initials), name, description, and address with a map pin. No opening hours (Owner decision).
  - One WhatsApp-green pill button, "Order on WhatsApp".
  - A row of category pills that link to each section. The links work without JavaScript; with it, the pill of the section in view is filled.
  - Product grid: 2 columns on phones, 3–4 on wider screens, max width 1100 px. Each card shows the photo, name and price ("From <lowest>" for products with options) and links to the product page.
  - Footer: "Powered by Waaiio", hidden for white-label shops by the bot's rule (`getPoweredByInteractiveFooter`: the business `is_whitelabel` switch, when set, wins over the plan).
- New product page `waaiio.com/s/<slug>/<productId>`.
  - "← <Business>" back link.
  - Swipeable photos (main image plus up to 3 gallery photos, CSS scroll-snap, dots).
  - Category, name, price and full description.
  - A "Sizes" list (when the product's one option type is a size) or an "Options" list: one row per option, with its price.
  - Full-width "Order on WhatsApp" button.
  - Its own title, OpenGraph image and Product JSON-LD.
  - The product is shown only when it is in this business's shop today. Another business's product, an inactive, deleted, sold-out or not-on-sale-today product, or a bad id shows the unavailable page.
- Products follow the bot's catalog rules, through the same helpers:
  - active and not deleted;
  - on sale today in the business timezone (`filterAvailableToday`, M555);
  - in stock (`isProductAvailable` / `computeVariantAvailability`);
  - Today's Menu first when some but not all items are day-limited, then by category, with "Other items" last for products with no category (the bot keeps "Menu").
  - Sold-out items and sold-out options are hidden, as in the bot. Stock counts are never shown.
- Who gets a page: an active business with a bot code, messaging not suspended, ordering on, and its web shop switch not off. One shared rule, `isShopEligible` (`lib/shop/shop-eligibility.ts`), is used by both the page and the dashboard. The directory hide flags are not read (hidden = directory page only). Everyone else gets the same neutral "Not Found" page as `/b/`. A shop with no active products still gets its page: header, "Order on WhatsApp" and "Nothing available right now. Check back later!". Every product id on such a shop is unavailable.
- New per-shop switch "Web shop page" in Settings → Features → Ordering Settings (Owner 2026-12-15: on by default, the shop can turn it off).
  - Stored as `businesses.metadata.web_shop_enabled` through the existing owner-only `/api/business/metadata` route; the key is added to `OWNER_EDITABLE_METADATA_KEYS`.
  - A missing value means on; only an explicit `false` turns it off.
  - When off: `/s/` and the product pages show the unavailable page, `/b/` hides its link, and the Orders store link copies `/b/<slug>`.
- "Order on WhatsApp" goes to `waaiio.com/m/<BOTCODE>/order` (or `/m/<businessId>/order`). It never uses wa.me and never adds a query string.
- `/b/<slug>` shows a "See our products →" link to `/s/<slug>` when the shop page exists.
- The dashboard Orders empty-state "Share your store link" copies `/s/<slug>` only when the page would show (the same `isShopEligible` rule: active, bot code, messaging not suspended, ordering on, switch not off). Otherwise it copies `/b/<slug>`.
- SEO:
  - shop page: title, description (fallback "See products and prices from <Business>, and order on WhatsApp."), canonical `/s/<slug>`, OpenGraph image from the logo or else the first product photo, and ItemList/Product JSON-LD through `serializeJsonLd`;
  - `/s/` is allowed by robots and public in middleware (no change needed);
  - it is not added to the sitemap.

**Files:**
- New:
  - `app/s/[slug]/page.tsx`, `app/s/[slug]/load.ts`, `app/s/[slug]/shop-ui.tsx`, `app/s/[slug]/CategoryPills.tsx`;
  - `app/s/[slug]/[product]/page.tsx`, `app/s/[slug]/[product]/PhotoCarousel.tsx`;
  - `lib/shop/public-shop.ts`, `lib/shop/shop-eligibility.ts`.
- Changed: `app/b/[slug]/page.tsx`, `app/dashboard/orders/page.tsx`, `app/dashboard/settings/tabs/FeaturesTab.tsx`, `lib/business-metadata/merge.ts`, `components/dashboard/DashboardProvider.tsx` (the type gains the already-loaded `messaging_suspended`).
- Tests:
  - new: `app/s/[slug]/__tests__/page.test.tsx`, `app/s/[slug]/[product]/__tests__/page.test.tsx`, `app/s/[slug]/__tests__/fake-db.ts` (a shared in-memory database), `app/b/[slug]/__tests__/page-shop-link.test.tsx`, `app/dashboard/orders/__tests__/share-store-link.test.tsx`;
  - updated: `lib/__tests__/business-metadata-tab-saves.test.tsx` (the ordering save now also sends `web_shop_enabled`, and covers the switch).

**Affects:** the public pages `/s/<slug>`, `/s/<slug>/<productId>` and `/b/<slug>`, the Orders page empty state, and Settings → Features ordering. Products and variants are read server-side with the service client and an explicit public column list. No cost, stock count, metadata or business id reaches the page; the product id is used only as the product page address. No migration, no payment change, no bot change.

**What could break:**
- `/b/` now makes one extra server read per render (ISR 30 s). Any error in that read only hides the link.
- A business with ordering on but no active products: the store link copies `/s/<slug>`, which shows the "Nothing available" line until it adds a product.
- A product page link stops working on days the product is not on sale, as in the bot.
