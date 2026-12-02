/**
 * M561: businesses.phone_changed_at (#1175 slice 5b, admin phone-change
 * warning). Real PostgreSQL proof on a disposable local database that this
 * test creates and drops. Applies M442 → M508 → M561 from disk (M561 twice).
 *
 * Proves:
 * - existing rows stay NULL ("not known"); INSERT never sets it;
 * - an owner's own phone edit (authenticated + RLS) stamps it; the same
 *   phone, or any other edit, does not;
 * - no client can set it, alone or together with a phone change; the server
 *   (service_role) still can, and its phone edits are stamped too;
 * - final state (RELEASE_GATE_V2 §2): the stamp function is SECURITY INVOKER
 *   with a fixed search_path and no EXECUTE for anon/authenticated; the stamp
 *   trigger fires after the guard; the guard keeps every column M508 guarded;
 *   table grants, RLS and policies are unchanged; applying twice is safe.
 *
 * FAILS, never skips, without the database. Runs in CI in the
 * security-acl-tests job ("Run .pg.test.ts files in parallel with isolated
 * databases").
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M561 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const migration = (file: string) => readFileSync(`supabase/migrations/${file}`, 'utf8');
const database = `m561_${randomUUID().replaceAll('-', '')}`;
const OWNER = '00000000-0000-4000-f561-000000000001';
const OLD_BIZ = '00000000-0000-4000-a561-000000000001';
const BIZ = '00000000-0000-4000-a561-000000000002';

let control: pg.Client;
let client: pg.Client;
const q = (text: string, params?: unknown[]) => client.query(text, params);

/** Run as `role` with the owner's JWT, committed unless it fails. Returns the error message or null. */
async function as(role: 'authenticated' | 'service_role', sql: string, params: unknown[] = []): Promise<string | null> {
  await q('BEGIN');
  try {
    await q(`SET LOCAL ROLE ${role}`);
    await q(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: OWNER, role })]);
    await q(sql, params);
    await q('COMMIT');
    return null;
  } catch (e) {
    await q('ROLLBACK');
    return (e as Error).message;
  }
}
const changedAt = async (id: string) => (await q('SELECT phone_changed_at AS v FROM businesses WHERE id=$1', [id])).rows[0].v as Date | null;
const guarded = (sql: string) => [...sql.matchAll(/IF NEW\.([a-z_]+) IS DISTINCT FROM OLD\.\1/g)].map(m => m[1]);

async function tableState() {
  const rel = `'public.businesses'::regclass`;
  const [grants, rls, policies] = await Promise.all([
    q(`SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_schema='public' AND table_name='businesses' ORDER BY 1,2`),
    q(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid=${rel}`),
    q(`SELECT polname, polcmd, pg_get_expr(polqual, polrelid) AS qual FROM pg_policy WHERE polrelid=${rel} ORDER BY polname`),
  ]);
  return { grants: grants.rows, rls: rls.rows, policies: policies.rows };
}

describe('M561 business phone_changed_at (real PostgreSQL)', () => {
  let before: unknown;

  beforeAll(async () => {
    control = new pg.Client({ connectionString: url });
    await control.connect();
    await control.query(`CREATE DATABASE ${database}`);
    const target = new URL(url!);
    target.pathname = `/${database}`;
    client = new pg.Client({ connectionString: target.toString(), statement_timeout: 5000 });
    await client.connect();
    await q(`DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
    END $$;`);
    await q(`CREATE SCHEMA auth; GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$
        SELECT nullif(current_setting('request.jwt.claims', true)::jsonb->>'sub','')::uuid $f$;
      CREATE TABLE businesses(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL, name text, phone varchar(20) NOT NULL,
        country_code varchar NOT NULL DEFAULT 'NG', status text NOT NULL DEFAULT 'active', bot_code text UNIQUE,
        wa_method varchar DEFAULT 'transfer', assigned_channel_id uuid, whatsapp_channel_id uuid,
        verification_level text DEFAULT 'unverified', verification_status text DEFAULT 'unverified',
        payout_limit_monthly bigint DEFAULT 0, payout_mode text DEFAULT 'platform_managed',
        custom_fee_percentage numeric(5,2), custom_fee_flat integer, subscription_tier text DEFAULT 'free',
        reseller_id uuid, trial_ends_at timestamptz, is_whitelabel boolean DEFAULT false, is_verified boolean DEFAULT false,
        verified_at timestamptz, verified_by uuid, whatsapp_plan text, updated_at timestamptz DEFAULT now());
      ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "Owners manage own businesses" ON businesses FOR ALL USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
      GRANT SELECT, INSERT, UPDATE ON businesses TO authenticated;
      GRANT ALL ON businesses TO service_role;`);
    await q(migration('442_business_server_managed_columns.sql'));
    await q(migration('508_business_control_columns_guard.sql'));
    // A business that exists before M561.
    await q(`INSERT INTO businesses(id, owner_id, name, phone) VALUES ($1,$2,'Before','+2348011110001')`, [OLD_BIZ, OWNER]);
    before = await tableState();
    await q(migration('561_business_phone_changed_at.sql'));
    await q(migration('561_business_phone_changed_at.sql'));
    await q(`INSERT INTO businesses(id, owner_id, name, phone) VALUES ($1,$2,'After','+2348011110002')`, [BIZ, OWNER]);
  }, 30_000);

  afterAll(async () => {
    await client?.end();
    await control?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await control?.end();
  }, 35_000);

  it('rows before M561 and new inserts are NULL ("not known"); INSERT never stamps', async () => {
    expect(await changedAt(OLD_BIZ)).toBeNull();
    expect(await changedAt(BIZ)).toBeNull();
    const { rows } = await q(`SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name='businesses' AND column_name='phone_changed_at'`);
    expect(rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null }]);
  });

  it("an owner's own phone edit stamps it; the same phone or another edit does not", async () => {
    expect(await as('authenticated', `UPDATE businesses SET name='Renamed' WHERE id=$1`, [BIZ])).toBeNull();
    expect(await changedAt(BIZ)).toBeNull();
    expect(await as('authenticated', `UPDATE businesses SET phone='+2348011110002', name='Same phone' WHERE id=$1`, [BIZ])).toBeNull();
    expect(await changedAt(BIZ)).toBeNull();
    const t0 = Date.now();
    expect(await as('authenticated', `UPDATE businesses SET phone='+2348099999999' WHERE id=$1`, [BIZ])).toBeNull();
    const stamped = await changedAt(BIZ);
    expect(stamped).toBeInstanceOf(Date);
    expect(Math.abs(stamped!.getTime() - t0)).toBeLessThan(60_000);
  });

  it('no client can set it, alone or with a phone change', async () => {
    const was = await changedAt(BIZ);
    expect(await as('authenticated', `UPDATE businesses SET phone_changed_at='2000-01-01' WHERE id=$1`, [BIZ]))
      .toMatch(/phone_changed_at can only be modified by the server/);
    expect(await as('authenticated', `UPDATE businesses SET phone='+2348000000000', phone_changed_at='2000-01-01' WHERE id=$1`, [BIZ]))
      .toMatch(/phone_changed_at can only be modified by the server/);
    expect(await changedAt(BIZ)).toEqual(was);
  });

  it('the server can set it, and its phone edits are stamped too', async () => {
    expect(await as('service_role', `UPDATE businesses SET phone_changed_at=NULL WHERE id=$1`, [OLD_BIZ])).toBeNull();
    expect(await as('service_role', `UPDATE businesses SET phone='+2348011119999' WHERE id=$1`, [OLD_BIZ])).toBeNull();
    expect(await changedAt(OLD_BIZ)).toBeInstanceOf(Date);
  });

  it('M508 guards still hold for owners', async () => {
    expect(await as('authenticated', `UPDATE businesses SET subscription_tier='business' WHERE id=$1`, [BIZ])).toMatch(/subscription_tier can only be modified by the server/);
    expect(await as('authenticated', `UPDATE businesses SET status='suspended' WHERE id=$1`, [BIZ])).toMatch(/status can only be modified by the server/);
  });

  it('final state: stamp function is SECURITY INVOKER with a fixed search_path and no client EXECUTE; trigger order and events', async () => {
    const fn = (await q(`SELECT prosecdef, proconfig FROM pg_proc WHERE proname='stamp_business_phone_changed_at'`)).rows;
    expect(fn).toEqual([{ prosecdef: false, proconfig: ['search_path=public, pg_temp'] }]);
    for (const role of ['anon', 'authenticated']) {
      const { rows } = await q(`SELECT has_function_privilege($1, 'public.stamp_business_phone_changed_at()', 'EXECUTE') AS ok`, [role]);
      expect(rows[0].ok).toBe(false);
    }
    const triggers = (await q(`SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid='public.businesses'::regclass AND NOT tgisinternal ORDER BY tgname`)).rows;
    const names = triggers.map(t => t.tgname);
    expect(names.indexOf('trg_guard_server_managed_columns')).toBeLessThan(names.indexOf('trg_stamp_business_phone_changed_at'));
    const stamp = triggers.find(t => t.tgname === 'trg_stamp_business_phone_changed_at')!.def;
    expect(stamp).toMatch(/BEFORE UPDATE OF phone ON public\.businesses FOR EACH ROW/);
    expect(stamp).not.toMatch(/INSERT/);
    expect(names.filter(n => n === 'trg_stamp_business_phone_changed_at')).toHaveLength(1);
  });

  it('final state: the guard keeps every M508 column plus phone_changed_at, and stays SECURITY INVOKER', async () => {
    const live = (await q(`SELECT prosrc, prosecdef FROM pg_proc WHERE proname='guard_server_managed_columns'`)).rows[0];
    expect(live.prosecdef).toBe(false);
    expect(guarded(live.prosrc)).toEqual([...guarded(migration('508_business_control_columns_guard.sql')), 'phone_changed_at']);
  });

  it('final state: table grants, RLS and policies are unchanged', async () => {
    expect(await tableState()).toEqual(before);
  });
});
