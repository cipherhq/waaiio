## 2026-12-30 — Admin panel browser tests on staging (read-only)

- **What changed:**
  - New `e2e/admin-staging/admin-pages.spec.ts` and its config `e2e/admin-staging/playwright.admin-staging.config.ts` (#1699). They sign a dedicated staging QA admin in once (password, then the 2-step code worked out from its secret) and open 35 admin pages. Each page must show its heading, must not show "Access Restricted" and must throw no uncaught error. Further checks: client-side sidebar routing, no request towards production, and sign-out.
  - New `e2e/fixtures/admin-staging-guard.ts`:
    - The run only targets `https://admin-staging.waaiio.com`.
    - Browser requests may only go to admin-staging, the staging API and the staging Supabase project. Everything else is aborted.
    - Missing or malformed QA admin secrets throw.
    - The 2-step code is RFC 6238 TOTP built on Node's `crypto`, with no new dependency.
  - Unit tests in `scripts/__tests__/admin-staging-guard.test.ts`: target and request allow/deny lists, missing-secret failures, and the RFC 6238 SHA-1 test vectors.
  - `.github/workflows/staging-qa.yml` gets a `run_admin_tests` input, default off. When it is on, a guard step checks the three `E2E_STAGING_ADMIN_*` secrets and a step runs the admin specs. Those secrets go only to those two steps.
- **What it affects:** the manual Staging QA workflow only. No app code, route, permission or merge-gate change. The specs click nothing that changes data.
- **What could break:**
  - Turning `run_admin_tests` on before the Owner-approved staging QA admin and its secrets exist fails the run, by design.
  - Under a real Turnstile site key on admin-staging, the specs stop with a clear message rather than trying to pass the bot check.
  - A renamed admin page heading fails its check: update `ADMIN_PAGES` in the spec.
