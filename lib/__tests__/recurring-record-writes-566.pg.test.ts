/**
 * M566 — customer_subscriptions is written only by the service role. Real
 * PostgreSQL proof (disposable local databases, created and dropped here).
 *
 * Fixture: the whole M017 file from disk (table, trigger, all policies) over
 * minimal parent tables, with auth.uid()/auth.role() read from
 * request.jwt.claims as in Supabase. Table ACLs differ by environment, so M566
 * is applied from disk (twice) over two starting states:
 *   "history": the staging grants reconciliation (SELECT, UPDATE);
 *   "broad": every privilege for every API role, plus a column grant.
 * The probes are also run on the starting state, as a fixture control.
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
if (!url) throw new Error('Disposable PostgreSQL required for M566 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const migration = (file: string) => readFileSync(`supabase/migrations/${file}`, 'utf8');
const M017 = migration('017_recurring_payments.sql');
const M566 = migration('566_recurring_record_service_role_writes.sql');
const SELF_CHECK = M566.slice(M566.indexOf('DO $$'));
const ALL = 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER';
const STATES = ['history', 'broad'] as const;
type State = typeof STATES[number];

const id = (n: string) => `00000000-0000-0000-0000-0000000566${n}`;
const OWNER = id('a1'), CUSTOMER = id('a2'), OTHER = id('a3');
const BIZ = id('b1'), OTHER_BIZ = id('b2'), SERVICE = id('c1'), SUB = id('d1');

type Caller = { role: 'anon' | 'authenticated' | 'service_role'; sub?: string };
const owner: Caller = { role: 'authenticated', sub: OWNER };
const customer: Caller = { role: 'authenticated', sub: CUSTOMER };
const other: Caller = { role: 'authenticated', sub: OTHER };
const service: Caller = { role: 'service_role' };
const BROWSER: Array<[string, Caller]> = [['anon', { role: 'anon' }], ['owner', owner], ['customer', customer], ['other', other]];

const COLUMNS = 'id, business_id, user_id, amount, frequency';
const insertSql = (rowId: string, suffix = '') =>
  `INSERT INTO public.customer_subscriptions (${COLUMNS}) VALUES ('${rowId}', '${BIZ}', '${CUSTOMER}', 10, 'weekly')${suffix}`;
const WRITES: Array<[string, string]> = [
  ['insert', insertSql(id('d9'))],
  ['upsert', insertSql(SUB, ` ON CONFLICT (id) DO UPDATE SET customer_name = 'x'`)],
  ['update', `UPDATE public.customer_subscriptions SET customer_name = 'x' WHERE id = '${SUB}'`],
  ['delete', `DELETE FROM public.customer_subscriptions WHERE id = '${SUB}'`],
  ['truncate', `TRUNCATE public.customer_subscriptions CASCADE`],
];

function fixture(state: State): string {
  const grants = state === 'broad'
    ? `GRANT ${ALL} ON public.customer_subscriptions TO PUBLIC, anon, authenticated, service_role;
       GRANT UPDATE (amount), INSERT (amount), REFERENCES (id) ON public.customer_subscriptions TO authenticated;`
    : `GRANT SELECT, UPDATE ON public.customer_subscriptions TO authenticated;
       GRANT SELECT ON public.customer_subscriptions TO service_role;`;
  return `
    CREATE SCHEMA auth;
    GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
      $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT (auth.jwt() ->> 'sub')::uuid $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt() ->> 'role' $$;
    CREATE TABLE public.profiles (id uuid PRIMARY KEY);
    CREATE TABLE public.businesses (id uuid PRIMARY KEY, owner_id uuid NOT NULL);
    CREATE TABLE public.services (id uuid PRIMARY KEY, business_id uuid REFERENCES public.businesses(id) ON DELETE CASCADE);
    CREATE TABLE public.payments (id uuid PRIMARY KEY);
    CREATE TABLE public.bookings (id uuid PRIMARY KEY);
    GRANT SELECT, DELETE ON public.businesses TO authenticated;
    GRANT SELECT, DELETE ON public.services TO authenticated;
    ${M017}
    REVOKE ALL ON public.customer_subscriptions FROM PUBLIC, anon, authenticated, service_role;
    ${grants}
    INSERT INTO public.profiles VALUES ('${OWNER}'), ('${CUSTOMER}'), ('${OTHER}');
    INSERT INTO public.businesses (id, owner_id) VALUES ('${BIZ}', '${OWNER}'), ('${OTHER_BIZ}', '${OTHER}');
    INSERT INTO public.services VALUES ('${SERVICE}', '${BIZ}');
    INSERT INTO public.customer_subscriptions (${COLUMNS}, service_id)
      VALUES ('${SUB}', '${BIZ}', '${CUSTOMER}', 50, 'monthly', '${SERVICE}');`;
}

const SELECT_ACL = `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS g
  FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE c.oid = 'public.customer_subscriptions'::regclass AND a.privilege_type = 'SELECT' ORDER BY 1`;
const POLICIES = (select: boolean) => `SELECT policyname || '|' || cmd || '|' || array_to_string(roles, ',') || '|' || coalesce(qual, '') AS p
  FROM pg_policies WHERE tablename = 'customer_subscriptions' AND cmd ${select ? '=' : '<>'} 'SELECT' ORDER BY 1`;

describe('M566 service-role-only writes (real PostgreSQL)', () => {
  let control: pg.Client;
  const clients = {} as Record<State, pg.Client>;
  const databases = {} as Record<State, string>;
  const before = {} as Record<State, { acl: unknown[]; policies: unknown[]; writes: Record<string, string> }>;

  /** Run sql as an API role (with JWT claims) inside a rolled-back transaction. */
  async function run(state: State, caller: Caller, sql: string): Promise<{ code?: string; rowCount?: number; rows?: any[] }> {
    const c = clients[state];
    await c.query('BEGIN');
    try {
      await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: caller.sub, role: caller.role })]);
      await c.query(`SET LOCAL ROLE ${caller.role}`);
      const r = await c.query(sql);
      return { rowCount: r.rowCount ?? 0, rows: r.rows };
    } catch (err) {
      return { code: (err as { code: string }).code };
    } finally {
      await c.query('ROLLBACK');
    }
  }
  async function selfCheckAfter(state: State, sql: string): Promise<string> {
    const c = clients[state];
    await c.query('BEGIN');
    try { await c.query(sql); await c.query(SELF_CHECK); return ''; }
    catch (err) { return (err as Error).message; }
    finally { await c.query('ROLLBACK'); }
  }

  beforeAll(async () => {
    control = new pg.Client({ connectionString: url });
    await control.connect();
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await control.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`);
    }
    await control.query(`DO $$ BEGIN IF NOT (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'service_role') THEN ALTER ROLE service_role BYPASSRLS; END IF; END $$`);
    for (const state of STATES) {
      databases[state] = `m566_${state}_${randomUUID().replaceAll('-', '')}`;
      await control.query(`CREATE DATABASE ${databases[state]}`);
      const target = new URL(url!); target.pathname = `/${databases[state]}`;
      clients[state] = new pg.Client({ connectionString: target.toString(), statement_timeout: 5000 });
      await clients[state].connect();
      await clients[state].query(fixture(state));
      const writes: Record<string, string> = {};
      for (const [who, caller] of [['owner', owner], ['customer', customer]] as const) {
        for (const [label, sql] of WRITES) {
          const r = await run(state, caller, sql);
          writes[`${who} ${label}`] = r.code ?? String(r.rowCount);
        }
      }
      before[state] = {
        acl: (await clients[state].query(SELECT_ACL)).rows,
        policies: (await clients[state].query(POLICIES(true))).rows,
        writes,
      };
      await clients[state].query(M566);
      await clients[state].query(M566);
    }
  }, 60_000);

  afterAll(async () => {
    for (const state of STATES) {
      await clients[state]?.end();
      if (databases[state]) await control?.query(`DROP DATABASE IF EXISTS ${databases[state]} WITH (FORCE)`);
    }
    await control?.end();
  }, 60_000);

  it('fixture control: the probes are not refused by the fixture itself', () => {
    for (const state of STATES) expect(Object.values(before[state].writes).some(r => r === '1')).toBe(true);
    for (const what of ['insert', 'upsert', 'update', 'delete']) expect(Object.entries(before.broad.writes).some(([k, v]) => k.endsWith(what) && v === '1'), what).toBe(true);
  });

  for (const state of STATES) {
    describe(`starting from ${state} grants`, () => {
      const q = (text: string) => clients[state].query(text);

      it('every browser write is refused', async () => {
        for (const [who, caller] of BROWSER) {
          for (const [label, sql] of WRITES) expect((await run(state, caller, sql)).code, `${who}: ${label}`).toBe('42501');
        }
      });

      it('owner and customer still read their own row; nobody else reads it', async () => {
        const read = `SELECT id FROM public.customer_subscriptions`;
        expect((await run(state, owner, read)).rows).toEqual([{ id: SUB }]);
        expect((await run(state, customer, read)).rows).toEqual([{ id: SUB }]);
        expect((await run(state, other, read)).rows).toEqual([]);
        // Refused or empty, depending on the starting SELECT grant; never a row.
        expect((await run(state, { role: 'anon' }, read)).rows ?? []).toEqual([]);
      });

      it('service_role reads, inserts, updates and deletes', async () => {
        expect((await run(state, service, `SELECT id FROM public.customer_subscriptions`)).rows).toEqual([{ id: SUB }]);
        for (const [label, sql] of WRITES.filter(([l]) => l !== 'truncate')) {
          expect((await run(state, service, sql)).rowCount, label).toBe(1);
        }
      });

      it('foreign-key actions still run: service delete keeps the plan, business delete removes it', async () => {
        const c = clients[state];
        await c.query('BEGIN');
        try {
          await c.query('SET LOCAL ROLE authenticated');
          expect((await c.query(`DELETE FROM public.services WHERE id = '${SERVICE}'`)).rowCount).toBe(1);
          await c.query('RESET ROLE');
          expect((await c.query(`SELECT service_id FROM public.customer_subscriptions`)).rows).toEqual([{ service_id: null }]);
          await c.query('SET LOCAL ROLE authenticated');
          expect((await c.query(`DELETE FROM public.businesses WHERE id = '${BIZ}'`)).rowCount).toBe(1);
          await c.query('RESET ROLE');
          expect((await c.query(`SELECT 1 FROM public.customer_subscriptions`)).rowCount).toBe(0);
        } finally { await c.query('ROLLBACK'); }
      });

      it('SELECT grants and SELECT policies are exactly as before; the only write policy is TO service_role', async () => {
        expect((await q(SELECT_ACL)).rows).toEqual(before[state].acl);
        expect((await q(POLICIES(true))).rows).toEqual(before[state].policies);
        expect(before[state].policies).toHaveLength(2);
        expect((await q(POLICIES(false))).rows).toEqual([{ p: 'Service role full access on customer_subscriptions|ALL|service_role|true' }]);
      });

      it('no browser role keeps any table or column write privilege', async () => {
        for (const role of ['anon', 'authenticated']) {
          for (const priv of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
            expect((await q(`SELECT has_table_privilege('${role}', 'public.customer_subscriptions', '${priv}') AS ok`)).rows[0].ok, `${role} ${priv}`).toBe(false);
          }
          for (const priv of ['INSERT', 'UPDATE', 'REFERENCES']) {
            expect((await q(`SELECT has_any_column_privilege('${role}', 'public.customer_subscriptions', '${priv}') AS ok`)).rows[0].ok, `${role} column ${priv}`).toBe(false);
          }
        }
      });

      it.each([
        ['a table grant', `GRANT INSERT ON public.customer_subscriptions TO anon`, 'anon still has INSERT'],
        ['a PUBLIC grant', `GRANT TRUNCATE ON public.customer_subscriptions TO PUBLIC`, 'still has TRUNCATE'],
        ['a REFERENCES grant', `GRANT REFERENCES ON public.customer_subscriptions TO authenticated`, 'authenticated still has REFERENCES'],
        ['a TRIGGER grant', `GRANT TRIGGER ON public.customer_subscriptions TO anon`, 'anon still has TRIGGER'],
        ['a column INSERT grant', `GRANT INSERT (amount) ON public.customer_subscriptions TO anon`, 'anon still has column INSERT'],
        ['a column REFERENCES grant', `GRANT REFERENCES (id) ON public.customer_subscriptions TO anon`, 'anon still has column REFERENCES'],
        ['an anon INSERT policy', `CREATE POLICY reopened_i ON public.customer_subscriptions FOR INSERT TO anon WITH CHECK (true)`, 'reopened_i'],
        ['a DELETE policy', `CREATE POLICY reopened_d ON public.customer_subscriptions FOR DELETE USING (true)`, 'reopened_d'],
        ['a column grant', `GRANT UPDATE (amount) ON public.customer_subscriptions TO authenticated`, 'authenticated still has column UPDATE'],
        ['an open write policy', `CREATE POLICY reopened ON public.customer_subscriptions FOR UPDATE USING (true)`, 'reopened'],
        ['an open ALL policy', `CREATE POLICY reopened_all ON public.customer_subscriptions FOR ALL TO authenticated USING (true)`, 'reopened_all'],
        ['a lost read policy', `DROP POLICY "Customers can view own subscriptions" ON public.customer_subscriptions`, 'a read policy is missing'],
        ['a lost service grant', `REVOKE DELETE ON public.customer_subscriptions FROM service_role`, 'service_role lost DELETE'],
        ['row security off', `ALTER TABLE public.customer_subscriptions DISABLE ROW LEVEL SECURITY`, 'row level security is off'],
      ])('the self-check raises on %s', async (_label, sql, message) => {
        expect(await selfCheckAfter(state, sql)).toContain(message);
      });

      it('the self-check passes on the final state', async () => {
        expect(await selfCheckAfter(state, 'SELECT 1')).toBe('');
      });
    });
  }
});
