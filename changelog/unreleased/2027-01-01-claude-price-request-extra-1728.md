## 2027-01-01 — A "Price Request" product extra now sends a price request instead of a dead end (#1728)

**Owner decision (2026-12-31, "Turn it into a request"):** when a customer on WhatsApp picks a product extra whose price type is "Price Request" (`quote`), the order goes to the shop as a price request. The shop replies with a price, then the customer pays.

**What changed (`lib/bot/flows/ordering.flow.ts`):**
- **Order summary step (`review_order_summary`):** the extra check the step already runs now also reads each extra's `price_type`. When an extra in the cart is `quote`-priced:
  - the fixed-price check (`quoteOrderTax`), which the order authority refuses for such extras, is skipped;
  - the customer sees the existing "Get a price" and "Edit Order" buttons, which lead to the existing `submit_quote_request` step (it writes `quote_requests` and alerts the merchant);
  - one new English line explains this (wording approved by the Owner on 2027-01-01): "💬 Some extras are priced by the shop. Submit a price request and they'll send you a price:".
  - A typed "confirm", "yes" or "done" on that summary sends the price request. It no longer tries to place a fixed-price order.
- **Adding an extra (`select_addons`):** adding a `quote`-priced extra sets `_has_quote_addon` on the session. Waaiio Delivery is then not offered, as already happens for negotiable extras.
- **New test:** `lib/bot/flows/__tests__/ordering-quote-extra-1728.test.ts`.

**What it affects:** only WhatsApp carts that hold a "Price Request" extra. Before this change those carts were stuck at "Your order details changed or could not be checked".

**Unchanged:**
- All other carts, custom orders and negotiable fixed-price extras.
- The order authority and the web shop (which still refuses such extras).
- Payments, fees and the `quote_requests` table. There is no migration.

**What could break:** a cart whose extra is switched to "Price Request" while the customer is checking out now goes to a price request at the summary. This is by design.
