## 2026-12-31 — Web shop: the order page stays on the shop's own domain after checkout and payment (#1742)

**What changed.** After checkout on the shop domain (waaiio.shop) the customer was sent to the order page on the app domain (waaiio.com), where the order's access cookie is not sent, so managed bank-transfer orders showed "Order not found". The same happened when the customer came back from the card payment page.
- `app/api/web-shop/checkout/route.ts`: the order page link is now a same-host path (`/order/<id>`), so the customer stays on the domain they checked out on.
- `lib/shop/shop-url.ts`: new `webOrderPageHref(orderId, fallbackOrigin)`. It returns the shop-domain order page when `NEXT_PUBLIC_SHOP_URL` is set, and otherwise the old address.
- `lib/shop/web-bank-card.ts`: the provider return address for a managed card payment now uses `webOrderPageHref`.
- `lib/shop/web-order-receipt-email.ts`: the receipt email's order link now uses `webOrderPageHref`.
- `app/payment-success/web-order-return.tsx`: "View my order" and the automatic move use `webOrderPageHref`. A move to another domain is a full page move.

**What it affects.** Web-shop customers after checkout and after the card payment return. The order page's access check is unchanged. When the shop domain is not configured, every link is exactly as before.

**What could break.** A managed order placed on the app domain before the shop domain was configured has its cookie on the app domain, so a later payment return to the shop domain would ask for the recovery code. Old `/s/` links already redirect to the shop domain, so new orders are not affected.

Tests: `lib/__tests__/shop-order-domain-1742.test.tsx`, plus new cases in `lib/shop/__tests__/customer-fee-web-shop-card.test.ts` (its CI proof step now expects 9 tests, was 7) and `lib/__tests__/web-order-receipt-email.test.ts`.
