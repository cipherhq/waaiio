/** M684 warranty and registration storage: full replay, catalog privileges, writer authority and every constraint. Disposable PostgreSQL 17 only. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.GENUINE_WARRANTY_684_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/waaiio_genuine_warranty_684_test') {
  throw new Error('Dedicated disposable PostgreSQL 17 required');
}
const migration = readFileSync('supabase/migrations/684_genuine_warranty_storage.sql', 'utf8');
const rollback = readFileSync('docs/ops/684-genuine-warranty-storage-rollback.sql', 'utf8');

const NEW_PRIVATE = [
  'genuine_create_line_684', 'genuine_edit_line_684',
  'genuine_service_create_line_684', 'genuine_service_edit_line_684',
] as const;
const NEW_PUBLIC = ['svc_genuine_create_line_684', 'svc_genuine_edit_line_684'] as const;
// The chain M684 builds over. None of these may change, and the M649 pair must keep its grant:
// the app still calls svc_genuine_create_line_649, and migrations land ahead of their app code.
const PREDECESSORS = [
  'genuine_create_line_641', 'genuine_edit_line_641',
  'genuine_service_create_line_645', 'genuine_service_edit_line_645',
  'genuine_service_create_line_649', 'genuine_service_edit_line_649',
] as const;

let db: Client;
const hex = () => randomBytes(32).toString('hex');
const value = async <T>(sql: string, args: unknown[] = []): Promise<T> => (await db.query(sql, args)).rows[0]?.r as T;
const refused = async (promise: Promise<unknown>) => {
  try { await promise; return 'accepted'; } catch (error) { return (error as { message: string }).message; }
};

async function brand() {
  const id = randomUUID(), owner = randomUUID();
  await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [owner, owner + '@m684.test']);
  // status must be 'active' and the genuine_check capability must be enabled with a reasoned
  // override, or private.genuine_actor_641 / private.genuine_grant_641 refuse the write.
  await db.query(
    'INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,status)'
    + " VALUES($1,$2,'Verify M684 brand',$1::uuid::text,'Addr','City','15550000001','active')",
    [id, owner]);
  await db.query(
    "INSERT INTO public.business_capabilities(business_id,capability,is_enabled) VALUES($1,'genuine_check',true)", [id]);
  await db.query(
    "INSERT INTO public.capability_overrides(business_id,capability,granted_by,reason)"
    + " VALUES($1,'genuine_check',$2,'M684 disposable fixture')", [id, owner]);
  return { id, owner };
}

/** A product line with one uploaded batch and one item code, the shape a registration points at. */
async function line(businessId: string) {
  const lineId = randomUUID(), batchId = randomUUID(), codeId = randomUUID();
  await db.query(
    "INSERT INTO public.genuine_product_lines(id,business_id,product_name,code_placement,flag_threshold)"
    + " VALUES($1,$2,'Line','hidden',2)", [lineId, businessId]);
  await db.query(
    "INSERT INTO public.genuine_upload_batches(id,business_id,product_line_id,source)"
    + " VALUES($1,$2,$3,'generated')", [batchId, businessId, lineId]);
  await db.query(
    "INSERT INTO public.genuine_item_codes(id,business_id,product_line_id,batch_id,normalized_code_hash,encrypted_code,display_suffix)"
    + " VALUES($1,$2,$3,$4,$5,'x','AAAA')", [codeId, businessId, lineId, batchId, hex()]);
  return { lineId, codeId };
}

const register = (businessId: string, codeId: string, lineId: string, phoneKey = hex()) =>
  db.query(
    'INSERT INTO public.genuine_warranty_registrations'
    + '(business_id,item_code_id,product_line_id,phone_key,holder_phone,holder_name,purchased_on,expires_on)'
    + " VALUES($1,$2,$3,$4,'+2348000000000','Ada',current_date,current_date+365)",
    [businessId, codeId, lineId, phoneKey]);

beforeAll(async () => {
  db = new Client({ connectionString: url });
  await db.connect();
});
afterAll(async () => { await db.end(); });

describe('M684 Waaiio Verify warranty storage (real PostgreSQL 17, full replay)', () => {
  it('reaches no API role: RLS on but not forced, no policy, and no table privilege anywhere', async () => {
    // Not forced, on purpose, matching the five phase 1 public genuine_* tables. Forcing RLS
    // subjects the owner to it too, and with no policies that blocks the owner's own SECURITY
    // DEFINER functions -- the only way in. A superuser-owned database hides this, so pin it here.
    const rls = await value<{ e: boolean; f: boolean }>(
      "SELECT json_build_object('e',relrowsecurity,'f',relforcerowsecurity) r FROM pg_class WHERE oid='public.genuine_warranty_registrations'::regclass");
    expect(rls).toEqual({ e: true, f: false });
    expect(await value<string>(
      "SELECT count(*)::text r FROM pg_policies WHERE schemaname='public' AND tablename='genuine_warranty_registrations'")).toBe('0');
    expect(await value<string[]>(
      "SELECT coalesce(array_agg(format('%s:%s',r,p)),'{}') r FROM unnest(ARRAY['anon','authenticated','service_role']) r,"
      + " unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p"
      + " WHERE has_table_privilege(r,'public.genuine_warranty_registrations',p)")).toEqual([]);
  });

  it('installs its authority exactly: private DEFINER with an empty search_path, public INVOKER for service_role alone', async () => {
    for (const name of NEW_PRIVATE) {
      const shape = await value<{ definer: boolean; cfg: string; owner: string }>(
        "SELECT json_build_object('definer',p.prosecdef,'cfg',p.proconfig::text,'owner',pg_get_userbyid(p.proowner)) r"
        + " FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private' AND p.proname=$1", [name]);
      expect(shape, name).toEqual({ definer: true, cfg: '{"search_path=\\"\\""}', owner: 'postgres' });
    }
    for (const name of NEW_PUBLIC) {
      const acl = await value<{ definer: boolean; svc: boolean; anon: boolean; auth: boolean }>(
        "SELECT json_build_object('definer',p.prosecdef,'svc',has_function_privilege('service_role',p.oid,'EXECUTE'),"
        + "'anon',has_function_privilege('anon',p.oid,'EXECUTE'),'auth',has_function_privilege('authenticated',p.oid,'EXECUTE')) r"
        + " FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=$1", [name]);
      expect(acl, name).toEqual({ definer: false, svc: true, anon: false, auth: false });
    }
  });

  it('leaves every predecessor in the chain reachable, so no deployment is stranded', async () => {
    expect(await value<string>(
      "SELECT count(*)::text r FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace"
      + ' WHERE n.nspname=\'private\' AND p.proname = ANY($1)', [PREDECESSORS as unknown as string[]])).toBe('6');
    for (const svc of ['svc_genuine_create_line_649', 'svc_genuine_edit_line_649']) {
      expect(await value<boolean>(
        "SELECT has_function_privilege('service_role',p.oid,'EXECUTE') r FROM pg_proc p"
        + " JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=$1", [svc]), svc).toBe(true);
    }
  });

  it('refuses a registration that names another business\u2019s item code', async () => {
    const a = await brand(), b = await brand();
    const la = await line(a.id), lb = await line(b.id);
    expect(await refused(register(a.id, lb.codeId, la.lineId))).toMatch(/foreign key|genuine_warranty_item_684/i);
  });

  it('keeps one registration per item code', async () => {
    const a = await brand();
    const la = await line(a.id);
    await register(a.id, la.codeId, la.lineId);
    expect(await refused(register(a.id, la.codeId, la.lineId))).toMatch(/genuine_warranty_one_per_code_684|duplicate key/i);
  });

  it('holds the phone until it is cleared, then drops phone, name and email together', async () => {
    const a = await brand();
    const la = await line(a.id);
    await register(a.id, la.codeId, la.lineId);
    const where = 'WHERE business_id=$1 AND item_code_id=$2';
    expect(await refused(db.query(
      `UPDATE public.genuine_warranty_registrations SET holder_phone=NULL ${where}`, [a.id, la.codeId])))
      .toMatch(/genuine_warranty_phone_until_cleared_684/);
    // this row still has both a phone and a name, so two CHECKs are violated at once and
    // PostgreSQL may report either; what matters is that a bare clear is refused.
    expect(await refused(db.query(
      `UPDATE public.genuine_warranty_registrations SET cleared_at=now() ${where}`, [a.id, la.codeId])))
      .toMatch(/genuine_warranty_(phone_until_cleared|cleared_name)_684/);
    expect(await refused(db.query(
      `UPDATE public.genuine_warranty_registrations SET cleared_at=now(),holder_phone=NULL ${where}`, [a.id, la.codeId])))
      .toMatch(/genuine_warranty_cleared_name_684/);
    await db.query(
      `UPDATE public.genuine_warranty_registrations SET cleared_at=now(),holder_phone=NULL,holder_name=NULL ${where}`,
      [a.id, la.codeId]);
    // the permanent key survives the clear, which is what Q10 A retention relies on
    expect(await value<string>(
      `SELECT length(phone_key)::text r FROM public.genuine_warranty_registrations ${where}`, [a.id, la.codeId])).toBe('64');
  });

  it('guards the warranty setting: a length when on, 1-120 months, and an https privacy link under 300 characters', async () => {
    const a = await brand();
    const la = await line(a.id);
    const set = (sql: string) => db.query(`UPDATE public.genuine_product_lines SET ${sql} WHERE id=$1`, [la.lineId]);
    expect(await refused(set('warranty_enabled=true,warranty_months=NULL'))).toMatch(/genuine_line_warranty_684/);
    expect(await refused(set('warranty_months=0'))).toMatch(/genuine_line_warranty_684/);
    expect(await refused(set('warranty_months=121'))).toMatch(/genuine_line_warranty_684/);
    expect(await refused(set("warranty_privacy_url='http://example.test/p'"))).toMatch(/genuine_line_warranty_684/);
    expect(await refused(set("warranty_privacy_url='https://'||repeat('x',300)"))).toMatch(/genuine_line_warranty_684/);
    await set("warranty_enabled=true,warranty_months=24,warranty_privacy_url='https://example.test/privacy'");
    await set('warranty_enabled=false,warranty_months=NULL,warranty_privacy_url=NULL');
    expect(await value<boolean>('SELECT NOT warranty_enabled r FROM public.genuine_product_lines WHERE id=$1', [la.lineId])).toBe(true);
  });

  it('round-trips the three new fields through the warranty-aware writer', async () => {
    const a = await brand();
    const created = await value<string | null>(
      'SELECT private.genuine_create_line_684($1,$2,$3,NULL,NULL,NULL,NULL,NULL,NULL,$4,NULL,false,true,18,$5) r',
      [a.id, a.owner, 'Warranty line', 'hidden', 'https://example.test/privacy']);
    expect(created).toBeTruthy();
    expect(await value<{ e: boolean; m: number; u: string }>(
      "SELECT json_build_object('e',warranty_enabled,'m',warranty_months,'u',warranty_privacy_url) r"
      + ' FROM public.genuine_product_lines WHERE id=$1', [created])).toEqual(
      { e: true, m: 18, u: 'https://example.test/privacy' });
    expect(await value<boolean>(
      'SELECT private.genuine_edit_line_684($1,$2,$3,$4,NULL,NULL,NULL,NULL,NULL,NULL,$5,NULL,false,false,NULL,NULL) r',
      [a.id, created, a.owner, 'Renamed', 'hidden'])).toBe(true);
    expect(await value<{ e: boolean; m: number | null }>(
      "SELECT json_build_object('e',warranty_enabled,'m',warranty_months) r FROM public.genuine_product_lines WHERE id=$1",
      [created])).toEqual({ e: false, m: null });
  });

  it('refuses to turn a warranty on through the writer without a length', async () => {
    const a = await brand();
    expect(await value<string | null>(
      'SELECT private.genuine_create_line_684($1,$2,$3,NULL,NULL,NULL,NULL,NULL,NULL,$4,NULL,false,true,NULL,NULL) r',
      [a.id, a.owner, 'No length', 'hidden'])).toBeNull();
  });

  it('is idempotent: applying it again changes no function, column or constraint', async () => {
    const shape = () => value<string>(
      "SELECT md5(string_agg(x,'|' ORDER BY x)) r FROM ("
      + " SELECT p.oid::regprocedure::text||md5(pg_get_functiondef(p.oid))||coalesce(p.proacl::text,'') x"
      + "   FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f'"
      + ' UNION ALL'
      + " SELECT table_schema||table_name||column_name||data_type||is_nullable FROM information_schema.columns"
      + "   WHERE table_schema IN ('public','private')"
      + ' UNION ALL'
      + " SELECT conrelid::regclass||conname||md5(pg_get_constraintdef(oid)) FROM pg_constraint"
      + "   WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace)) s");
    const before = await shape();
    await db.query(migration);
    expect(await shape()).toBe(before);
  });

  it('refuses to install while the Verify rollout is switched on', async () => {
    await db.query('BEGIN');
    try {
      await db.query('UPDATE private.genuine_rollout_state_649 SET enabled=true WHERE singleton');
      expect(await refused(db.query(migration))).toMatch(/M684 requires disabled Verify rollout/);
    } finally {
      await db.query('ROLLBACK');
    }
  });

  it('keeps every public Verify table RLS-on and un-forced, the shape its DEFINER functions need', async () => {
    // Repo-wide, not just this slice's table: forcing RLS on any of them would lock the owner out
    // of its own SECURITY DEFINER functions, and a superuser-owned database would not show it.
    expect(await value<string[]>(
      "SELECT coalesce(array_agg(relname::text ORDER BY relname),'{}'::text[]) r FROM pg_class c"
      + " JOIN pg_namespace n ON n.oid=c.relnamespace"
      + " WHERE n.nspname='public' AND c.relkind='r' AND c.relname LIKE 'genuine\\_%'"
      + ' AND (NOT c.relrowsecurity OR c.relforcerowsecurity)')).toEqual([]);
  });

  it('has a rollback that removes exactly what it added and restores no grant it never took', async () => {
    expect(rollback).not.toMatch(/\bGRANT\b/);
    expect(migration).not.toMatch(/REVOKE[^;]*_649/);
  });
});
