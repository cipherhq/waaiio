## 2026-12-04 — Read-only staff data service for the admin panel (admin redesign step 1, PR-1a)

- **What changed:** Two new read-only admin routes serve data to every staff role that may open the page, instead of the admin browser reading tables that only full admins can read (support and operations saw empty lists and "Paid 0"):
  - `POST /api/admin/paid-summaries` (`app/api/admin/paid-summaries/route.ts`, `lib/admin-paid-summary.ts`) returns the paid amount per booking, stay or order (1–100 ids). It uses the canonical rule from `lib/payments/entity-balance.ts`: successful payments minus refunds, per currency, with fully refunded payments flagged and payments with no currency kept apart (`unknown_currency_paid`). It reads every page of payments. Roles: admin, support, operations; finance sees payments through the Payments page in a later step. It only reads `payments`, with a fixed field list (no metadata).
  - `GET /api/admin/bookings` (`app/api/admin/bookings/route.ts`, `lib/admin-staff-read-fields.ts`) returns Bookings page rows (bookings and property stays), with fixed field lists, shop currency taken from the `countries` table, 999 rows per kind per page (`?offset=`), and a `truncated` flag that works under the database's 1,000-row cap. Roles: admin, support, operations.
  - Operations can now read the Customers page data (`/api/admin/customers` GET and `/api/admin/customers/suspension` GET), view only, as `ADMIN_PERMISSIONS` already intended (Owner decision O3, 2026-12-04). Blocking and unblocking stay full-admin only.
- **Not changed:** no migration, no RLS change, no admin page change (the pages switch to these routes in the next step). Every money action (refunds, payouts, subscriptions, recurring, tier, fee bank) stays full-admin only.
- **Tests:**
  - `lib/__tests__/admin-staff-read-service.test.ts` (61). The mock caps responses at 1,000 rows, as PostgREST does. Covers:
    - the role matrix, with aal1, invalid and absent sessions refused;
    - the same fixed fields for each role, and paging;
    - limits, inherited body keys rejected, and failures;
    - the paid rule, including multi-page reads and parity with `getEntityBalance`;
    - a source check that the routes only read;
    - the Customers GET role matrix (O3).
  - `lib/__tests__/admin-money-routes-staff-refusal.test.ts` (74): support, finance and operations are refused by 16 money routes; support and operations are refused by 5 payout reads. A control check confirms a full admin gets past each role check; it was shown to fail when one route's role was broken on purpose.
  - `lib/__tests__/admin-staff-read-columns-db.test.ts` (8): the listed columns exist in the schema built from every migration. Its own full-replay CI step (`.github/workflows/ci.yml`) requires 8 passed and 0 skipped.
  - Customer suspension and email-block route tests: operations may now read.
  - `admin-cors-routes.test.ts`: the new routes are added.
- **Could break:** nothing calls the new routes yet. Operations staff can now see customer names, phones and block lists on the Customers page (view only).
