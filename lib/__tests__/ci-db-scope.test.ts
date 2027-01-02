/**
 * CI database scope (Owner decision 2027-01-01, coordinator chat): a pull request skips the
 * PostgreSQL jobs only when nothing it changes can affect them, and every uncertain case runs them.
 * Also checks ci.yml keeps every required check and stays under GitHub's workflow size limit.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { changedFilesFromGit, decide, importClosure, insideStringOrComment, listFilesFromGit, namedInCi, namedPaths } from '../../scripts/ci/db-scope.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

// Many cases scan the whole repository's import graph: about 1 s of CPU, but far longer on a loaded runner.
vi.setConfig({ testTimeout: 60_000 });

const ROOT = join(__dirname, '..', '..');
const CI_PATH = join(ROOT, '.github/workflows/ci.yml');
const ciText = readFileSync(CI_PATH, 'utf8');
const repoFs = {
  exists: (p: string) => { try { return statSync(join(ROOT, p)).isFile(); } catch { return false; } },
  read: (p: string) => readFileSync(join(ROOT, p), 'utf8'),
  list: () => execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean),
};
const pr = (changedFiles: string[] | null, fs = repoFs, text = ciText) => decide({ event: 'pull_request', changedFiles, ciText: text, fs });

/** A tiny in-memory repository for the fail-open cases. */
function memoryFs(files: Record<string, string>) {
  return {
    exists: (p: string) => Object.prototype.hasOwnProperty.call(files, p),
    read: (p: string) => {
      if (!(p in files)) throw new Error(`ENOENT ${p}`);
      return files[p];
    },
    list: () => Object.keys(files),
  };
}
const MINI_CI = 'run: npx vitest run lib/__tests__/thing.test.ts\n';

describe('which changes skip the database jobs on a pull request', () => {
  it.each([
    'app/dashboard/settings/page.tsx',
    'app/page.tsx',
    'components/ReturnToShop.tsx',
    'README.md',
  ])('a change only to %s skips them', (file) => {
    expect(pr([file])).toMatchObject({ runDb: false });
  });

  it.each([
    ['a migration', 'supabase/migrations/725_example.sql'],
    ['an ops runbook', 'docs/ops/release.md'],
    ['a database test', 'lib/__tests__/own-number-shared-bot-db.test.ts'],
    ['a disposable-PostgreSQL test', 'lib/__tests__/example.pg.test.ts'],
    ['a script', 'scripts/changelog/collect.mjs'],
    ['the workflow itself', '.github/workflows/ci.yml'],
    ['package.json', 'package.json'],
    ['package-lock.json', 'package-lock.json'],
    ['payments code', 'lib/payments/process-success.ts'],
    ['an API route', 'app/api/anything/route.ts'],
    ['middleware', 'middleware.ts'],
    ['Supabase client code', 'lib/supabase/service.ts'],
    ['auth code', 'lib/auth/session.ts'],
    ['an authorization helper', 'lib/admin-auth.ts'],
    ['an access guard', 'lib/capabilities/api-guard.ts'],
    ['a capability guard', 'lib/bot/flows/shared/capability-guard.ts'],
    ['security helpers', 'lib/security/session-check.ts'],
    ['the vitest config', 'vitest.config.ts'],
    ['tsconfig', 'tsconfig.json'],
  ])('%s runs them', (_label, file) => {
    expect(pr([file])).toMatchObject({ runDb: true });
  });

  // Files tests and CI tools open by path, not import (#1807 reviews A 8300554570 and B 8300596189).
  it.each([
    ['a SQL fixture beside a test', 'lib/tax/__tests__/precision-fixture.sql'],
    ['a SQL file in the test fixtures folder', 'lib/__tests__/fixtures/staging-promote-channel-candidate.sql'],
    ['a SQL file anywhere', 'docs/sql/example.sql'],
    ['the release-gate bootstrap', 'lib/release-gate/ci-bootstrap.sql'],
    ['release-gate code', 'lib/release-gate/gate.ts'],
    ['a pending migration', 'docs/migrations/pending/464_atomic_customer_subscription_failure.sql'],
    ['a JSON fixture', 'lib/__tests__/fixtures/late-payment-world/world.json'],
    ['a fixture in any test fixtures folder', 'lib/bot/__tests__/fixtures/session.ts'],
    ['a JSON baseline beside a database test', 'lib/tax/__tests__/finance-bank-order-baseline.json'],
  ])('%s runs them', (_label, file) => {
    expect(pr([file])).toMatchObject({ runDb: true });
  });

  it.each([
    ['atomic-reschedule-db reads scheduling.flow.ts', 'lib/bot/flows/scheduling.flow.ts'],
    ['p1-appointment-closure (migration shard B) reads the reservations page', 'app/dashboard/reservations/page.tsx'],
  ])('a source file a database job\'s test reads by path runs them (%s)', (_label, file) => {
    expect(pr([file])).toMatchObject({ runDb: true });
  });

  it('a file named by path in a CI test, and imported by nothing, runs them; an unnamed one skips', () => {
    const fs = memoryFs({
      'lib/__tests__/thing.test.ts': "const src = readFileSync(join(ROOT, 'lib/widgets/read-by-path.ts'), 'utf8');\n",
      'lib/widgets/read-by-path.ts': 'export const x = 1;\n',
      'lib/widgets/other.ts': 'export const y = 1;\n',
      'lib/__tests__/x-db.test.ts': '\n',
    });
    expect(pr(['lib/widgets/read-by-path.ts'], fs, MINI_CI)).toMatchObject({ runDb: true, reason: expect.stringContaining('named by path') });
    expect(pr(['lib/widgets/other.ts'], fs, MINI_CI)).toMatchObject({ runDb: false });
  });

  it('code a database suite imports runs them (the own-number suite runs bot.service.ts)', () => {
    expect(pr(['lib/bot/bot.service.ts'])).toEqual({ runDb: true, reason: 'imported by a CI test: lib/bot/bot.service.ts' });
  });

  it('a page-only change plus one database-relevant file runs them', () => {
    expect(pr(['app/page.tsx', 'supabase/migrations/725_example.sql'])).toMatchObject({ runDb: true });
  });

  it('a file ci.yml names runs them even when nothing imports it', () => {
    const fs = memoryFs({ 'lib/__tests__/thing.test.ts': '', 'docs/seed.md': '' });
    expect(pr(['docs/seed.md'], fs, `${MINI_CI}run: cat docs/seed.md\n`)).toMatchObject({ runDb: true, reason: 'named in ci.yml or a CI script: docs/seed.md' });
  });

  it('code imported only by a database test that a job finds with a glob runs them', () => {
    const fs = memoryFs({
      'lib/__tests__/thing.test.ts': '',
      'lib/__tests__/globbed.pg.test.ts': "import { x } from '@/lib/only-here';",
      'lib/only-here.ts': '',
    });
    expect(pr(['lib/only-here.ts'], fs, MINI_CI)).toEqual({ runDb: true, reason: 'imported by a CI test: lib/only-here.ts' });
  });

  it('code imported only by a test a CI script names runs them', () => {
    const fs = memoryFs({
      'scripts/ci-run-suites.sh': 'npx vitest run lib/__tests__/screen.test.tsx',
      'lib/__tests__/screen.test.tsx': "import Page from '@/app/dashboard/screen/page';",
      'app/dashboard/screen/page.tsx': '',
    });
    expect(pr(['app/dashboard/screen/page.tsx'], fs, 'run: bash scripts/ci-run-suites.sh\n')).toMatchObject({ runDb: true, reason: 'imported by a CI test: app/dashboard/screen/page.tsx' });
  });

  it('a real database test reached only through the isolated-PG glob is a starting point', () => {
    const named = namedPaths(ciText, repoFs.list(), repoFs);
    expect(named).not.toBeNull();
    expect(named!.has('scripts/ci-isolated-pg-tests.sh')).toBe(true);
  });
});

describe('every event other than a pull request runs everything', () => {
  it.each(['push', 'workflow_dispatch', 'merge_group', undefined])('%s', (event) => {
    expect(decide({ event, changedFiles: ['app/page.tsx'], ciText, fs: repoFs })).toMatchObject({ runDb: true });
  });
});

describe('it fails open: anything uncertain runs the database jobs', () => {
  it('a diff that could not be read (missing base, shallow clone)', () => {
    expect(pr(null)).toEqual({ runDb: true, reason: 'changed files unavailable' });
  });

  it('an empty diff', () => {
    expect(pr([])).toEqual({ runDb: true, reason: 'empty diff' });
  });

  it('an unreadable ci.yml', () => {
    expect(pr(['app/page.tsx'], repoFs, '')).toEqual({ runDb: true, reason: 'ci.yml unreadable' });
  });

  it('an import that cannot be resolved', () => {
    const fs = memoryFs({ 'lib/__tests__/thing.test.ts': "import { x } from '@/lib/missing';" });
    expect(pr(['app/page.tsx'], fs, MINI_CI)).toEqual({ runDb: true, reason: "cannot resolve '@/lib/missing' from lib/__tests__/thing.test.ts" });
  });

  it('a dynamic import whose target is computed', () => {
    const fs = memoryFs({ 'lib/__tests__/thing.test.ts': 'const m = await import(name);' });
    expect(pr(['app/page.tsx'], fs, MINI_CI)).toMatchObject({ runDb: true, reason: 'computed dynamic import in lib/__tests__/thing.test.ts' });
  });

  it('a file that cannot be read', () => {
    const fs = { exists: (p: string) => p === 'lib/__tests__/thing.test.ts', read: () => { throw new Error('EACCES'); }, list: () => ['lib/__tests__/thing.test.ts'] };
    expect(pr(['app/page.tsx'], fs, MINI_CI)).toMatchObject({ runDb: true, reason: 'cannot read lib/__tests__/thing.test.ts' });
  });

  it('no database test files found', () => {
    expect(pr(['app/page.tsx'], memoryFs({ 'app/page.tsx': '' }), 'run: echo nothing\n')).toEqual({ runDb: true, reason: 'no database test files found' });
  });

  it('the repository file list cannot be read', () => {
    const fs = { ...memoryFs({ 'lib/__tests__/thing.test.ts': '' }), list: () => { throw new Error('git failed'); } };
    expect(pr(['app/page.tsx'], fs, MINI_CI)).toEqual({ runDb: true, reason: 'repository file list unavailable' });
  });

  it('a CI script cannot be read', () => {
    const fs = {
      exists: (p: string) => p === 'scripts/ci-run.sh',
      read: () => { throw new Error('EACCES'); },
      list: () => ['scripts/ci-run.sh'],
    };
    expect(pr(['app/page.tsx'], fs, 'run: bash scripts/ci-run.sh\n')).toEqual({ runDb: true, reason: 'a CI script could not be read' });
  });

  it('the command line: a missing base SHA prints run_db=true', () => {
    const out = execFileSync('node', ['scripts/ci/db-scope.mjs', '--event', 'pull_request', '--head', 'HEAD'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } });
    expect(out).toContain('run_db=true');
    expect(out).toContain('reason=changed files unavailable');
  });

  it('the command line: a base SHA that is not in the clone prints run_db=true', () => {
    const out = execFileSync('node', ['scripts/ci/db-scope.mjs', '--event', 'pull_request', '--base', 'f'.repeat(40), '--head', 'HEAD'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } });
    expect(out).toContain('run_db=true');
  });

  it('the command line: push prints run_db=true', () => {
    const out = execFileSync('node', ['scripts/ci/db-scope.mjs', '--event', 'push'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } });
    expect(out).toContain('run_db=true');
  });
});

describe('the import closure follows the imports a test actually loads', () => {
  it('follows @/ and relative imports transitively, and ignores packages', () => {
    const fs = memoryFs({
      'lib/__tests__/thing.test.ts': "import { a } from '@/lib/a';\nimport { vi } from 'vitest';",
      'lib/a.ts': "export { b } from './b';",
      'lib/b.ts': 'export const b = 1;',
    });
    expect([...importClosure(['lib/__tests__/thing.test.ts'], fs).files!].sort()).toEqual(['lib/__tests__/thing.test.ts', 'lib/a.ts', 'lib/b.ts']);
  });

  it('text that only looks like an import, inside a string or a comment, is not followed when it cannot be resolved', () => {
    const fs = memoryFs({
      'lib/__tests__/thing.test.ts': [
        `expect(src).not.toContain("from '@/lib/gone'");`,
        `// import { old } from '@/lib/also-gone';`,
        `// every import( must be a literal`,
        `import { real } from '@/lib/real';`,
      ].join('\n'),
      'lib/real.ts': '',
    });
    expect([...importClosure(['lib/__tests__/thing.test.ts'], fs).files!].sort()).toEqual(['lib/__tests__/thing.test.ts', 'lib/real.ts']);
  });

  it('a real unresolvable import on its own line still fails open', () => {
    const fs = memoryFs({ 'lib/__tests__/thing.test.ts': "const x = 1; import('@/lib/gone');" });
    expect(importClosure(['lib/__tests__/thing.test.ts'], fs)).toEqual({ unresolved: "cannot resolve '@/lib/gone' from lib/__tests__/thing.test.ts" });
  });

  it.each([
    [`expect(src).toContain("from '@/x'")`, true],
    [`  // import x from '@/x'`, true],
    [` * import x from '@/x'`, true],
    [`import x from '@/x'`, false],
    [`} from '@/x'`, false],
  ])('insideStringOrComment(%s) is %s', (line, expected) => {
    expect(insideStringOrComment(line, line.indexOf("'@/x'") - 'from '.length)).toBe(expected);
  });

  it('resolves @/ inside the admin app to admin/src/', () => {
    const fs = memoryFs({
      'admin/src/__tests__/page.test.tsx': "import { s } from '@/lib/status';",
      'admin/src/lib/status.ts': '',
    });
    expect(importClosure(['admin/src/__tests__/page.test.tsx'], fs).files!.has('admin/src/lib/status.ts')).toBe(true);
  });

  it('follows a multi-line dynamic import', () => {
    const fs = memoryFs({
      'lib/__tests__/thing.test.ts': "const m = await import(\n  '@/lib/a'\n);",
      'lib/a.ts': '',
    });
    expect(importClosure(['lib/__tests__/thing.test.ts'], fs).files!.has('lib/a.ts')).toBe(true);
  });

  it('ignores a mocked module that does not exist, and follows one that does', () => {
    const fs = memoryFs({
      'lib/__tests__/thing.test.ts': "vi.mock('@/lib/gone', () => ({}));\nvi.mock('@/lib/real');",
      'lib/real.ts': '',
    });
    expect([...importClosure(['lib/__tests__/thing.test.ts'], fs).files!].sort()).toEqual(['lib/__tests__/thing.test.ts', 'lib/real.ts']);
  });

  it('reads the test files named in ci.yml', () => {
    expect(namedInCi(ciText).has('lib/__tests__/own-number-shared-bot-db.test.ts')).toBe(true);
  });
});

describe('ci.yml structure', () => {
  const REQUIRED_CHECKS = [
    'Main App (lint, test, build)',
    'Admin App (install, build)',
    'Dependency audit',
    'Engineering governance',
    'Migration validation',
    'Migration validation (shard a)',
    'Migration validation (shard b)',
    'P0 security ACL tests (disposable PG)',
    'Playwright smoke tests',
    'Release Gate V2 Phase 1 — Tooling Self-Test',
    'Secret scanning',
    'Typecheck (whole project)',
  ];
  const PG_JOBS = [
    'migration-shard-a', 'migration-shard-b', 'catalog-oracle', 'security-acl-tests', 'orphan-db-tests',
    'engage-acl-tests', 'private-storage-tests', 'admin-business-save-tests', 'merchant-tax-postgres-tests',
  ];
  const GUARD = "if: ${{ !cancelled() && needs.db-scope.outputs.run_db != 'false' }}";

  /** The text of one top-level job, from its `  id:` line to the next job. */
  function jobText(id: string): string {
    const lines = ciText.split('\n');
    const start = lines.findIndex((l) => l === `  ${id}:`);
    if (start < 0) return '';
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) if (/^ {2}[A-Za-z0-9_-]+:$/.test(lines[i])) { end = i; break; }
    return lines.slice(start, end).join('\n');
  }

  it.each(REQUIRED_CHECKS)('the required check "%s" still exists', (name) => {
    const quoted = name.includes(':') || name.includes('—') ? [`name: "${name}"`, `name: ${name}`] : [`name: ${name}`, `name: "${name}"`];
    expect(quoted.some((q) => ciText.split('\n').some((l) => l === `    ${q}`))).toBe(true);
  });

  it('stays under the 512 KB workflow size limit', () => {
    expect(Buffer.byteLength(ciText, 'utf8')).toBeLessThan(512 * 1024);
  });

  it.each(PG_JOBS)('%s depends on db-scope and carries the skip guard', (id) => {
    const text = jobText(id);
    expect(text).not.toBe('');
    expect(text).toMatch(/\n {4}needs: \[?[^\n]*db-scope/);
    expect(text).toContain(`\n    ${GUARD}`);
  });

  it('no other job carries the skip guard', () => {
    const guarded = ciText.split('\n').filter((l) => l.trim() === GUARD).length;
    expect(guarded).toBe(PG_JOBS.length);
  });

  it('the db-scope job runs the base commit\'s scope script with the pull request base and head, never the PR\'s copy (Graphify 5120388826)', () => {
    const text = jobText('db-scope');
    expect(text).toContain('git show "$BASE_SHA:scripts/ci/db-scope.mjs" > "$SCRIPT"');
    expect(text).toContain('node "$SCRIPT" --event "$EVENT_NAME" --base "$BASE_SHA" --head "$HEAD_SHA"');
    expect(text).not.toContain('node scripts/ci/db-scope.mjs');
    expect(text).toContain('if [ "$EVENT_NAME" != "pull_request" ]; then fail_open');
    expect(text).toContain('fail_open "scope script not on the base commit"');
    expect(text).toContain('github.event.pull_request.base.sha');
    expect(text).toContain('github.event.pull_request.head.sha');
    expect(text).toMatch(/run_db: \$\{\{ steps\.[a-z-]+\.outputs\.run_db \}\}/);
  });

  it('the Migration validation aggregate always runs and handles both answers', () => {
    const text = jobText('migrations');
    expect(text).toContain('if: always()');
    expect(text).toContain('db-scope');
    expect(text).toContain('not applicable');
  });
});

describe('paths with unusual characters are read exactly as stored (Graphify 5120388830)', () => {
  it('a non-ASCII migration name is matched, not hidden behind git quoting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'db-scope-quote-'));
    try {
      const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
      git('init', '-q');
      writeFileSync(join(dir, 'README.md'), 'x');
      git('add', 'README.md'); git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD').trim();
      mkdirSync(join(dir, 'supabase/migrations'), { recursive: true });
      writeFileSync(join(dir, 'supabase/migrations/900_café.sql'), 'select 1;');
      git('add', '.'); git('commit', '-qm', 'head');
      const changed = changedFilesFromGit(base, 'HEAD', dir);
      expect(changed).toEqual(['supabase/migrations/900_café.sql']);
      expect(listFilesFromGit(dir)).toContain('supabase/migrations/900_café.sql');
      expect(pr(changed).runDb).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
