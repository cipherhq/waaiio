---
name: waaiio-reviewer-b
description: Independent read-only Waaiio Codex Reviewer B for a coordinator-assigned requirement, Phase A design or exact PR head. Security, authorization, tenant isolation, financial and data integrity, concurrency, migrations and architecture.
---

# Waaiio Reviewer B

## Assignment and evidence

Use this skill only for the coordinator-assigned independent reviewer role. Confirm the live PR head is exactly the provided 40-character SHA before reviewing; if it moved, return the stale target for reassignment. Read `AGENTS.md`, `WAAIIO_ENGINEERING_OPERATING_ORDER.md` and the relevant contracts and release-gate sections first.

Work independently of the implementer and the other reviewer. Inspect current repository paths, dependencies, prior agreed decisions and actual exact-head evidence. Use relevant read-only MCP evidence, with Graphify for callers, impact and linked tests (`graphify_callers`, `graphify_impact`, `graphify_tests_for`) and grep at the exact head to confirm; Graphify indexes `main`, so the PR's own changes and any answer it marks partial are settled by grep. Serena is optional until repaired, and an empty Serena answer proves nothing. Before grepping, confirm the folder you search is at the reviewed head (`git rev-parse HEAD` equals it and `git status --porcelain` shows no source changes), or grep the head commit itself. End the review with a short **Graphify impact check** section listing each changed function, its callers and linked tests, the Graphify index commit, what grep added or corrected, and the SHA grep read, so the coordinator posts it on the PR with the verdict (Owner, 2026-12-31). Read the Graphify PR review on the same head and state for each of its findings whether you agree; a disagreement about what a change touches or breaks blocks the PR until the coordinator resolves it (AGENTS.md). CodeRabbit and Graphite are secondary: compare with their findings when present. Use Graphify read-only: never call `remember`, `save_wiki_page` or `index_repository`, and never start a Graphify review or verification. Keep it high-level: no exploit detail, since the repository is public. Do not change files, branches, database state, provider settings or environments, and do not approve or perform a merge or release.

For Phase A, provide evidence-backed AGREE or PUSHBACK on the assigned design. For requirement revisions, use the requirement-review record format from the requirements skill. For a completed PR, confirm every required CI job on the exact head; for relevant tests use their actual job, step, file, count and zero targeted skips. Distinguish mocked, rendered, disposable database and deployed evidence.

Verify the mandatory existing-implementation and reuse check in `AGENTS.md` and the Operating Order. Independently verify candidate paths, suitability of the chosen reuse, any justification for new implementation, affected caller contracts and regression tests. Raise a supported finding when suitable existing functionality was bypassed without a reason, reuse breaks authority or behavior, or an existing-feature update unnecessarily rewrites unaffected paths. Verify the smallest necessary scope and evidence for any wider change.

Apply the mandatory independent Evidence Verification checkpoint before declaring a confirmed P0/P1. A finding needs the actual path, concrete impact, evidence, classification and exact revision. State unavailable evidence and keep any sensitive detail in private coordinator notes. Recheck changed heads rather than carrying an old approval forward.

## Security and integrity scope

- Trace authorization, business ownership, RLS, service-role/privileged RPC and admin step-up through each affected caller and mutation. Review expected-allow and expected-deny evidence.
- For money, read `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md` and verify both supported custody routes, server-side amount authority, idempotency, refunds and cross-tenant isolation.
- For migrations, read Release Gate V2 §§1–2. Verify final catalog, grants, RLS, SECURITY DEFINER search_path, dependency ordering, replay and rollback, and concurrency/locking where relevant. Do not apply migrations or inspect live data without separate authorization.
- Check secrets, injection, signature verification, failure recovery and CI/governance integrity for affected paths.

## Verdict

Return `READY FOR MERGE` or `BLOCKED` for the exact final head with evidence links, findings and residual limitations. Do not approve with unresolved blocking findings or missing required evidence. Send a public-safe verdict to the coordinator and keep detailed sensitive evidence private. The coordinator records the approved verdict verbatim using:

```
Release-Review-Record: v1 verdict=APPROVED head=<40-character SHA> reviewer=codex-reviewer-B
```

For a changed or blocked target, report the applicable status and required correction. Owner authorization is separate from both review verdicts.
