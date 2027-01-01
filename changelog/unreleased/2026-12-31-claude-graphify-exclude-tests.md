## 2026-12-31 — Graphify index leaves out all test files

**What changed:** `.graphifyignore` now uses patterns instead of 716 hand-listed paths. It leaves every test and spec file out of the hosted Graphify index, plus three non-runtime folders (`.agents/`, `synthetic-e2e/`, `docs/`). The goal is to bring the graph back under the free plan's 25,000-node limit, so Graphify refreshes again as a third check beside Serena and CodeRabbit (Owner decision, 2026-12-31).

**Files:** `.graphifyignore`.

**What it affects:** Only what the hosted Graphify index contains. Graphify can no longer answer "which tests cover this"; Serena, grep and CodeRabbit still see the tests.

**What could break:** Nothing at runtime. Every test still runs in CI; this file is read only by Graphify. If the graph is still over the limit after the next index, more folders can be left out.
