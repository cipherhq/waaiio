## 2026-12-18 — Waaiio Verify scoped service authority (#1383 PR6)

- Adds service-only merchant inventory, code job and owner export authority for the forthcoming dashboard.
- Keeps raw exports separate from masked history and records upload expiry before cleanup.
- Adds isolated PostgreSQL permission, lifecycle, worker fence and rollback verification while Verify activation stays pending.
