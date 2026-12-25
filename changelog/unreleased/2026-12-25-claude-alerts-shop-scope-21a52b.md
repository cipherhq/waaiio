## 2026-12-25 — Dashboard alerts follow the shop the owner has selected

**What changed:** `/api/dashboard/alerts` now serves, and marks read, the alerts of the shop the
owner has selected in the dashboard switcher. It resolves the shop the same way the dashboard
layout does: the `waaiio_business_id` selection cookie when the owner still has that shop,
otherwise their newest active or pending one. It also accepts an explicit `business_id`
(query string, or `businessId`/`business_id` in the PATCH body), and refuses with 403 any id the
signed-in user does not own.

**Files:**
- `app/api/dashboard/alerts/route.ts` — one shared resolver used by both GET and PATCH, replacing
  the previous `.eq('owner_id', …).limit(1).maybeSingle()` with no ordering and no business id.
- `lib/__tests__/dashboard-alerts-selected-shop.test.ts` — new: expected-allow (selected shop,
  explicit owned id, single-shop owner, stale cookie falls back) and expected-deny (another
  owner's id refused, nothing read or written; unauthenticated refused before any lookup).

**What it affects:** the notification bell, the dashboard alert banner, the unread-count hook and
`/dashboard/alerts`, for owners with more than one shop. Those alerts previously came from
whichever shop the database happened to return first, and marking read applied to that same
arbitrary shop, so alerts for an owner's other shops were invisible on these surfaces. This
matters for the "refund needed" alert written when a guest cancels a paid booking (PR #1572).

**What could break:** nothing for single-shop owners — one owned shop resolves to the same row in
every branch. An owner whose selection cookie points at a shop they no longer have still falls
back to their newest shop, as the dashboard layout does. No table, migration or alert-writing
path changed; alerts are still read and written through the signed-in (RLS-bound) client, and a
business id from the query string, body or cookie is matched against the owner's own shops rather
than used in a filter on its own.
