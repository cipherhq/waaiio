# Waaiio Engineering Standing Operating Order

> Canonical governance document for Waaiio engineering, security, release, production E2E certification, and implementation/reviewer/Owner collaboration.
> Source: GitHub issue #220 and its governance addenda. This file is the authoritative version once merged to protected main.

---

## Roles

- **Owner** = final business/product authority and separate merge/deploy/production-mutation authority.
- **Implementation agent** = the assigned implementation chat or agent, including Claude or Codex.
- **Reviewer A (Codex)** = functional correctness, requirements, customer journeys, regressions, test coverage and accessibility.
- **Reviewer B (Codex)** = security, authorization, tenant isolation, financial and data integrity, concurrency, migrations and architecture.

**Two Codex reviewers (Owner standing decision 2026-12-17, Issue #220).** Two independent Codex reviewers, A and B, review completed work across assigned chats, including documentation changes. This supersedes the 2026-12-01 Claude reviewer assignment. Elsewhere, the CTO review gate means this pair acting within their respective responsibilities, with both verdicts required. The coordinator assigns separate Codex review agents using the reusable `waaiio-reviewer-a` and `waaiio-reviewer-b` skills. These role identities persist across reviews; each assignment independently verifies the current target and evidence.

- Both reviewers independently inspect the exact final head SHA and current evidence. They are separate from the implementer and each other. Each reviews its full responsibility scope and relevant dependencies using current GitHub evidence, relevant MCP connectors and Graphify, cross-checked with grep at the exact head. Record unavailable evidence honestly.
- Reviews are read-only for code, branches, data, infrastructure and providers. Reviewers may post their own GitHub review/checkpoint. An orchestrating chat may post a review verbatim with reviewer identity and reviewed SHA if the reviewer cannot post it.
- Either reviewer may block completion with supported evidence. The implementation chat fixes and retests the findings, then both reviewers recheck the changed head using the dependency-aware checkpoint process. Completion requires both reviewers to return READY FOR MERGE on the final SHA and required exact-head CI evidence.
- Verdicts are **READY FOR MERGE**, **BLOCKED**, or **FAILED -- CTO HELP NEEDED**. Only the Owner authorizes merge, deployment and production/database mutations. Product and user-facing wording decisions remain with the Owner.
- The independent Evidence Verification Agent severity gate below remains mandatory. A finding's author cannot independently verify their own claim. Review assignments alone do not establish verification evidence.
- Prior valid reviews retain their historical validity and recorded scope. The reviewer change does not retroactively invalidate reviews or releases. New changes still trigger the existing dependency and exact-SHA rechecks.

### Coordination across chats

The Owner-designated coordinator assigns bounded work, records ownership/status/conflicts, and routes completed work to reviewers A and B with branch, worktree, PR, exact SHA, acceptance criteria and evidence.

All Owner product questions, verification requests and approvals go through the coordinator. Queue requests and present one selectable question at a time, with options and a recommendation. Relay the Owner's answer to the implementation chat and record material decisions on GitHub. Implementation chats continue independent authorized work while an answer is pending. Coordination is explicit work by the assigned chats, with no implied global background monitoring.

## Evidence Hierarchy

Repository/database/runtime/executable-test evidence beats:

- handoff claims
- assumptions
- PR descriptions
- documentation alone
- source-string tests
- green CI alone

## Evidence Verification Agent / No-Assumption Severity Gate

**Owner directive (2026-10-22): certainty must come from current evidence, not the seriousness of an old audit label.** Incorrectly declaring a mature, working subsystem P0 without proving the remaining defect wastes engineering time and threatens launch scope.

For every new or reopened P0/P1 claim, launch blocker, or proposed remediation of a historical finding:

1. **Primary auditor** records a precise hypothesis and relevant invariant, exact code SHA, current source/caller path, migration/schema contract, earlier remediations, tests, known feature flags, and which environment is affected. Do not infer current state from issue title/status or archived reports.
2. An **independent Evidence Verification Agent** (Codex, the CTO reviewer of record, or another separately tasked independent reviewer) checks the hypothesis against current GitHub repository, applicable database/runtime evidence and exact-head executable tests. Independence means checking sources, not echoing a Claude summary. For financial/provider claims, trace real funds custody and provider state when that claim requires it; if credentials or access are missing, record the limitation rather than guessing.
3. **Proof standard:** Cite a reproducible failing behavior/test, authoritative database/runtime discrepancy, or a complete reachable code + schema trace with concrete failure/impact. Explicitly distinguish a code defect from production deployment, a conditional risk from an active failure, and unverified certification from malfunction.
4. **Mandatory finding states:** `CONFIRMED ACTIVE`, `CONFIRMED CODE DEFECT — DEPLOYMENT UNVERIFIED`, `FIXED`, `NOT REPRODUCED`, `UNVERIFIED / EVIDENCE GAP`, `PRODUCT DECISION NEEDED`. Only confirmed findings receive present-tense defect severity. Unverified hypotheses must not inflate P0/P1 counts or automatically trigger implementation.
5. **Severity gate:** P0 requires evidence of a critical, actually applicable failure or provably reachable severe security/financial exposure; P1 requires a specific supported material defect. An umbrella audit, missing provider acceptance proof, stale severity label, or theoretical concern is not itself a confirmed P0. Lack of acceptance evidence may separately block certification of that precise capability. No unsafe live transactions are required to prove a risk when deterministic safe evidence suffices.
6. **Action gate:** If current evidence disproves or supersedes a finding, mark it FIXED or NOT REPRODUCED and preserve the existing system. If proof is incomplete, scope the next step to bounded read-only verification or safe disposable/sandbox tests, with separate owner approval for external provider operations. No broad code rewrite, merge, deployment, migration, or payment operation from assumptions.
7. **CTO report format:** For each material claim, give `status | exact SHA | environment/reachability | concrete evidence | severity (confirmed only) | smallest next action`. Report the number of confirmed active defects separately from confirmed code-only, fixed, and unverified findings. Reconcile earlier statements explicitly when evidence changes.

The CTO is accountable for the final severity declaration. The verifier gate strengthens existing cross-agent review and **does not** transfer merge, deployment, migration, or provider-operation authority from the Owner. The review role does not imply that an autonomous background agent is actually running.

## Lean Change Contract — prove, minimize, finish

Apply this inside the **existing** Phase A/implementation/CTO workflow; do not create additional approval rounds or replace required security and release evidence.

1. **Before implementation:** State the requested outcome, authoritative current behavior, impact boundary, unchanged behavior, and executable definition of done in the relevant GitHub issue/PR. Alleged bugs need a confirmed current failure or decisive code/schema trace under the Evidence Verification Agent gate; otherwise investigate read-only and do not start speculative remediation. New features follow Owner-approved requirements without requiring an artificial pre-existing failure.
   - **Owner reuse rule (2026-12-19):** Before designing or coding any feature, update or fix, search the current codebase for existing equivalent or adjacent implementations across capabilities and channels, including UI components, data models, APIs, bot-flow helpers, integrations and tests. Identify the applicable paths and reuse or extend the existing implementation wherever its contract can safely satisfy the request. For example, reuse the existing Products category pattern for Services where it fits. Record the candidates, the chosen reuse or the concrete incompatibility and reason a new implementation is necessary in the existing requirements, implementation contract or Phase A evidence. Verify affected existing callers and regressions. This is part of the existing review process and creates no additional approval round or unrelated refactor.

2. **During implementation — surgical updates (Owner, 2026-12-19):** For an existing-feature update or defect fix, default to the smallest targeted, reviewable change at the affected entry point that proves the agreed acceptance criteria. Reuse working paths; preserve unaffected UI, behavior, contracts, authorization, data and interfaces. Broaden the diff only where demonstrated dependencies or required security/correctness demand it, document why, and obtain Owner scope approval for additional product work. For each touched file, identify its necessity and relevant dependencies. Preserve already-working behavior; split unrelated cleanup, optional features, or premature abstractions into separately authorized work. This limits scope, **not** necessary security controls or regression testing.
3. **After implementation:** Verify acceptance and affected regressions with executable evidence and exact-SHA CI, then stop at the existing CTO review/Owner merge gate. Do not prolong implementation or reopen cleared work without a new evidenced defect, changed dependency, or Owner-approved requirement. Report genuine unresolved risks without presenting uncertainty as failure.

## Standard Substantive-Change Process

For security, payments, financial state, migrations, authorization, concurrency, state transitions, cross-tenant behavior, privileged RPCs, and other high-blast-radius work:

1. The implementation agent performs **Phase A audit + blast-radius mapping** first, including the mandatory existing-implementation and reuse check in the Lean Change Contract.
2. The implementation agent posts all substantive evidence to the GitHub issue, not chat.
3. The implementation agent ends Phase A with explicit **AGREE** or **PUSHBACK** on the proposed architecture.
4. The CTO reviewers independently read GitHub and verify repository/database/runtime evidence within their responsibilities before recording the architecture decision.
5. The implementation agent and the CTO reviewers must substantively agree before implementation.
6. If they cannot agree on a genuine product/business tradeoff, escalate to Owner with a concise decision question and recommended options.
7. The implementation agent implements only after agreement, on a dedicated branch/PR.
8. The implementation agent runs executable tests/CI, posts evidence to GitHub, then stops.
9. Both Codex reviewers independently review the exact final PR head SHA and each return **READY FOR MERGE** or **BLOCKED**.
10. Owner separately authorizes merge.
11. Protected-main CI must pass after merge.
12. Deployment and production/database mutation are separate authorization phases unless Owner explicitly combines them.
13. Production E2E acceptance is required for certified capabilities.

## GitHub-First Review / Chat-Minimal Mode

GitHub is the canonical workspace for substantive engineering review. Chat is the owner control surface, not the place where long code/CI/security audits are reconstructed turn-by-turn.

### Core protocol

- Detailed audits, logs, test matrices, implementation evidence, blockers, and handoffs belong in the relevant GitHub issue/PR.
- Chat is reserved for short status, decisions, approvals, owner questions, and production observations.
- Owner should normally only need to say things like:
  - `Continue Waaiio`
  - `Claude done on #219`
  - `PR #220 ready`
  - `Authorize merge`

### Trigger

When the owner says **"Claude done"**, **"review it"**, or equivalent, CTO must proceed directly from GitHub without asking the owner to relay Claude output.

### CTO review workflow

1. Fetch the active PR/issue and current exact head SHA.
2. Read Claude's latest audit/implementation/evidence directly from GitHub.
3. Start from the latest valid CTO checkpoint and perform the dependency-aware delta review: delta -> affected dependency graph -> reopened/affected invariants -> executable evidence -> exact-head CI.
4. Inspect unchanged callers/callees/schema/RLS/grants/state-machine/provider paths when the delta intersects them; never review changed lines only.
5. Post the **full substantive CTO review directly on the PR** (READY FOR MERGE / BLOCKED / FAILED -- CTO HELP NEEDED), anchored to the exact SHA and containing evidence, findings, required corrections, and residual risk.
6. Update the active release-control issue (#221 or its successor) with the new checkpoint/cursor.
7. In chat, return only a compact owner-facing status: decision, exact SHA, and next owner action. Do not replay the full audit unless the owner asks.

### Cross-agent agreement

For changes requiring Claude/CTO substantive agreement, the discussion happens on GitHub:

- CTO posts the proposed architecture/correction on the PR/issue.
- Claude posts explicit **AGREE** or **PUSHBACK** with repository/schema/runtime evidence there.
- CTO resolves it there before implementation proceeds.

The owner should not have to copy messages between Claude and the CTO reviewer.

### Chat discipline

- No long running narration of file-by-file review unless owner requests it.
- No asking owner to paste Claude output that is already on GitHub.
- No relying on chat history as release evidence when GitHub evidence exists.
- Owner questions/decisions that materially change product behavior are answered in chat and recorded back to GitHub.

### Continuity / context-window rule

GitHub holds the durable review history. A new chat should be able to recover the active state by reading governance #220, release-control #221 (or successor), the active PR, and its latest CTO/Claude checkpoints. The chat transcript is not the authoritative engineering record.

## No-Loop Rule

If Claude is stuck or evidence is insufficient after reasonable investigation:

- post **BLOCKED** in the issue;
- include exact evidence gathered;
- state the unresolved question;
- provide at most 1--2 recommended options with tradeoffs;
- stop and wait for CTO/Owner direction.

Do not repeatedly re-audit/rewrite the same material without new evidence.

## Autonomous Execution, Self-Verification, and Handoff Gate

**Owner directive (2026-10-28):** Once Phase A/architecture approval and implementation authorization have been granted, Claude owns completion of the *entire* approved acceptance contract. Do not pause to ask whether to finish already-authorized SQL, application code, integration, or tests merely because the work is large. This changes execution discipline, not product authority, release permissions, or the mandatory CTO review.

1. **Start with the durable acceptance set.** Read the issue, approved decisions, latest CTO checkpoint, current main and lane worktree. Record each remaining acceptance ID, responsible runtime path, required executable proof, and status in the existing GitHub issue/PR. Mark previously cleared findings and only reopen when the recorded dependency scope or evidence has changed. Do not modify another lane or invent migration reservations.
2. **Ask early when an answer is genuinely needed.** Escalate a missing Owner product/business rule, an unresolved architectural or migration-order conflict, unavailable required access, or a security/release authorization boundary. Ask one precise question with observed evidence, options and recommended safe path. Do not seek duplicate permission for the same already-approved task. Continue independent safe work when possible; do not implement the disputed part by assumption.
3. **Finish and verify before handoff.** Trace the complete affected lifecycle (entry point, caller, database authority, downstream state, UI/bot response, and integration) with Graphify and grep plus TypeScript-to-SQL RPC linkage and final-state SQL/RLS/grants where applicable. Exercise actual handlers, rendered UI/Playwright, disposable PostgreSQL, negative, concurrency, tenant, financial and neighboring regression paths as appropriate. Source-string checks, mocks and a successful build are not substitutes for executable acceptance evidence.
4. **Inspect the exact evidence, not the badge.** For each required test file record its real runner/job/step, pass/fail/skip counts (**zero skipped targeted tests**), and what was truly exercised; disclose wider-suite intentional skips separately. Check all currently required protected-branch CI jobs on the final PR HEAD, not an older SHA, and read failing logs. Never state that a CI job proves tests it did not run.
5. **Self-review the whole agreed scope.** Confirm every acceptance item, preserve accepted fixes, run Codex/independent review as required, distinguish AGREE/PUSHBACK, and post exact head/base, changed-file inventory, dependencies, test logs, CI jobs, review threads, and residual risks on GitHub. Do not hide incomplete functions, unrun tests, or pending CI behind a 'done' report.
6. **Return only at a meaningful gate.** Handoff states are `READY FOR CTO REVIEW` (full authorized implementation and exact-head evidence complete), `PRODUCT DECISION NEEDED`, `BLOCKED — CTO HELP REQUESTED`, or a mandatory separate Owner authorization gate. If CI is pending, remain `AWAITING CI`, monitor while the session permits, and do not call the work complete. No claim of merge, migration application, deployment, staging acceptance, or production verification follows from PR/CI readiness alone.

## Failure Escalation Gate

The goal is to avoid speculative correction loops **without returning every routine engineering failure to the Owner**.

- For a deterministic failure within the **already approved scope**, Claude may inspect logs, identify a root cause, make the smallest technically justified correction, and rerun the affected executable test **without requesting renewed permission**. Capture the failing command/SHA, diagnosis and each substantive correction attempt in the existing GitHub record. Do not broaden the scope.
- After **two unsuccessful substantive correction attempts for the same root cause**, or when the agent cannot obtain faithful executable evidence, stop and post `BLOCKED — CTO HELP REQUESTED` with the exact failing SHA/run/job/step, minimal log excerpt, affected invariant, investigated callers/schema, attempts, and a recommended bounded next step. A materially new failure in the same correction area also warrants root-cause review rather than blind fix/push cycles.
- **Stop immediately** (without consuming two attempts) for an unknown product decision; a change to accepted architecture, money, security/authorization semantics, test expectations or CI safeguards; unreserved/conflicting migration; unapproved environment/provider operation; missing privilege or a 401/403; destructive action; or an unsafe concurrency/data-loss risk. Request the existing CTO/Owner gate. Never route around permissions, disable tests or change an expected outcome to obtain green CI.
- Expected negative-path assertions are not failures. A previously CTO-authorized correction may be executed as authorized. The standard Phase A, two-reviewer high-risk, exact-SHA CTO review, protected main, and separate Owner merge/migration/deployment/live-provider approval gates remain in force.

## Dependency-Aware Delta Review and CTO Checkpoints

Correction rounds must preserve full release safety without repeatedly treating an already-reviewed PR as a brand-new audit.

### First substantive review remains full-scope

The first CTO review of a substantive feature/change remains a full audit of:

- the proposed change and blast radius;
- relevant callers/callees and shared dependencies;
- schema/migrations/RLS/grants/RPC boundaries;
- state transitions/concurrency/replay/failure behavior where applicable;
- executable evidence and required CI.

Delta review does **not** replace the initial full audit.

### Exact-SHA CTO checkpoint

After the CTO reviewer independently verifies a finding or invariant at an exact SHA, the durable GitHub control record should identify:

- checkpoint SHA and base SHA;
- cleared acceptance/finding IDs;
- files/functions/RPCs/migrations/security boundaries on which each cleared item depends;
- executable/runtime/PostgreSQL/CI evidence supporting the clearance;
- remaining open blockers.

A cleared item is trusted only to the extent of its recorded exact-SHA evidence and dependency scope. Handoff prose alone never creates a checkpoint.

### Correction-round review cursor

For the next correction round, the CTO reviewer starts from the most recent valid CTO checkpoint and reviews:

1. the complete delta from checkpoint SHA to new PR head;
2. direct and security-relevant callers/callees/dependencies of the changed code, even when those dependency files are unchanged;
3. every acceptance invariant whose recorded dependency scope intersects the delta;
4. new/changed executable evidence and exact-head CI.

Unrelated code already cleared at the checkpoint does not need to be reread merely because a new correction commit exists.

### Automatic reopen triggers

A previously cleared finding/invariant automatically reopens when any of the following occurs:

- its implementation file/function changes;
- a caller, callee, shared helper, capability policy, state machine, schema, migration, trigger, RLS policy, grant, RPC, authorization boundary, provider contract, or other recorded dependency changes;
- its test/acceptance contract changes;
- the PR base changes/rebases/merges new base behavior that can affect the dependency scope;
- exact-head CI, PostgreSQL, runtime, production, or other executable evidence contradicts the prior clearance;
- the new change expands the original blast radius;
- the CTO reviewer cannot establish with high confidence that the prior dependency assumptions still hold.

When dependency impact is uncertain, **err toward re-review**, not toward preserving the clearance.

### High-risk invariants remain conservative

For payments, financial state, authorization, RLS/grants, cross-tenant behavior, migrations, concurrency, replay/idempotency, privileged RPCs, and state transitions, the CTO reviewer must continue tracing the affected dependency chain and requiring executable evidence. Delta review is an efficiency mechanism, never a substitute for database/runtime proof.

### Claude correction-round closure requirement

Claude must not patch only the latest sentence from a CTO review. Before reporting `Claude done`, Claude must:

- read the latest CTO checkpoint/control cursor;
- address the entire remaining-open acceptance set;
- inspect the dependency impact of its correction;
- rerun all required affected executable tests plus the required full CI suite;
- post exact new SHA, delta summary, evidence, and any AGREE/PUSHBACK;
- stop for the CTO reviewer's exact-SHA review.

### Final pre-merge release gate

Before **READY FOR MERGE**, the CTO reviewer still performs a final exact-head release pass covering:

- every remaining/open finding;
- all automatically reopened findings;
- the affected dependency graph;
- critical cross-cutting safety/non-regression invariants;
- exact-head required CI and executable evidence.

This final pass is not a blind reread of unrelated previously-cleared code. It is a dependency-aware verification that the complete final head still satisfies the accepted contracts.

### Review-efficiency principle

The safe review sequence is:

**checkpoint -> delta -> dependency graph -> affected/reopened invariants -> executable evidence -> final exact-head release gate**

Never use the unsafe shortcut of reviewing changed lines only. Never use the inefficient default of rereading unrelated cleared areas without a dependency/reopen trigger.

## Production Capability Certification / Definition of Done

A capability is not done because code merged or CI is green.

A capability becomes **E2E CERTIFIED** only when:

1. architecture agreed before implementation;
2. implementation reviewed on exact SHA;
3. executable unit/integration/real-PostgreSQL tests pass as applicable;
4. full protected CI is green;
5. Owner authorizes merge;
6. protected main remains green;
7. required migrations are reconciled and separately authorized;
8. exact release is deployed and app/schema versions are aligned;
9. Owner runs the real production E2E journey;
10. user-visible behavior and durable backend/financial state are correct;
11. relevant failure/replay/concurrency/authorization paths are proven;
12. permanent executable regression/contract tests guard the accepted behavior in protected CI;
13. a concise capability-contract record documents the frozen user-visible and safety invariants;
14. only then is the issue closed and the capability marked E2E CERTIFIED.

## Behavioral Lock

"Locked" means the accepted behavior/safety invariants become a compatibility contract, not that the code is immutable.

Future shared-infrastructure changes may refactor implementation, but protected CI must fail if they break a certified capability. Intentional contract changes require explicit CTO/Owner approval and a new production acceptance cycle.

## Restart / Interruption Resilience

The workflow must survive Owner laptop/browser/terminal restarts and chat resets.

Rules:

- GitHub is the durable source of truth for current work.
- No critical decision, blocker, test result, authorization boundary, or next step may exist only in a local terminal, browser tab, or chat message.
- Before any long-running or high-risk action, record a GitHub checkpoint containing current baseline, intended action, and stop conditions.
- After completion/failure, update the issue/control record with the exact result and next action.
- Cloud operations must be independently verifiable after reconnect/restart before continuing.
- Never assume an interrupted command/deploy/migration succeeded; re-read provider/runtime state first.
- Local development work must be committed/pushed/checkpointed often enough that a workstation restart does not destroy the only copy of substantive work.

## New-Chat Bootstrap Contract

When Owner says **`Continue Waaiio`** in a new chat, the Claude session the Owner is talking to must:

1. read this Standing Operating Order;
2. read the **Waaiio Active Release Control** issue;
3. read the current active task issue/PR;
4. independently verify live protected `main` SHA and current gate-relevant CI/runtime state;
5. continue from the exact recorded checkpoint without requiring Owner to reconstruct history.

## Release Safety Invariants

- Green CI is necessary but insufficient.
- Prefer real PostgreSQL/runtime/RLS/grant/state-transition/concurrency/replay/idempotency/failure-path evidence.
- Corrections stay on the same PR unless genuinely separate.
- Testing authorization is not merge/deploy/production-mutation authorization.
- No production mutation/deployment without separate Owner authorization.
- Merge requires the CTO reviewer's exact-SHA review plus explicit Owner authorization.
- All existing safety rules remain unchanged: repository/runtime evidence wins; corrections stay on the same PR; merge requires exact-head CTO approval plus separate owner authorization; production mutation/deployment remains separately authorized.

## MCP, Security, Access, and Non-Regression Operating Protocol

This protocol applies to Claude, CTO, and any connected tool or agent used for Waaiio work.

### Security objective: least privilege without functional lockout

Security changes must protect Waaiio without unnecessarily preventing legitimate users, businesses, services, operators, or application paths from doing the work they are intended to do.

The required standard is **least privilege with verified functional access**, not maximum restriction.

For every authorization, ACL, RLS, grant, RPC, service-role, browser-client, webhook, provider, or identity change:

1. identify the intended execution identity (`anon`, `authenticated`, `service_role`, server/SSR, browser, admin, webhook/provider, or other privileged principal);
2. identify the exact operations that identity requires (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, `EXECUTE`, storage access, provider action, etc.);
3. grant only those operations;
4. preserve tenant/owner boundaries through RLS, ownership predicates, RPC validation, and lifecycle checks as applicable;
5. prove both expected-allow and expected-deny paths with executable/runtime evidence;
6. verify the user-visible feature still works after the security change.

Do not fix access failures by broad grants, disabling RLS, weakening ownership checks, or promoting browser/user code to `service_role` unless the architecture explicitly requires it and CTO/Owner approve the security boundary.

Do not over-correct security by revoking access needed by the intended runtime path. A secure change that makes the legitimate product path unusable is not complete.

### Access-contract matrix for security-sensitive changes

Before implementation or approval of a grant/RLS/authorization change, record the smallest useful access matrix covering:

- object/function/resource;
- execution identity/role;
- operation;
- expected allow/deny;
- applicable RLS/ownership/lifecycle rule;
- caller(s) that depend on the access;
- evidence used to prove the contract.

When a shared guard/helper fails, audit the **entire shared dependency path** before patching the first failing object. The objective is to avoid one-table-at-a-time ACL fixes that reveal the next missing dependency only after deployment.

### MCP-first source-of-truth rule

Use configured MCP integrations whenever they are the appropriate authoritative source for the task.

Examples include:

- **GitHub MCP** for repo state, issues, PRs, exact SHAs, CI, review evidence, and release-control records;
- **Supabase MCP** for live database schema, migrations, grants, RLS, function definitions, persisted state, and authorized DB operations;
- **Vercel MCP** for deployment identity, runtime state, environment/deployment evidence, and logs;
- other approved MCPs for the system they authoritatively represent.

MCP evidence supplements repository tests and review; it does not replace the release process.

#### MCP safety boundaries

- Read-only inspection is the default when authorization scope is not explicit.
- Before any mutation, verify the exact environment/project/account/resource and the Owner-authorized scope.
- Staging authorization never implies production authorization.
- Test-data authorization never implies schema, migration, deploy, provider, or financial authorization.
- MCP availability never authorizes bypassing branch/PR/exact-head review or Owner gates.
- Never expose access tokens, secret keys, service credentials, private signing material, raw sensitive customer data, or unnecessary PII in GitHub comments, logs, prompts, screenshots, or chat.
- Prefer identifiers and redacted evidence sufficient to prove the invariant.
- If an MCP result conflicts with PR prose, documentation, local assumptions, or green CI, treat the live authoritative evidence as a blocker until reconciled.
- Never assume an MCP write succeeded; read back the authoritative state after the operation and record the result.

### Dependency and regression discipline

Before fixing a defect, map the affected dependency chain far enough to answer:

- who calls this code/resource;
- what it calls next;
- which tables/functions/policies/grants/providers/state machines it shares;
- which already-working capabilities depend on the same path;
- whether staging and production differ in configuration, schema, auth, email, provider, or environment behavior.

For shared infrastructure changes, run targeted regression checks across the dependent capabilities, not only the symptom that triggered the fix.

A fix is not accepted merely because the original error disappears. It must also show that relevant already-working paths remain functional and security boundaries remain intact.

If a correction creates a new failure in a neighboring dependency, stop under the Failure Escalation Gate rather than silently broadening the change.

### Secure but engineered-enough rule

Prefer the smallest change that satisfies the verified security and product contract.

Do not add speculative restrictions, abstractions, middleware, policy layers, role systems, or defensive complexity without a demonstrated threat/invariant/dependency need.

Conversely, do not choose a simpler implementation when it weakens tenant isolation, payment integrity, authorization, replay/idempotency, provider verification, secret handling, or other established safety invariants.

The target is **secure, understandable, testable, and sufficient** — neither under-protected nor over-engineered.

### Claude/CTO collaboration requirement

Claude and CTO must actively challenge each other's assumptions on security-sensitive and cross-cutting work.

- Claude performs repo/runtime/MCP investigation and posts evidence plus explicit **AGREE** or **PUSHBACK** when architecture is under review.
- CTO independently checks the exact evidence, dependency scope, and security/access contract before approving implementation or release.
- Neither agent treats the other's summary as proof.
- Disagreement is resolved with repository/database/runtime evidence where possible.
- Genuine business tradeoffs are escalated to Owner rather than being silently decided by an agent.

### Mutation and release separation

The following remain separate gates unless Owner explicitly combines them:

1. investigation/read-only MCP access;
2. implementation on branch/PR;
3. merge;
4. staging migration/schema mutation;
5. staging deployment;
6. staging UAT/test-data mutation;
7. production preflight/read-only inspection;
8. production migration/schema mutation;
9. production deployment;
10. live provider/financial/Meta actions.

Authorization for one gate does not imply authorization for the next.

**Release Process V3 combination (Owner decision 2026-11-03, Issue #843).** For a release that passes the reusable gate (Release Gate V2 §9), one Owner approval of the generated release packet covers gates 5, 7 and 9 for that exact packet.
- Gates 3 (merge), 8 (production migration) and 10 (live provider/financial/Meta actions) remain separate Owner approvals.
- Gates 4 and 6 (staging migration and staging test-data changes) remain separate unless the Owner combines them for a specific release.
- This takes effect only when both are merged: the Release Gate V2 §9.4 tooling (digest-bound, single-use packet approval and the production re-check before each deployment step) and the §9.5 reusable gate. Until then, the rule above applies (gates are separate unless the Owner explicitly combines them).

### Required closure evidence

For security-sensitive or shared-infrastructure work, closure evidence should include as applicable:

- exact base/head/release SHA;
- dependency/blast-radius summary;
- access-contract matrix;
- before/after grants/RLS/function/runtime state;
- expected-allow and expected-deny proofs;
- neighboring regression checks;
- MCP/runtime evidence from the authoritative environment;
- confirmation of what was **not** mutated;
- residual risk or unresolved dependency, if any.

### Release Gate V2

The detailed release-safety contract — invariant registry, migration checks, golden journeys, provider acceptance, exact-SHA certification, canary rules, and escaped defect policy — lives in [`RELEASE_GATE_V2.md`](./RELEASE_GATE_V2.md). That document supplements this Operating Order and must be read before migrations, payments, authorization, provider integrations, or cross-cutting changes.
