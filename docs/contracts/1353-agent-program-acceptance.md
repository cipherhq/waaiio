# #1353 sales-agent program — implementation acceptance ledger

Authority: [requirements r8 main](https://github.com/cipherhq/waaiio/issues/1353#issuecomment-7647212604), normative [D2 appendix](https://github.com/cipherhq/waaiio/issues/1353#issuecomment-7647198167) and [D4/D5 appendix](https://github.com/cipherhq/waaiio/issues/1353#issuecomment-7647202451). Both independent requirements reviews APPROVED; [Owner wording approval](https://github.com/cipherhq/waaiio/issues/1353#issuecomment-7651415792). Original contract and ten clarifications remain authoritative.

This PR is **compatibility app A only**, the first ordered build step. It freezes 73 existing business columns across 15 reads/returning calls in nine files before any agent columns/ACLs exist. No schema, attribution, commission, receipt, payout or activation authority is implemented here. B/C and full-feature acceptance remain pending. An A result cannot be reported as completion of #1353.

## Executable evidence boundaries

- New actual-handler/disposable-PostgreSQL proof: `lib/__tests__/agent-business-compat-1353.pg.test.ts`. Uses the existing PostgreSQL query adapter, with controlled Auth SDK/admin verification/cookies and child dashboard components. Actual route handlers and the dashboard server component run; this is not mounted browser UI certification. Its reduced fixture derives column names independently from the committed catalog lock plus deltas through M614. It tests old-schema reads, future-column exclusion, scoped returning writes, exports and normal/impersonation dashboard props; it is not migration replay or PostgREST/RLS certification.
- Neighboring actual runtime regressions: reseller status client/scoping, custom-flow handoff, session resilience, post-completion, native registration; existing full-suite coverage also applies.
- CI discovers the new `.pg.test.ts` in `security-acl-tests` / `Run .pg.test.ts files in parallel with isolated databases` and checks zero skips. The main non-database job excludes that file. Actual CI execution/count/SHA must be recorded on the PR after a run, never inferred from this wiring.
- Owner release order remains A → schema B → app C. A works on the pre-agent schema. Verify deployed app/client compatibility before restrictive B; rolling C back targets A, retaining financial evidence and ACLs.

## Local verification checkpoint

- Focused neighboring runtime regressions: five files, 186 passed.
- Actual handlers/server-component over PostgreSQL16: 12 passed, zero failed/skipped. This includes preserving normal derived arrays and the existing impersonation omission. The Business type makes only those three already-omitted fields optional; no runtime capability behavior changes.
- Raw full npm test run: 27,611 passed, 13 failed, 3,615 pending; database-only files rejected absent full-replay URLs. This run is not reported as green.
- Under UTC, the nine non-database failure files reran: 373 passed, one repository-scan timeout. That final file subsequently passed in isolation as a complete file: 20 passed, zero failed/skipped, with the normal deadline and unchanged assertions.
- Production npx next build passed after the literal-projection/type corrections, using a command-only 8 GB heap. CI/exact-head source reviews remain pending. Local output has no CI execution claim.

## Per-ID status

“Partial” means preparatory source exists; no full feature pass is implied. Exact execution results belong in the PR record.

| ID | Responsible runtime path / planned proof | State in A |
|---|---|---|
| B1 | Agent reconciliation/reporting and launch measure | Pending |
| B2 | Private go-live fact → monthly eligibility/tier engine; PG money tests | Pending |
| B3 | Canonical cash/allocation/adjustment ingestion; both-custody money tests | Pending |
| B4 | Enterprise receipt/tranche/reversal engine; actual-payment +60-day PG proof | Pending |
| B5 | Statement provision, FX/minimum/tax and confirmed-payment lifecycle | Pending |
| B6 | Existing merchant/reseller/channel behavior; neighboring regression suites | Partial |
| F1 | Existing payload projections; later dedicated full-admin agent APIs | Partial |
| F2 | Versioned signup/introduction + eligibility evidence | Pending |
| F3 | Immutable first introduction/go-live; concurrent handler→DB tests | Pending |
| F4 | Original-period statements and append-only corrections | Pending |
| F5 | Any-positive-currency count and 9/10/24/25 tiers | Pending |
| F6 | Receipt roots/aliases/allocations and completeness holds | Pending |
| F7 | Enterprise first/held/released/paid/reversed lifecycle | Pending |
| F8 | Original-currency clawbacks and refund-before-ingestion | Pending |
| F9 | Gross minimum after clawbacks, negative carry/rollover | Pending |
| F10 | Original fee currency → provider quote → actual payout FX | Pending |
| F11 | Separate approve/external payment/immutable confirmation | Pending |
| F12 | Withholding, remittance and receipt recording | Pending |
| F13 | Provided-at dispute clock and independent finality | Pending |
| F14 | Cancellation, uncertain transfers and retry fencing | Pending |
| F15 | Durable timeout/retry/reauth and original go-live evidence | Pending |
| F16 | Nine legacy business readers, existing bot/native/reseller journeys | Partial |
| S1 | Schema/private tables, keys/checks/indexes/canonical units | Pending |
| S2 | Cash time, original source period, go-live and exclusions | Pending |
| S3 | Exact minor-unit arithmetic/rounding/allocation money tests | Pending |
| S4 | Common agent/control/period/source/payout locking; races | Pending |
| S5 | A projections only; B ACL/RLS/getter + HTTP allow/deny still required | Partial |
| S6 | Private definers/invoker wrappers/paths/grants/catalog proof | Pending |
| S7 | Full-admin assurance and bound atomic single-use step-up | Pending |
| S8 | Both custody routes/fee/trial/duplicate/refund regression | Pending |
| S9 | Shared completeness/reconciliation holds and fault capture | Pending |
| S10 | FX, tax and actual-transfer reconciliation | Pending |
| S11 | Unchanged channel/payment/fulfilment authority regression | Partial |
| S12 | A compatibility preparation; B/C rollout and rollback matrix later | Partial |
| S13 | Named business callers/projection impact; later receipt/activation hooks | Partial |
| S14 | Focused/full/build/CI and exact-head independent reviews | Pending verification |

No merge, hosted schema application, deployment, live provider operation or money movement is authorized by this ledger.
