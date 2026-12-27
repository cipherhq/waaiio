## 2026-12-27 — Before payment the order is "Received", not "Confirmed"

Owner decision 2026-12-27, from the trace of the "Order Confirmed!" finding: before payment the order
message says the order is **received** — recorded, not paid for. "Order Confirmed!" stays for after the
money lands and for a free order, where nothing is owed.

Before this, `lib/bot/flows/ordering.flow.ts` built one message that opened with
`confirm.order_confirmed` ("✅ *Order Confirmed!*"), carried the pay link, and closed with
`ordering.auto_confirm` ("⚠️ Confirmation arrives automatically after payment") — so it announced a
confirmation and then promised one was still coming. The customer then saw the same heading again
after paying, because `lib/payments/send-confirmation.ts:619` sends `confirm.order_confirmed` for an
order payment, with nothing to tell the two apart.

**What changed.** `getOrderConfirmationMessage` (`lib/bot/flows/shared/templates.ts`) takes an optional
`titleKey`, defaulting to `confirm.order_confirmed`, so every existing caller is unchanged. The three
pre-payment call sites in `ordering.flow.ts` — dual online + bank transfer, online pay link, bank
transfer only — pass the dormant `ordering.order_received`, which already existed in all eight
languages with no product caller.

The Owner was asked whether that heading should keep the green tick the confirmed one had, and chose to
keep it (2026-12-27). The `✅ ` sits in the copy value, in all eight languages, where every other
heading in this phrase book carries its own tick (`confirm.order_confirmed`,
`payment.received_processing`), so the builder needs no special case. The words themselves are
unchanged, and `notification.catalog_order_received` — a different key, for the owner's alert — keeps
its value.

**Untouched on purpose:** the free-order call site (nothing is owed, so "Order Confirmed!" is true),
`send-confirmation.ts:619` (the genuine post-payment heading), and `ordering.auto_confirm`, whose line
is still true and now follows "Order Received!".

**Affects:** the message a customer gets after tapping "Confirm Order ✅" on any paid order, in all
eight bot languages. It now opens "✅ *Order Received!*" instead of "✅ *Order Confirmed!*", and the rest
of the message — reference, items, total, pay link, and the line promising the confirmation to come —
is unchanged.

**Could break:** a caller that relied on the heading being fixed. `lib/bot/__tests__/order-received-before-payment.test.ts`
guards three things — the builder's behaviour in each of the eight languages, the tick on the heading, and the rule that any
call glued to the pay link must ask for the received heading. Restoring the old heading at the pay-link
site fails it, and so does the builder ignoring `titleKey`.
