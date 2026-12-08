## 2026-12-08 — Customer delete now clears order contact fields; email lookup skips orders

**What changed:** The `orders` table has never had `customer_email`, `customer_phone` or `customer_name` columns (checked against 002 and every later migration). Two places used them.
- `app/api/customers/delete/route.ts`: the orders step now sets `delivery_phone`, `delivery_address`, `pickup_address`, `dropoff_address` and `notes` to NULL on the shop's orders whose `delivery_phone` matches the customer's phone with or without "+" (Owner choice 2026-12-08). Totals, status, items, `custom_order_data`, the package fields and the `user_id` link stay. This step now runs first, and if it fails the route returns 500 instead of reporting success, before anything else changes, so the shop can try again.
- `lib/channels/send-or-email.ts`: `findCustomerEmail` no longer runs the orders query that could never find anything. It still checks customer profiles, then bookings, so its results are unchanged.
- New test: `lib/__tests__/customer-delete-order-fields.test.ts`.

**What it affects:** The shop's Customers → Delete action: after a delete, that customer's orders show no phone, address or note. Every `findCustomerEmail` caller does one less query.

**What could break:** Loyalty and customer-overview lookups that fall back to `orders.delivery_phone` no longer find a deleted customer's orders, as intended. A delete where the order update fails now shows an error in the dashboard instead of silently succeeding.
