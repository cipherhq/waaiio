## 2026-12-08 — SEO follow-ups: share cards link to their own page, sitemap logs and encodes

**What changed:**
- `app/(marketing)/layout.tsx` no longer sets `openGraph.url`. Marketing pages without their own `openGraph` inherit the layout's, so about 15 pages (/about, /features, /pricing, /terms and so on) had share cards whose link pointed at the home page. Without the fixed url, a shared link is the page's own. Pages that set their own `openGraph.url` (home, blog posts, data-deletion) are unchanged.
- `app/sitemap.ts`: an error thrown while building the shop and event entries is now logged (`[sitemap] dynamic pages failed:`) instead of silently dropped. Shop and event slugs are URL-encoded in their `/b/` and `/e/` links.
- `lib/__tests__/seo-metadata.test.ts` now finds the marketing pages from the files on disk instead of a hand-kept list. A new marketing page without its own canonical (unless it is noindex), or with a share-card url that is not its own, fails the test. It also checks the home, data-deletion and blog-post canonicals. `lib/__tests__/sitemap-shops.test.ts` covers the thrown-error log and the slug encoding.
- Corrected the 2026-12-08 SEO changelog note on how titles are inherited.

**What it affects:** the `og:url` tag of marketing pages without their own share-card settings (it is now absent, so sites that build share previews use the page's address), and the sitemap's shop and event links when a slug has characters that need encoding.

**What could break:** Nothing functional. Encoding leaves letters, digits and hyphens as they are, so links for such slugs (event slugs are generated that way) are unchanged.
