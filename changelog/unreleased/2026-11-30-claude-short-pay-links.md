## 2026-11-30 — Payment links use a 22-character code

- **What changed:** new `/api/pay?ref=` links carry the payment's id as a 22-character code (letters and digits, case-sensitive) instead of the 36-character id. All three places that create these links use it: new checkouts and reused pending checkouts (`lib/bot/flows/shared/payment.ts`) and Stripe recurring setup (`lib/bot/flows/payment.flow.ts`). `app/api/pay/route.ts` opens both forms. The encode and decode are in `lib/payments/pay-link-code.ts`.
- **Owner decision (2026-11-30):** 22-character code; links sent since Release 6 (36 characters) keep working.
- **Format:** the id's 128 bits in base 62, always 22 characters. It has no `-` or `_`, so WhatsApp formatting and link detection have nothing to change. Each id has exactly one code; any other length, character or out-of-range value sends no lookup.
- **Not changed:** exact match on payment id and pending status, 302 redirects, checkout host allow-list, Paystack access-code and Stripe fallbacks, the request limit, error logging, `result.reference` ("I've paid"), both custody routes, webhooks. No migration.
- **Tests:** `lib/payments/__tests__/pay-link-code.test.ts` (new) and `lib/__tests__/pay-link-exact-id.test.ts`; existing suites updated for the new link format.
- **What could break:** after a revert, links already sent with a 22-character code do not open, so keep the decode in the route when reverting.
