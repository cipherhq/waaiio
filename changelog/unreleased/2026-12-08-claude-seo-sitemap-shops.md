## 2026-12-08 — Sitemap lists active shops' booking pages again

**What changed:** `app/sitemap.ts` filtered shops on `businesses.is_active`, a column the `businesses` table does not have (the migrations give it `status`: pending, active or suspended). So the shop query failed, the error was ignored, and the live sitemap.xml had no /b/<slug> booking pages at all. The query now asks for `status = 'active'` and `messaging_suspended = false`, as the Owner decided on 2026-12-08: every active shop, including shops hidden from /directory, and never a suspended shop. A failed events or shops query is now logged as `[sitemap] … query failed`, and the static pages still go out. New test: `lib/__tests__/sitemap-shops.test.ts`.

**What it affects:** sitemap.xml only. Up to 500 shop booking pages are listed, newest first. The event part of the query is unchanged.

**What could break:** Nothing functional. Search engines will start crawling shop booking pages. The /b page already shows only `status = 'active'` shops through `businesses_public`, so every listed URL opens a real page.
