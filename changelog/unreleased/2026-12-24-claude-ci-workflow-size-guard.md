## 2026-12-24 — Guard rail: fail the build before ci.yml reaches GitHub's 500 KB workflow cap

**What changed.** `scripts/agent-guard-rails.mjs`'s `rulebook` check now also measures
`.github/workflows/ci.yml` and refuses above **500,000 bytes**, against GitHub's hard
cap of 512,000. On a pass it prints the size, the limit and the cap; on a failure it
names all three and says how to fix it — move a large inline `run:` body into
`scripts/` and call it with `run: bash scripts/<name>.sh`.

**Why.** GitHub refuses a workflow file over 512,000 bytes and then runs **no job at
all**: the run is marked failed with zero jobs, so it presents as a mysterious
whole-run failure rather than a size error. `ci.yml` reached 511,878 bytes — 122 bytes
of headroom for the whole repository — before PR #1545 brought it back to 432,912. One
session lost two pushes to this before diagnosing it, and an open PR had to delete an
artifact upload to fit. Nothing in the repository failed a build as the file grew, so
the next occurrence would have been just as expensive to diagnose. Owner-approved as
its own item after #1545, because it adds a new way for CI to fail.

**Where it runs, and what it costs.** Inside the existing `rulebook` command, which the
`Engineering governance` CI job already invokes unconditionally on every event. No new
job, no new step, and **not one byte added to `ci.yml`** — the file the guard protects.

**Measured in bytes, not characters.** `statSync().size`, never a string `.length`.
`ci.yml` holds multi-byte UTF-8 (em-dashes, ✅/❌ inside `echo` strings), so a character
count reads about 1,420 bytes small and would make the guard quietly too generous. A
test pins this: a workflow of 499,998 characters that is 500,002 bytes is refused.

**Threshold.** 500,000, not 512,000, so the build fails while roughly 12 KB of room is
left to move a step body out — rather than at the silent edge, where the branch that
trips it cannot run CI at all.

**Which files.** `scripts/agent-guard-rails.mjs` (three constants and one check inside
`checkRulebook`, plus the usage line in the header comment) and
`scripts/__tests__/agent-guard-rails.test.ts` (five tests: the real repository passes and
its reported size equals `statSync`; exactly 500,000 passes and 500,001 is refused; the
message names the hard cap, "runs no job at all", "zero jobs" and the way out; bytes are
measured rather than characters; a missing workflow file is refused). Suite: 78 passed.

**What it affects.** The `Engineering governance` job gains a reason to fail, and so do
`rulebook` runs anywhere. Nothing else: the other guard rails (AI attribution,
machine-only paths, pushes to `main`, force-pushes, `AGENTS.md` size, `CLAUDE.md`
import) are untouched, and the git hooks still call the same commands they did.

**What could break.** A branch whose `ci.yml` is already over 500,000 bytes now fails
`Engineering governance` — which is the point, but it means the fix has to come before
the merge rather than after. The check refuses a missing `.github/workflows/ci.yml`, so
`rulebook` must be run from the repository root, as `AGENTS.md` and `CLAUDE.md` already
required. The threshold is a constant in one place; raising it towards 512,000 would
restore the silent-edge failure and should not be done without understanding that.
