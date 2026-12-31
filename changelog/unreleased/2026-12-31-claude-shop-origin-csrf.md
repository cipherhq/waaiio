## 2026-12-31 — Let web-shop checkout through from the waaiio.shop domain

- **What changed:** the middleware's CSRF origin list now includes the storefront domain set in `NEXT_PUBLIC_SHOP_URL` (and its www twin). Since shop links moved to waaiio.shop, every checkout, cart-stock and cookie-consent request from that domain was refused with 403 "Forbidden", so customers could not check out on the web shop. WhatsApp ordering was not affected.
- **Files:** `middleware.ts`; new test `lib/__tests__/middleware-shop-domain-csrf.test.ts`.
- **Affects:** POST/PUT/PATCH/DELETE API calls whose Origin is the configured shop domain. Unknown origins are still refused. Nothing widens when `NEXT_PUBLIC_SHOP_URL` is unset, malformed or not https.
- **Could break:** nothing expected; the list only gains the shop origin.
