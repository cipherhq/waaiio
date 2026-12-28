## 2026-12-28 — Customers see the payment fee before they pay (fee pass-on 6e)

**What changed**
- When a payment carries the payment fee passed on to the customer, the customer now sees, before paying, the block the Owner chose on 2026-12-28: "Price", "Fees", "Total to pay" and the line "The fees cover the cost of paying online." The block takes the place of the message's own amount line, so the sale shows once and there is one total (Owner's option A). Where a message offers paying online and bank transfer side by side, the amount line becomes "Price" and the fees and total to pay sit under the online option only, as a bank transfer never carries them. Web pages and emails do the same: the "Total", "Amount" or balance row becomes "Price". With no fee line every page and message is exactly as before, which is every payment today: no country is open.
- `initializePayment` now hands back the sale, the fee and the total its payment row charges (`customerFee`), and each message that sends a payment link adds the lines only when that is present: the bot checkouts (ordering, scheduling, reservations, tickets, payment), quote replies, catalogue orders, payment requests (WhatsApp and email), balance requests, and the balance reminder cron. Bot wording is in all eight bot languages (Twi, French and Spanish stay switched off, as today). English, Pidgin, French and Spanish say "Fees"; Yoruba, Igbo, Hausa and Twi keep the approved "payment fee" words until the Owner confirms their "Fees" wording.
- Web shop checkout: the price check returns `paymentFee` and `totalToPay` for card payments, the page shows them, and the checkout sends back the total it showed. If the payment would charge a different total, the page shows the new total and asks before opening the payment page.
- Payment links: a new public `GET /api/pay-link/[token]/fee` returns the fee and total for the amount on screen (amounts only), re-asked as the customer types on an open-amount link. The pay route refuses with `409 TOTAL_CHANGED`, before creating anything, a total the page did not show. With a fee line, a fixed link must be paid at its exact amount; the old one-unit slack stays for payments with no line.
- Saved cards: the offer shows the fee and names the total the card will be charged, and the charge refuses any other total before writing a row or calling the provider. The flow then falls back to a payment link, whose message shows the new total. If the offer cannot work the fee out, it shows the plain offer; the charge still refuses any total other than the one shown.
- Invoices never carry a fee line, and an order or booking carries one only when it has no tax record. Both rules now live in the fee writer (`entity`), so every payment start and the saved-card charge apply them.

**Files**
- `lib/bot/flows/shared/payment.ts`, `lib/payments/customerFeeWriter.ts`, `lib/payments/customerFeeDisplay.ts` (new), `lib/payments/customerFeeLabels.ts` (new), `lib/bot/flows/flow-localization.ts`
- `lib/bot/flows/{ordering,scheduling,reservation,ticketing,payment,invoice,crowdfunding}.flow.ts`, `lib/bot/flows/shared/saved-card-flow.ts`, `lib/bot/handlers/quote-response.ts`, `lib/channels/catalog-order-handler.ts`
- `lib/payments/charge-saved.ts`, `lib/payments/saved-payment-adapter.ts`
- `app/api/web-shop/checkout/quote/route.ts`, `app/api/web-shop/checkout/route.ts`, `app/s/[slug]/checkout/page.tsx`
- `app/api/pay-link/pay/route.ts`, `app/api/pay-link/[token]/fee/route.ts` (new), `app/pay/[token]/page.tsx`
- `app/api/payment-request/send/route.ts`, `app/api/bookings/request-balance/route.ts`, `app/api/orders/request-balance/route.ts`, `app/api/cron/balance-reminder/route.ts`, `lib/email/templates.ts`
- Tests: `lib/__tests__/customer-fee-display.test.ts` (new), and new cases in `customer-fee-pay-link`, `customer-fee-writer`, `customer-fee-saved-card`, `web-shop-quote-route`, `web-shop-checkout-route`; `issue-393-payment-ux-parity` and `saved-card-pin-ux-regression` pass the new offer argument

**Affects**
- Customers only once an Owner opens a country and a shop switches the fee on. Until then nothing a customer sees changes, and the one new read per saved-card offer, pay-link preview or web quote is the shop's switch, which is off.

**What could break**
- A payment-link page that does not send `expected_total` while a fee line applies now gets `409 TOTAL_CHANGED` instead of a payment page (the shipped page sends it).
- A fixed-amount payment link with a fee line refuses an amount off by up to one unit, which it used to accept.
- `buildSavedCardOffer` now needs what the offer is for (category and sale), so the preview applies the same rules as the charge.
- Once a line applies, a message's amount line is found by its formatted amount; a message that states the sale in some other form gets the block added at the end instead, so the sale could then show twice.
