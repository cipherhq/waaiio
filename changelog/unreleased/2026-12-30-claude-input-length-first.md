## 2026-12-30 — Check input length first on two public forms; workflow token permissions written out

- **What changed:**
  - The Contact form and the Request-a-demo form now reject over-long input before they run the email format check. Before, the format check ran first. The limits and the error wording are the same. The only difference is that input which is both too long and badly formatted now gets "Input too long" instead of "Invalid email address".
  - `ci.yml` and `staging-qa.yml` now state their token permissions (`contents: read`, `packages: read`). These are the read-only permissions the repository default already gives, so nothing a job can do changes.
  - These changes come from the first GitHub code-scanning run, which the Owner turned on on 2026-12-30. The Owner approved the fix the same day.
- **Files:** `app/api/contact/route.ts`, `app/api/demo-request/route.ts`, `.github/workflows/ci.yml`, `.github/workflows/staging-qa.yml`.
- **Affects:** those two public forms, and the GitHub token given to CI and Staging QA jobs.
- **What could break:** a CI step that needed a token permission beyond contents/packages read would now fail. None was found: no step in either file uses `GITHUB_TOKEN`, `gh` or GHCR, and the repository default was already read-only.
