## 2026-12-25 — Ahrefs Web Analytics on marketing pages

**What changed:** Added the Ahrefs Web Analytics script to the marketing layout, loaded after hydration via `next/script`. Owner set up an Ahrefs account on 2026-12-25 and asked for the site to be measured; Ahrefs' analytics is cookie-less and collects no personal data.

**Files:** `app/(marketing)/layout.tsx` (import + one `<Script>` tag); `middleware.ts` (Content-Security-Policy: `https://analytics.ahrefs.com` added to `script-src` and `connect-src` — without it the enforced CSP blocks the script and nothing is collected; caught in review); `app/(marketing)/privacy/page.tsx` (names Ahrefs alongside PostHog in the analytics bullets and the third-party table; exact wording Owner-approved 2026-12-25).

**What it affects:** Public marketing pages only — the `(marketing)` route group. Dashboard, admin, bot webhooks and APIs are untouched. The `data-key` in the tag is Ahrefs' public site identifier, visible in page source on every site that uses Ahrefs, not a secret.

**What could break:** Nothing functional; the script is `afterInteractive`, so first paint and the critical path are unchanged. If Ahrefs' CDN is unreachable the tag fails silently — and if a later CSP change drops the `analytics.ahrefs.com` origin, collection silently stops again. The CSP widening is one exact origin in two directives; every other directive is untouched. Ahrefs' "verify installation" check will only pass once this reaches production in the next release; staging visits (rare) are also counted until/unless a host gate is added later.
