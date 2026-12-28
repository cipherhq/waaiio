## 2026-12-28 — Payment fee before paying: review follow-ups to #1633

**What changed**
- Quote acceptance (WhatsApp): when the payment carries a payment fee, the line being paid now (the deposit, or the total) is the one replaced by Price / Fees / Total to pay. Before, the last line with the same amount was replaced, so on a 50% deposit, where deposit and balance are equal, "Balance due" was replaced instead of the deposit. No line, no change, as before.
- Pay-link page: the error box is announced to screen readers (`role="alert"`), and the fee and total, which change as a customer types an open amount, sit in a polite live region.
- The pay-link fee preview now answers nothing where the pay route would refuse the payment: a business that is not active, or a shop with itemized tax (or whose tax setting cannot be read).
- The fee writer reads a sale's tax record only for the shop the payment is for (defence in depth).
- CI checks `customer-fee-display.test.ts` by exact count, with no skips, and the pay-link count is now 19.

**Files**
- `lib/bot/handlers/quote-response.ts`, `lib/tax/__tests__/quote-acceptance-handler.test.ts`
- `app/pay/[token]/page.tsx`, `lib/__tests__/customer-block-pages.test.tsx`
- `app/api/pay-link/[token]/fee/route.ts`, `lib/__tests__/customer-fee-pay-link.test.ts`
- `lib/payments/customerFeeWriter.ts`, `lib/__tests__/customer-fee-writer.test.ts`
- `.github/workflows/ci.yml`

**Affects**
- Only payments carrying the payment fee, which none do yet (the feature is off everywhere), plus two screen-reader attributes on the pay-link page.

**What could break**
- Nothing visible while the fee is off. The fee preview does two more reads per request (it was already rate-limited).
