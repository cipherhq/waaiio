# waaiio.shop — domain setup & web-shop routing plan

Status: **PLAN ONLY** (infra inspected 2026-12-24). No DNS changed, no domain added
to Vercel, no routing code written. The routing-code move is **deferred** until the
product-slug PR (branch `claude/product-slug-urls`) merges — that session owns
`app/s/**` and the `siteUrl()` / `canonicalPublicOrigin()` helpers, so this plan does
not touch them.

Owner bought `waaiio.shop` (Namecheap) and wants the web shop served from it
eventually. The shop pages (`/s/<store>` and `/s/<store>/<product>`) are merged but
not yet released.

---

## 1. Current infrastructure state (verified via Vercel MCP, 2026-12-24)

**Vercel project `waaiio`** (`prj_QkvBTiDA905GHTwX5DQCJVyZzd9d`, team `team_AEcg69CktrGEptXDznpae8Rp`) serves:

| Domain | Role |
| --- | --- |
| `www.waaiio.com` | canonical serving domain (verified) |
| `waaiio.com` | apex — 301 redirect → `www.waaiio.com` |
| `blowded.vercel.app` | default Vercel domain |

**`waaiio.shop` findings:**

- **Not** registered in the Vercel team account — `list_domains` returns empty.
- **Not** attached to the `waaiio` project (or any project in the team).
- `get_domain_config("waaiio.shop")` reports:
  - `misconfigured: true`, `serviceType: "external"`
  - current authoritative nameservers: `a/b/k/l.gmoregistry.net` (the `.shop`
    registry's default nameservers — DNS is **not** yet pointed at Vercel, and not
    obviously on Namecheap BasicDNS either; Owner should confirm the DNS host inside
    the Namecheap dashboard).
  - Vercel's recommended records for this domain:
    - **A** (apex) → `76.76.21.21`
    - **CNAME** (subdomain) → `cname.vercel-dns.com.`

**Conclusion:** two things are missing before `waaiio.shop` can serve anything:
1. the domain must be **added to the `waaiio` Vercel project**, and
2. **DNS at Namecheap** must point `waaiio.shop` at Vercel.

Neither has been done. DNS alone will not serve the site until the domain is added
to the project, and the project domain stays "unverified" until DNS resolves to
Vercel — the two steps reinforce each other but can be done in either order.

---

## 2. DNS the Owner needs to apply at Namecheap

> ⚠️ Requires Owner go-ahead (production DNS). Proposed, not applied.

Pick **one** of the two approaches.

### Option A — keep DNS at Namecheap, add records (recommended, least blast radius)

Leave the registrar/DNS where it is and add host records so only `waaiio.shop`
points at Vercel. In Namecheap → Domain → *Advanced DNS*:

| Type | Host | Value | TTL |
| --- | --- | --- | --- |
| A Record | `@` | `76.76.21.21` | Automatic |
| CNAME Record | `www` | `cname.vercel-dns.com.` | Automatic |

Notes:
- The apex (`@`) must be an **A record** — classic DNS cannot CNAME an apex.
  Namecheap BasicDNS does not offer ALIAS/CNAME-flattening, so the A record to
  `76.76.21.21` is the apex path. (If the shop should live on `www.waaiio.shop`
  instead of the bare apex, the CNAME row is what matters and the apex A record can
  just redirect.)
- Decide apex-vs-www canonical and make the other 301-redirect to it, mirroring the
  existing `waaiio.com → www.waaiio.com` setup. For consistency with the main site,
  recommend **apex `waaiio.shop` as canonical** for the shop (shorter, matches the
  "waaiio.shop" brand), with `www.waaiio.shop` redirecting to it — but this is an
  Owner wording/branding call.

### Option B — delegate the whole zone to Vercel

At Namecheap set custom nameservers to Vercel's and let Vercel manage all DNS:
`ns1.vercel-dns.com`, `ns2.vercel-dns.com`. Heavier (moves the entire zone, affects
email/other records if any exist on `waaiio.shop`), so only pick this if the Owner
wants Vercel to own the zone. Option A is preferred.

### Required first step either way — add the domain to the Vercel project

`add_project_domain` on project `waaiio` with name `waaiio.shop` (and
`www.waaiio.shop`). This is a production-config change; **not done** — awaiting
coordinator/Owner go-ahead. It is non-destructive (an unverified domain simply sits
idle until DNS resolves), and can be applied via the Vercel connector the moment it
is authorized.

---

## 3. Routing move (deferred — needs `claude/product-slug-urls` merged first)

The shop currently lives under path `/s/<store>` and `/s/<store>/<product>` on
`www.waaiio.com`. The goal is for `waaiio.shop` to serve the shop.

### 3.1 How requests to `waaiio.shop` should map to the shop

Two candidate strategies:

- **(Recommended) Host-based rewrite in `middleware.ts`.** The existing middleware
  matcher already runs on effectively every path
  (`/((?!_next/static|_next/image|favicon.ico|...).*)`), so it is the natural place.
  On a request whose `Host` is `waaiio.shop` (or `www.waaiio.shop`), internally
  **rewrite** the URL so the app renders the shop route:
  - `waaiio.shop/<store>`            → `/s/<store>`
  - `waaiio.shop/<store>/<product>`  → `/s/<store>/<product>`
  - `waaiio.shop/` (bare)            → a shop landing/index (decide: directory of
    shops, or a marketing page — **Owner product decision**).
  A rewrite (not redirect) keeps the clean `waaiio.shop/<store>` URL in the address
  bar while reusing the existing `app/s/**` pages unchanged. The host check must be
  explicit and must **not** disturb `www.waaiio.com` routing, the staging bypass, or
  any `/m/`, `/b/`, `/api/`, dashboard or admin paths.

- **(Alternative) Redirect from `www.waaiio.com/s/*`.** Simpler but changes the
  user-visible URL and is better suited to the *old-link* strategy below, not to
  serving the shop as the primary home.

### 3.2 Canonical / OG URLs

Today both helpers default to `https://www.waaiio.com`:
- `siteUrl()` in `app/s/[slug]/load.ts` → `process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'`
- `canonicalPublicOrigin()` in `lib/url.ts` → same default (and normalizes the
  `waaiio.com` apex to `www`).

`app/s/[slug]/page.tsx` builds `alternates.canonical` and `openGraph.url` from
`${siteUrl()}/s/${slug}`.

When the shop moves to `waaiio.shop`, the shop pages' canonical + OG URLs should
point at the shop domain, e.g. `https://waaiio.shop/<store>` (final shape depends on
the product-slug PR's URL scheme and whether apex or www is canonical). Because the
same `app/s/**` pages may still be reachable on `www.waaiio.com` during transition,
**canonical must be the shop-domain URL** to avoid duplicate-content splitting.
Options for implementing this cleanly once product-slug lands:
- add a shop-specific origin (e.g. a `shopOrigin()` helper or a
  `NEXT_PUBLIC_SHOP_URL` env) rather than overloading `NEXT_PUBLIC_APP_URL` (which
  is used for `/m/` links, payment links, etc. and must stay `www.waaiio.com`), **or**
- derive the canonical from the request host inside the shop route.
  → This is the main coordination point with `claude/product-slug-urls`, which is
  actively editing exactly these files. **Do not edit until it merges.**

### 3.3 Old-link strategy for existing `www.waaiio.com/s/*`

Once `waaiio.shop` is canonical, keep old links working:
- Add a **301 redirect** from `www.waaiio.com/s/<store>[/<product>]` to the
  equivalent `waaiio.shop/...` URL (in `middleware.ts` or `next.config` redirects),
  preserving the path and any product slug from the product-slug PR.
- Keep the redirect permanent so search engines and shared links transfer.
- Verify WhatsApp share links are unaffected: shop/merchant share links use
  `waaiio.com/m/<BOTCODE>` (per standing decision), **not** `/s/`, so they are
  independent of this move — but double-check no code builds `/s/` links off
  `canonicalPublicOrigin()` before flipping canonical.

### 3.4 Dependency & sequencing

1. **Blocker:** `claude/product-slug-urls` PR merges (it changes `/s/` product pages
   and the canonical/`siteUrl()` logic). Until then, no `app/s/**` or helper edits.
2. Owner go-ahead to add `waaiio.shop` to Vercel + apply Namecheap DNS (§2).
3. After DNS verifies and product-slug has merged: implement the host rewrite
   (§3.1), shop-domain canonical/OG (§3.2), and the old-link redirect (§3.3) in one
   surgical PR, with the usual two reviews + changelog fragment + Owner release gate.
4. Decide the bare-`waaiio.shop/` landing behaviour (**Owner product decision**).

### 3.5 Owner product decisions to confirm before coding

- Canonical host for the shop: apex `waaiio.shop` vs `www.waaiio.shop`.
- What `waaiio.shop/` (no store) shows: shop directory vs marketing redirect.
- Whether `www.waaiio.com/s/*` should 301 to `waaiio.shop` or keep serving.
