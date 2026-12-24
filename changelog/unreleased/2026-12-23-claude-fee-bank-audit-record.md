## 2026-12-23 — Saving the platform fee bank account works and is recorded in the audit log

**What changed.** `PUT /api/admin/platform-settings/fee-bank` now writes its audit row with `entity_id` null and
the setting key in `details`, as the general platform-settings route already does.

**Why.** `admin_audit_logs.entity_id` is a UUID column (M010) and the route passed the setting key
(`platform_bank_ng`). The account was saved, then the audit insert was refused, so the admin saw an error and
the change was not recorded.

**Files.** `app/api/admin/platform-settings/fee-bank/route.ts`,
`lib/__tests__/platform-settings-audit-entity.test.ts`, `lib/__tests__/platform-settings-audit-entity.pg.test.ts`.

**Affects.** Admin Platform Settings, fee bank account card only. The step-up check, validation, saved value and
masking are unchanged. A failed audit write still returns an error.

**What could break.** Nothing known. Changes saved before this fix have no audit row; they are not backfilled.
