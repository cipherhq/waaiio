## 2026-12-30 — Dependabot skips Playwright and the custom-flows UI pre-release

- **What changed:** Dependabot no longer opens update PRs for Playwright (`playwright`, `playwright-core`, `@playwright/test`, in the main app and `/admin`) or for the pinned `@ui-sdk/*` pre-release used by custom flows. Owner approved on 2026-12-30 ("yes, make the Dependabot change") after its first run opened PRs that could not pass CI.
- **Files:** `.github/dependabot.yml`.
- **Affects:** Dependabot PRs only. Every other library still gets the monthly grouped minor+patch PR and security PRs as before. No app code is changed.
- **What could break:** these packages now get no automatic PRs, including security ones. CI runs on a Playwright container pinned to one version and checks that the lockfile matches it, so a Playwright upgrade has to change `ci.yml` in the same PR. `@ui-sdk` beta jumps need a planned upgrade and test. Both are upgraded by hand. Their security alerts still show on the repo's Security tab.
