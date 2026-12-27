## 2026-12-27 — Directory: proper feature names and "1 service"

**What changed**
- Feature tags on the Directory page always show a proper name. "appointment" now reads "Appointments". Eighteen other features had the same problem (for example `table_reservation`) and now show the name the dashboard uses.
- The services button says "View 1 service" for a shop with one service, and "View 2 services" for more.

**Files**
- `app/(marketing)/directory/DirectoryClient.tsx`
- `app/(marketing)/directory/__tests__/directory-permanent-links.test.tsx`

**Affects**
- The words on the Directory's business cards. The names the page already had, such as "Bookings" and "Online Orders", stay the same. Which businesses and features are listed does not change.

**What could break**
- Renaming a feature in `shared/capabilities.ts` now also renames its Directory tag, unless the page has its own name for it.
