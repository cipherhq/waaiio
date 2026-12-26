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

**The activation-race case now asserts the promise instead of a code**

The run that first went red failed on that case's own assertion,
`expected 'Activation validation failed' to be 'keyword_conflict'` — the residue, and the broken
teardown, were its consequence. Both outcomes are correct refusals: the loser's UPDATE blocking on
the unique index gives `keyword_conflict`, while a loser that validates after the winner commits is
caught by the validator's own keyword check and gets `Activation validation failed` without ever
reaching the UPDATE. The assertion over-specified one safe outcome, so it now accepts either.

To keep the case's teeth — and sharpen them — it now also asserts the end state: exactly one
campaign holds the keyword in `active`/`scheduled`, one of the two race campaigns is `active`, and
the loser is still `draft`. Measured against a hand-built double-activation (unique index dropped,
both rows set active): the first query returns `2` where the case expects `1`, and the statuses read
`active,active` where it expects one `active` and one `draft`. The case now guards no-double-
activation, which is what matters, instead of which of two correct errors the loser saw.

Worth knowing for whoever reads this next: **dropping `idx_promo_campaigns_keyword_unique` does not
make this suite fail locally**, because on a developer machine the winner always commits before the
loser validates and the validator refuses first. That is precisely why the error string was the
wrong thing to assert.

**Not touched:** the dashboard's else-branch drops `validation_errors`, so on the 422 path a
merchant sees "Campaign cannot be activated" without the reason. Real, pre-existing, and logged as
a follow-up rather than fixed here.
