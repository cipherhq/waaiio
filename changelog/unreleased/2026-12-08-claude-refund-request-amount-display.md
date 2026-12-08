## 2026-12-08 — Refund request amounts shown at their real value and in their own currency

**What changed:** In `lib/bot/handlers/refund-request.ts`, the customer's WhatsApp list of payments and the shop owner's "New Refund Request" email (with its dashboard notice) showed a non-taxed payment at one hundredth of its value, always with the naira sign. For example, ₦5,000 showed as "₦50" and $20 as "₦0.20". `payments.amount` is stored in major units (the gateways multiply by 100 to charge, `lib/payments/paystack.ts`), and the code divided it by 100 again. It also passed a currency code to `formatCurrency`, which takes a country code, so every currency fell back to naira. Both places now show the amount as stored, in the payment's own currency, with that currency's local symbol (₦5,000, $20, £15.50). Taxed payments were already right and are unchanged.

**Files:**
- `lib/bot/handlers/refund-request.ts`
- `lib/bot/__tests__/refund-request-amount-display.test.ts` (new)

**What it affects:** display only, on both payment routes (merchant-connected and Waaiio-owned): the handler has no route-specific code. The refund request still stores the same amount, and refunds, fees and payouts are unchanged.

**What could break:** a payment with no currency recorded is still shown as naira, the same fallback the handler already stores in the session. This is unchanged.
