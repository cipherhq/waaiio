/** M645 service facade against a dedicated full-replayed PostgreSQL 17 clone. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.GENUINE_SERVICE_645_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname)
  || new URL(url).pathname !== '/waaiio_genuine_service_645_test') throw new Error('Dedicated disposable PG17 required');
const migration = readFileSync('supabase/migrations/645_genuine_service_authority.sql','utf8');
const rollback = readFileSync('docs/ops/645-genuine-service-authority-rollback.sql','utf8');
let db: Client;
const businesses: string[] = [];
const hex = (size = 32) => randomBytes(size).toString('hex');
type Brand = { id: string; owner: string };
const rows = async (sql: string, args: unknown[] = []) => (await db.query(sql,args)).rows;
const value = async (sql: string, args: unknown[] = []) => (await rows(sql,args))[0].r;
async function serviceQuery(sql:string,args:unknown[]=[]) {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE service_role');
    const result = await value(sql,args);
    await db.query('COMMIT');
    return result;
  } catch(error) { await db.query('ROLLBACK'); throw error; }
}
const svc = (name:string,args:unknown[]=[]) => serviceQuery(`SELECT public.svc_genuine_${name}_645(${args.map((_,i)=>'$'+(i+1)).join(',')}) r`,args);
async function roleSql(role:string,sql:string) {
  await db.query('BEGIN');
  try { await db.query(`SET LOCAL ROLE ${role}`); await db.query(sql); await db.query('COMMIT'); return 'ok'; }
  catch(error) { await db.query('ROLLBACK'); return (error as {code?:string}).code; }
}
async function script(sql:string) {
  try { await db.query(sql); } catch(error) { await db.query('ROLLBACK'); throw error; }
}
async function brand(grant=true):Promise<Brand> {
  const id=randomUUID(), owner=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[owner,owner+'@m645.test']);
  await rows("INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,bot_code) VALUES($1,$2,'Verify M645',$1::uuid::text,'NG','Addr','City','15550000001','active',$3)",[id,owner,'V'+id.replace(/-/g,'').slice(0,18).toUpperCase()]);
  businesses.push(id);
  if(grant) expect(await value("SELECT public.admin_grant_capability($1,'genuine_check',$2,'fixture contract') r",[id,owner])).toMatchObject({success:true});
  return {id,owner};
}
async function member(b:Brand, role:string){
  const user=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[user,user+'@m645.test']);
  await rows("INSERT INTO business_members(business_id,user_id,email,role,status) VALUES($1,$2,$3,$4,'active')",[b.id,user,user+'@m645.test',role]);
  return user;
}
const revoke = (b:Brand)=>value("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'fixture revoke') r",[b.id,b.owner]);
const details = ['Sample product','Lot A',null,null,'2027-06-30','day',null,'hidden',null,false];
const line = (b:Brand, actor=b.owner)=>svc('create_line',[b.id,actor,...details]);
const admit = (b:Brand,l:string,source='generated',actor=b.owner,request=randomUUID(),count=1)=>
  svc('admit_batch',[b.id,l,actor,request,source,count]);
const code = (row=1)=>({row_number:row,item_hash:hex(),promo_hash:hex(),
  encrypted_code:hex(12)+':'+hex(16)+':'+hex(16),display_suffix:'N2WF'});
const claim = async (batch:string) => {
  const lease=await svc('worker_claim_batch');
  expect(lease.batch_id).toBe(batch);
  return lease.lease_token as string;
};
async function completed(b:Brand,l:string) {
  const batch=await admit(b,l);
  const token=await claim(batch.batch_id);
  const item=code();
  expect(await svc('worker_insert_chunk',[batch.batch_id,token,0,0,0,JSON.stringify([item])])).toBe(true);
  expect(await svc('worker_complete_batch',[batch.batch_id,token,null])).toBe(true);
  expect(await svc('worker_cleanup_batch',[batch.batch_id,token,false])).toMatchObject({done:false,removed_scratch:1});
  expect(await svc('worker_cleanup_batch',[batch.batch_id,token,false])).toEqual({done:true});
  return {id:batch.batch_id,item};
}
async function exportComplete(b:Brand,l:string,batch:string) {
  const e=await svc('request_export',[b.id,l,batch,b.owner,randomUUID()]);
  const job=await svc('worker_claim_export');
  expect(job.id).toBe(e.export_id);
  const page=await svc('worker_export_page',[job.id,job.lease_token,null]);
  expect(page.rows).toHaveLength(1);
  expect(await svc('worker_export_commit_part',[job.id,job.lease_token,null,page.rows[0].item_id,1,hex(),100])).toBe(true);
  expect(await svc('worker_export_parts',[job.id,job.lease_token,0,100])).toMatchObject([{part_number:1,row_count:1}]);
  expect(await svc('worker_export_complete',[job.id,job.lease_token,hex(),100])).toBe(true);
  return e.export_id as string;
}
describe('M645 Verify service facade (full replay PG17)',()=>{
  beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();expect(Number((await rows('SHOW server_version_num'))[0].server_version_num)).toBeGreaterThanOrEqual(170000);expect(Number((await rows('SHOW server_version_num'))[0].server_version_num)).toBeLessThan(180000);});
  afterEach(async()=>{if(businesses.length)await rows('DELETE FROM public.businesses WHERE id=ANY($1)',[businesses.splice(0)]);});
  afterAll(async()=>{await db?.end();});

  it('empty rollback replays identically and later facade structurally blocks M642 rollback',async()=>{
    const prior=await value("SELECT count(*)::int r FROM pg_proc WHERE proname LIKE '%_645'");
    expect(prior).toBe(69);
    await expect(script(readFileSync('docs/ops/642-genuine-check-v2-authority-rollback.sql','utf8'))).rejects.toThrow();
    expect(await value("SELECT to_regclass('private.genuine_v2_use_642') IS NOT NULL r")).toBe(true);
    await script(rollback);
    expect(await value("SELECT count(*)::int r FROM pg_proc WHERE proname LIKE '%_645'")).toBe(0);
    expect(await roleSql('service_role','SELECT * FROM public.genuine_item_codes')).toBe('ok');
    await script(migration);await script(migration);
    expect(await value("SELECT count(*)::int r FROM pg_proc WHERE proname LIKE '%_645'")).toBe(prior);
  });
  it('all 33 named pairs have exact service ACL and definer/invoker authority; old M641 grants remain denied',async()=>{
    const funcs=await rows(`SELECT n.nspname,p.proname,p.prosecdef,p.proconfig,pg_get_userbyid(p.proowner) owner,
      has_function_privilege('service_role',p.oid,'EXECUTE') svc,has_function_privilege('authenticated',p.oid,'EXECUTE') auth,
      has_function_privilege('anon',p.oid,'EXECUTE') anon FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE p.proname LIKE 'svc_genuine_%_645' OR p.proname LIKE 'genuine_service_%_645'`);
    expect(funcs).toHaveLength(66);
    for(const f of funcs)expect(f).toMatchObject({prosecdef:f.nspname==='private',proconfig:['search_path=""'],owner:'postgres',svc:true,auth:false,anon:false});
    expect(await value("SELECT count(*)::int r FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private' AND p.proname LIKE 'genuine_%_641' AND has_function_privilege('service_role',p.oid,'EXECUTE')")).toBe(0);
    expect(await roleSql('service_role','SELECT private.genuine_lease_nonce_645()')).toBe('42501');
    for(const role of ['service_role','authenticated','anon']) for(const table of ['genuine_batch_jobs','genuine_validation_rows','genuine_brand_capacity','genuine_void_jobs','genuine_export_jobs','genuine_export_parts','genuine_export_link_audit','genuine_product_lines','genuine_upload_batches','genuine_item_codes'])
      expect(await roleSql(role,`SELECT * FROM public.${table}`)).toBe('42501');
    for(const table of ['genuine_product_lines','genuine_upload_batches','genuine_item_codes']) {
      expect(await roleSql('service_role',`INSERT INTO public.${table} DEFAULT VALUES`)).toBe('42501');
      expect(await roleSql('service_role',`UPDATE public.${table} SET id=id WHERE false`)).toBe('42501');
      expect(await roleSql('service_role',`DELETE FROM public.${table} WHERE false`)).toBe('42501');
    }
    for(const role of ['authenticated','anon']) expect(await roleSql(role,'SELECT public.svc_genuine_worker_claim_batch_645()')).toBe('42501');
  });
  it('revoked activation durably refuses rollback even before inventory exists',async()=>{
    const b=await brand(false);
    expect(await value("SELECT public.admin_grant_capability($1,'promo_verification',$2,'ordinary promo fixture') r",[b.id,b.owner])).toMatchObject({success:true});
    expect(await value('SELECT EXISTS(SELECT 1 FROM private.genuine_service_activation_645) r')).toBe(false);
    expect(await value("SELECT public.admin_grant_capability($1,'genuine_check',$2,'fixture contract') r",[b.id,b.owner])).toMatchObject({success:true});
    await revoke(b);
    expect(await value('SELECT EXISTS(SELECT 1 FROM private.genuine_v2_use_642) r')).toBe(false);
    expect(await value('SELECT EXISTS(SELECT 1 FROM private.genuine_service_activation_645) r')).toBe(true);
    expect(await roleSql('service_role','SELECT * FROM private.genuine_service_activation_645')).toBe('42501');
    await expect(script(rollback)).rejects.toThrow(/durable use or activation/);
  });
  it('denies business and outsider access before a contract or historical inventory exists',async()=>{
    const b=await brand(false), foreign=await brand();
    expect(await svc('access',[b.id,b.owner])).toBeNull();
    expect(await svc('list_lines',[b.id,b.owner,null,20])).toBeNull();
    expect(await svc('access',[foreign.id,b.owner])).toBeNull();
    expect(await line(b)).toBeNull();
  });
  it('active owner/admin/manager projection and staff/nonmember deny',async()=>{
    const b=await brand(), admin=await member(b,'admin'),manager=await member(b,'manager'),staff=await member(b,'staff');
    expect(await svc('access',[b.id,b.owner])).toMatchObject({owner:true,active_contract:true,can_create_line:true,can_generate:true});
    expect(await svc('access',[b.id,admin])).toMatchObject({owner:false,can_generate:true});
    expect(await svc('access',[b.id,manager])).toMatchObject({owner:false,can_create_line:true,can_generate:false});
    expect(await svc('access',[b.id,staff])).toBeNull();
    expect(await svc('access',[b.id,randomUUID()])).toBeNull();
  });
  it('creates and edits manager line with persisted threshold, precise date and explicit age; foreign denied',async()=>{
    const b=await brand(),foreign=await brand(),manager=await member(b,'manager');
    const l=await line(b,manager);
    expect(typeof l).toBe('string');
    expect(await svc('edit_line',[foreign.id,l,foreign.owner,...details])).toBe(false);
    const edited=[...details];edited[7]='visible';edited[9]=true;
    expect(await svc('edit_line',[b.id,l,manager,...edited])).toBe(true);
    expect(await svc('list_lines',[b.id,manager,null,20])).toMatchObject([{id:l,flag_threshold:2,code_placement:'visible',age_check:true,best_before_precision:'day'}]);
  });
  it('bounds keyset list pages and never lists another tenant',async()=>{
    const b=await brand(),foreign=await brand();
    await line(b);await line(b);await line(foreign);
    const first=await svc('list_lines',[b.id,b.owner,null,1]);
    expect(first).toHaveLength(1);
    expect(await svc('list_lines',[b.id,b.owner,first[0].id,1])).toHaveLength(1);
    expect(await svc('list_lines',[b.id,b.owner,null,101])).toBeNull();
    expect(await svc('list_lines',[b.id,foreign.owner,null,20])).toBeNull();
  });
  it('allows owner/admin batch admission, denies manager and foreign resource; replay is bound',async()=>{
    const b=await brand(), foreign=await brand(), admin=await member(b,'admin'), manager=await member(b,'manager'), l=await line(b), req=randomUUID();
    expect(await admit(b,l,'generated',manager)).toMatchObject({error:'not_authorized'});
    expect(await admit(foreign,l)).toMatchObject({error:'line_unavailable'});
    const a=await admit(b,l,'generated',admin,req);
    expect(await admit(b,l,'generated',admin,req)).toMatchObject({batch_id:a.batch_id,replay:true});
    expect(await admit(b,l,'generated',b.owner,req)).toMatchObject({error:'request_conflict'});
  });
  it('uploaded path, grant, finalized identity and repeat are exactly scoped',async()=>{
    const b=await brand(), f=await brand(), l=await line(b), a=await admit(b,l,'uploaded');
    expect(await svc('upload_grant',[f.id,l,a.batch_id,f.owner])).toBeNull();
    expect(await svc('finalize_upload',[b.id,l,a.batch_id,b.owner,100,hex(),'immutable-v1'])).toBe(false);
    const envelope=await svc('upload_grant',[b.id,l,a.batch_id,b.owner]);
    expect(envelope.object_path).toBe(`${b.id}/${a.batch_id}/source.csv`);
    const digest=hex();
    expect(await svc('finalize_upload',[b.id,l,a.batch_id,b.owner,100,digest,'immutable-v1'])).toBe(true);
    expect(await svc('finalize_upload',[b.id,l,a.batch_id,b.owner,100,digest,'immutable-v1'])).toBe(true);
    expect(await svc('finalize_upload',[b.id,l,a.batch_id,b.owner,100,digest,'different-version'])).toBe(false);
    expect(await svc('upload_grant',[b.id,l,a.batch_id,b.owner])).toBeNull();
    const token=await claim(a.batch_id);
    expect(await svc('worker_batch_context',[a.batch_id,token])).toMatchObject({object_digest:digest,object_version:'immutable-v1',source:'uploaded',publishable:true});
  });
  it('does not issue an upload grant near the admission deadline or after revocation',async()=>{
    const b=await brand(),l=await line(b),a=await admit(b,l,'uploaded');
    await rows("UPDATE genuine_batch_jobs SET deadline=clock_timestamp()+interval '1 hour' WHERE batch_id=$1",[a.batch_id]);
    expect(await svc('upload_grant',[b.id,l,a.batch_id,b.owner])).toBeNull();
    await rows("UPDATE genuine_batch_jobs SET deadline=clock_timestamp()+interval '1 day' WHERE batch_id=$1",[a.batch_id]);
    await revoke(b);
    expect(await svc('upload_grant',[b.id,l,a.batch_id,b.owner])).toBeNull();
  });
  it('worker rejects wrong or expired lease and plaintext payload',async()=>{
    const b=await brand(),l=await line(b),a=await admit(b,l),token=await claim(a.batch_id),item=code();
    expect(await svc('worker_batch_context',[a.batch_id,randomUUID()])).toBeNull();
    expect(await svc('worker_insert_chunk',[a.batch_id,token,0,0,0,JSON.stringify([{...item,encrypted_code:'RAW123456789'}])])).toBe(false);
    expect(await svc('worker_insert_chunk',[a.batch_id,token,0,0,0,JSON.stringify([item])])).toBe(true);
    expect(await svc('worker_insert_chunk',[a.batch_id,token,0,0,0,JSON.stringify([item])])).toBe(false);
    await rows("UPDATE genuine_batch_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[a.batch_id]);
    const fresh=await claim(a.batch_id);expect(fresh).not.toBe(token);
    expect(await svc('worker_complete_batch',[a.batch_id,token,null])).toBe(false);
    expect(await svc('worker_complete_batch',[a.batch_id,fresh,null])).toBe(true);
  });
  it('keeps unfinished codes hidden, masks completed codes and logically voids prior generation immediately',async()=>{
    const b=await brand(), l=await line(b), a=await admit(b,l),token=await claim(a.batch_id),item=code();
    expect(await svc('worker_insert_chunk',[a.batch_id,token,0,0,0,JSON.stringify([item])])).toBe(true);
    expect(await svc('list_items',[b.id,l,a.batch_id,b.owner,null,10])).toBeNull();
    expect(await svc('worker_complete_batch',[a.batch_id,token,null])).toBe(true);
    const phone=hex();
    expect(await serviceQuery('SELECT public.svc_genuine_check_v2($1,$2,NULL,$3,NULL,$4,\'explicit\',NULL) r',[b.id,item.item_hash,phone,'wamid.'+randomUUID()])).toMatchObject({result:'first',replay:false});
    expect(await serviceQuery('SELECT public.svc_genuine_claim_notice($1,\'busy\') r',[phone])).toBe(true);
    expect(await serviceQuery('SELECT public.svc_genuine_set_not_found_ceiling($1,$2,1500) r',[b.id,b.owner])).toMatchObject({new_per_hour:1500});
    const page=await svc('list_items',[b.id,l,a.batch_id,b.owner,null,10]);
    expect(page).toMatchObject([{display_suffix:'N2WF',status:'active'}]);
    expect(JSON.stringify(page)).not.toContain(item.encrypted_code);expect(JSON.stringify(page)).not.toContain(item.item_hash);
    expect(await svc('void_line',[b.id,l,b.owner,0,false])).toEqual(expect.any(String));
    expect(await svc('list_items',[b.id,l,a.batch_id,b.owner,null,10])).toMatchObject([{status:'void'}]);
    expect(await svc('list_batches',[b.id,l,b.owner,null,10])).toMatchObject([{logical_void:true}]);
  });
  it('validates uploaded chunks across two phases and blocks storage deletion before envelope expiry',async()=>{
    const b=await brand(),l=await line(b),a=await admit(b,l,'uploaded'),digest=hex(),item=code();
    await svc('upload_grant',[b.id,l,a.batch_id,b.owner]);
    expect(await svc('finalize_upload',[b.id,l,a.batch_id,b.owner,100,digest,'immutable-v1'])).toBe(true);
    const t=await claim(a.batch_id);
    const {row_number,item_hash,promo_hash}=item;
    expect(await svc('worker_validate_chunk',[a.batch_id,t,0,0,100,JSON.stringify([{row_number,item_hash,promo_hash}])])).toBe(true);
    expect(await svc('worker_finish_validation',[a.batch_id,t,digest])).toBe(true);
    expect(await svc('worker_insert_chunk',[a.batch_id,t,0,0,100,JSON.stringify([item])])).toBe(true);
    expect(await svc('worker_complete_batch',[a.batch_id,t,digest])).toBe(true);
    expect(await svc('worker_cleanup_batch',[a.batch_id,t,false])).toMatchObject({removed_scratch:1});
    expect(await svc('worker_cleanup_batch',[a.batch_id,t,true])).toMatchObject({error:'upload_token_live'});
    expect(await svc('worker_cleanup_batch',[a.batch_id,t,false])).toMatchObject({storage_cleanup_pending:true,deferred_until:expect.any(String)});
    expect(await svc('worker_claim_batch')).toBeNull();
    const second=await admit(b,l);
    const secondToken=await claim(second.batch_id);
    expect(await svc('worker_fail_batch',[second.batch_id,secondToken,'fixture_failure',0,null])).toBe(true);
    expect(await svc('worker_cleanup_batch',[second.batch_id,secondToken,false])).toEqual({done:true});
    // Advance the dedicated fixture's recorded envelope, then reclaim after expiry.
    await rows("UPDATE genuine_batch_jobs SET upload_token_valid_until=now()-interval '1 second',cleanup_deferred_until=now()-interval '1 second' WHERE batch_id=$1",[a.batch_id]);
    const reclaimed=await claim(a.batch_id);
    expect(reclaimed).not.toBe(t);
    expect(await svc('worker_batch_context',[a.batch_id,reclaimed])).toMatchObject({may_delete_upload:true});
    expect(await svc('worker_cleanup_batch',[a.batch_id,reclaimed,true])).toEqual({done:true});
  });
  it('failures expose bounded reasons but never paths, version or lease tokens',async()=>{
    const b=await brand(),l=await line(b),a=await admit(b,l),t=await claim(a.batch_id);
    expect(await svc('worker_fail_batch',[a.batch_id,t,'invalid_rows',1,JSON.stringify([{row:1,reason:'invalid_code'}])])).toBe(true);
    const list=await svc('list_batches',[b.id,l,b.owner,null,10]);
    expect(list).toMatchObject([{status:'failed',failure_reason:'invalid_rows',error_count:1,error_rows:[{row:1,reason:'invalid_code'}]}]);
    expect(JSON.stringify(list)).not.toContain(t);
    expect(list[0]).not.toHaveProperty('file_path');expect(list[0]).not.toHaveProperty('object_version');
  });
  it('revocation denies new inventory but preserves managed history, safe void and owner historical export',async()=>{
    const b=await brand(),l=await line(b),batch=await completed(b,l),manager=await member(b,'manager');
    await revoke(b);
    expect(await svc('access',[b.id,b.owner])).toMatchObject({active_contract:false,has_history:true,can_create_line:false,can_generate:false,can_export:true});
    expect(await line(b)).toBeNull();
    expect(await svc('void_batch',[b.id,l,batch.id,manager])).toEqual(expect.any(String));
    expect(await svc('request_export',[b.id,l,batch.id,manager,randomUUID()])).toMatchObject({error:'not_authorized'});
    expect(await svc('request_export',[b.id,l,batch.id,b.owner,randomUUID()])).toMatchObject({expected_rows:1});
  });
  it('void worker is fenced and no other merchant can read or void the item',async()=>{
    const b=await brand(),f=await brand(),l=await line(b),batch=await completed(b,l);
    const item=(await svc('list_items',[b.id,l,batch.id,b.owner,null,10]))[0];
    expect(await svc('void_item',[f.id,l,batch.id,item.id,f.owner])).toBe(false);
    expect(await svc('list_items',[f.id,l,batch.id,f.owner,null,10])).toBeNull();
    const id=await svc('void_batch',[b.id,l,batch.id,b.owner]);
    const j=await svc('worker_claim_void');expect(j.id).toBe(id);
    expect(await svc('worker_void_chunk',[id,randomUUID(),null])).toMatchObject({error:'stale_worker'});
    expect(await svc('worker_void_chunk',[id,j.lease_token,null])).toMatchObject({changed:1});
  });
  it('export status and parts are restricted, and audit receipt precedes link confirmation',async()=>{
    const b=await brand(),f=await brand(),l=await line(b),batch=await completed(b,l),e=await exportComplete(b,l,batch.id);
    const status=await svc('export_status',[b.id,l,e,b.owner]);
    expect(status).toMatchObject({state:'complete',link_available:true,expected_rows:1});
    expect(status).not.toHaveProperty('artifact_digest');
    expect(await svc('export_status',[f.id,l,e,f.owner])).toBeNull();
    expect(await svc('worker_export_parts',[e,randomUUID(),0,100])).toBeNull();
    expect(await svc('export_confirm_link',[b.id,e,b.owner,randomUUID()])).toBe(false);
    const a=await svc('export_audit_link',[b.id,e,b.owner,new Date(Date.now()+10*60000)]);
    expect(a.audit_id).toEqual(expect.any(String));
    expect(await svc('export_confirm_link',[b.id,e,b.owner,a.audit_id])).toBe(true);
    expect(await svc('export_confirm_link',[f.id,e,f.owner,a.audit_id])).toBe(false);
  });
  it('post-sign confirmation and historical owner access fail after ownership transfer',async()=>{
    const b=await brand(),f=await brand(),l=await line(b),batch=await completed(b,l),e=await exportComplete(b,l,batch.id);
    const a=await svc('export_audit_link',[b.id,e,b.owner,new Date(Date.now()+10*60000)]);
    await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,f.owner]);
    expect(await svc('export_confirm_link',[b.id,e,b.owner,a.audit_id])).toBe(false);
    expect(await svc('export_status',[b.id,l,e,f.owner])).toBeNull();
    expect(await svc('request_export',[b.id,l,batch.id,f.owner,randomUUID()])).toMatchObject({expected_rows:1});
    await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,b.owner]);
    expect(await svc('export_confirm_link',[b.id,e,b.owner,a.audit_id])).toBe(false);
  });
  it('rollback refuses durable use after managed inventory deletion; previous service authority remains intact',async()=>{
    expect(await value('SELECT EXISTS(SELECT 1 FROM private.genuine_v2_use_642) r')).toBe(true);
    await expect(script(rollback)).rejects.toThrow(/durable use or activation/);
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_worker_claim_batch_645()','EXECUTE') r")).toBe(true);
  });
});
