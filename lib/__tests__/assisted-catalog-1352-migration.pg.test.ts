import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Migration/SQL behavior only. This is not an HTTP route or hosted acceptance test.
const rootUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI && !rootUrl) throw new Error('TEST_DATABASE_URL required in CI');
const adminId = '10000000-0000-4000-8000-000000000001';
const owner = '10000000-0000-4000-8000-000000000002';
const stranger = '10000000-0000-4000-8000-000000000003';
const business = '20000000-0000-4000-8000-000000000001';
const otherBusiness = '20000000-0000-4000-8000-000000000002';
const invite = '30000000-0000-4000-8000-000000000001';
const source = 'https://merchant.example/menu';
const storageOrigin = 'https://fixture.supabase.co';
const consent = { merchant_name: 'Fixture Merchant', merchant_contact: 'fixture@example.test',
  permission_at: '2026-01-01T00:00:00Z', evidence_reference: 'message:fixture-permission-1352', source_rights_confirmed: true };
const row = (id = 'candidate_1', kind = 'product') => ({
  candidate_id: id, kind, name: 'Fixture item', description: 'Reviewed', category: 'Fixture',
  price: 42, currency: 'USD', price_confirmed: true, source_image_url: null,
});
let pool: pg.Pool;
let control: pg.Client;
const database = 'catalog_1352_' + randomUUID().replaceAll('-', '');
async function asRole<T>(role: string, sub: string, action: (c: pg.PoolClient) => Promise<T>) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE ' + role);
    await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub, role })]);
    const result = await action(c);
    await c.query('COMMIT');
    return result;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const service = <T>(action: (c: pg.PoolClient) => Promise<T>) => asRole('service_role', adminId, action);
async function prepare(request: string, rows: unknown[] = [row()], permission: unknown = consent, review:unknown={rows,errors:[]}) {
  return service(async c => (await c.query(
    'SELECT public.svc_prepare_onboarding_catalog($1,$2,$3,$4,$5,$6,$7,$8) AS result',
    [invite,request,adminId,source,storageOrigin,permission,JSON.stringify(rows),JSON.stringify(review)])).rows[0].result);
}
async function commit(request: string, images: unknown[] = [{ candidate_id: 'candidate_1', image_url: null }], actor = adminId) {
  return service(async c => (await c.query(
    'SELECT public.svc_commit_onboarding_catalog($1,$2,$3,$4) AS result',
    [invite,request,actor,JSON.stringify(images)])).rows[0].result);
}

async function abandon(request:string,actor=adminId) {
 return service(async c=>(await c.query('SELECT public.svc_abandon_onboarding_catalog($1,$2,$3) AS result',[invite,request,actor])).rows[0].result);
}
describe.skipIf(!rootUrl)('M615 onboarding catalogue SQL contract', () => {
  beforeAll(async () => {
    const url = new URL(rootUrl!);
    if (!['127.0.0.1','localhost','::1','[::1]'].includes(url.hostname)) throw new Error('Disposable local PostgreSQL required');
    control = new pg.Client({ connectionString: rootUrl });
    await control.connect();
    for (const role of ['anon','authenticated','service_role']) {
      await control.query(`DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='${role}') THEN CREATE ROLE ${role} NOLOGIN ${role === 'service_role' ? 'BYPASSRLS' : ''}; END IF; END $$;`);
    }
    await control.query('CREATE DATABASE ' + database);
    url.pathname = '/' + database;
    pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
    await pool.query(`
      CREATE SCHEMA auth; CREATE SCHEMA private;
      GRANT USAGE ON SCHEMA public,auth,private TO anon,authenticated,service_role;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'
      $$;
    `.replace("SELECT NULLIF(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'",
      "SELECT (NULLIF(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid"));
    await pool.query(`
      CREATE TYPE public.subscription_tier AS ENUM('free','growth','business');
      CREATE TABLE public.profiles(id uuid PRIMARY KEY);
      CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE TABLE public.countries(code text PRIMARY KEY,currency_code text NOT NULL);
      CREATE TABLE public.businesses(id uuid PRIMARY KEY,owner_id uuid NOT NULL,country_code text,status text NOT NULL);
      CREATE TABLE public.business_staff(id uuid PRIMARY KEY,business_id uuid,is_active boolean,is_rider boolean DEFAULT false);
      CREATE TABLE public.admin_audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid REFERENCES public.profiles(id),
        action text,entity_type text,entity_id uuid,details jsonb);
      CREATE FUNCTION public.update_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    `);
    const base = readFileSync('supabase/migrations/002_multi_industry.sql','utf8');
    for (const table of ['products','services']) {
      const ddl = base.match(new RegExp('CREATE TABLE public\\.'+table+' \\([\\s\\S]*?\\n\\);'))![0];
      await pool.query(ddl);
    }
    await pool.query(readFileSync('supabase/migrations/024_service_enhancements.sql','utf8'));
    await pool.query(`
      ALTER TABLE public.services ADD COLUMN available_days text[] DEFAULT '{}',
        ADD COLUMN available_from time, ADD COLUMN available_to time,
        ADD COLUMN staff_ids uuid[] DEFAULT '{}', ADD COLUMN requires_staff boolean DEFAULT false,
        ADD COLUMN buffer_minutes integer DEFAULT 0, ADD COLUMN deleted_at timestamptz;
      ALTER TABLE public.products ADD COLUMN deleted_at timestamptz;
    `);
    await pool.query(readFileSync('supabase/migrations/429_admin_assisted_onboarding.sql','utf8'));
    await pool.query(`
      GRANT SELECT ON public.businesses,public.countries,public.business_staff TO authenticated,service_role;
      -- Existing staging service_role UPDATE privilege is required by FOR UPDATE.
      GRANT UPDATE ON public.businesses TO service_role;
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.products,public.services TO authenticated,service_role;
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.admin_audit_logs TO service_role;
      ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.services ENABLE ROW LEVEL SECURITY;
      CREATE POLICY owner_products ON public.products FOR ALL TO authenticated
        USING(business_id IN(SELECT id FROM public.businesses WHERE owner_id=auth.uid()))
        WITH CHECK(business_id IN(SELECT id FROM public.businesses WHERE owner_id=auth.uid()));
      CREATE POLICY owner_services ON public.services FOR ALL TO authenticated
        USING(business_id IN(SELECT id FROM public.businesses WHERE owner_id=auth.uid()))
        WITH CHECK(business_id IN(SELECT id FROM public.businesses WHERE owner_id=auth.uid()));
    `);
    await pool.query(readFileSync('supabase/migrations/615_onboarding_catalog_import.sql','utf8'));
  }, 30_000);
  beforeEach(async () => {
    await pool.query('TRUNCATE public.admin_onboarding_invites,public.products,public.services,public.admin_audit_logs,public.business_staff,public.businesses,public.profiles,auth.users,public.countries CASCADE');
    await pool.query("INSERT INTO public.countries VALUES('US','USD')");
    for (const id of [adminId,owner,stranger]) { await pool.query('INSERT INTO public.profiles VALUES($1)',[id]); await pool.query('INSERT INTO auth.users VALUES($1)',[id]); }
    await pool.query("INSERT INTO public.businesses VALUES($1,$2,'US','pending'),($3,$4,'US','active')",[business,owner,otherBusiness,stranger]);
    await pool.query(`INSERT INTO public.admin_onboarding_invites(id,created_by_admin_id,target_email,target_user_id,business_id,status,request_key)
      VALUES($1,$2,'fixture@example.test',$3,$4,'customer_action_required',$5)`,[invite,adminId,owner,business,randomUUID()]);
  });
  afterAll(async () => { if(pool) await pool.end(); if(control) { await control.query('DROP DATABASE IF EXISTS '+database); await control.end(); } });

  it('prepares immutable consent before any catalogue rows exist',async()=>{
    const snapshot=await prepare(randomUUID());
    expect(snapshot.business_id).toBe(business); expect(snapshot.input.consent).toEqual(consent);
    expect(snapshot.input.actor_id).toBe(adminId); expect(snapshot.recorded_at).toBeTruthy();
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(0);
    expect(snapshot.rows[0].entity_id).toMatch(/^[a-f0-9-]{36}$/);
  });
  it('identical prepare retries return original evidence, timestamps and entity IDs',async()=>{
    const key=randomUUID(); expect(await prepare(key)).toEqual(await prepare(key));
  });
  it('rejects changed content under a prepared request key',async()=>{
    const key=randomUUID(); await prepare(key); await expect(prepare(key,[{...row(),price:43}])).rejects.toThrow('different reviewed content');
  });
  it('rejects editing or deleting permission records, but preserves ordinary plan metadata writes',async()=>{
    const key=randomUUID(); const snapshot=await prepare(key);
    await expect(service(c=>c.query("UPDATE public.admin_onboarding_invites SET catalog_imports='{}' WHERE id=$1",[invite]))).rejects.toThrow('immutable');
    await expect(service(c=>c.query('DELETE FROM public.admin_onboarding_invites WHERE id=$1',[invite]))).rejects.toThrow('cannot be deleted');
    await service(c=>c.query("UPDATE public.admin_onboarding_invites SET metadata='{\"input\":{\"intended_plan\":\"growth\"}}' WHERE id=$1",[invite]));
    expect((await pool.query('SELECT catalog_imports FROM public.admin_onboarding_invites')).rows[0].catalog_imports[key]).toEqual(snapshot);
  });
  it.each(['anon','authenticated'])('denies %s all RPCs and direct consent writes',async role=>{
    await expect(asRole(role,owner,c=>c.query('SELECT public.svc_prepare_onboarding_catalog($1,$2,$3,$4,$5,$6,$7,$8)',[invite,randomUUID(),adminId,source,storageOrigin,consent,JSON.stringify([row()]),JSON.stringify({rows:[row()],errors:[]})]))).rejects.toThrow('permission denied');
    await expect(asRole(role,owner,c=>c.query('SELECT public.svc_commit_onboarding_catalog($1,$2,$3,$4)',[invite,randomUUID(),adminId,'[]']))).rejects.toThrow('permission denied');
    await expect(asRole(role,owner,c=>c.query('SELECT public.svc_abandon_onboarding_catalog($1,$2,$3)',[invite,randomUUID(),adminId]))).rejects.toThrow('permission denied');
    await expect(asRole(role,owner,c=>c.query("UPDATE public.admin_onboarding_invites SET catalog_imports='{}'"))).rejects.toThrow('permission denied');
  });
  it.each([
    ['missing name',{name:''}],['negative price',{price:-1}],['fractional price',{price:1.25}],
    ['missing price',{price:null}],['overflow',{price:2147483648}],['wrong currency',{currency:'NGN'}],
    ['unconfirmed price',{price_confirmed:false}],['unknown destination',{kind:'appointments'}],
  ])('rejects %s before recording/importing',async(_label,patch)=>{
    await expect(prepare(randomUUID(),[{...row(),...patch}])).rejects.toThrow('Invalid reviewed catalogue row');
    expect((await pool.query('SELECT catalog_imports FROM public.admin_onboarding_invites')).rows[0].catalog_imports).toEqual({});
  });
  it('rejects a bare yes as permission evidence and future permission',async()=>{
    await expect(prepare(randomUUID(),[row()],{...consent,evidence_reference:'yes'})).rejects.toThrow('Record the merchant permission');
    await expect(prepare(randomUUID(),[row()],{...consent,permission_at:'2999-01-01T00:00:00Z'})).rejects.toThrow('Record the merchant permission');
  });
  it('rejects cross-owner invite linkage',async()=>{
    await pool.query('UPDATE public.admin_onboarding_invites SET target_user_id=$1',[stranger]);
    await expect(prepare(randomUUID())).rejects.toThrow('target is unavailable');
  });
  it('requires preparation and matching verified recording admin for commit',async()=>{
    await expect(commit(randomUUID())).rejects.toThrow('target is unavailable');
    const key=randomUUID();await prepare(key);await expect(commit(key,undefined,stranger)).rejects.toThrow('target is unavailable');
  });
  it('imports retail products and inactive service listings using prepared IDs',async()=>{
    const key=randomUUID();const snapshot=await prepare(key,[row(),row('service_1','service')]);
    const outcomes=await commit(key,[{candidate_id:'candidate_1',image_url:null},{candidate_id:'service_1',image_url:null}]);
    expect(outcomes.map((x:{entity_id:string})=>x.entity_id)).toEqual(snapshot.rows.map((x:{entity_id:string})=>x.entity_id));
    expect((await pool.query('SELECT business_id,is_active FROM public.products')).rows).toEqual([{business_id:business,is_active:true}]);
    expect((await pool.query('SELECT business_id,is_active,status,duration_minutes,onboarding_catalog_import_id FROM public.services')).rows).toEqual([{
      business_id:business,is_active:false,status:'inactive',duration_minutes:null,onboarding_catalog_import_id:key,
    }]);
  });
  it('concurrent commit retries never duplicate confirmed rows',async()=>{
    const key=randomUUID();await prepare(key);const results=await Promise.all([commit(key),commit(key)]);
    expect(results.flat().filter(x=>!x.already_imported)).toHaveLength(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(1);
  });
  it('concurrent preparations preserve all snapshots, same-key preparation shares IDs',async()=>{
    const a=randomUUID(),b=randomUUID(); const [s1,s2]=await Promise.all([prepare(a),prepare(a),prepare(b)]);
    expect(s1).toEqual(s2);
    expect(Object.keys((await pool.query('SELECT catalog_imports FROM public.admin_onboarding_invites')).rows[0].catalog_imports)).toHaveLength(2);
  });
  it('requires the prepared source image to be rehosted under its business/request/entity path',async()=>{
    const key=randomUUID();const snapshot=await prepare(key,[{...row(),source_image_url:'https://merchant.example/photo.jpg'}]);
    await expect(commit(key)).rejects.toThrow('Image is missing');
    await expect(commit(key,[{candidate_id:'candidate_1',image_url:'https://merchant.example/photo.jpg'}])).rejects.toThrow('outside this import');
    const url='https://fixture.supabase.co/storage/v1/object/public/business-documents/'+business+'/catalog-imports/'+key+'/'+snapshot.rows[0].entity_id+'.jpg';
    await commit(key,[{candidate_id:'candidate_1',image_url:url}]);
    expect((await pool.query('SELECT image_url FROM public.products')).rows[0].image_url).toBe(url);
  });
  it.each(['active','cancelled'])('refuses catalogue writes after %s while retaining permission',async state=>{
    const key=randomUUID();await prepare(key);
    if(state==='active')await pool.query("UPDATE public.businesses SET status='active' WHERE id=$1",[business]);
    else await pool.query("UPDATE public.admin_onboarding_invites SET status='cancelled' WHERE id=$1",[invite]);
    await expect(commit(key)).rejects.toThrow('onboarding changed');
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(0);
    expect((await pool.query('SELECT catalog_imports FROM public.admin_onboarding_invites')).rows[0].catalog_imports[key]).toBeTruthy();
  });
  it('serializes commit with activation at the business lock and rejects after activation wins',async()=>{
    const key=randomUUID();await prepare(key);
    const c=await pool.connect();await c.query('BEGIN');
    await c.query("UPDATE public.businesses SET status='active' WHERE id=$1",[business]);
    const blocked=commit(key);const rejection=expect(blocked).rejects.toThrow('onboarding changed');
    let waiting=false;
    try {
      for(let attempt=0;attempt<200&&!waiting;attempt++) {
        waiting=(await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock' AND query LIKE '%svc_commit_onboarding_catalog%') AS waiting",[database])).rows[0].waiting;
        if(!waiting) await new Promise(resolve=>setTimeout(resolve,10));
      }
      expect(waiting).toBe(true);
    } finally { await c.query('COMMIT');c.release();await rejection; }
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(0);
  });
  it('retains immutable consent after business deletion clears the live invite link',async()=>{
    const key=randomUUID();const snapshot=await prepare(key);
    await pool.query('DELETE FROM public.businesses WHERE id=$1',[business]);
    const saved=(await pool.query('SELECT business_id,catalog_imports FROM public.admin_onboarding_invites')).rows[0];
    expect(saved.business_id).toBeNull();expect(saved.catalog_imports[key]).toEqual(snapshot);
    await expect(commit(key)).rejects.toThrow('target is unavailable');
  });
  it('allows draft edits but rejects direct activation or erased provenance until ready',async()=>{
    const key=randomUUID();const snapshot=await prepare(key,[row('service_1','service')]);
    await commit(key,[{candidate_id:'service_1',image_url:null}]);const id=snapshot.rows[0].entity_id;
    await asRole('authenticated',owner,c=>c.query("UPDATE public.services SET name='Owner edit' WHERE id=$1",[id]));
    await expect(asRole('authenticated',owner,c=>c.query("UPDATE public.services SET status='active' WHERE id=$1",[id]))).rejects.toThrow('Set duration and availability');
    await expect(asRole('authenticated',owner,c=>c.query("UPDATE public.services SET onboarding_catalog_import_id=NULL WHERE id=$1",[id]))).rejects.toThrow('provenance is immutable');
    await asRole('authenticated',owner,c=>c.query("UPDATE public.services SET duration_minutes=30,available_days=ARRAY['monday'],available_from='09:00',available_to='17:00',status='active' WHERE id=$1",[id]));
    expect((await pool.query('SELECT is_active FROM public.services WHERE id=$1',[id])).rows[0].is_active).toBe(true);
    const foreign=await asRole('authenticated',stranger,c=>c.query("UPDATE public.services SET name='Foreign edit' WHERE id=$1 RETURNING id",[id]));
    expect(foreign.rowCount).toBe(0);
    await asRole('authenticated',owner,c=>c.query('UPDATE public.services SET deleted_at=now(),is_active=false WHERE id=$1',[id]));
  });
  it('requires active same-business staff when the imported service requires staff',async()=>{
    const key=randomUUID();const snapshot=await prepare(key,[row('service_1','service')]);
    await commit(key,[{candidate_id:'service_1',image_url:null}]);const id=snapshot.rows[0].entity_id, staff=randomUUID();
    await pool.query('INSERT INTO public.business_staff VALUES($1,$2,true,false)',[staff,otherBusiness]);
    const activate=()=>asRole('authenticated',owner,c=>c.query("UPDATE public.services SET duration_minutes=30,available_days=ARRAY['monday'],available_from='09:00',available_to='17:00',requires_staff=true,staff_ids=ARRAY[$1]::uuid[],is_active=true WHERE id=$2",[staff,id]));
    await expect(activate()).rejects.toThrow('Configure staff');
    await pool.query('UPDATE public.business_staff SET business_id=$1 WHERE id=$2',[business,staff]);await activate();
  });
  it('preserves nonimported services and allows merchant soft deletion of an incomplete draft',async()=>{
    await asRole('authenticated',owner,c=>c.query("INSERT INTO public.services(business_id,name,is_active) VALUES($1,'Existing behavior',true)",[business]));
    const key=randomUUID();const snapshot=await prepare(key,[row('service_1','service')]);
    await commit(key,[{candidate_id:'service_1',image_url:null}]);
    await asRole('authenticated',owner,c=>c.query('UPDATE public.services SET deleted_at=now(),is_active=false WHERE id=$1',[snapshot.rows[0].entity_id]));
  });

  it.each(['product','service'])('commits integer-valued decimal JSON for %s',async kind=>{
    const key=randomUUID(),raw=JSON.stringify([row('decimal_1',kind)]).replace('"price":42','"price":42.0');
    await service(c=>c.query('SELECT public.svc_prepare_onboarding_catalog($1,$2,$3,$4,$5,$6,$7,$8)',[invite,key,adminId,source,storageOrigin,consent,raw,JSON.stringify({rows:[row('decimal_1',kind)],errors:[]})]));
    await commit(key,[{candidate_id:'decimal_1',image_url:null}]);
    expect((await pool.query('SELECT price FROM public.'+(kind==='product'?'products':'services'))).rows[0].price).toBe(42);
  });
  it.each(['product','service'])('never recreates confirmed %s after owner hard deletion',async kind=>{
    const key=randomUUID(),snapshot=await prepare(key,[row('deleted_1',kind)]),table=kind==='product'?'products':'services',id=snapshot.rows[0].entity_id;
    await commit(key,[{candidate_id:'deleted_1',image_url:null}]);
    expect((await asRole('authenticated',stranger,c=>c.query('DELETE FROM public.'+table+' WHERE id=$1',[id]))).rowCount).toBe(0);
    expect((await asRole('authenticated',owner,c=>c.query('DELETE FROM public.'+table+' WHERE id=$1',[id]))).rowCount).toBe(1);
    expect((await commit(key,[{candidate_id:'deleted_1',image_url:null}]))[0].already_imported).toBe(true);
    expect((await pool.query('SELECT count(*)::int AS n FROM public.'+table)).rows[0].n).toBe(0);
  });
  it.each(['origin','prefix','suffix','query','fragment'])('rejects image URL with wrong %s',async fault=>{
    const key=randomUUID(),snapshot=await prepare(key,[{...row(),source_image_url:'https://merchant.example/image.jpg'}]);
    const path='/storage/v1/object/public/business-documents/'+business+'/catalog-imports/'+key+'/'+snapshot.rows[0].entity_id+'.jpg';
    const bad:Record<string,string>={origin:'https://unapproved.example'+path,prefix:storageOrigin+'/extra'+path,
      suffix:storageOrigin+path+'/extra',query:storageOrigin+path+'?extra=1',fragment:storageOrigin+path+'#extra'};
    await expect(commit(key,[{candidate_id:'candidate_1',image_url:bad[fault]}])).rejects.toThrow('outside this import');
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(0);
  });
  it('preserves immutable completion records through ordinary metadata updates',async()=>{
    const key=randomUUID();await prepare(key);await commit(key);
    const saved=(await pool.query('SELECT catalog_import_results FROM public.admin_onboarding_invites')).rows[0].catalog_import_results;
    expect(Object.keys(saved)).toEqual([key+'/candidate_1']);
    await service(c=>c.query("UPDATE public.admin_onboarding_invites SET metadata='{}' WHERE id=$1",[invite]));
    expect((await pool.query('SELECT catalog_import_results FROM public.admin_onboarding_invites')).rows[0].catalog_import_results).toEqual(saved);
    await expect(service(c=>c.query("UPDATE public.admin_onboarding_invites SET catalog_import_results='{}' WHERE id=$1",[invite]))).rejects.toThrow('outcomes are immutable');
  });
  it('rollback refuses to erase durable permission or completion records',async()=>{
    const key=randomUUID();await prepare(key);await commit(key);const c=await pool.connect();
    try {await expect(c.query(readFileSync('docs/ops/615-onboarding-catalog-import-rollback.sql','utf8'))).rejects.toThrow('durable import records');}
    finally {await c.query('ROLLBACK');c.release();}
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(1);
  });


  it('fences an unknown request before delayed preparation and commit',async()=>{
    const key=randomUUID();const result=await abandon(key);
    expect(result).toMatchObject({abandoned:true,outcomes:[]});
    await expect(prepare(key)).rejects.toThrow('abandoned');
    await expect(commit(key)).rejects.toThrow('abandoned');
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(0);
  });
  it('preserves committed rows and only replaces the uncommitted remainder',async()=>{
    const key=randomUUID();await prepare(key,[row(),row('remaining')]);await commit(key);
    const result=await abandon(key);expect(result.outcomes.map((r:{candidate_id:string})=>r.candidate_id)).toEqual(['candidate_1']);
    await expect(commit(key,[{candidate_id:'remaining',image_url:null}])).rejects.toThrow('abandoned');
    const replacement=randomUUID();await prepare(replacement,[row('remaining')]);await commit(replacement,[{candidate_id:'remaining',image_url:null}]);
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(2);
  });
  it('prevents a paused old worker from committing after corrected import',async()=>{
    const old=randomUUID();await prepare(old);
    let resume!:()=>void;const pause=new Promise<void>(resolve=>{resume=resolve;});
    const late=pause.then(()=>commit(old));const rejected=expect(late).rejects.toThrow('abandoned');
    await abandon(old);const fresh=randomUUID();await prepare(fresh);await commit(fresh);
    resume();await rejected;
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(1);
  });
  it('serializes simultaneous commit and abandonment without losing the winning outcome',async()=>{
    const key=randomUUID();await prepare(key);
    const [write,fence]=await Promise.allSettled([commit(key),abandon(key)]);
    expect(fence.status).toBe('fulfilled');
    const state=(fence as PromiseFulfilledResult<{outcomes:unknown[]}>).value;
    const count=(await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n;
    expect(count).toBe(state.outcomes.length);
    if(write.status==='fulfilled')expect(count).toBe(1);
    else {expect(write.reason.message).toContain('abandoned');expect(count).toBe(0);}
    await expect(commit(key)).rejects.toThrow('abandoned');
  });
  it('repeats fences idempotently after a lost response without changing actor or timestamp',async()=>{
    const key=randomUUID();await prepare(key);const first=await abandon(key);
    const repeated=await Promise.all([abandon(key),abandon(key,stranger)]);
    expect(repeated).toEqual([first,first]);
    const logs=await pool.query("SELECT count(*)::int AS n FROM public.admin_audit_logs WHERE action='onboarding_catalog_abandoned'");
    expect(logs.rows[0].n).toBe(1);
    await expect(service(c=>c.query("UPDATE public.admin_onboarding_invites SET catalog_import_results='{}'"))).rejects.toThrow('immutable');
  });
  it('allows separately verified admin recovery and audits the actual abandoning actor',async()=>{
    const key=randomUUID();const snapshot=await prepare(key);const result=await abandon(key,stranger);
    expect(result.marker.actor_id).toBe(stranger);
    expect((await pool.query('SELECT catalog_imports FROM public.admin_onboarding_invites')).rows[0].catalog_imports[key]).toEqual(snapshot);
    expect((await pool.query("SELECT actor_id FROM public.admin_audit_logs WHERE action='onboarding_catalog_abandoned'")).rows[0].actor_id).toBe(stranger);
  });
  it('rejects abandonment of a foreign-linked or no-longer-pending onboarding',async()=>{
    await pool.query('UPDATE public.admin_onboarding_invites SET target_user_id=$1',[stranger]);
    await expect(abandon(randomUUID())).rejects.toThrow('target is unavailable');
    await pool.query('UPDATE public.admin_onboarding_invites SET target_user_id=$1',[owner]);
    await pool.query("UPDATE public.businesses SET status='active' WHERE id=$1",[business]);
    await expect(abandon(randomUUID())).rejects.toThrow('onboarding changed');
  });


  it.each(['prepare','abandon'])('rollback waits for in-flight %s then preserves its committed evidence',async action=>{
    const key=randomUUID(),writer=await pool.connect(),ddl=await pool.connect();
    let released=false;let rollback:Promise<unknown>|undefined;
    try{
      const writerPid=(await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const ddlPid=(await ddl.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await writer.query('BEGIN');await writer.query('SET LOCAL ROLE service_role');
      if(action==='prepare')await writer.query('SELECT public.svc_prepare_onboarding_catalog($1,$2,$3,$4,$5,$6,$7,$8)',
        [invite,key,adminId,source,storageOrigin,consent,JSON.stringify([row()]),JSON.stringify({rows:[row()],errors:[]})]);
      else await writer.query('SELECT public.svc_abandon_onboarding_catalog($1,$2,$3)',[invite,key,adminId]);
      rollback=ddl.query(readFileSync('docs/ops/615-onboarding-catalog-import-rollback.sql','utf8'));
      const refusal=expect(rollback).rejects.toThrow('durable import records');
      let observed=false;
      for(let i=0;i<100;i++){
        const state=await pool.query("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=$1 AND NOT granted AND mode='AccessExclusiveLock') AND $2=ANY(pg_blocking_pids($1)) AS waiting",[ddlPid,writerPid]);
        if(state.rows[0].waiting){observed=true;break;}
        await new Promise(resolve=>setTimeout(resolve,5));
      }
      expect(observed).toBe(true);
      await writer.query('COMMIT');released=true;
      await refusal;
      await ddl.query('ROLLBACK');
      const saved=(await pool.query('SELECT catalog_imports,catalog_import_results FROM public.admin_onboarding_invites WHERE id=$1',[invite])).rows[0];
      if(action==='prepare')expect(saved.catalog_imports[key]).toBeTruthy();
      else expect(saved.catalog_import_results[key+'/!abandoned']).toBeTruthy();
      expect((await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND column_name IN('catalog_imports','catalog_import_results','onboarding_catalog_import_id')")).rows[0].n).toBe(3);
    }finally{
      if(!released)await writer.query('ROLLBACK');
      if(rollback)await rollback.catch(()=>{});
      await ddl.query('ROLLBACK');writer.release();ddl.release();
    }
  });
  it('permits empty-state rollback and restores the migration for subsequent assertions',async()=>{
    try{
      await pool.query(readFileSync('docs/ops/615-onboarding-catalog-import-rollback.sql','utf8'));
      expect((await pool.query("SELECT to_regprocedure('public.svc_abandon_onboarding_catalog(uuid,uuid,uuid)') AS f")).rows[0].f).toBeNull();
    }finally{await pool.query(readFileSync('supabase/migrations/615_onboarding_catalog_import.sql','utf8'));}
  });


  it('persists rejected review rows separately from valid write identities',async()=>{
    const key=randomUUID(),invalid={...row('rejected'),price:-1};
    const review={rows:[row(),invalid],errors:[{candidate_id:'rejected',row:2,reason:'Correct price'}]};
    const snapshot=await prepare(key,[row()],consent,review);
    expect(snapshot.input.review).toEqual(review);expect(snapshot.rows).toHaveLength(1);
    await commit(key);
    await expect(commit(key,[{candidate_id:'rejected',image_url:null}])).rejects.toThrow('Unknown or repeated');
    await expect(prepare(key,[row()],consent,{...review,errors:[]})).rejects.toThrow('different reviewed content');
  });
  it('records an entirely rejected full review without any write identity or catalogue row',async()=>{
    const key=randomUUID(),review={rows:[{...row(),price:-1}],errors:[{candidate_id:'candidate_1',row:1,reason:'Correct price'}]};
    const snapshot=await prepare(key,[],consent,review);
    expect(snapshot.input.review).toEqual(review);expect(snapshot.rows).toEqual([]);
    expect((await pool.query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(0);
    expect((await abandon(key)).outcomes).toEqual([]);
  });
  it.each(['duplicate','missing'])('rejects %s full-review identities without partial evidence writes',async fault=>{
    const rows=fault==='duplicate'?[row(),row()]:[{...row(),candidate_id:''}];
    await expect(prepare(randomUUID(),[],consent,{rows,errors:[]})).rejects.toThrow('Invalid full review identities');
    expect((await pool.query('SELECT catalog_imports FROM public.admin_onboarding_invites')).rows[0].catalog_imports).toEqual({});
  });
  it('rejects a validated row absent from the full review and an empty review envelope',async()=>{
    await expect(prepare(randomUUID(),[row()],consent,{rows:[row('other')],errors:[]})).rejects.toThrow('Invalid reviewed catalogue row');
    await expect(prepare(randomUUID(),[],consent,{rows:[],errors:[]})).rejects.toThrow('Invalid full catalogue review');
  });

  it('pins invoker RPC paths and grants only service execution',async()=>{
    const result=await pool.query("SELECT proname,prosecdef,proconfig,has_function_privilege('anon',oid,'EXECUTE') AS anon,has_function_privilege('authenticated',oid,'EXECUTE') AS authenticated,has_function_privilege('service_role',oid,'EXECUTE') AS service FROM pg_proc WHERE proname IN('svc_prepare_onboarding_catalog','svc_commit_onboarding_catalog','svc_abandon_onboarding_catalog')");
    expect(result.rows).toHaveLength(3);
    for(const f of result.rows){expect(f.prosecdef).toBe(false);expect(f.proconfig).toEqual([f.proname==='svc_prepare_onboarding_catalog'?'search_path=public, extensions':'search_path=""']);expect(f.anon).toBe(false);expect(f.authenticated).toBe(false);expect(f.service).toBe(true);}
  });
});
