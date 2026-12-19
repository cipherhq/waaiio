import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { detectMigrationChangesRaw, runDbDelta } from '../release-gate/db-delta-cli';
import { M644_CORRECTION_FILE, separateApprovedM644Correction } from '../release-gate/m644-approved-correction';
import { parseMigrationDiffNul } from '../release-gate/migration-diff-parser';

const PATH = `supabase/migrations/${M644_CORRECTION_FILE}`;
const RECORD = `M\0${PATH}\0`;
const REPLACE = `
    OR (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
        FROM pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a)
       IS DISTINCT FROM (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
        FROM pg_catalog.aclexplode(pg_catalog.acldefault('f',p.proowner)) a)`;
const workspace = process.cwd();
const tsx = resolve(workspace, 'node_modules/.bin/tsx');
const migrationCli = resolve(workspace, 'lib/release-gate/migration-diff-cli.ts');
const deltaCli = resolve(workspace, 'lib/release-gate/db-delta-cli.ts');

// Self-contained repository of the exact two reviewed migration blobs. Derive the
// original from the two recorded guard edits and independently assert both hashes.
let dir: string;
let base: string;
let head: string;
let altered: string;
function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
}
function commit(message: string): string {
  git('add', '.');
  git('commit', '-m', message);
  return git('rev-parse', 'HEAD');
}
function cli(path: string, args: string[], input?: string) {
  try {
    const stdout = execFileSync(tsx, [path, ...args], { cwd: dir, input, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    return { status: 0, output: stdout };
  } catch (error) {
    const result = error as { status: number; stdout: string; stderr: string };
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  }
}

beforeAll(() => {
  const corrected = readFileSync(resolve(workspace, PATH), 'utf-8');
  expect(corrected.split(REPLACE)).toHaveLength(3);
  const original = corrected.replaceAll(REPLACE, ' OR p.proacl IS NOT NULL');
  expect(createHash('sha256').update(original).digest('hex')).toBe('132fd2388227b5a15f2845be5b8cf6998c3c4f573464bef139397dd3eeac1c46');
  expect(createHash('sha256').update(corrected).digest('hex')).toBe('8adac18a31f462af25b0da6ccd556a2908e34d961ef3d5a43bfdc1d15efbc1c6');
  dir = mkdtempSync(join(tmpdir(), 'release-m644-'));
  mkdirSync(join(dir, 'supabase/migrations'), { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  writeFileSync(join(dir, PATH), original);
  base = commit('Original unapplied M644');
  writeFileSync(join(dir, PATH), corrected);
  head = commit('Approved correction');
  writeFileSync(join(dir, PATH), `${corrected}\n-- unapproved change\n`);
  altered = commit('Unapproved revision');
  git('checkout', '--detach', head);
});
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe('M644 exact unapplied source correction', () => {
  it('requires the exact Git status, old blob and corrected blob', () => {
    expect(separateApprovedM644Correction(RECORD, base, head, dir)).toEqual({ remainingRaw: '', corrected: true });
    for (const [oldRef, newRef] of [[base, altered], [altered, head], [head, base], [base, base], ['0'.repeat(40), head], ['', head]]) {
      expect(separateApprovedM644Correction(RECORD, oldRef, newRef, dir)).toEqual({ remainingRaw: RECORD, corrected: false });
    }
    for (const record of [`D\0${PATH}\0`, `R100\0${PATH}\0supabase/migrations/other.sql\0`, `M\0supabase/migrations/sub/${M644_CORRECTION_FILE}\0`, `M99\0${PATH}\0`, RECORD + RECORD]) {
      expect(separateApprovedM644Correction(record, base, head, dir)).toEqual({ remainingRaw: record, corrected: false });
    }
  });

  it('keeps every other historical change and candidate addition in both existing parsers', () => {
    const other = 'M\0supabase/migrations/001_old.sql\0D\0supabase/migrations/002_old.sql\0R100\0supabase/migrations/003_old.sql\0supabase/migrations/003_new.sql\0A\0supabase/migrations/999_new.sql\0';
    const { remainingRaw, corrected } = separateApprovedM644Correction(RECORD + other, base, head, dir);
    expect(corrected).toBe(true);
    expect(remainingRaw).toBe(other);
    expect(parseMigrationDiffNul(remainingRaw).hasImmutabilityViolation).toBe(true);
    expect(detectMigrationChangesRaw(remainingRaw)).toMatchObject({ added: ['999_new.sql'], modified: ['001_old.sql'], deleted: ['002_old.sql'], renamed: ['003_old.sql → 003_new.sql'] });
  });

  it('runs SQL lint for the approved blob, continues linting additions and blocks other modifications', () => {
    const args = ['--base-sha', base, '--head-sha', head];
    const accepted = cli(migrationCli, args, RECORD);
    expect(accepted.status).toBe(0);
    expect(accepted.output).toContain(`Linting new migrations: ${M644_CORRECTION_FILE}`);
    const rejected = cli(migrationCli, args, RECORD + 'M\0supabase/migrations/001_old.sql\0');
    expect(rejected.status).toBe(1);
    expect(rejected.output).toContain('MODIFIED historical migration(s): 001_old.sql');
    const bad = '999_bad.sql';
    writeFileSync(join(dir, 'supabase/migrations', bad), "CREATE OR REPLACE FUNCTION initialize_terminal_effects(p UUID) RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$ BEGIN PERFORM encode(digest('x', 'sha256'), 'hex'); END; $$;");
    try {
      const mixed = cli(migrationCli, args, `${RECORD}A\0supabase/migrations/${bad}\0`);
      expect(mixed.status).toBe(1);
      expect(mixed.output).toContain('BLOCKED');
      expect(mixed.output).toContain(bad);
    } finally {
      rmSync(join(dir, 'supabase/migrations', bad));
    }
    expect(cli(migrationCli, [], RECORD).status).toBe(1);
    expect(cli(migrationCli, ['--base-sha', base, '--head-sha', altered], RECORD).status).toBe(1);
  });

  it('fails if the lint checkout is different from the verified corrected blob', () => {
    const content = readFileSync(join(dir, PATH));
    try {
      writeFileSync(join(dir, PATH), Buffer.concat([content, Buffer.from('\n-- changed checkout\n')]));
      const result = cli(migrationCli, ['--base-sha', base, '--head-sha', head], RECORD);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('checkout bytes do not match');
    } finally {
      writeFileSync(join(dir, PATH), content);
    }
  });

  it('requires the independent candidate database before attempting replay and rejects fabricated corrections', async () => {
    // No database contact occurs: both invocations must fail before bootstrap.
    const db = 'postgresql://localhost/fixture_base';
    const args = ['--base-sha', base, '--head-sha', head, '--db-url', db];
    for (const extra of [[], ['--candidate-db-url', db]]) {
      const result = cli(deltaCli, [...args, ...extra]);
      expect(result.status).toBe(1);
      expect(result.output).toContain('requires a separate clean candidate database');
    }
    await expect(runDbDelta({ baseSha: base, headSha: head, dbUrl: db, _overrideDelta: { added: [], modified: [], deleted: [], renamed: [], approvedCorrection: M644_CORRECTION_FILE } })).rejects.toThrow('requires exact Git verification');
  });
});
