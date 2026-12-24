/**
 * M683: `private.reply_fair_use_release_ready()` flips from false to true — real PostgreSQL test.
 *
 * Nigeria pricing requirements §4 step 1 (r25, 2026-12-23, both independent reviewers
 * APPROVED on r24; Owner approval 2026-12-23). The flip only unlocks the
 * `reply_fair_use` save via `svc_save_commercial_config`; the first save must still
 * carry `counting_starts_at` or `soft_until` so no shop is charged by surprise.
 *
 * Runs against a database with every migration up to and including M683 applied
 * (a clone of the catalog oracle's replay). This suite FAILS, never skips, without
 * a database.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_m683_test \
 *     npx vitest run lib/__tests__/reply-fair-use-release-ready-683-db.test.ts
 */
import { readFileSync } from 'fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M683 fair-use release-ready tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(dbUrl).hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

const MIGRATION = readFileSync('supabase/migrations/683_reply_fair_use_release_ready.sql', 'utf8');
pg.types.setTypeParser(20, Number);
let pool: pg.Pool;

async function q(text: string, values: unknown[] = []) {
  return (await pool.query(text, values)).rows;
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
}, 60000);

afterAll(async () => { await pool?.end(); });

describe('M683 flips the fair-use release gate', () => {
  it('the function returns true after the migration', async () => {
    const [row] = (await q(`SELECT private.reply_fair_use_release_ready() AS ready`)) as [{ ready: boolean }];
    expect(row.ready).toBe(true);
  });

  it('the function body md5 matches the pinned value', async () => {
    const [row] = (await q(`
      SELECT md5(prosrc) AS h
        FROM pg_proc
       WHERE oid = 'private.reply_fair_use_release_ready()'::regprocedure
    `)) as [{ h: string }];
    expect(row.h).toBe('f7754db18b4915afa6efd55215665840');
  });

  it('attributes are preserved: SECURITY INVOKER, LANGUAGE sql, STABLE, search_path empty', async () => {
    const [row] = (await q(`
      SELECT p.prosecdef, p.provolatile, l.lanname, p.proconfig
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid = 'private.reply_fair_use_release_ready()'::regprocedure
    `)) as [{ prosecdef: boolean; provolatile: string; lanname: string; proconfig: string[] }];
    expect(row.prosecdef).toBe(false);
    expect(row.provolatile).toBe('s');
    expect(row.lanname).toBe('sql');
    expect(row.proconfig).toContain('search_path=""');
  });

  it('the function stays in the private schema with no app-role EXECUTE', async () => {
    const [row] = (await q(`
      SELECT n.nspname AS schema,
             has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
             has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_execute
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.oid = 'private.reply_fair_use_release_ready()'::regprocedure
    `)) as [{ schema: string; anon_execute: boolean; authenticated_execute: boolean; service_execute: boolean }];
    expect(row.schema).toBe('private');
    expect(row.anon_execute).toBe(false);
    expect(row.authenticated_execute).toBe(false);
    expect(row.service_execute).toBe(false);
  });

  it('a re-run does not change the body or raise', async () => {
    await q(MIGRATION);
    const [row] = (await q(`SELECT private.reply_fair_use_release_ready() AS ready`)) as [{ ready: boolean }];
    expect(row.ready).toBe(true);
  });

  it('the drift pin refuses an unknown body', async () => {
    // Replace with a non-conforming body, then re-run the migration — it must fail cleanly.
    await q(`
      CREATE OR REPLACE FUNCTION private.reply_fair_use_release_ready() RETURNS boolean
      LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ SELECT true /* drifted */ $$
    `);
    let err: string | null = null;
    try { await q(MIGRATION); } catch (e) { err = (e as Error).message; }
    expect(err).not.toBeNull();
    expect(err!).toContain('M683');
    expect(err!).toContain('drifted');

    // Restore to the M683 body so the test suite is reusable.
    await q(`
      CREATE OR REPLACE FUNCTION private.reply_fair_use_release_ready() RETURNS boolean
      LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ SELECT true $$
    `);
  });
});
