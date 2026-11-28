/**
 * M560: step-up actions 'signin_pause_clear', 'mfa_factor_remove' and
 * 'two_step_rollout' (#1175). Real PostgreSQL proof on a disposable local
 * database that this test creates and drops.
 *
 * Fixture: the canonical M439 step-up table, then M553 (the last definition of
 * the CHECK), then M560 applied from disk twice to prove idempotency.
 * - The earlier actions are read from M553's CHECK on disk, so the test fails
 *   if M560 drops any action M553 allowed.
 * - Final-state checks (RELEASE_GATE_V2 §2): only the CHECK changes. The
 *   table's columns, privileges, RLS flag, policies, triggers and every other
 *   constraint are identical before and after M560.
 *
 * This test FAILS, never skips, when the database is missing. It runs in CI in
 * the security-acl-tests job ("Run .pg.test.ts files in parallel with isolated
 * databases").
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M560 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const migration = (file: string) => readFileSync(`supabase/migrations/${file}`, 'utf8');
const database = `m560_${randomUUID().replaceAll('-', '')}`;
const ADMIN = '00000000-0000-0000-0000-000000000560';
const NEW_ACTIONS = ['signin_pause_clear', 'mfa_factor_remove', 'two_step_rollout'];

function checkList(sql: string): string[] {
  const match = sql.match(/admin_step_up_authorizations_action_type_check\s+CHECK \(action_type IN \(([^)]*)\)\)/);
  if (!match) throw new Error('action_type CHECK not found');
  return [...match[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
}

describe('M560 sign-in recovery step-up actions (real PostgreSQL)', () => {
  let control: pg.Client;
  let client: pg.Client;
  const q = (text: string, params?: unknown[]) => client.query(text, params);
  let before: unknown;

  /** Everything about the table except the action_type CHECK. */
  async function tableState() {
    const rel = `'public.admin_step_up_authorizations'::regclass`;
    const [columns, grants, rls, policies, triggers, constraints] = await Promise.all([
      q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema='public' AND table_name='admin_step_up_authorizations' ORDER BY ordinal_position`),
      q(`SELECT grantee, privilege_type FROM information_schema.role_table_grants
         WHERE table_schema='public' AND table_name='admin_step_up_authorizations' ORDER BY grantee, privilege_type`),
      q(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid=${rel}`),
      q(`SELECT polname, polcmd, pg_get_expr(polqual, polrelid) AS qual FROM pg_policy WHERE polrelid=${rel} ORDER BY polname`),
      q(`SELECT tgname FROM pg_trigger WHERE tgrelid=${rel} AND NOT tgisinternal ORDER BY tgname`),
      q(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid=${rel} AND conname <> 'admin_step_up_authorizations_action_type_check' ORDER BY conname`),
    ]);
    return { columns: columns.rows, grants: grants.rows, rls: rls.rows, policies: policies.rows, triggers: triggers.rows, constraints: constraints.rows };
  }

  beforeAll(async () => {
    control = new pg.Client({ connectionString: url });
    await control.connect();
    await control.query(`CREATE DATABASE ${database}`);
    const parsed = new URL(url!);
    parsed.pathname = `/${database}`;
    client = new pg.Client({ connectionString: parsed.toString(), statement_timeout: 5000 });
    await client.connect();
    await q('CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY)');
    for (const role of ['anon', 'authenticated', 'service_role']) {
      if (!(await q('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount) await q(`CREATE ROLE ${role}`);
    }
    const m439 = migration('439_admin_mfa_enforcement.sql');
    const start = m439.indexOf('CREATE TABLE IF NOT EXISTS public.admin_step_up_authorizations');
    const end = m439.indexOf('-- §2.');
    if (start < 0 || end <= start) throw new Error('Canonical M439 section markers changed');
    await q(m439.slice(start, end));
    await q('INSERT INTO auth.users(id) VALUES ($1)', [ADMIN]);
    await q(migration('553_subscription_admin_action_step_up.sql'));

    before = await tableState();
    await q(migration('560_admin_step_up_signin_actions.sql'));
    await q(migration('560_admin_step_up_signin_actions.sql'));
  }, 30000);

  // DROP DATABASE can wait for a shared checkpoint in CI.
  afterAll(async () => {
    await client?.end();
    await control?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await control?.end();
  }, 35_000);

  const insert = (action: string) => q(
    `INSERT INTO public.admin_step_up_authorizations(admin_user_id, session_id, action_type, params_hash) VALUES ($1, 's', $2, 'h')`,
    [ADMIN, action]);

  it('keeps every action M553 allowed, in order, and adds exactly the three sign-in actions', async () => {
    const earlier = checkList(migration('553_subscription_admin_action_step_up.sql'));
    expect(earlier.length).toBeGreaterThan(20);
    expect(checkList(migration('560_admin_step_up_signin_actions.sql'))).toEqual([...earlier, ...NEW_ACTIONS]);
    for (const action of [...earlier, ...NEW_ACTIONS]) await insert(action);
  });

  it('still rejects unknown actions', async () => {
    await expect(insert('signin_pause_clear_all')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('mfa_factor_remove_everything')).rejects.toMatchObject({ code: '23514' });
  });

  it('leaves exactly one CHECK on action_type', async () => {
    const { rows } = await q(`SELECT count(*)::int AS n FROM pg_constraint
      WHERE conrelid = 'public.admin_step_up_authorizations'::regclass AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%action_type%'`);
    expect(rows[0].n).toBe(1);
  });

  it('changes nothing else: columns, grants, RLS, policies, triggers and other constraints are identical', async () => {
    expect(await tableState()).toEqual(before);
  });

  it('the migration file touches only that one CHECK', () => {
    const sql = migration('560_admin_step_up_signin_actions.sql').replace(/--.*$/gm, '');
    const statements = sql.split(';').map(s => s.trim()).filter(Boolean);
    expect(statements).toEqual([
      'BEGIN',
      expect.stringMatching(/^ALTER TABLE public\.admin_step_up_authorizations\s+DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check$/),
      expect.stringMatching(/^ALTER TABLE public\.admin_step_up_authorizations\s+ADD CONSTRAINT admin_step_up_authorizations_action_type_check\s+CHECK/),
      'COMMIT',
    ]);
  });
});
