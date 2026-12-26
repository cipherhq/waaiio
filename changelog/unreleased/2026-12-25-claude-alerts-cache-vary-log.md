## 2026-12-25 — Dashboard alerts: cache keyed on the selected shop, and a logged shop lookup

Follow-up to #1574, which made `/api/dashboard/alerts` serve the shop the owner has
selected rather than an arbitrary one. Two non-blocking points from that review.

**What changed**

- `app/api/dashboard/alerts/route.ts` — the GET response now carries `Vary: Cookie`
  beside its existing `Cache-Control: private, max-age=30, stale-while-revalidate=60`.
  Which shop the response describes depends on the `waaiio_business_id` cookie while
  the URL stays the same, so the cached entry has to be keyed on that cookie.
- `app/api/dashboard/alerts/route.ts` — the owner's own shop lookup no longer discards
  its `error`. A failed lookup is logged like every other failure in the file.
- `lib/__tests__/dashboard-alerts-selected-shop.test.ts` — two tests: the GET response
  carries both headers, and a failed shop lookup is logged. Both fail without the change.

**What it affects**

The notification bell, the alert banner, the unread-count hook and `/dashboard/alerts`,
all of which call this route without a business id and rely on the cookie. After a shop
switch (which re-renders rather than reloading the page) the browser's private cache
could serve the previous shop's alert list for up to 30 seconds; it no longer can.

**What could break**

Nothing in behaviour. `Vary` keys on the whole `Cookie` header, including the Supabase
auth cookies that rotate on refresh, so the 30-second private cache will hit less often
than before — accepted deliberately, since a stale list of the wrong shop is the failure
#1574 set out to remove. The alternative, passing `business_id` from the dashboard
context in all four callers, stays available if cache hit rate ever matters; the route
already honours that parameter. No change to how alerts are written, no migration.
