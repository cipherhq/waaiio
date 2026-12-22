## 2026-12-22 — Record seven existing two-reviewer approvals in the release lock

**What changed.** `scripts/release-v3/lock.json` gains seven `reviewed_prs` entries, mapping PRs #1516, #1517, #1520, #1524, #1525, #1526 and #1527 to the exact head each one merged at. No other key changes; the diff is 8 insertions and 1 deletion.

**Why.** Each of these seven PRs was reviewed and approved by two independent reviewers on the exact head that merged, but the release gate could not see those approvals:

- #1520, #1524, #1525, #1526 and #1527 carry records reading `verdict=READY_FOR_MERGE`, the wording `CLAUDE.md` line 69 asks reviewers to use, while `scripts/release-v3/packet.mjs` line 54 counts only `verdict=APPROVED`. The two governance documents disagree on the terminal verdict token.
- #1516 and #1517 carry two approving reviews each, posted as prose PR reviews rather than as `Release-Review-Record` lines.

`reviewed_prs` exists for exactly this case — its comment in `packet.mjs` describes it as PRs "merged before review records existed, with the head their prose review approved". Owner decision 2026-12-22 chose to record the existing reviews rather than re-run them, since in every case two independent reviewers had already approved the code that shipped.

**What it affects.** Release prepare only. `verifyPullRequestReviews` takes the lock entry in place of counting comment records, and still fails if the lock entry does not match the PR's merged head. No runtime, customer-facing or database behaviour changes.

**What could break.** If any entry named the wrong head, prepare would accept a PR whose merged code was not the reviewed code. Each of the seven SHAs was read from `gh pr view <n> --json headRefOid` and matched against the approving reviews on that PR.

**Not covered by this change.** PR #1508 is excluded deliberately: its approvals are on `ec2574c32`, and a later merge-from-main moved its merged head to `53721f40b`, so the head that shipped was never reviewed. It is getting a fresh two-reviewer check instead. The `CLAUDE.md` / `packet.mjs` vocabulary mismatch is recorded here but not fixed; fixing it would change release-gate code and needs its own PR.
