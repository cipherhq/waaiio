## 2026-12-18 — Waaiio Verify resumable invalid CSV records (#1383 PR6)

- Adds bounded, raw-free checkpoints for discarding an already invalid record across worker leases.
- Retains exact row counts and distinguishes an unclosed terminal CSV structure.
- Keeps Verify activation and provider certification pending.
