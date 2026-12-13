# Assisted catalogue import acceptance (#1352)

Contract: [requirements r7](https://github.com/cipherhq/waaiio/issues/1352#issuecomment-7644673689), independently approved for the changed requirements ([A](https://github.com/cipherhq/waaiio/issues/1352#issuecomment-7644751127), [B](https://github.com/cipherhq/waaiio/issues/1352#issuecomment-7644752073)). Document SHA-256: `1a4609cd709e917b319d51a940c051786e25d8a7aebe86ccd3dea4614aacc7dc`. B/F authority remains the Owner's original feature contract and recorded consent/catalogue-only service decisions.

Schema is isolated in [PR #1354](https://github.com/cipherhq/waaiio/pull/1354). This application PR depends on that schema. No hosted schema application, merge, deployment, provider operation or money movement is authorized.

## Acceptance ledger

The PR records exact tested SHA, actual commands, CI job/step and per-file counts. Planned CI steps are not proof of execution.

| IDs | Runtime path | Actual local evidence | Status / practical limit |
|---|---|---|---|
| B1/B2/B3 | Admin preparation -> owner's existing activation and catalogue | Handler, rendered admin/merchant and existing activation regression suites below | Local functional proof; full hosted golden journey and Owner manual acceptance pending |
| F1/F2/S2 | Onboarding queue -> four catalogue actions -> actual requirePlatformAdmin | routes.pg: real handler and actual admin-gate decisions with controlled Auth SDK boundary; denied aal1/non-full-admin/revoked/invalid/missing identity; allowed full admin; invitation binding | Local pass; no claim of hosted JWT/provider certification |
| F3/F7/F8/S4/S5 | catalogue GET -> structured parser -> optional server-only AI -> review | catalog-source: owned HTTP server, DNS pin adapter, robots/redirect/body/time/page controls, structured-first and controlled AI; catalog-parse/catalog-price: source and review validation, exact decimal lexemes before floating conversion, explicit cross-page candidate, visible-text and AI-context cap disclosures; AI context stays valid bounded JSON | Local pass; no live merchant-site or paid AI operation |
| F4/F5/F9/F10/S3/S6 | reviewed submission -> prepare -> Sharp/storage -> commit/status/abandon | routes.pg: actual migration/RPCs, concrete permission before upload, full mixed/all-rejected review recovery independent of validated write identities, stable image/entity correlation, lost prepare/commit/fence responses, late old worker, explicit failed rows, authoritative completion reconciliation | Local pass; storage and source boundaries controlled, actual Sharp bytes; orphan cleanup limited as documented |
| F6/S7 | inactive imported services -> merchant settings -> direct owner data mutations | schema SQL contract plus routes.pg owner/foreign-owner edits; merchant rendered service view/edit/delete affordances and guidance; lifecycle.pg exercises actual ServicesPage Save/Delete against authenticated-owner PostgreSQL | Local pass; real scheduling/provider journey pending Owner staging test |
| F5/F6/F11/B2 | existing Products/Services and activation | lifecycle.pg invokes actual catalogue import, account consent, activate-admin-invite and onboarding/verify handlers, actual finalizeOnboarding, then merchant service Save/Delete and owner/foreign-owner product SQL; merchant.test.tsx and existing activation/sign-in/booking/CSV regressions | Local pass with actual SQL and Sharp; Auth SDK, assigned channel, trial eligibility, source and storage controlled. Complete hosted password/provider/live-shop E2E not claimed |
| S1/S3/S7 | M615 invoker RPCs/immutable evidence/readiness/RLS/rollback | Separate schema PR's actual SQL contract, PostgreSQL17 catalog delta and independent reviews | See #1354 exact-head evidence; app tests do not substitute for schema certification |
| S8 | unchanged payments, bot and channel boundaries | Surgical diff, existing affected regression suites and independent exact-head source traces of both custody routes | Source non-regression only; no provider acceptance claim |
| S9/all | build/test/CI/review/Owner release gates | PR execution record and two fresh exact-head independent Codex reviews | Pending until recorded; release/hosted/manual gates remain Owner-only |

## New admin action protection

All actions share /api/admin/onboarding/[id]/catalog and require approved-origin JSON plus the existing full-admin/session/aal2 helper. No client-supplied business or owner controls the target.

| Action | Admin auth | Sensitive step-up | UI step-up | Database identity / scope | Risk |
|---|---|---|---|---|---|
| status | Full admin + aal2 | N/A | N/A | service client; selected invitation; historical read only | Catalogue/evidence read |
| extract | Full admin + aal2; per-admin extraction limit | N/A | N/A | service-derived eligible target, no catalogue writes | Untrusted public source |
| import | Full admin + aal2; per-admin rate limit | N/A | N/A | service-only prepared snapshot/atomic commit; pending target and owner checked again | Provisional catalogue data |
| abandon | Full admin + aal2 | N/A | N/A | service-only request fence under business -> invitation locks; actor independently audited | Recovery/data integrity |

No credential, payment, account-activation, entitlement or Meta authority is granted by these actions.

## Recovery and handoff

Unknown outcomes freeze editing. Fresh tabs recover unfinished requests from server history, and new submissions recheck that history before generating a replacement key. Resume keeps the same request identity/content. “Correct remaining items” first confirms an immutable request fence and its authoritative successful outcomes, then exposes only the remaining candidates for explicit correction under a new request. Historical status remains readable after activation/cancellation, including cleared business linkage, through the ordinary queue navigation; new imports stay pending-only. Source changes and re-extraction start clear the previous review and require a fresh extraction. Exact source and operator price text remain separate. The immutable snapshot retains rejected rows and their errors, while only validated rows obtain write identities. After a confirmed fence, status projects actionable image-completion messages only for prepared image rows without authoritative outcomes; it preserves original evidence and makes no claim about a failure cause or timestamp.

Revert the application before any separately reviewed/authorized schema rollback. Preserve consent, successes and fences. A delayed upload or process termination can leave an unreferenced storage object; complete orphan elimination is not asserted.

Done locally: importer, full review/permission/recovery UI, terminal queue history, exact price handling, bounded extraction disclosures, narrow shared helpers, inactive service guidance, and actual activation/merchant lifecycle coverage. Remaining: final exact-head CI/reviews, full hosted lifecycle/Owner manual acceptance, separately authorized schema/application release, and #1353 after its requirements gate.
