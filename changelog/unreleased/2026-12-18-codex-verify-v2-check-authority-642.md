## 2026-12-18 — Waaiio Verify dual-domain check authority (#1383 PR6)

- Adds a separate genuine check service authority using tenant-scoped genuine and promo digests and managed generation.
- Retires the previous single-digest call surface while retaining existing replay and promotion behavior.
- Adds durable usage provenance and isolated PostgreSQL verification for access, immediate void cutoffs, concurrency and rollback.
