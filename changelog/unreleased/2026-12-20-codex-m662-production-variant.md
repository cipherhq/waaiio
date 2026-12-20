## 2026-12-20 — M662 production migration compatibility

- Owner-approved production statement and PostgreSQL 17 catalog delta preserve the existing payout authority contract and staging's exact M662 migration.
- Release V3 binds the reviewed statement and catalog delta to production admission while requiring the canonical statement in staging. Deploy recomputes the migration inventory from the target commit.
- The disposable PostgreSQL 17 replay exercises both variants, downstream migrations and the existing financial lifecycle regression suite. Gate tests exercise exact ledger and catalog admission and reject unexpected variants.
- Could break: a stale packet or database catalog that differs from the reviewed environment-specific statement fails release admission. Titan rollout remains inactive.
