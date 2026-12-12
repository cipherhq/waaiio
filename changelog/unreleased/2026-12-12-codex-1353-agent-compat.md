## 2026-12-12 — Prepare business reads for private agent columns

**What changed (#1353, compatibility app A):** Added one frozen 73-column pre-agent business projection and used it for 15 wildcard/default-returning reads across dashboard, account exports, reseller account/setup routes, trusted bot loads, custom-flow handoff, navigation and native registration. Existing filters, client identities and return fields remain in place. The Business type now accurately marks three derived collections as optional because legacy admin impersonation already omits them; runtime capability behavior is unchanged. Agent schema, commission and payout behavior are later build steps.

**Files:** `lib/supabase/business-projection.ts`; the nine existing callers and the DashboardProvider Business type; `lib/__tests__/agent-business-compat-1353.pg.test.ts`; CI discovery guard; `docs/contracts/1353-agent-program-acceptance.md`.

**What it affects / what could break:** Shared business reads and reseller create/update returning. The explicit column list must match the approved pre-agent catalog. This preparatory app must be deployed and old client bundles refreshed before restrictive agent column ACLs; it is the rollback target for the later app. No migration or existing payment/activation authority changes.
