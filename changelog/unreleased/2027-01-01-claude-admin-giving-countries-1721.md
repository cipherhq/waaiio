## 2027-01-01 — Admin Giving page loads again (#1721)

**What changed:** `app/api/admin/giving/route.ts`. Its `readIn` helper always sorted by `id`, but the `countries` table has no `id` column (its key is `code`, migration 016), so the countries lookup failed and the page showed "Could not load giving records" wherever giving or donation rows existed. `readIn` now takes the column to sort by (default `id`), and the countries lookup passes `code`. Every other lookup is unchanged.

**Tests:** `lib/__tests__/admin-giving-route-1105.test.ts` adds a case where sorting countries by anything other than `code` fails (as PostgREST does). It fails on the old code and passes with the fix.

**Affects:** only the admin Giving page's API (`/api/admin/giving`). No schema, money or bot change.

**What could break:** nothing expected; the other lookups keep sorting by `id`.
