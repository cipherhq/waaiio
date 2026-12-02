## 2026-12-02 — Repo tidy: untrack admin build cache, ignore agent worktrees, pin secret-scan step keys

- `admin/.next/cache/eslint/.cache_kfv2k9` was committed by mistake and held absolute local paths. It is removed from git and `admin/.next/` is now in `.gitignore`. No CI or deploy step reads it (checked in `.github/`, `scripts/`, `package.json`, `admin/package.json`, `vercel.json`).
- `.claude/worktrees/` is now in the committed `.gitignore` (it was only in a local exclude file).
- `lib/__tests__/secret-scan-pr.test.ts` now pins the exact keys of the "Scan what the pull request adds" step (`env`, `if`, `name`, `run`, `timeout-minutes`), requires no `continue-on-error`, and requires `timeout-minutes` 10. Before, adding `continue-on-error` to that step would have switched the check off with all tests green. No existing assertion was changed; `.github/workflows/ci.yml` is not touched.
- Could break: nothing at run time. A future PR that adds a key to that CI step must update the pinned list in the test.
