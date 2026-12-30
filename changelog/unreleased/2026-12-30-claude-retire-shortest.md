## 2026-12-30 — Retire the shortest end-to-end test tool

- **What changed:**
  - Removed `@antiwork/shortest` (root and `admin/`), its `simple-git` override, both `shortest.config.ts` files, both `run-shortest.sh` runners and the 84 `__shortest__/**/*.test.ts` files. Owner decision 2026-12-30 (option C).
  - Why: 0.4.9 is the last release (April 2025). It only accepts four Claude 3.5/3.7 Sonnet model ids, and Anthropic has retired all four (the last on 2026-02-19). Its config check rejects every current model, so it has not been able to run since then, and no setting or newer release fixes that. CI and the package scripts never ran these files.
  - `package-lock.json` and `admin/package-lock.json` were regenerated with `npm@11.6.2 install --ignore-scripts`. They only lose packages (226 root and 232 admin lockfile entries): nothing was added and no remaining package changed version.
  - The provider registry entry for `claude-sonnet-5-6` no longer lists the deleted configs (the live app still uses that model in `lib/ai-setup/image-catalog.ts`). `AGENTS.md` and `docs/TRD.md` now name Playwright as the E2E tool. `.graphifyignore` drops the deleted paths.
  - Kept on purpose: the `.gitignore` lines for `.shortest/` and `.env.shortest`, so a leftover local credentials file is never committed. The inert `__shortest__` exclude globs in the Vitest/Vite configs and the historical audit snapshots in `docs/audit/cap-001/` are also kept.
- **What it affects:** developer tooling only. No app code, route, migration or CI job changes. Browser coverage continues in Playwright (the PR smoke job, staging QA and the live robot). The admin panel has no browser tests yet. Playwright staging tests for it are the next, separate task.
- **What could break:** anyone with a local habit of running `npx shortest` or `run-shortest.sh` will find them gone. Nothing in CI used them.
