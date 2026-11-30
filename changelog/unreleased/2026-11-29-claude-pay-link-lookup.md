## 2026-11-29 — Payment links resolve by payment id

- **What changed:** `/api/pay?ref=` links now carry the payment's own id and open exactly that payment while it is pending. All three places that create these links use it: new checkouts and reused pending checkouts (`lib/bot/flows/shared/payment.ts`) and Stripe recurring setup (`lib/bot/flows/payment.flow.ts`). Unused code removed. A link that does not open redirects to `/payment-success?error=link-expired`; what that page says is a separate change.
- **Recurring setup:** the link is sent, and the subscription recorded, only after its payment row is saved. Otherwise the customer gets the existing "try again or cancel" message.
- **Owner decision (2026-11-29):** links sent before this release stop opening. The customer asks in the WhatsApp chat for a new one. A reference that is not a payment id sends no lookup. A failed lookup is logged by error code only and the link does not open.
- **Not changed:** 302 redirects, checkout host allow-list, Paystack access-code and Stripe fallbacks, the request limit, `result.reference` ("I've paid"), channel persistence, both custody routes, webhooks. No migration.
- **Tests:** `lib/__tests__/pay-link-exact-id.test.ts` (real route, producers and Supabase client; asserts the requests sent; recurring setup whose payment row is not saved). Four existing suites updated for the new link format.
- **What could break:** links sent before the release do not open. After a revert, links already sent with an id do not open, so keep the id lookup when reverting.
