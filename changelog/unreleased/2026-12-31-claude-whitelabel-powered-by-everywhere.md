## 2026-12-31 — White-label shops show no "Powered by" on web pages, emails, receipts and PDFs

**What changed:** A shop's own white-label switch (`businesses.is_whitelabel`) now hides "Powered by Waaiio" on every surface that decided from the plan alone, the same way it already does for WhatsApp menus and texts (Owner rule 2026-11-05: white-label accounts never show Powered by). No plan is white-label, so before this change a white-label shop still showed the line on these surfaces. A shop that is not white-label looks exactly as before.

- New `isBusinessWhiteLabel(tier, is_whitelabel)` in `lib/whitelabel.ts` (the switch wins over the plan when known, the rule the menus already use). `getPoweredByHtml` takes the switch too.
- **Web pages:** payment success, receipt, ticket, stay, contract signing, waiver and event-invite pages. Their APIs (`contracts/[token]`, `invite-details/[id]`, `stays/[code]`, `tickets/verify/[code]`, `waivers/[token]`, the payment-success resolver) now also return the switch.
- **Emails:** signed-contract copy, signed waiver, invoice overdue reminder, recurring-setup reminders, charge failed, event invite, invite opt-in, broadcast form emails, customer links, ticket email, and the merchant alerts from feedback, polls, surveys, chat hand-off, keyword hits, reservation cancellations and refund requests.
- **Receipts, invoices and PDFs:** receipt PDFs (web shop, generator, direct, after payment), the receipt image, invoice PDF, public invoice page, invoice email and ticket PDFs. The dashboard QR poster too.
- **Places that also hid the line for the Premium plan** (`subscription_tier === 'business'`, or any paid plan on the invoice email) keep that rule, and now hide it for white-label shops as well.
- **WhatsApp:** the executor's fallback business lookup now loads `is_whitelabel`. Loyalty redemption, payment and reservation confirmations use the translated `greeting.powered_by` line instead of hard-coded English; the English text is unchanged.

**Files:** `lib/whitelabel.ts`, the routes and pages above under `app/`, `lib/bot/` (service, flows, handlers), `lib/payments/{send-confirmation,notify-charge-failed,payment-success-resolver}.ts`, `lib/receipts/generate-direct.ts`, `lib/pdf/ticket-generator.ts`, `lib/customer-links.ts`, `lib/refund-requests/reject-customer-notice.ts`, and the new test `lib/__tests__/whitelabel-powered-by-everywhere.test.ts`.

**What could break:** queries now also select `is_whitelabel` (a column since migration 001, NOT NULL, default false). Tests that mock an exact select string would need the new column. Pages and emails that always show "Powered by" with no check (for example the check-in, pay-link, form, order and booking pages, and the partner and sign-in emails) are unchanged; that is a separate follow-up.

**Review follow-up (Graphify on #1754):**
- The signed-contract, signed-waiver and failed-payment emails, and one event-invite branch, wrote their own "Powered by Waaiio" or "— Waaiio" line into the body, which the wrapper cannot hide. Those lines now follow the switch.
- The same applies to the merchant "contract signed" and "new waiver" emails in those two routes.
- Donation receipts now read the switch instead of a hard-coded `false`.
- Two guard tests cover both cases.
