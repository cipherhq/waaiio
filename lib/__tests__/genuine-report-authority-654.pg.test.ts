/** M654 full replay report authorization and counter proof. Disposable PostgreSQL 17 only. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.GENUINE_REPORT_654_TEST_DATABASE_URL;
if (!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/waaiio_genuine_report_654_test') throw new Error('Dedicated disposable PostgreSQL 17 required');
let db: Client;
let admin: string;
const businesses: string[] = [];
const hex = () => randomBytes(32).toString('hex');
const result = async (sql: string, args: unknown[] = [], client = db) => (await client.query(sql,args)).rows[0]?.r;
async function role(roleName: string, sql: string, args: unknown[] = [], client = db) {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL ROLE ${roleName}`);
    const value = await result(sql,args,client);
    await client.query('COMMIT');
    return value;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}
const svc = (version: number, name: string, args: unknown[] = [], client = db) => role('service_role',`SELECT public.svc_genuine_${name}_${version}(${args.map((_,i)=>`$${i+1}`).join(',')}) r`,args,client);
const toggle = (enabled: boolean) => result('SELECT private.genuine_set_rollout_649($1,$2,$3) r',[enabled,admin,'disposable M654 fixtures']);
const status = (b: string,e: string,p: string) => svc(654,'report_status',[b,e,p]);
const submit = (b: string,e: string,p: string,place = 'Sample Mart',lat: number | null = null,lng: number | null = null,raw = '+15550000001',client = db) => svc(654,'submit_report',[b,e,p,raw,place,lat,lng],client);
const check = async (b: string,item: string,phone: string) => svc(649,'check_v2',[b,item,null,phone,null,randomUUID(),'explicit',null]);
const outcome = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch(e) { return (e as {code?: string}).code; } };
async function sqlScript(script: string) { try { await db.query(script); } catch(e) { await db.query('ROLLBACK'); throw e; } }
async function brand(granted = true) {
  const id=randomUUID(),owner=randomUUID();
  await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)',[owner,owner+'@m654.test']);
  await db.query("INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,timezone,bot_code) VALUES($1,$2,'Verify M654',$1::uuid::text,'NG','Addr','City','15550000001','active','Africa/Lagos',$3)",[id,owner,'VR'+id.replace(/-/g,'').slice(0,16).toUpperCase()]);
  businesses.push(id);
  if(granted) expect(await result("SELECT public.admin_grant_capability($1,'genuine_check',$2,'fixture contract') r",[id,owner])).toMatchObject({success:true});
  return {id,owner};
}
async function miss() {
  const b=await brand(); await toggle(true);
  const phone=hex(),code=hex(),reply=await check(b.id,code,phone);
  expect(reply.result).toBe('not_found');
  return {b,phone,code,event:reply.check_event_id as string};
}
async function warning() {
  const b=await brand(); await toggle(true);
  const line=await svc(649,'create_line',[b.id,b.owner,'Sample product',null,null,null,null,null,null,'hidden',2,false]);
  const a=await svc(649,'admit_batch',[b.id,line,b.owner,randomUUID(),'generated',1]);
  const job=await svc(649,'worker_claim_batch',[false]);
  expect(job.batch_id).toBe(a.batch_id);
  const code=hex(), row={row_number:1,item_hash:code,promo_hash:hex(),encrypted_code:randomBytes(12).toString('hex')+':'+randomBytes(16).toString('hex')+':'+randomBytes(16).toString('hex'),display_suffix:'N2WF'};
  expect(await svc(649,'worker_insert_chunk',[a.batch_id,job.lease_token,0,0,0,JSON.stringify([row])])).toBe(true);
  expect(await svc(649,'worker_complete_batch',[a.batch_id,job.lease_token,null])).toEqual({state:'completed'});
  expect(await svc(646,'worker_cleanup_batch',[a.batch_id,job.lease_token,false])).toMatchObject({done:false,removed_scratch:1});
  expect(await svc(646,'worker_cleanup_batch',[a.batch_id,job.lease_token,false])).toEqual({done:true});
  const firstPhone=hex(),first=await check(b.id,code,firstPhone),phone=hex(),second=await check(b.id,code,phone);
  expect(first.result).toBe('first'); expect(second.result).toBe('repeat_warning');
  return {b,phone,code,event:second.check_event_id as string,firstEvent:first.check_event_id as string,firstPhone,line:line};
}
const rollback=readFileSync('docs/ops/654-genuine-report-authority-rollback.sql','utf8');
const migration=readFileSync('supabase/migrations/654_genuine_report_authority.sql','utf8');

describe('M654 scoped customer reporting (real PG17)', () => {
  beforeAll(async()=>{
    db=new Client({connectionString:url}); await db.connect();
    expect(Number((await db.query('SHOW server_version_num')).rows[0].server_version_num)).toBeGreaterThanOrEqual(170000);
    admin=randomUUID(); await db.query("INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES($1,$2,'{\"role\":\"admin\"}'::jsonb)",[admin,admin+'@m654.test']);
  });
  afterEach(async()=>{
    await toggle(false);
    if(businesses.length){const ids=businesses.splice(0);await db.query('DELETE FROM public.businesses WHERE id=ANY($1)',[ids]);await db.query('DELETE FROM private.genuine_import_cleanup_646 WHERE business_id=ANY($1)',[ids]);await db.query('DELETE FROM private.genuine_export_assembly_646 WHERE business_id=ANY($1)',[ids]);}
  });
  afterAll(async()=>{await db?.end();});
  it('installs disabled, public wrapper/private definer exact, owner-only internal helpers and no direct raw report access',async()=>{
    expect(await result('SELECT enabled r FROM private.genuine_rollout_state_649 WHERE singleton')).toBe(false);
    const f=(await db.query("SELECT p.proname,n.nspname,p.prosecdef,p.proconfig,pg_get_userbyid(p.proowner) owner,p.oid::regprocedure::text sig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.proname LIKE 'genuine_%_654' OR p.proname LIKE 'svc_genuine_%_654'")).rows;
    expect(f).toHaveLength(6);
    for(const x of f){expect(x.owner).toBe('postgres');expect(x.proconfig).toEqual(['search_path=""']);expect(x.prosecdef).toBe(x.nspname==='private' && !['genuine_report_event_654','genuine_report_exists_654'].includes(x.proname));for(const r of ['anon','authenticated']) expect(await result('SELECT has_function_privilege($1,$2,\'EXECUTE\') r',[r,x.sig])).toBe(false);expect(await result("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[x.sig])).toBe(!['genuine_report_event_654','genuine_report_exists_654'].includes(x.proname));}
    for(const r of ['anon','authenticated','service_role']) for(const priv of ['SELECT','INSERT','UPDATE','DELETE']) expect(await result("SELECT has_table_privilege($1,'public.genuine_reports',$2) r",[r,priv])).toBe(false);
    await sqlScript(rollback); expect(await result("SELECT has_table_privilege('service_role','public.genuine_reports','SELECT') r")).toBe(true); await sqlScript(migration);
  });
  it('denies disabled report status and submission without a raw report or counter',async()=>{
    const m=await miss(); await toggle(false); expect(await status(m.b.id,m.event,m.phone)).toBe('unavailable');expect(await submit(m.b.id,m.event,m.phone)).toBe('unavailable');expect(await result('SELECT count(*)::int r FROM public.genuine_reports WHERE business_id=$1',[m.b.id])).toBe(0);
  });
  it('creates a not-found report from the exact event, canonical phone, optional pin and correct local-day counter',async()=>{
    const m=await miss(); expect(await status(m.b.id,m.event,m.phone)).toBe('eligible'); expect(await submit(m.b.id,m.event,m.phone,' Market ',6.5,3.3)).toBe('created');
    const row=(await db.query('SELECT check_event_id,phone_key,submitted_code_hash,shop_text,reporter_phone,reporter_name,location_lat::float,location_lng::float FROM public.genuine_reports WHERE business_id=$1',[m.b.id])).rows[0];expect(row).toMatchObject({check_event_id:m.event,phone_key:m.phone,submitted_code_hash:m.code,shop_text:'Market',reporter_phone:'+15550000001',reporter_name:null,location_lat:6.5,location_lng:3.3});
    expect(await result("SELECT sum(not_found_reports)::int r FROM public.genuine_business_daily_counts WHERE business_id=$1 AND day=(now() AT TIME ZONE 'Africa/Lagos')::date",[m.b.id])).toBe(1);
    expect(await result('SELECT sum(billable_checks)::int r FROM public.genuine_business_daily_counts WHERE business_id=$1',[m.b.id])).toBe(1);
  });
  it('deduplicates repeats across another reportable event for the same phone and submitted code',async()=>{
    const m=await miss();expect(await submit(m.b.id,m.event,m.phone)).toBe('created');const second=await check(m.b.id,m.code,m.phone);expect(second.result).toBe('not_found');expect(await status(m.b.id,second.check_event_id,m.phone)).toBe('already');expect(await submit(m.b.id,second.check_event_id,m.phone,'Different')).toBe('already');expect(await result('SELECT sum(not_found_reports)::int r FROM public.genuine_business_daily_counts WHERE business_id=$1',[m.b.id])).toBe(1);
  });
  it('never matches another business or phone, and does not expose an event existence oracle',async()=>{
    const m=await miss(),other=await brand();for(const [b,e,p] of [[other.id,m.event,m.phone],[m.b.id,m.event,hex()],[m.b.id,randomUUID(),m.phone]]){expect(await status(b,e,p)).toBe('unavailable');expect(await submit(b,e,p)).toBe('unavailable');}
  });
  it('refuses nonreportable genuine results and allows the warning event',async()=>{
    const w=await warning();expect(await status(w.b.id,w.firstEvent,w.firstPhone)).toBe('unavailable');expect(await submit(w.b.id,w.firstEvent,w.firstPhone)).toBe('unavailable');expect(await status(w.b.id,w.event,w.phone)).toBe('eligible');
  });
  it('increments the exact item product-line report counter and leaves other counters unchanged',async()=>{
    const w=await warning();expect(await submit(w.b.id,w.event,w.phone)).toBe('created');expect(await result('SELECT sum(reports)::int r FROM public.genuine_line_daily_counts WHERE product_line_id=$1',[w.line])).toBe(1);expect(await result('SELECT sum(checks)::int r FROM public.genuine_line_daily_counts WHERE product_line_id=$1',[w.line])).toBe(2);expect(await result('SELECT sum(billable_checks)::int r FROM public.genuine_business_daily_counts WHERE business_id=$1',[w.b.id])).toBe(2);
    const event2=await check(w.b.id,w.code,w.phone);expect(await submit(w.b.id,event2.check_event_id,w.phone)).toBe('already');
  });
  it('concurrent distinct events for one report identity have exactly one winner and one count',async()=>{
    const m=await miss(),second=await check(m.b.id,m.code,m.phone),other=new Client({connectionString:url});await other.connect();try{const outcomes=await Promise.all([submit(m.b.id,m.event,m.phone,'A'),submit(m.b.id,second.check_event_id,m.phone,'B',null,null,'+15550000001',other)]);expect(outcomes.sort()).toEqual(['already','created']);expect(await result('SELECT count(*)::int r FROM public.genuine_reports WHERE business_id=$1',[m.b.id])).toBe(1);expect(await result('SELECT sum(not_found_reports)::int r FROM public.genuine_business_daily_counts WHERE business_id=$1',[m.b.id])).toBe(1);}finally{await other.end();}
  });
  it('rejects malformed place, contact and incomplete or out-of-range coordinates',async()=>{
    const m=await miss();for(const [p,lat,lng,raw] of [['',null,null,'+15550000001'],['a'.repeat(201),null,null,'+15550000001'],['Shop',91,0,'+15550000001'],['Shop',null,0,'+15550000001'],['Shop',null,null,'invalid']] as const){expect(await submit(m.b.id,m.event,m.phone,p,lat,lng,raw)).toBe('unavailable');}expect(await status(m.b.id,m.event,m.phone)).toBe('eligible');
  });
  it('refuses revoked merchant authority while preserving a committed report',async()=>{
    const m=await miss();expect(await submit(m.b.id,m.event,m.phone)).toBe('created');expect(await result("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'fixture revoke') r",[m.b.id,m.b.owner])).toMatchObject({success:true});expect(await status(m.b.id,m.event,m.phone)).toBe('unavailable');expect(await submit(m.b.id,m.event,m.phone)).toBe('unavailable');expect(await result('SELECT count(*)::int r FROM public.genuine_reports WHERE business_id=$1',[m.b.id])).toBe(1);
  });
  it('refuses rollback while on or after report history exists',async()=>{
    const m=await miss();await expect(sqlScript(rollback)).rejects.toThrow('requires disabled');expect(await submit(m.b.id,m.event,m.phone)).toBe('created');await toggle(false);await expect(sqlScript(rollback)).rejects.toThrow('report history exists');
  });
  it('denies anonymous/authenticated RPCs and service direct table reads/writes',async()=>{
    const m=await miss();expect(await outcome(role('anon','SELECT public.svc_genuine_report_status_654($1,$2,$3) r',[m.b.id,m.event,m.phone]))).toBe('42501');expect(await outcome(role('authenticated','SELECT public.svc_genuine_report_status_654($1,$2,$3) r',[m.b.id,m.event,m.phone]))).toBe('42501');expect(await outcome(role('service_role','SELECT count(*) r FROM public.genuine_reports'))).toBe('42501');expect(await outcome(role('service_role','UPDATE public.genuine_reports SET shop_text=\'wrong\''))).toBe('42501');
  });
});
