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
all of which call this route without a business id and rely on the cookie.

**Whether that 30-second cache window exists at all is unproven.** An earlier version of
this entry stated it as a fact; it is not one. `middleware.ts:388-389` sets
`Cache-Control: no-store` on every `/api/` path, and this route is inside the middleware
matcher, so the route's own `private, max-age=30` directive is very probably never
delivered. Two independent reviews of #1582 found this: one with a probe route locally,
one by tracing the framework, which lets middleware's directive win while preserving
`Vary`. Classification: **confirmed locally by code trace and probe, production
behaviour unverified** — on the hosting platform that header merge happens
platform-side and is not inspectable read-only.

The `Vary: Cookie` header is correct either way: inert while middleware's `no-store`
wins, and the load-bearing protection against serving one shop's alerts to an owner who
has switched to another the moment that middleware rule is narrowed, this route is
excluded from it, or the platform's merge changes. It should not be removed because the
directive beside it looks inert.

**What could break**

Nothing in behaviour. If the route's directive ever does reach a browser, `Vary` keys on
the whole `Cookie` header, including the Supabase auth cookies that rotate on refresh, so
that private cache would hit less often — accepted deliberately, since a stale list of the
wrong shop is the failure #1574 set out to remove. The alternative, passing `business_id`
from the dashboard context in all four callers, stays available; the route already honours
that parameter. No change to how alerts are written, no migration.
