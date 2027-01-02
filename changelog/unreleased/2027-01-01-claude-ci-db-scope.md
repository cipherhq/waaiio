## 2027-01-01 — CI: skip the PostgreSQL jobs on PRs that cannot affect them

**What changed:** A new light `db-scope` job in `.github/workflows/ci.yml` decides, for each pull request, whether the nine PostgreSQL jobs are needed (shards a and b, catalog oracle, P0 security ACL, orphan DB, engage ACL, private storage, admin business saves, merchant tax). When nothing in the PR can affect them, those jobs report "skipped" and the `Migration validation` check prints "not applicable". Owner decision 2027-01-01 (coordinator chat), CTO-approved design.

**How it decides** (`scripts/ci/db-scope.mjs`): the jobs run if any changed file
- matches the always-run list: `supabase/**`, `docs/ops/**`, any `*.sql` file, `docs/migrations/**`, `lib/release-gate/**`, any `__tests__/**/fixtures/**` file, data files (JSON, SQL, text, YAML, snapshots and similar) under any `__tests__/` folder, `*-db.test.*`, `*.pg.test.*`, `scripts/**`, `.github/**`, `package*.json`, configs, `lib/payments/**`, and the authorization surface (`app/api/**`, `middleware*`, `lib/supabase/**`, `lib/auth/**`, auth/RLS/ACL/permission/tenant helpers);
- is named by `ci.yml` or a CI script it runs;
- is imported, directly or indirectly, by any database test (every `*.pg.test.*` / `*-db.test.*` file, since some jobs find them with a glob, and every test `ci.yml` or a CI script names); or
- is written as a repository path (`dir/file.ext`) in any of those tests or the code they import, since a test may read a file by path instead of importing it (for example a source-text check of `app/dashboard/reservations/page.tsx`).

The decision runs the base commit's copy of the scope script (`git show <base>:scripts/ci/db-scope.mjs`), never the pull request's own, so a pull request cannot change the rule that decides its own checks. A base without the script (this PR itself) runs everything. Changed and tracked paths are read NUL-separated with git's path quoting off, so a file name with unusual characters matches the rules as stored.

It fails open: a missing base SHA, a failed or empty diff, an unreadable file list or script, an import it cannot resolve, a computed dynamic import, or any error means run everything. Push to main, `workflow_dispatch` and `merge_group` always run everything.

**Files:** `.github/workflows/ci.yml` (db-scope job, `needs`/`if` on the 9 PG jobs, aggregate logic, header note), `scripts/ci/db-scope.mjs` (new), `lib/__tests__/ci-db-scope.test.ts` (new, runs in Main App), `AGENTS.md` (CI process line).

**What it affects:** PRs that change only pages, components, the admin app, docs or non-database tests finish much faster. All 12 required checks still report: a job skipped by its `if` counts as passing, and `Migration validation` still runs and fails if a check that ran did not pass.

**What could break:** A database test that reads a file by a path built at run time, outside the always-run folders and without the path written out, would not pull that file into the run set. Push-to-main CI still runs every database job on every merge, so such a gap would show up there.
