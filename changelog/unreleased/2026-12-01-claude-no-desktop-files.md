## 2026-12-01 — Working files off the Desktop; two Claude reviewers

- **What changed:** `CLAUDE.md` now keeps worktrees only in `.claude/worktrees` and says Waaiio files are never written to `~/Desktop`; private reports, reviews and plans go in `~/Documents/Waaiio-work`. The reviewers of record are two independent Claude reviewers, A and B, replacing the 2026-11-14 Codex pair; a Codex security check may be added but never replaces a reviewer. Updated in `CLAUDE.md`, `WAAIIO_ENGINEERING_OPERATING_ORDER.md`, `RELEASE_GATE_V2.md`, `AGENTS.md`, `docs/RELEASE_V3_GATE.md` and `changelog/README.md`.
- **Why:** two Owner decisions of 2026-12-01.
- **Not changed:** both reviewers are still required on the exact SHA, the Owner keeps merge and deploy authority, and release tooling that counts `Release-Review-Record` lines is unchanged. Docs only; no code, test or CI change.
