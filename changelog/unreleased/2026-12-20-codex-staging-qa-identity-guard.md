## 2026-12-20 — Correct staging QA deployment identity verification

- Share the tested identity guard between the staging QA workflow and Playwright fixtures. The canonical staging origin can use its Vercel project's internal production target when the pinned project, staging database, exact commit and deployment identity all match.
- Preserve preview-only admission for allowlisted preview URLs and fail closed for unsafe targets, incorrect or missing identity or redirects. Incorrect staging URL, deployment or database configuration continues to block QA.
- Update `.github/workflows/staging-qa.yml`, `e2e/fixtures/staging-guard.ts` and `lib/__tests__/qa-staging-guard.test.ts`; this affects QA tooling only, with no change to runtime application or deployment behavior.
