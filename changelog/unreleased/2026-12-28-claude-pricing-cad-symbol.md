## 2026-12-28 — Pricing page: Canadian prices show CA$, not a bare $

**What changed**
- On the public pricing page, plan prices now use the currency symbol set for each country in admin. Canada's prices read "CA$529" instead of "$529", so a visitor switching between the US and Canada can tell the two dollars apart.
- Nigeria, the US and the UK look exactly as before (₦, $, £). Only the symbol changes; the number format and every amount stay the same.
- If the pricing data has no symbol for a country, the page formats the price exactly as before.

**Files**
- `app/(marketing)/pricing/page.tsx`
- `lib/__tests__/marketing-country-pricing.test.tsx`

**Affects**
- The plan prices (monthly, quarterly and yearly) on the public pricing page only. Merchant dashboards, receipts, checkout and bot messages are not touched; they still write Canadian prices the local way ("$").

**What could break**
- A test that looks for a Canadian plan price as "$…" on the pricing page now needs "CA$…".
