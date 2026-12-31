## 2026-12-30 — Show the online shop link on the dashboard overview

- **What changed:**
  - New `components/dashboard/ShopLinkCard.tsx`: a "Your Online Shop" card with the merchant's shop link, a Copy button and a Share button. It sits right under the WhatsApp bot card on the overview page (`app/dashboard/page.tsx`). Before this, the shop link showed only in Settings → Features.
  - Reuse, no new URL logic: the link comes from `publicShopUrl()` in `lib/shop/shop-url.ts` (`waaiio.shop/<slug>` when `NEXT_PUBLIC_SHOP_URL` is set, else `<app>/s/<slug>`), the same helper as the Settings row. The card shows only when `isShopEligible()` (`lib/shop/shop-eligibility.ts`) says the shop page would show: active, has a bot code, not suspended, ordering on and the storefront switch (`businesses.metadata.web_shop_enabled`, missing = on) not off. That is the rule the Orders page already uses before it shares a store link. Share follows the rider invite link: the phone's share sheet, or WhatsApp when the browser has none.
  - Test: `components/dashboard/__tests__/shop-link-card.test.tsx` renders the card (link, Copy, Share with and without a share sheet, the old `/s/` address when the shop domain is unset, and hidden in each ineligible case).
- **What it affects:** the merchant dashboard overview only. No route, API, bot message, email or database change.
- **What could break:** nothing outside the overview card. If a merchant's shop is switched off or ordering is off, no shop card shows, by design.
