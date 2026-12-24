## 2026-12-24 — CI workflow back under GitHub's 500 KB limit: 21 step bodies moved to scripts

**What changed.** Twenty-one inline `run:` bodies in the `catalog-oracle` job of
`.github/workflows/ci.yml` now live in their own files under `scripts/`, each
invoked as `run: bash scripts/<name>.sh`. The bodies moved verbatim — same
commands, same order, same expected test counts and receipts. Each step keeps
its own `name:` and `env:` block in the workflow, so nothing about how the steps
are selected, named or configured changes.

Measured with `wc -c` (bytes, not characters — the file holds multi-byte
em-dashes and ✅/❌ inside `echo` strings, so character counts overstate the
headroom by about 1.4 KB):

| | bytes | spare under 512,000 |
|---|---|---|
| before (`origin/main` `e641c7e3b`) | 511,878 | 122 |
| after | 432,912 | 79,088 |

The moved steps, with the migration each verifies:

- `scripts/ci-verify-m598-fair-use-reply-limits.sh` (M598)
- `scripts/ci-verify-m602-fair-use-warnings.sh` (M602)
- `scripts/ci-verify-m608-fair-use-trial-warnings.sh` (M608)
- `scripts/ci-verify-m607-late-payment-stage-2.sh` (M607)
- `scripts/ci-verify-m622-late-payment-reopen-guard.sh` (M622)
- `scripts/ci-verify-m627-genuine-check.sh` (M627)
- `scripts/ci-verify-m641-worker-quotas-export.sh` (M641)
- `scripts/ci-verify-m642-dual-domain-check.sh` (M642)
- `scripts/ci-verify-m645-scoped-service-facade.sh` (M645)
- `scripts/ci-verify-m653-service-billing-purpose.sh` (M653)
- `scripts/ci-verify-m658-dva-foundation.sh` (M658)
- `scripts/ci-verify-m659-dva-transfer-receipts.sh` (M659)
- `scripts/ci-verify-m606-pay-on-delivery-stage-1.sh` (M606)
- `scripts/ci-waaiio-delivery-604.sh` (M604)
- `scripts/ci-waaiio-delivery-605.sh` (M605)
- `scripts/ci-waaiio-delivery-609.sh` (M609)
- `scripts/ci-waaiio-delivery-617.sh` (M617)
- `scripts/ci-waaiio-delivery-619.sh` (M619)
- `scripts/ci-waaiio-delivery-624.sh` (M624)
- `scripts/ci-waaiio-delivery-631.sh` (M631)
- `scripts/ci-waaiio-delivery-635.sh` (M635)

**Why.** GitHub refuses a workflow file over 512,000 bytes and then runs **no
job at all**: the run is marked failed with zero jobs, which reads as a
mysterious whole-run failure rather than a size error. At 511,878 bytes the file
had 122 bytes of headroom for the whole repository, so the next step anyone
added would have silently disabled CI for that branch and for everything merged
after it. One session already lost two pushes to this, and an open PR had to
delete an artifact upload to fit. `24c8d0f4c` (M681) set the precedent for
moving a single body out; this applies the same shape in bulk.

**Which files.** `.github/workflows/ci.yml` (21 step bodies replaced by a
one-line `bash scripts/…` call) and the 21 new scripts, each
`#!/usr/bin/env bash` followed by the body exactly as the YAML block scalar
produced it — the same shape as the existing
`scripts/ci-waaiio-delivery-603.sh`.

**What it affects.** The `catalog-oracle` CI job only. The parsed workflow still
has 16 jobs and 424 steps, the other 403 `run:` strings are byte-identical, and
every step's `name:`, `env:`, `if:`, `shell:` and `working-directory:` are
unchanged. Each moved body still starts with `set -euo pipefail` and still
prints its own zero-skip test receipt and rollback-exactness proof. The release
gates (`scripts/release-gate-v3.mjs`, `scripts/reduced-release-gate.mjs`,
`scripts/release-phase-gate.mjs`, `scripts/release-v3/platform.mjs`) reference
`ci.yml` only as a workflow path in GitHub API queries, never by content.

**What could break.** A step body that relied on the step's own shell rather
than a child shell would behave differently — none does: no moved body touches
`$GITHUB_ENV`, `$GITHUB_OUTPUT`, `$GITHUB_STEP_SUMMARY`, `$0`, `BASH_SOURCE`,
`trap`, `shopt` or `cd`, and none uses `export VAR="$(cmd)"`. Future work should
check `wc -c .github/workflows/ci.yml` before adding another inline body: the
limit is a hard 512,000 bytes and the failure mode is a run with no jobs.
