# Waaiio — WhatsApp Business Automation Platform

@AGENTS.md

## Claude-only notes

Everything above is imported from the shared rulebook, which Codex reads too. Put new rules there, not here. This section is only what is specific to Claude Code.

- **Reference:** `docs/agents/REFERENCE.md` (architecture, directories, patterns, commands). Read it when a task needs it.
- **Hooks:** `.claude/settings.json` runs `.claude/hooks/guard-bash.mjs` before every Bash command. It blocks, earlier, what the git hooks and CI refuse (AI attribution lines, machine-only paths, pushes to `main`, force-pushes), plus `git add -A`/`.`/`-u`, `git commit -a`, `--no-verify` and worktrees in `/tmp`, which no git hook covers. It is an early warning only; the git hooks and CI are the guard rails. `.claude/settings.local.json` stays personal and is never committed.
- **Reviewers:** Route completed work through the coordinator to two independent Codex agents using `waaiio-reviewer-a` and `waaiio-reviewer-b` in `.agents/skills/`. Supply each the PR number, exact head SHA, requirements and evidence. The coordinator records their independent verdicts on the PR. The local Claude reviewer templates are advisory and do not issue approval records.
- **Older references:** documents that cite a `CLAUDE.md` section (for example "CLAUDE.md Golden Rule 9", "rule 16" or "Product decisions") mean that section, now in `AGENTS.md` or `docs/agents/REFERENCE.md`.
- **Code tools order:** Graphify first, then grep (Owner, 2026-12-31). Graphify (Pro) re-indexes `main` after each merge; every result names the commit it was built from (`commitSha`), so say which commit the evidence is from and cross-check with grep at the exact SHA, especially for the PR's own changes and for any answer Graphify marks partial. Serena is optional until repaired: it has returned empty reference lists for symbols grep shows are called, so an empty Serena answer proves nothing. Use that sequence for the mandatory existing-implementation and reuse check in the imported shared `AGENTS.md` before designing or coding a requested change. Follow its surgical-update rule when modifying an existing feature.
- **Skills:** `.claude/skills/<name>` links to `.agents/skills/<name>`; both tools see the same skills.
