## 2026-11-28 — Faster WhatsApp ordering: quantity buttons and Today's Menu first

**What changed:**
- **Quantity buttons** (`lib/bot/flows/ordering.flow.ts`, `select_quantity`): the "How many?" question now comes with reply buttons for the three smallest allowed quantities. That is 1 · 2 · 3, or the minimum order and the two numbers after it. The buttons never go above the stock left (counting what is already in the cart). With nothing left, the question is plain text as before. Each button id is the bare number, so a tap reaches `validate()` exactly like typing it. Typed quantities, including entity extraction, are unchanged.
- **Today's Menu first** (`browse_catalog`): when some, but not all, of what is on sale today is day-limited (weekly menu, M555 `available_days` / `available_from` / `available_until`, business timezone), the customer first sees a "Today's Menu" list of those items, with a "See full menu" row. That row opens the usual category or catalog view, unchanged. A new cart offers Today's Menu again. The Today's Menu list pages past 10 rows like the other lists.
- New English copy (`lib/bot/flows/flow-localization.ts`): `ordering.todays_menu`, `ordering.todays_menu_body`, `ordering.todays_menu_button`, `ordering.see_full_menu`, `ordering.see_full_menu_desc`. Other languages fall back to English.
- Tests: `lib/__tests__/ordering-qty-buttons-todays-menu.test.ts` (real FlowExecutor). `ordering-product-gallery.test.ts` AC3 now expects the question as a buttons message.

**What it affects:** the WhatsApp ordering flow only. Nothing else changes: shops with no day-limited item on sale today, shops where every item on sale today is day-limited, and lists narrowed by a named dish all keep the usual view. Quick-add, add-ons, checkout, payment and the next-steps menu are untouched.

**What could break:** after a wrong typed quantity, the product photo is sent again with the buttons (the executor re-sends interactive prompts on an error). Session keys `_today_menu_shown`, `_today_page` and `_full_menu` are new. If they were missing, the customer would only see Today's Menu again, never a wrong item.
