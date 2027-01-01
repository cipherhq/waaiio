## 2026-12-31 — Serena replaces Graphify as the code-search tool

**What changed:** The rulebook now names Serena (then grep) as the code-search tool for finding callers, references and blast radius, in place of Graphify (Owner decision, 2026-12-31). Graphify's index stopped updating on 2026-12-18 because the repository outgrew its plan's 25,000-node limit, so its answers were stale.

**Files:** `CLAUDE.md`, `AGENTS.md`, `RELEASE_GATE_V2.md` §9.1 item 10 and the review brief, `WAAIIO_ENGINEERING_OPERATING_ORDER.md`, `docs/ENGINEERING_WORKFLOW.md`, `docs/RELEASE_V3_GATE.md`, the requirements skill and template, and the reviewer A and B skills.

Reviewers A and B now end each review with a short Serena impact check (changed functions, their callers and references, the tool and SHA), which is posted on the PR with the verdict.

Once CodeRabbit is installed, its review and the Serena impact check must agree; a disagreement blocks the PR until the coordinator investigates and resolves it (Owner decision: blocked, decided by the coordinator as CTO, not queued to the Owner).

**What it affects:** How agents and reviewers gather caller and impact evidence, and what review records name as the tool used. Serena reads the folder the session runs in, so a worktree session sees its own branch; the main checkout is kept on the latest `origin/main` by local hooks. The grep cross-check at the exact SHA is unchanged.

**What could break:** Nothing at runtime; documentation only. If Serena's TypeScript engine fails, agents fall back to grep, as before.
