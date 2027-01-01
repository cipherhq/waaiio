## 2027-01-01 — Graphify indexes test files again

**What changed:** `.graphifyignore` no longer excludes test and spec files (`**/__tests__/**`, `*.test.*`, `*.spec.*`, `/e2e/`, `/tests/`). #1745 left them out to fit Graphify's old free-plan limit. Graphify Pro has no node limit, and the Owner decided on 2027-01-01 to put tests back. Agent skill fixtures, the synthetic test harness and `docs/` stay excluded.

**Files:** `.graphifyignore`.

**What it affects:** only what Graphify's hosted index contains. Graphify can now say which tests cover a change (`graphify_tests_for`), which reviewers use in their required Graphify impact check. CI, tests and the app are unchanged.

**What could break:** nothing at runtime. The Graphify index grows, because test files are indexed again.
