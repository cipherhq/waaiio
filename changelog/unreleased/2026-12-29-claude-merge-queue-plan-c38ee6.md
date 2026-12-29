## 2026-12-29 — CI runs on merge-queue commits (inert until the queue is turned on)

- **What changed:** `.github/workflows/ci.yml` now also runs on `merge_group` (`checks_requested`), the event a GitHub merge queue sends when it builds the commit that would land on main. Nothing uses it yet: the merge queue is off until the Owner changes the `protect-main` ruleset (plan in the merge-queue issue).
  - The Release Gate V2 and migration shard A jobs compare a queue commit with the queue's base (`github.event.merge_group.base_sha`). Without this, a queue run would compare the commit with itself, so the migration lint and the DB delta would check nothing.
  - The Engineering governance guard rails check the queue's commit range (base to queue commit), as they already do for pull requests and pushes to main.
- **What it affects:** CI only. Pull request, push-to-main and manual runs behave exactly as before; every changed expression only adds a `merge_group` branch.
- **What could break:** if the queue is turned on and a required check is not reported on queue runs, every queued pull request waits until the queue's timeout and is removed. All 12 required checks are jobs in this workflow, so they report on queue runs.
