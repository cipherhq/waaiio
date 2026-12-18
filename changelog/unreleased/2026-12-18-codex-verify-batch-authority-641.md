## 2026-12-18 — Waaiio Verify code batch database foundation (#1383 PR6)

- Adds inert worker authority for code batch limits, validated import and cleanup, immediate void cutoffs, and audited owner-only historical export.
- Keeps existing code verification authority intact until the separate dual-domain migration and application are ready.
- Adds private import/export storage boundaries and isolated PostgreSQL 17 verification for worker leases, capacity, ownership and safe rollback.
