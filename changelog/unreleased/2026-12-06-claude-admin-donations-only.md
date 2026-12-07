## 2026-12-06 — Admin: Giving-category shops' normal records visible to support and operations; only donations hidden

- **Decision (Owner, 2026-12-06): "Yes, hide only donations (Recommended)".** On Payments, Bookings, Customers, paid amounts and quick search, support and operations see a church's (mosque's, NGO's, crowdfunding org's) normal records. Only donations are hidden there, using the same markers as the generic query route (#1272).
- **What changed:**
  - **Server routes:** `app/api/admin/{payments,bookings,customers,paid-summaries,search}/route.ts` no longer hide a Giving-category shop's records, or records whose shop is unknown, for support and operations. They hide only donations at every shop:
    - a campaign payment (`campaign_id`);
    - a booking for a giving service, and its payment;
    - donor-only accounts. An account counts as a customer only through activity that is not a donation.
  - **Unknown shops:** a record whose shop can't be found is no longer hidden. The donation markers are on the record itself, not the shop.
  - **Pages:** the Bookings and Payments pages no longer hide Giving-category shops for support and operations, because the server already leaves donations out. Admin's Bookings page and admin's and finance's Payments pages are unchanged; they still leave those shops to the Giving page.
  - **Helpers:** `lib/admin-giving-scope.ts` drops `hiddenShopIds` and `isGivingCategory`, which are no longer used.
- **Codex P2s from #1272:** these were committed before #1272 merged but not pushed, so they ship here.
  - The generic query route keeps ordinary order and invoice payment notices visible (`metadata.payment_id`). Only donation notices (type 'payment', no booking, no `metadata.payment_id`) are hidden at shops that have or had crowdfunding.
  - Quick search's one-by-one customer check reads up to 20 pages, so a customer with many donations before a normal payment is still found.
- **Tests:**
  - Role tests per route: a church's normal booking, stay, payment, Paid figure and customer are visible to support and operations, and its tithe and crowdfunding gift are not. Admin and finance are unchanged.
  - New `admin/src/__tests__/giving-shops-normal-records.test.tsx` covers the two pages.
- **What could break:** support and operations now see Giving-category shops' normal records on these pages. Donations stay hidden, by the same markers. Pay-link and QR payments still have no donation marker, so they stay visible (already accepted).
