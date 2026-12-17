# Waaiio — WhatsApp Business Automation Platform

@AGENTS.md

@docs/agents/GOLDEN_RULES.md

## Claude-only notes

Everything above is imported from the shared rulebook, which Codex reads too. Put new rules there, not here. This section is only what is specific to Claude Code.

- **Reference:** `docs/agents/REFERENCE.md` (architecture, directories, patterns, commands). Read it when a task needs it.
- **Hooks:** `.claude/settings.json` runs `.claude/hooks/guard-bash.mjs` before every Bash command. It blocks, earlier, what the git hooks and CI refuse: `git add -A`/`.`/`-u`, `git commit -a`, `--no-verify`, AI attribution lines, machine-only paths, pushes to `main`, force-pushes and worktrees in `/tmp`. It is an early warning only; the git hooks and CI are the guard rails. `.claude/settings.local.json` stays personal and is never committed.
- **Reviewers:** `.claude/agents/reviewer-a.md` and `.claude/agents/reviewer-b.md` are the read-only Reviewer A and Reviewer B. Give each the PR number and exact head SHA. Each writes `~/Documents/Waaiio-work/pr<N>-review-<a|b>.md` and ends with its `Release-Review-Record` line, which you post as a PR comment.
- **Older references:** documents that cite a `CLAUDE.md` section (for example "CLAUDE.md Golden Rule 9", "rule 16" or "Product decisions") mean that section, now in `AGENTS.md`, `docs/agents/GOLDEN_RULES.md` or `docs/agents/REFERENCE.md`.
- **Code tools order:** Graphify first, then Serena, then grep.
- **Skills:** `.claude/skills/<name>` links to `.agents/skills/<name>`; both tools see the same skills.
