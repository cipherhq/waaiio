## 2026-12-24 — Web storefront moves to waaiio.shop (config-gated), old /s/ links auto-forward

**What changed.** Added the routing and canonical-URL plumbing to serve every
shop's storefront from its own home, `waaiio.shop`, with clean URLs, while old
`waaiio.com/s/...` links keep working by permanent redirect. The whole feature
is gated on a new `NEXT_PUBLIC_SHOP_URL` env var: until it is set (which waits on
the Owner pointing DNS at waaiio.shop), nothing changes in production. The
WhatsApp share link is untouched — it stays `waaiio.com/m/<BOTCODE>`.

Target behaviour once enabled:
- `waaiio.shop/<store-slug>` and `waaiio.shop/<store-slug>/<product-slug>` serve
  the storefront (reusing the existing `/s/[slug]` routes and the product slugs
  from #1551).
- `waaiio.com/s/<slug>...` → 308 to `waaiio.shop/<slug>...` (path + query kept).
- `waaiio.shop/s/<slug>...` → 308 to the clean `waaiio.shop/<slug>...`.
- `waaiio.shop/` → the app home. Every other path on waaiio.shop (dashboard,
  marketing, `/m/`, `/api`, `/b`, `/e`, …) keeps serving the app; the clean-slug
  rewrite is a *fallback*, so it fires only for a path no real route matched.
- Storefront canonical / OpenGraph / JSON-LD URLs resolve to the clean
  waaiio.shop address, so there is one canonical address and no duplicate content.

**Which files.**
- `lib/shop/shop-url.ts` (new) — `shopOrigin()` and `publicShopUrl(slug, product?)`.
  The single source for the public storefront URL; the dashboard "show shop URL"
  display should import `publicShopUrl` so it picks up waaiio.shop automatically.
- `lib/shop/shop-domain-routing.mjs` (new) — pure `buildShopRedirects()` /
  `buildShopRewrites()` / `shopDomainConfig()` consumed by `next.config.mjs`
  (plain ESM so the config can import it at build time; never bundled into the app).
- `next.config.mjs` — wires in `redirects()` and `rewrites()` from the builder.
- `app/s/[slug]/page.tsx`, `app/s/[slug]/[product]/page.tsx` — the canonical /
  OG / JSON-LD URL lines now use `publicShopUrl(...)`. Only the metadata/JSON-LD
  URL expressions changed; the render bodies are untouched.
- `lib/shop/__tests__/shop-url.test.ts`, `lib/shop/__tests__/shop-domain-routing.test.ts`
  (new).

**What it affects.** Storefront SEO/canonical URLs and the public address of the
web shop. Routing is host-scoped to the production app/shop hosts, so preview,
staging and localhost never match even if the env var leaks in. The security
middleware is not touched.

**What could break.** Nothing until `NEXT_PUBLIC_SHOP_URL` is set: with it unset,
`publicShopUrl` returns exactly the old `<app>/s/<slug>` form and the redirect/
rewrite builders return empty sets (verified by tests and the unchanged existing
storefront page tests). After it is set, canonical/OG/JSON-LD URLs change host,
and `/s/...` on waaiio.com starts 308-redirecting — intended, and only live once
DNS and the env var are in place (both an Owner step). Dashboard share-link UI
and FeaturesTab copy still build `window.location.origin + /s/<slug>`; switching
those to `publicShopUrl` is a follow-up owned by the web-shop on/off session, so
the merchant-facing "share your store" link is not yet on waaiio.shop.
