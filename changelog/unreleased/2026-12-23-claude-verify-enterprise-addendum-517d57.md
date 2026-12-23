## 2026-12-23 — Waaiio Verify enterprise groups: storage (M681)

**What changed.** The first slice of the approved #1385 enterprise addendum: migration M681 installs the storage the enterprise group view, scheduled exports, results feed and fakes map all read from — groups, the contract list, group members, brand links, add-on switches, the global results-feed switch, the group audit trail and group notices. Storage only: no function, no trigger, no route and no user-visible change.

**Files.** `supabase/migrations/681_genuine_group_tables.sql`, `docs/ops/681-genuine-group-tables-rollback.sql`, `supabase/catalog-deltas/681_genuine_group_tables.json`, `lib/__tests__/genuine-group-tables-681.pg.test.ts`, `.github/workflows/ci.yml`, `scripts/ci-main-app-tests.sh`, `docs/MIGRATION_REGISTRY.md`.

**What it affects.** Nothing that runs today. The tables sit in `private` with every privilege revoked, `service_role` included, so nothing can read or write them until a later slice installs the versioned authority functions. The migration refuses to install unless the M649 Verify rollout is disabled and the M654/M655 scoped authority is present, and it touches no phase 1 or promotion object.

**What could break.** Nothing in the running product: the only new objects are unreachable tables. The risks to watch in review are (a) the constraint set, since a wrong CHECK would block a legitimate state later — the suite exercises each one, including an active membership surviving account deletion and a link keeping its brand-name snapshot when the business is deleted; (b) the one live link per business across every group, enforced by a partial unique index; and (c) catalog drift, covered by the generated delta plus the rollback-exactness proof in CI.
