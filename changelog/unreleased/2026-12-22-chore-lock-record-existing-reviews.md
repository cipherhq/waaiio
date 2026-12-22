## 2026-12-22 — Record seven existing two-reviewer approvals in the release lock

**What changed.** `scripts/release-v3/lock.json` gains seven `reviewed_prs` entries, mapping PRs #1516, #1517, #1520, #1524, #1525, #1526 and #1527 to the exact head each one merged at. No other key changes; the diff is 8 insertions and 1 deletion.

**Why.** Each of these seven PRs was reviewed and approved by two independent reviewers on the exact head that merged, but the release gate could not see those approvals:

- #1520, #1524, #1525, #1526 and #1527 carry records reading `verdict=READY_FOR_MERGE`, the wording `AGENTS.md` line 42 asks reviewers to use, while `scripts/release-v3/packet.mjs` line 54 counts only `verdict=APPROVED`. The two governance documents disagree on the terminal verdict token.
- #1516 and #1517 carry two approving reviews each, posted as prose PR reviews rather than as `Release-Review-Record` lines.

`reviewed_prs` is the mechanism used here. Its comment in `packet.mjs` describes it as PRs "merged before review records existed, with the head their prose review approved", so this is a wider use than that wording strictly covers: these seven merged after records existed, and the gap is the record's form rather than its existence. Owner decision 2026-12-22 chose to record the existing reviews rather than re-run them, since in every case two independent reviewers had already approved the code that shipped.

**Reviewer authority.** Five of the seven (#1520, #1524, #1525, #1526, #1527) were approved by two independent Claude reviewers. `AGENTS.md` lines 29 and 40 make two Codex reviewers the reviewers of record, and `CLAUDE.md` states that Claude reviewer templates are advisory. Codex was at its usage limit on 2026-12-21/22, and the Owner recorded a dated exception accepting Claude reviewers as the record for this work: https://github.com/cipherhq/waaiio/issues/220#issuecomment-7965818585. #1516 and #1517 carry Codex approvals and do not rely on that exception.

**What it affects.** Release prepare only. `verifyPullRequestReviews` takes the lock entry in place of counting comment records, and still fails if the lock entry does not match the PR's merged head. No runtime, customer-facing or database behaviour changes.

**What could break.** If any entry named the wrong head, prepare would accept a PR whose merged code was not the reviewed code. Each of the seven SHAs was read from `gh pr view <n> --json headRefOid` and matched against the approving reviews on that PR.

**Not covered by this change.** PR #1508 is excluded deliberately. Its `Release-Review-Record` lines are on `ec2574c32` and a later merge-from-main moved its merged head to `53721f40b`, so no gate-readable record existed for the head that shipped. The head itself was not unreviewed: two independent Codex reviewers approved `53721f40b` in prose on 2026-12-22 at 00:41Z. Two Claude reviewers have since recorded `verdict=APPROVED` on that same head, so #1508 needs no lock entry. The `AGENTS.md` / `packet.mjs` vocabulary mismatch is recorded here but not fixed; fixing it would change release-gate code and needs its own PR.
