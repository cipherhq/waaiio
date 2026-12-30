## 2026-12-30 — Web shop: top-bar cart icon and "Added" note

- **What changed:** the Owner's choice of 2026-12-30, "Top-bar cart + Added note" (issue #1691).
  - The shop page (`/s/<slug>`) and the product page (`/s/<slug>/<product>`) now show a cart icon with the item count in a top bar. It opens the existing cart panel, which has the Checkout button.
  - After a successful add, a small note says "Added: <product name>", with "Checkout" (to `/s/<slug>/checkout`) and "Keep shopping" (closes the note and returns focus to the add button; Escape does the same). One note shows at a time, and it does not hide by itself. The polite screen-reader announcement stays.
  - Files: `app/s/[slug]/web-cart-ui.tsx` (`CartTopBarButton`, `AddedNote`), `app/s/[slug]/page.tsx` and `app/s/[slug]/[product]/page.tsx` (place the icon). The floating cart button stays for now.
  - Tests: `lib/__tests__/web-shop-topbar-cart.test.tsx` (new) and one test added to `lib/__tests__/web-shop-checkout-page.test.tsx` (no icon on checkout).
- **What it affects:** only shops that can take orders online. The checkout page, payments, stock checks, prices, fees and cart storage are unchanged. Nothing shows for a WhatsApp-only shop or product, or when an add fails.
- **What could break:** the note sits at the bottom of the screen, above the floating cart button on phones, so on a very short screen it can cover the lowest part of the page until it is closed.
