## 2026-12-24 — Waaiio Verify warranty and registration storage (M684)

**What changed.** Phase 2 slice 1 of Waaiio Verify (#1383): storage and writer authority for warranty registration, switched off behind the existing rollout fence. `public.genuine_product_lines` gains a warranty setting (on/off, length in months, privacy link) under a new `genuine_line_warranty_684` CHECK. A new `public.genuine_warranty_registrations` table stores one registration per item code, keeping a permanent hashed phone key beside a clearable raw phone, name and email so retention can drop the identifying columns and keep the row. A warranty-aware writer generation is installed behind the rollout fence, reachable by `service_role` only through its `svc_` wrappers.

**Files.** `supabase/migrations/684_genuine_warranty_storage.sql`, `docs/ops/684-genuine-warranty-storage-rollback.sql`, `supabase/catalog-deltas/684_genuine_warranty_storage.json`, `lib/__tests__/genuine-warranty-684.pg.test.ts`, `docs/MIGRATION_REGISTRY.md`, `scripts/ci-main-app-tests.sh`, `scripts/ci-isolated-pg-tests.sh`.

**What it affects.** Nothing a merchant or customer can see. No route, no activation, no change to the Verify check function, its counters, limits, replay or billing, and no new billing purpose. The migration refuses to install unless the Verify rollout is durably disabled.

**What could break.**
- The M649 line writers are left in place **and still granted**, on purpose: the app still calls `svc_genuine_create_line_649`, and migrations land ahead of their app code. The slice that moves that caller must revoke M649 and re-grant it in its own rollback — `docs/ops/649-genuine-rollout-maintenance-rollback.sql` shows that pattern with 34 restored grants. Revoking early would strand merchant product-line writes between slices.
- Six predecessor functions are pinned by body SHA-256, definition md5, ACL, config, owner and volatility. If any of them changes, this migration refuses to apply and the oracle replay fails — which is the intent, but it means a change to the M641/M645/M649 line writers must update these pins in the same commit.
- **The new PostgreSQL suite runs in no CI job yet.** `.github/workflows/ci.yml` is 511,878 bytes against GitHub's hard 512,000-byte cap — 122 bytes for the whole repository — and above the cap GitHub runs no job at all and reports only an annotation. The suite needs a dedicated migration-replayed database, so leaving it in either runner would fail CI; it is excluded from both and awaits a sequenced step. The migration itself is still checked on every run: the oracle bootstrap applies it under `ON_ERROR_STOP=1`, so a bad pin or a failed self-verification fails the job, and the generic catalog-delta step compares its delta.
- **Row-level security is enabled on the new table but deliberately not forced**, matching the five phase 1 `public.genuine_*` tables. Forcing it subjects the table owner to RLS as well, and with no policies that blocks the owner's own `SECURITY DEFINER` functions — the only way into the table. This is invisible on a superuser-owned database (local and CI both run as a superuser, which bypasses forced RLS) and fails where the owner is not one. A test now pins the shape for every `public.genuine_*` table, not just this one.

### Correction during review: the M627 verification chain

`scripts/ci-verify-m627-genuine-check.sh` clones the release oracle and unwinds Verify
migrations in reverse order (656 down to 641) to reach the M627 era. Migration 684 is newer
than every migration in that chain and nothing unwound it first, so the chain reached the
M627 era with a 684-era table still installed. `genuine_warranty_registrations` carries
composite foreign keys to `genuine_product_lines` and `genuine_item_codes`, and
`docs/ops/627-genuine-check-tables-rollback.sql` drops all nine phase 1 tables with no
`CASCADE`, so the drop was refused:

    ERROR:  cannot drop table genuine_item_codes because other objects depend on it
    DETAIL:  constraint genuine_warranty_item_684 on table genuine_warranty_registrations
             depends on table genuine_item_codes

Reproduced on PostgreSQL 17.12 and fixed by rolling M684 back first, so the chain is
strictly descending: 684, 656, 655, 654, 653, 652, 649, 648, 646, 645, 642, 641. With the
line in place the M627 rollback drops all nine tables and none remain, which is what the
suite asserts. Only that one rollback file drops those two tables; the 641, 642, 645, 646
and 637 rollbacks used by the other Verify suites drop neither, so no other chain needs it.

Affects CI only. No migration, application or test file changed.
