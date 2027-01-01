## 2026-12-31 — Graphify review required on every PR

**What changed:** The Owner decided (2026-12-31) that a Graphify review is required for all work, because Serena is failing. CodeRabbit and Graphite become secondary checks. The rulebook and the review and requirements skills now say:
- Before merge, the Graphify check and review must have completed on the PR's exact head. The coordinator verifies each Graphify finding and gets it fixed, or records on the PR why it is not valid.
- Reviewers A and B run a Graphify impact check (callers, impact, linked tests) on every changed function, name the index commit, and settle partial answers with grep at the exact head.
- If Graphify and the reviewers disagree about what a change touches, the PR is blocked until the coordinator resolves it.
- Serena is optional until repaired, and an empty Serena answer proves nothing. A PR does not wait for CodeRabbit or Graphite.

**Files:** `AGENTS.md`, `CLAUDE.md`, `RELEASE_GATE_V2.md`, `WAAIIO_ENGINEERING_OPERATING_ORDER.md`, `.agents/skills/waaiio-reviewer-a/SKILL.md`, `.agents/skills/waaiio-reviewer-b/SKILL.md`, `.agents/skills/requirements/SKILL.md`, `.agents/skills/requirements/TEMPLATE.md`, `docs/ENGINEERING_WORKFLOW.md`, `docs/RELEASE_V3_GATE.md`.

**What it affects:** How every PR is reviewed and merged, and how requirements docs record their code-impact evidence. Replaces the "Serena and CodeRabbit must agree" rule from #1744. No application code changes.

**What could break:** Nothing at runtime. A PR can now wait on Graphify's review finishing. Graphify's map is built from `main`, so a PR's own new code is checked with grep.
