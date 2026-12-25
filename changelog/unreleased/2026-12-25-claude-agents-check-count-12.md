## 2026-12-25 — Update protect-main required-check count in AGENTS.md (11 → 12)

- **What changed:** AGENTS.md standing-safety-rules line now reads "PR plus 12 passing checks" (was 11), reflecting the addition of the "Typecheck (whole project)" job to the `protect-main` required status checks.
- **Files:** `AGENTS.md`.
- **Affects:** Documentation only — the rulebook text now matches the live `protect-main` ruleset (12 required checks). No code, config, or CI behaviour change.
- **Could break:** Nothing. Docs-only; CI governance size/import checks on AGENTS.md are unaffected (file stays well under 60 KB; CLAUDE.md still imports @AGENTS.md).
