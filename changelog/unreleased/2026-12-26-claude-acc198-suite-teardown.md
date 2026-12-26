## 2026-12-26 — acc-198 promo-routing suite: teardown that cannot strand the next case

`lib/__tests__/acc-198-promo-routing-db.test.ts` has been failing the **Orphaned DB safety suites**
CI job on branches that touch none of it, blocking unrelated PRs roughly every other run. This
fixes the part of that which is a test-fixture defect. **No assertion, expected value or skip was
changed**, and no product code is touched.

**What changed**

- The suite's cleanup SQL is now one shared constant used by `beforeAll`, a new `afterEach` and
  `afterAll`, scoped **by business** rather than by a hand-kept list of three campaign ids. Cases
  invent their own campaign ids (the activation race uses two of its own), and the list was never
  kept in step with them.
- Audit rows are cleared by **actor** as well as by entity. The activation and routing RPCs write
  audit rows naming the suite's user as actor against entities that are not campaigns; an
  entity-scoped delete left those behind, and the later `DELETE FROM profiles` for that user then
  violated `admin_audit_logs_actor_id_fkey` and took the whole teardown down under
  `ON_ERROR_STOP=1`.
- The new `afterEach` clears between cases, so a case that FAILS — and therefore never reaches its
  own inline cleanup — cannot leave rows for the next case to collide with on a duplicate key.

**Why not `ON CONFLICT` on the inserts**

Several cases assert that an insert is *refused* (the CHECK-constraint and migration-abort cases).
`ON CONFLICT DO NOTHING` on those would turn a refusal into silence, which is a weakening of the
suite. Clearing between cases gives the same idempotence without touching a single insert.

**What could break, and what holds it**

If the audit delete narrows back to entity scope, the teardown breaks again the first time a case
fails. Measured directly rather than inferred: seeded with the exact residue a failed case leaves
(an audit row naming the actor, entity outside the campaign list), the **old** teardown reproduces
the CI error verbatim — `violates foreign key constraint "admin_audit_logs_actor_id_fkey"`,
`Key (id)=(…f198-000000000001)` — and the **new** teardown clears the same state and exits 0.

**What this does NOT fix**

The run that first went red failed on the activation-race case's own assertion
(`expected 'Activation validation failed' to be 'keyword_conflict'`) before any residue existed.
That case can still fail on its own under CI timing; this change stops one such failure from
cascading into several invented ones, and nothing more. Making that case deterministic means either
changing the RPC's behaviour or widening the assertion, neither of which belongs in a fixture fix.
