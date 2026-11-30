## 2026-11-29 — Payment return page: ticket button rules

- **What changed (`app/payment-success/page.tsx`):** the "View Your Tickets" button is shown only when the buyer returns with the Stripe checkout session id. For other payment returns it is hidden for now (Owner decision 2026-11-29). Tickets still go out by email as before.
- **Not changed:** how the payment is found, confirmation on return, Return to WhatsApp, ticket links already sent, QR scanning, both custody routes, webhooks. No migration.
- **Tests:** `lib/__tests__/payment-return-page.test.tsx` (real page and resolver).
- **What could break:** web ticket buyers on Paystack, Flutterwave, PayPal and Square do not see the button and use the emailed tickets.
