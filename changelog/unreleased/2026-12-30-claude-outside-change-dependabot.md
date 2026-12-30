## 2026-12-30 — Dependabot config for library updates (#1664 slice 1)

- **What changed:** adds `.github/dependabot.yml`. For `npm` at `/` and `/admin` and for `github-actions` at `/`: one grouped minor+patch version-update PR per manifest each month (limit 2), major versions not opened, security updates grouped into one PR per ecosystem/directory, and `rebase-strategy: "disabled"` so Dependabot never rebases or force-pushes an open PR. No auto-merge.
- **Files:** `.github/dependabot.yml`.
- **Affects:** GitHub's Dependabot only. Monthly version-update PRs start after merge. Security-update PRs start only once the repo's Dependabot security updates setting is switched on, which is a separate step after the Owner reads it back (#1664 F1). No app, bot, payment or database code.
- **What could break:** nothing at runtime. Dependabot PRs still need the required checks, reviewers A and B, a changelog fragment added by the coordinator's session, and the Owner's merge approval.
