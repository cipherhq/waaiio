/** M649 rollout fence, maintenance selectors and lock ordering on full-replay local PG17. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url=process.env.GENUINE_ROLLOUT_649_TEST_DATABASE_URL;
if(!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname!=='/waaiio_genuine_rollout_649_test') throw new Error('Dedicated disposable PG17 required');
const migration=readFileSync('supabase/migrations/649_genuine_rollout_maintenance.sql','utf8');
const rollback=readFileSync('docs/ops/649-genuine-rollout-maintenance-rollback.sql','utf8');
let db:Client;
let admin:string;
const businesses:string[]=[];
type Brand={id:string;owner:string};
const hex=(n=32)=>randomBytes(n).toString('hex');
const code=(i=1)=>({row_number:i,item_hash:hex(),promo_hash:hex(),encrypted_code:hex(12)+':'+hex(16)+':'+hex(16),display_suffix:'N2WF'});
const rows=async(sql:string,args:unknown[]=[]) => (await db.query(sql,args)).rows;
const value=async(sql:string,args:unknown[]=[]) => (await rows(sql,args))[0].r;
async function asRole(role:string,sql:string,args:unknown[]=[]){
  await db.query('BEGIN');
  try {await db.query(`SET LOCAL ROLE ${role}`);const result=await value(sql,args);await db.query('COMMIT');return result;}
  catch(error){await db.query('ROLLBACK');throw error;}
}
const svc=(version:number,name:string,args:unknown[]=[])=>asRole('service_role',`SELECT public.svc_genuine_${name}_${version}(${args.map((_,i)=>'$'+(i+1)).join(',')}) r`,args);
const v645=(name:string,args:unknown[]=[])=>svc(645,name,args);
const v646=(name:string,args:unknown[]=[])=>svc(646,name,args);
const v649=(name:string,args:unknown[]=[])=>svc(649,name,args);
const outcome=async(p:Promise<unknown>)=>{try{await p;return 'ok';}catch(e){return (e as {code?:string}).code;}};
async function script(sql:string){try{await db.query(sql);}catch(error){await db.query('ROLLBACK');throw error;}}
const toggle=(enabled:boolean,actor=admin,reason='disposable rollout fixture')=>value('SELECT private.genuine_set_rollout_649($1,$2,$3) r',[enabled,actor,reason]);
async function brand(grant=true):Promise<Brand>{
  const id=randomUUID(),owner=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[owner,owner+'@m649.test']);
  await rows("INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,bot_code) VALUES($1,$2,'Verify M649',$1::uuid::text,'NG','Addr','City','15550000001','active',$3)",[id,owner,'V'+id.replace(/-/g,'').slice(0,18).toUpperCase()]);
  businesses.push(id);
  if(grant) expect(await value("SELECT public.admin_grant_capability($1,'genuine_check',$2,'fixture contract') r",[id,owner])).toMatchObject({success:true});
  return {id,owner};
}
const details=['Sample product','Lot A',null,null,'2027-06-30','day',null,'hidden',null,false];
const line=(b:Brand)=>v649('create_line',[b.id,b.owner,...details]);
const admit=(b:Brand,l:string,n=1,source='generated',request=randomUUID())=>v649('admit_batch',[b.id,l,b.owner,request,source,n]);
const revoke=(b:Brand)=>value("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'fixture revoke') r",[b.id,b.owner]);
async function claimBatch(id:string,maintenance=false){
  const j=await v649('worker_claim_batch',[maintenance]);expect(j.batch_id).toBe(id);return j;
}
const batchContext=(id:string,t:string,maintenance=false)=>v649('worker_batch_context',[id,t,maintenance]);
const failBatch=(id:string,t:string,maintenance=false,reason='authority_or_deadline')=>v649('worker_fail_batch',[id,t,reason,0,null,maintenance]);
const expireBatchLease=(id:string)=>rows("UPDATE genuine_batch_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[id]);
async function generated(b:Brand,l:string,cleanup=true){
  const a=await admit(b,l),j=await claimBatch(a.batch_id),c=code();
  expect(await v649('worker_insert_chunk',[a.batch_id,j.lease_token,0,0,0,JSON.stringify([c])])).toBe(true);
  expect(await v649('worker_complete_batch',[a.batch_id,j.lease_token,null])).toEqual({state:'completed'});
  if(cleanup){
    expect(await v646('worker_cleanup_batch',[a.batch_id,j.lease_token,false])).toMatchObject({done:false,removed_scratch:1});
    expect(await v646('worker_cleanup_batch',[a.batch_id,j.lease_token,false])).toEqual({done:true});
  }
  return {id:a.batch_id as string,t:j.lease_token as string,c};
}
async function uploaded(b:Brand,l:string){
  const a=await admit(b,l,2,'uploaded'),grant=await v649('upload_grant',[b.id,l,a.batch_id,b.owner]),digest=hex(),version='immutable-source-v1';
  expect(await v649('confirm_upload_grant',[b.id,l,a.batch_id,b.owner,grant.token_valid_until])).toBe(true);
  expect(await v649('finalize_upload',[b.id,l,a.batch_id,b.owner,128,digest,version])).toBe(true);
  const j=await claimBatch(a.batch_id);
  return {id:a.batch_id as string,t:j.lease_token as string,digest,version};
}
type ExportJob={id:string;t:string;batch:string;business_id:string};
type Intent={provider_attempt_started_at:string};
type Dispatch={provider_dispatched_at:string;dispatch_rollout_revision:string};
const pathFor=(e:ExportJob)=>`${e.business_id}/${e.id}/codes.csv`;
async function prepareIntent(e:ExportJob){
  const page=await v649('worker_export_page',[e.id,e.t,null]);
  expect(await v649('worker_export_commit_part',[e.id,e.t,null,page.rows[0].item_id,1,hex(),100])).toBe(true);
  const intent=await v649('worker_prepare_assembly',[e.id,e.t]);
  expect(intent).toMatchObject({prepared:true,provider_attempt_started_at:expect.any(String)});
  return intent as Intent;
}
const dispatch=(e:ExportJob,intent:Intent,path=pathFor(e),bytes=100)=>
  v649('worker_dispatch_assembly',[e.id,e.t,intent.provider_attempt_started_at,path,bytes]);
const receiptArgs=(e:ExportJob,intent:Intent,d:Dispatch,locator='/storage/v1/upload/resumable/fixture',path=pathFor(e),bytes=100)=>
  [e.id,e.t,intent.provider_attempt_started_at,d.provider_dispatched_at,d.dispatch_rollout_revision,path,bytes,locator];
const receipt=(e:ExportJob,intent:Intent,d:Dispatch,locator='/storage/v1/upload/resumable/fixture',path=pathFor(e),bytes=100)=>
  v649('worker_record_assembly_receipt',receiptArgs(e,intent,d,locator,path,bytes));
async function exported(b:Brand,l:string,prepare=false){
  const batch=await generated(b,l);
  const req=await v649('request_export',[b.id,l,batch.id,b.owner,randomUUID()]);
  const j=await v649('worker_claim_export',[false]);expect(j.id).toBe(req.export_id);
  const e:ExportJob={id:j.id,t:j.lease_token,batch:batch.id,business_id:b.id};
  if(prepare){
    const intent=await prepareIntent(e);
    const d=await dispatch(e,intent);expect(d).toMatchObject({dispatched:true,provider_dispatched_at:expect.any(String),dispatch_rollout_revision:expect.any(String)});
    expect(await receipt(e,intent,d)).toBe(true);
  }
  return e;
}
const exportContext=(id:string,t:string,maintenance=false)=>v649('worker_export_assembly_context',[id,t,maintenance]);
async function completeExport(e:Awaited<ReturnType<typeof exported>>){
  expect(await v649('worker_advance_assembly',[e.id,e.t,0,100,1,0,2,0])).toBe(true);
  const digest=hex();expect(await v649('worker_verify_assembly',[e.id,e.t,'artifact-v1',0,100,1,0,2,0,null,digest])).toBe(true);
  expect(await v649('worker_export_finish',[e.id,e.t,digest,100])).toBe(true);return digest;
}
const check=(b:Brand,h:string)=>v649('check_v2',[b.id,h,null,hex(),null,'wamid.'+randomUUID(),'explicit',null]);
const waitBlocked=async(c:Client,waiting:number,blocker:number)=>{
  for(let i=0;i<200;i++){
    if((await c.query('SELECT $2::integer=ANY(pg_blocking_pids($1)) waiting',[waiting,blocker])).rows[0].waiting)return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw new Error('Expected actual rollout lock wait');
};

describe('M649 atomic rollout and maintenance authority (real PG17)',()=>{
  beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();const v=Number((await rows('SHOW server_version_num'))[0].server_version_num);expect(v).toBeGreaterThanOrEqual(170000);expect(v).toBeLessThan(180000);
    admin=randomUUID();await rows("INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES($1,$2,'{\"role\":\"admin\"}'::jsonb)",[admin,admin+'@m649.test']);
  });
  afterEach(async()=>{
    await toggle(false);
    if(businesses.length){
      const ids=businesses.splice(0);
      await rows('DELETE FROM public.businesses WHERE id=ANY($1)',[ids]);
      await rows('DELETE FROM private.genuine_import_cleanup_646 WHERE business_id=ANY($1)',[ids]);
      await rows('DELETE FROM private.genuine_export_assembly_646 WHERE business_id=ANY($1)',[ids]);
    }
  });
  afterAll(async()=>{await db?.end();});

  it('installs OFF, pristine rollback restores predecessor grants, refuses dependent M648 rollback and replays idempotently',async()=>{
    expect(await v649('rollout')).toBe(false);
    expect(await toggle(false)).toEqual({enabled:false,revision:0,changed:false});
    expect(await value('SELECT count(*)::integer r FROM private.genuine_rollout_audit_649')).toBe(0);
    await expect(script(readFileSync('docs/ops/648-genuine-invalid-record-checkpoint-rollback.sql','utf8'))).rejects.toThrow();
    await script(rollback);
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_worker_discard_progress_648(uuid,uuid,text,bigint,bigint,bigint,text,text,text,boolean,boolean)','EXECUTE') r")).toBe(true);
    expect(await value("SELECT has_function_privilege('service_role','private.genuine_check_v2(uuid,text,text,text,text,text,text,text)','EXECUTE') r")).toBe(true);
    await script(migration);await script(migration);
    expect(await v649('rollout')).toBe(false);
  });
  it('exposes exactly 37 service pairs, denies direct singleton/audit and owner setter, and revokes all 34 superseded pairs',async()=>{
    const fs=await rows("SELECT n.nspname,p.oid::regprocedure::text signature,p.prosecdef,p.proconfig,pg_get_userbyid(p.proowner) owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.proname LIKE 'svc_genuine_%_649' OR p.proname LIKE 'genuine_service_%_649'");
    expect(fs).toHaveLength(74);
    for(const f of fs){
      expect(f).toMatchObject({owner:'postgres',prosecdef:f.nspname==='private',proconfig:['search_path=""']});
      expect(await value("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[f.signature])).toBe(true);
      for(const r of ['anon','authenticated'])expect(await value("SELECT has_function_privilege($1,$2,'EXECUTE') r",[r,f.signature])).toBe(false);
    }
    const old=Array.from(migration.matchAll(/^REVOKE ALL ON FUNCTION (private\.genuine_service_[^\n]+?),public\.svc_genuine_[^\n]+ FROM PUBLIC,anon,authenticated,service_role;$/gm));
    expect(old).toHaveLength(33);
    const revoked=Array.from(migration.matchAll(/^REVOKE ALL ON FUNCTION (private\.genuine_service_[^\n]+?),public\.(svc_genuine_[^\n]+?) FROM PUBLIC,anon,authenticated,service_role;$/gm));
    for(const m of revoked)for(const sig of [m[1],'public.'+m[2]])expect(await value("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[sig])).toBe(false);
    expect(await outcome(v646('worker_claim_orphan_assembly'))).toBe('42501');
    expect(await value("SELECT to_regprocedure('public.svc_genuine_worker_begin_assembly_649(uuid,uuid,text,bigint)') IS NULL r")).toBe(true);
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text)','EXECUTE') r")).toBe(false);
    expect(await value("SELECT has_function_privilege('service_role','private.genuine_check_v2(uuid,text,text,text,text,text,text,text)','EXECUTE') r")).toBe(false);
    for(const role of ['service_role','authenticated','anon']){
      expect(await outcome(asRole(role,'SELECT private.genuine_set_rollout_649(true,$1,$2) r',[admin,'fixture']))).toBe('42501');
      expect(await outcome(asRole(role,'SELECT count(*) r FROM private.genuine_rollout_state_649'))).toBe('42501');
      expect(await outcome(asRole(role,'SELECT count(*) r FROM private.genuine_rollout_audit_649'))).toBe('42501');
    }
    expect(await outcome(v648Unauthorized())).toBe('42501');
    expect(await outcome(asRole('service_role','SELECT public.svc_genuine_check_v2($1,$2,NULL,$3,NULL,$4,\'explicit\',NULL) r',[randomUUID(),hex(),hex(),'wamid.fixture']))).toBe('42501');
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_worker_claim_void_645()','EXECUTE') r")).toBe(true);
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_set_not_found_ceiling(uuid,uuid,integer)','EXECUTE') r")).toBe(true);
  });
  it('only current canonical admin actor and explicit reason may set rollout; actual transitions audit, no-op does not',async()=>{
    const ordinary=randomUUID();await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[ordinary,ordinary+'@m649.test']);
    expect(await outcome(toggle(true,ordinary))).toBe('42501');
    expect(await outcome(toggle(true,randomUUID()))).toBe('42501');
    expect(await outcome(toggle(true,admin,'   '))).toBe('22023');
    expect(await toggle(true,admin,' fixture enable ')).toEqual({enabled:true,revision:1,changed:true});
    expect(await toggle(true)).toEqual({enabled:true,revision:1,changed:false});
    expect(await toggle(false,admin,'fixture pause')).toEqual({enabled:false,revision:2,changed:true});
    expect(await rows('SELECT revision::int,old_enabled,new_enabled,actor_id,reason FROM private.genuine_rollout_audit_649 ORDER BY revision')).toEqual([
      {revision:1,old_enabled:false,new_enabled:true,actor_id:admin,reason:'fixture enable'},
      {revision:2,old_enabled:true,new_enabled:false,actor_id:admin,reason:'fixture pause'},
    ]);
    await expect(script(rollback)).rejects.toThrow(/durable use or rollout transition/);
  });
  it('OFF denies admission and check even when tenant has a grant; read-only authority stays available',async()=>{
    const b=await brand();
    expect(await v649('rollout')).toBe(false);
    expect(await line(b)).toBeNull();
    expect(await admit(b,randomUUID())).toEqual({error:'rollout_off'});
    expect(await check(b,hex())).toEqual({result:'rollout_off',replay:false});
    expect(await v645('access',[b.id,b.owner])).toMatchObject({active_contract:true});
    expect(await v645('list_lines',[b.id,b.owner,null,10])).toEqual([]);
    expect(await value('SELECT count(*)::integer r FROM genuine_product_lines WHERE business_id=$1',[b.id])).toBe(0);
    expect(await value('SELECT count(*)::integer r FROM genuine_check_events WHERE business_id=$1',[b.id])).toBe(0);
  });
  it('ON permits ordinary generation and v2 check; OFF prevents any later check events',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),a=await generated(b,l);
    expect(await check(b,a.c.item_hash)).toMatchObject({result:'first',replay:false});
    const n=await value('SELECT count(*)::integer r FROM genuine_check_events WHERE business_id=$1',[b.id]);
    await toggle(false);
    expect(await check(b,a.c.item_hash)).toEqual({result:'rollout_off',replay:false});
    expect(await value('SELECT count(*)::integer r FROM genuine_check_events WHERE business_id=$1',[b.id])).toBe(n);
  });
  it('valid admitted generated work pauses, stale owner of active lease cannot insert/finish/fail, and original job resumes unchanged',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),a=await admit(b,l),j=await claimBatch(a.batch_id);
    const deadline=await value('SELECT deadline r FROM genuine_batch_jobs WHERE batch_id=$1',[a.batch_id]);
    await toggle(false);
    expect(await batchContext(a.batch_id,j.lease_token,false)).toBeNull();
    expect(await v649('worker_insert_chunk',[a.batch_id,j.lease_token,0,0,0,JSON.stringify([code()])])).toBe(false);
    expect(await v649('worker_complete_batch',[a.batch_id,j.lease_token,null])).toEqual({state:'paused'});
    expect(await failBatch(a.batch_id,j.lease_token,false,'fixture_failure')).toBe(false);
    expect(await failBatch(a.batch_id,j.lease_token,false)).toBe(false);
    expect(await v649('worker_claim_batch',[false])).toBeNull();
    await expireBatchLease(a.batch_id);expect(await v649('worker_claim_batch',[true])).toBeNull();
    await toggle(true);
    expect(await v649('worker_claim_batch',[true])).toBeNull();
    const resumed=await claimBatch(a.batch_id);expect(resumed.lease_token).not.toBe(j.lease_token);
    expect(await value('SELECT deadline r FROM genuine_batch_jobs WHERE batch_id=$1',[a.batch_id])).toEqual(deadline);
    expect(await v649('worker_insert_chunk',[a.batch_id,resumed.lease_token,0,0,0,JSON.stringify([code()])])).toBe(true);
    expect(await v649('worker_complete_batch',[a.batch_id,resumed.lease_token,null])).toEqual({state:'completed'});
  });
  it('upload mint confirmation and finalization cannot cross OFF boundary; current actor and exact envelope are still required ON',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),a=await admit(b,l,1,'uploaded');
    const grant=await v649('upload_grant',[b.id,l,a.batch_id,b.owner]);
    expect(await v649('confirm_upload_grant',[b.id,l,a.batch_id,b.owner,grant.token_valid_until])).toBe(true);
    expect(await v649('confirm_upload_grant',[b.id,l,a.batch_id,randomUUID(),grant.token_valid_until])).toBe(false);
    expect(await v649('confirm_upload_grant',[b.id,l,a.batch_id,b.owner,new Date(Date.parse(grant.token_valid_until)+60000)])).toBe(false);
    await toggle(false);
    expect(await v649('upload_grant',[b.id,l,a.batch_id,b.owner])).toBeNull();
    expect(await v649('upload_status',[b.id,l,a.batch_id,b.owner])).toBeNull();
    expect(await v649('confirm_upload_grant',[b.id,l,a.batch_id,b.owner,grant.token_valid_until])).toBe(false);
    expect(await v649('finalize_upload',[b.id,l,a.batch_id,b.owner,128,hex(),'immutable-v1'])).toBe(false);
    expect(await value('SELECT phase r FROM genuine_batch_jobs WHERE batch_id=$1',[a.batch_id])).toBe('awaiting_upload');
    await toggle(true);
    expect(await v649('confirm_upload_grant',[b.id,l,a.batch_id,b.owner,grant.token_valid_until])).toBe(true);
    expect(await v649('finalize_upload',[b.id,l,a.batch_id,b.owner,128,hex(),'immutable-v1'])).toBe(true);
  });
  it('off freezes existing M648 partial validation and source hash checkpoints until valid lease resumes',async()=>{
    await toggle(true);const b=await brand(),a=await uploaded(b,await line(b));
    expect(await v649('worker_validate_chunk',[a.id,a.t,0,0,6,'[]'])).toMatchObject({advanced:true});
    expect(await v649('worker_discard_progress',[a.id,a.t,a.version,6,6,64,null,'quoted','invalid_csv',false,false])).toMatchObject({advanced:true});
    await toggle(false);
    expect(await v649('worker_validate_chunk',[a.id,a.t,0,6,128,'[]'])).toEqual({advanced:false,error:'rollout_off'});
    expect(await v649('worker_discard_progress',[a.id,a.t,a.version,6,64,128,'quoted','after_quote','invalid_csv',true,false])).toEqual({advanced:false,error:'rollout_off'});
    expect(await v649('worker_source_hash_checkpoint',[a.id,a.t,'validating',a.version,0,64,hex(),null])).toEqual({advanced:false,error:'rollout_off'});
    expect(await v649('worker_finish_validation',[a.id,a.t,a.digest])).toEqual({state:'paused'});
    expect(await rows('SELECT scan_cursor,scan_byte::int,scan_error_count,discard_offset::int FROM genuine_batch_jobs WHERE batch_id=$1',[a.id])).toEqual([{scan_cursor:0,scan_byte:6,scan_error_count:0,discard_offset:64}]);
    await toggle(true);
    expect(await v649('worker_discard_progress',[a.id,a.t,a.version,6,64,128,'quoted','after_quote','invalid_csv',true,false])).toEqual({advanced:true,state:'record_committed'});
  });
  it('maintenance skips live same-brand lease, then clears only its expired paused lease and claims genuinely expired awaiting upload',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),first=await admit(b,l),j=await claimBatch(first.batch_id),expired=await admit(b,l,1,'uploaded');
    await rows("UPDATE genuine_batch_jobs SET deadline=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[expired.batch_id]);
    await toggle(false);
    expect(await v649('worker_claim_batch',[true])).toBeNull();
    expect(await value('SELECT lease_token r FROM genuine_batch_jobs WHERE batch_id=$1',[first.batch_id])).toBe(j.lease_token);
    await expireBatchLease(first.batch_id);
    const maintenance=await claimBatch(expired.batch_id,true);expect(maintenance.maintenance_only).toBe(true);
    expect(await value('SELECT lease_token r FROM genuine_batch_jobs WHERE batch_id=$1',[first.batch_id])).toBeNull();
    expect(await batchContext(expired.batch_id,maintenance.lease_token,true)).toMatchObject({maintenance_only:true,publishable:false});
    expect(await failBatch(expired.batch_id,maintenance.lease_token,true,'fixture_failure')).toBe(false);
    expect(await failBatch(expired.batch_id,maintenance.lease_token,true)).toBe(true);
    // Never-issued upload has no provider grant; actual deletion/absence ack is still required.
    expect(await v646('worker_cleanup_batch',[expired.batch_id,maintenance.lease_token,true])).toEqual({done:true});
    expect(await v649('worker_claim_batch',[true])).toBeNull();
    await toggle(true);expect((await claimBatch(first.batch_id)).maintenance_only).toBe(false);
  });
  it('off expiry and tenant revocation independently admit maintenance; safe failure and cleanup preserve scoped history',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),a=await admit(b,l,1,'uploaded');
    await revoke(b);await toggle(false);
    const j=await claimBatch(a.batch_id,false);expect(j.maintenance_only).toBe(true);
    expect(await batchContext(a.batch_id,j.lease_token,false)).toMatchObject({publishable:false,maintenance_only:true});
    expect(await failBatch(a.batch_id,j.lease_token,false)).toBe(true);
    expect(await v646('worker_cleanup_batch',[a.batch_id,j.lease_token,true])).toEqual({done:true});
    expect(await v646('list_batches',[b.id,l,b.owner,null,10])).toMatchObject([{id:a.batch_id,status:'failed',failure_reason:'authority_or_deadline'}]);
  });
  it('explicit maintenance mode while ON cannot expose or fail otherwise valid admitted work',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),a=await admit(b,l),j=await claimBatch(a.batch_id);
    expect(await batchContext(a.batch_id,j.lease_token,true)).toBeNull();
    expect(await failBatch(a.batch_id,j.lease_token,true)).toBe(false);
    expect(await failBatch(a.batch_id,j.lease_token,false)).toBe(false);
    expect(await batchContext(a.batch_id,j.lease_token,false)).toMatchObject({publishable:true,maintenance_only:false});
  });
  it('off pauses owner-valid historical export even after Verify contract revocation, while all stale production is denied',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),e=await exported(b,l,true);
    await revoke(b);await toggle(false);
    expect(await exportContext(e.id,e.t,false)).toBeNull();
    expect(await v649('worker_export_parts',[e.id,e.t,0,10,false])).toBeNull();
    expect(await v649('worker_export_page',[e.id,e.t,null])).toEqual({error:'rollout_off'});
    expect(await v649('worker_export_commit_part',[e.id,e.t,null,randomUUID(),1,hex(),100])).toBe(false);
    expect(await v649('worker_prepare_assembly',[e.id,e.t])).toMatchObject({prepared:false,error:'rollout_off'});
    expect(await dispatch(e,{provider_attempt_started_at:new Date().toISOString()})).toEqual({dispatched:false,error:'rollout_off'});
    expect(await v649('worker_advance_assembly',[e.id,e.t,0,100,1,0,2,0])).toBe(false);
    expect(await v649('worker_verify_assembly',[e.id,e.t,'artifact-v1',0,100,1,0,2,0,null,hex()])).toBe(false);
    expect(await v649('worker_export_finish',[e.id,e.t,hex(),100])).toBe(false);
    expect(await v649('worker_export_fail',[e.id,e.t,false])).toBe(false);
    expect(await v649('request_export',[b.id,l,e.batch,b.owner,randomUUID()])).toEqual({error:'rollout_off'});
    await rows("UPDATE genuine_export_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[e.id]);
    expect(await v649('worker_claim_export',[false])).toBeNull();
    await toggle(true);
    expect(await v649('worker_claim_export',[true])).toBeNull();
    const j=await v649('worker_claim_export',[false]);expect(j.id).toBe(e.id);
    expect(await exportContext(e.id,j.lease_token,false)).toMatchObject({owner_current:true,manifest_complete:true,maintenance_only:false});
    await completeExport({...e,t:j.lease_token});
  });
  it('off maintenance claims owner-invalid or expired export, keeps valid paused export out and requires actual cleanup receipts',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),e=await exported(b,l,true);
    const other=await brand();await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,other.owner]);
    await rows("UPDATE genuine_export_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[e.id]);
    await toggle(false);const j=await v649('worker_claim_export',[true]);
    expect(j).toMatchObject({id:e.id,owner_current:false,maintenance_only:true});
    expect(await exportContext(e.id,j.lease_token,true)).toMatchObject({owner_current:false,maintenance_only:true});
    expect(await v649('worker_export_fail',[e.id,j.lease_token,true])).toBe(true);
    expect(await v646('worker_export_assembly_cleanup',[e.id,j.lease_token,true,true,false])).toBe(false);
    expect(await v646('worker_export_assembly_cleanup',[e.id,j.lease_token,true,true,true])).toBe(true);
    expect(await v646('worker_export_cleanup_manifest_chunk',[e.id,j.lease_token])).toMatchObject({removed:1});
    expect(await v646('worker_export_cleanup',[e.id,j.lease_token,null,true])).toBe(true);
    expect(await value('SELECT state r FROM genuine_export_jobs WHERE id=$1',[e.id])).toBe('cleaned');
  });
  it('off maintenance cleans expired completed export without creating a new export or reissuing links',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),e=await exported(b,l,true);await completeExport(e);
    await rows("UPDATE genuine_export_jobs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[e.id]);
    await toggle(false);
    const j=await v649('worker_claim_export',[false]);expect(j).toMatchObject({id:e.id,state:'complete',maintenance_only:true});
    expect(await exportContext(e.id,j.lease_token,false)).toMatchObject({state:'complete',maintenance_only:true});
    expect(await v649('worker_export_parts',[e.id,j.lease_token,0,10,false])).toHaveLength(1);
    expect(await v649('worker_export_fail',[e.id,j.lease_token,false])).toBe(false);
    expect(await v646('worker_export_cleanup',[e.id,j.lease_token,null,true])).toBe(false);
    expect(await v646('worker_export_assembly_cleanup',[e.id,j.lease_token,true,true,true])).toBe(true);
    expect(await v646('worker_export_cleanup_manifest_chunk',[e.id,j.lease_token])).toMatchObject({removed:1});
    expect(await v646('worker_export_cleanup',[e.id,j.lease_token,null,true])).toBe(true);
    expect(await v649('worker_claim_export',[true])).toBeNull();
  });
  it('export audit and post-sign confirmation are fenced after OFF while existing artifact status remains read-only',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),e=await exported(b,l,true);await completeExport(e);
    const expiry=new Date(Date.now()+10*60000);
    const audit=await v649('export_audit_link',[b.id,e.id,b.owner,expiry]);
    expect(audit.audit_id).toEqual(expect.any(String));
    expect(await v649('export_confirm_link',[b.id,e.id,b.owner,audit.audit_id])).toBe(true);
    await toggle(false);
    expect(await v649('export_audit_link',[b.id,e.id,b.owner,expiry])).toEqual({error:'rollout_off'});
    expect(await v649('export_confirm_link',[b.id,e.id,b.owner,audit.audit_id])).toBe(false);
    expect(await value('SELECT count(*)::integer r FROM genuine_export_link_audit WHERE export_id=$1',[e.id])).toBe(1);
    expect(await v645('export_status',[b.id,l,e.id,b.owner])).toMatchObject({state:'complete'});
    expect(await v649('worker_claim_export',[false])).toBeNull();
  });
  it('off refuses new line/archive/void work but existing committed void fanout and completed batch cleanup continue',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),a=await generated(b,l,false);
    const voidJob=await v649('void_batch',[b.id,l,a.id,b.owner]);
    expect(voidJob).toEqual(expect.any(String));
    const item=await value('SELECT id r FROM genuine_item_codes WHERE batch_id=$1',[a.id]);
    await toggle(false);
    expect(await line(b)).toBeNull();
    expect(await v649('edit_line',[b.id,l,b.owner,...details])).toBe(false);
    expect(await v649('void_line',[b.id,l,b.owner,0,true])).toBeNull();
    expect(await v649('void_batch',[b.id,l,a.id,b.owner])).toBeNull();
    expect(await v649('void_item',[b.id,l,a.id,item,b.owner])).toBe(false);
    const v=await v645('worker_claim_void');expect(v.id).toBe(voidJob);
    expect(await v645('worker_void_chunk',[v.id,v.lease_token,null])).toMatchObject({changed:1});
    expect(await v646('worker_cleanup_batch',[a.id,a.t,false])).toMatchObject({removed_scratch:1});
    expect(await v646('worker_cleanup_batch',[a.id,a.t,false])).toEqual({done:true});
    expect(await value('SELECT status r FROM genuine_item_codes WHERE id=$1',[item])).toBe('void');
  });
  it('both noncascading orphan duties remain claimable and fenced while OFF',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),a=await admit(b,l,1,'uploaded');
    await v649('upload_grant',[b.id,l,a.batch_id,b.owner]);
    const e=await exported(b,l,true);
    await toggle(false);await rows('DELETE FROM businesses WHERE id=$1',[b.id]);
    await rows("UPDATE private.genuine_import_cleanup_646 SET upload_token_valid_until=clock_timestamp()-interval '1 minute',parent_deleted_at=clock_timestamp()-interval '10 minutes',last_worker_lease_until=clock_timestamp()-interval '5 minutes' WHERE batch_id=$1",[a.batch_id]);
    await rows("UPDATE private.genuine_export_assembly_646 SET parent_deleted_at=clock_timestamp()-interval '10 minutes',last_worker_lease_until=clock_timestamp()-interval '5 minutes' WHERE export_id=$1",[e.id]);
    const imp=await v646('worker_claim_orphan_import');expect(imp.batch_id).toBe(a.batch_id);
    expect(await v646('worker_orphan_import_cleanup',[a.batch_id,imp.lease_token,false])).toBe(false);
    expect(await v646('worker_orphan_import_cleanup',[a.batch_id,imp.lease_token,true])).toBe(true);
    const ex=await v649('worker_claim_orphan_assembly');expect(ex.export_id).toBe(e.id);
    expect(await v646('worker_orphan_assembly_cleanup',[e.id,ex.lease_token,true,true,false])).toBe(false);
    expect(await v646('worker_orphan_assembly_cleanup',[e.id,ex.lease_token,true,true,true])).toBe(true);
  });
  it('exclusive OFF waits an in-flight shared producer; a later producer sees OFF before taking brand lock',async()=>{
    await toggle(true);const b=await brand(),l=await line(b),other=new Client({connectionString:url});await other.connect();
    const otherPid=(await other.query('SELECT pg_backend_pid() n')).rows[0].n,mainPid=await value('SELECT pg_backend_pid() r');
    try{
      await db.query('BEGIN');await db.query('SET LOCAL ROLE service_role');
      expect(await value('SELECT public.svc_genuine_admit_batch_649($1,$2,$3,$4,$5,$6) r',[b.id,l,b.owner,randomUUID(),'generated',1])).toMatchObject({batch_id:expect.any(String)});
      await other.query('BEGIN');
      const off=other.query('SELECT private.genuine_set_rollout_649(false,$1,$2) r',[admin,'lock fixture pause']);
      await waitBlocked(db,otherPid,mainPid);
      await db.query('COMMIT');expect((await off).rows[0].r).toMatchObject({enabled:false,changed:true});
      await other.query('COMMIT');
      expect(await admit(b,l)).toEqual({error:'rollout_off'});

      await toggle(true);await db.query('BEGIN');
      expect(await value('SELECT private.genuine_set_rollout_649(false,$1,$2) r',[admin,'lock fixture reverse'])).toMatchObject({enabled:false});
      await other.query('BEGIN');await other.query('SET LOCAL ROLE service_role');
      const later=other.query('SELECT public.svc_genuine_admit_batch_649($1,$2,$3,$4,$5,$6) r',[b.id,l,b.owner,randomUUID(),'generated',1]);
      await waitBlocked(db,otherPid,mainPid);
      // The waiting producer must not yet hold the brand row.
      expect(await value('SELECT id r FROM businesses WHERE id=$1 FOR UPDATE NOWAIT',[b.id])).toBe(b.id);
      await db.query('COMMIT');expect((await later).rows[0].r).toEqual({error:'rollout_off'});
      await other.query('COMMIT');
    }finally{await db.query('ROLLBACK');await other.query('ROLLBACK');await other.end();}
  });
  it('prepared but undispatched intent survives OFF and can dispatch once after ON without network duplication',async()=>{
    await toggle(true);const b=await brand(),e=await exported(b,await line(b)),intent=await prepareIntent(e);
    expect(await dispatch(e,{provider_attempt_started_at:new Date(Date.parse(intent.provider_attempt_started_at)+1000).toISOString()})).toMatchObject({dispatched:false,error:'stale_worker'});
    expect(await dispatch(e,intent,'wrong/path',100)).toMatchObject({dispatched:false,error:'stale_worker'});
    expect(await dispatch(e,intent,pathFor(e),99)).toMatchObject({dispatched:false,error:'stale_worker'});
    await toggle(false);
    expect(await dispatch(e,intent)).toEqual({dispatched:false,error:'rollout_off'});
    expect(await rows('SELECT provider_dispatched_at,dispatch_rollout_revision,provider_locator FROM private.genuine_export_assembly_646 WHERE export_id=$1',[e.id])).toEqual([{provider_dispatched_at:null,dispatch_rollout_revision:null,provider_locator:null}]);
    expect(await v649('worker_export_fail',[e.id,e.t,false])).toBe(false);
    await toggle(true);
    expect(await exportContext(e.id,e.t,false)).toMatchObject({provider_attempt_started_at:intent.provider_attempt_started_at,provider_dispatched_at:null,dispatch_rollout_revision:null});
    expect(await v649('worker_prepare_assembly',[e.id,e.t])).toMatchObject({prepared:true,replay:true,provider_attempt_started_at:intent.provider_attempt_started_at});
    const d=await dispatch(e,intent);expect(d).toMatchObject({dispatched:true,provider_dispatched_at:expect.any(String),dispatch_rollout_revision:expect.any(String)});
    expect(await dispatch(e,intent)).toEqual({dispatched:false,error:'dispatch_already_recorded'});
    expect(await receipt(e,intent,d)).toBe(true);
    await completeExport(e);
  });
  it('known in-flight POST receipt is accepted exactly once across OFF, no publication, and resumes same locator ON',async()=>{
    await toggle(true);const b=await brand(),e=await exported(b,await line(b)),intent=await prepareIntent(e),d=await dispatch(e,intent);
    expect(d).toMatchObject({dispatched:true});
    await toggle(false);
    expect(await receipt(e,intent,d,'https://evil.invalid/session')).toBe(false);
    expect(await receipt(e,intent,d,'/storage/v1/upload/resumable/known','wrong/path')).toBe(false);
    expect(await receipt(e,intent,d,'/storage/v1/upload/resumable/known',pathFor(e),101)).toBe(false);
    expect(await receipt(e,intent,{...d,dispatch_rollout_revision:String(Number(d.dispatch_rollout_revision)+1)})).toBe(false);
    expect(await receipt(e,intent,{...d,provider_dispatched_at:new Date(Date.parse(d.provider_dispatched_at)+1000).toISOString()})).toBe(false);
    expect(await receipt(e,{provider_attempt_started_at:new Date(Date.parse(intent.provider_attempt_started_at)+1000).toISOString()},d)).toBe(false);
    expect(await receipt(e,intent,d,'/storage/v1/upload/resumable/known')).toBe(true);
    expect(await receipt(e,intent,d,'/storage/v1/upload/resumable/known')).toBe(true);
    expect(await receipt(e,intent,d,'/storage/v1/upload/resumable/changed')).toBe(false);
    expect(await dispatch(e,intent)).toEqual({dispatched:false,error:'rollout_off'});
    expect(await v649('worker_advance_assembly',[e.id,e.t,0,100,1,0,2,0])).toBe(false);
    expect(await v649('worker_verify_assembly',[e.id,e.t,'artifact-v1',0,100,1,0,2,0,null,hex()])).toBe(false);
    expect(await v649('worker_export_finish',[e.id,e.t,hex(),100])).toBe(false);
    expect(await v649('export_audit_link',[b.id,e.id,b.owner,new Date(Date.now()+30000)])).toEqual({error:'rollout_off'});
    expect(await v649('worker_export_fail',[e.id,e.t,false])).toBe(false);
    expect(await rows('SELECT provider_locator,assembly_offset::int,verification_offset::int,object_version FROM private.genuine_export_assembly_646 WHERE export_id=$1',[e.id])).toEqual([{provider_locator:'/storage/v1/upload/resumable/known',assembly_offset:0,verification_offset:0,object_version:null}]);
    await toggle(true);
    expect(await exportContext(e.id,e.t,false)).toMatchObject({provider_locator:'/storage/v1/upload/resumable/known',provider_dispatched_at:d.provider_dispatched_at,dispatch_rollout_revision:d.dispatch_rollout_revision});
    expect(await dispatch(e,intent)).toEqual({dispatched:false,error:'dispatch_already_recorded'});
    await completeExport(e);
  });
  it('unknown dispatched POST stays durable across pause/resume and never authorizes another dispatch or fake receipt',async()=>{
    await toggle(true);const b=await brand(),e=await exported(b,await line(b)),intent=await prepareIntent(e),d=await dispatch(e,intent);
    await toggle(false);
    expect(await v649('worker_export_fail',[e.id,e.t,false])).toBe(false);
    await toggle(true);
    expect(await exportContext(e.id,e.t,false)).toMatchObject({provider_attempt_started_at:intent.provider_attempt_started_at,provider_dispatched_at:d.provider_dispatched_at,dispatch_rollout_revision:d.dispatch_rollout_revision,provider_locator:null});
    expect(await dispatch(e,intent)).toEqual({dispatched:false,error:'dispatch_already_recorded'});
    expect(await receipt(e,intent,{...d,provider_dispatched_at:null as unknown as string})).toBe(false);
    expect(await v649('worker_export_finish',[e.id,e.t,hex(),100])).toBe(false);
    // Existing fail-closed unknown-attempt policy may fail while resumed;
    // cleanup still retains actual provider uncertainty until acknowledged.
    expect(await v649('worker_export_fail',[e.id,e.t,false])).toBe(true);
    expect(await exportContext(e.id,e.t,false)).toMatchObject({state:'failed',provider_dispatched_at:d.provider_dispatched_at,provider_locator:null});
  });
  it('receipt-only authority rejects stale lease, wrong owner and original deadline, even when rollout changes',async()=>{
    await toggle(true);const b=await brand(),e=await exported(b,await line(b)),intent=await prepareIntent(e),d=await dispatch(e,intent);
    await rows("UPDATE genuine_export_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[e.id]);
    expect(await receipt(e,intent,d)).toBe(false);
    const fresh=await v649('worker_claim_export',[false]);expect(fresh.id).toBe(e.id);expect(fresh.lease_token).not.toBe(e.t);
    const current={...e,t:fresh.lease_token};
    expect(await receipt(current,intent,d)).toBe(true);
    await completeExport(current);
    const other=await brand(),lost=await exported(b,await line(b)),lostIntent=await prepareIntent(lost),lostDispatch=await dispatch(lost,lostIntent);
    const expiryBrand=await brand(),expired=await exported(expiryBrand,await line(expiryBrand)),expiredIntent=await prepareIntent(expired),expiredDispatch=await dispatch(expired,expiredIntent);
    await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,other.owner]);
    await toggle(false);
    expect(await receipt(lost,lostIntent,lostDispatch)).toBe(false);
    await toggle(true);
    expect(await receipt(lost,lostIntent,lostDispatch)).toBe(false);
    await rows("UPDATE genuine_export_jobs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[expired.id]);
    expect(await receipt(expired,expiredIntent,expiredDispatch)).toBe(false);
  });
  it('orphan claim keeps actual dispatch timestamp distinct from prepared-but-unsent state for verified cleanup',async()=>{
    await toggle(true);const b=await brand(),sent=await exported(b,await line(b)),sentIntent=await prepareIntent(sent),d=await dispatch(sent,sentIntent);
    const other=await brand(),unsent=await exported(other,await line(other)),unsentIntent=await prepareIntent(unsent);
    await toggle(false);
    await rows('DELETE FROM businesses WHERE id=ANY($1)',[[b.id,other.id]]);
    await rows("UPDATE private.genuine_export_assembly_646 SET parent_deleted_at=clock_timestamp()-interval '10 minutes',last_worker_lease_until=clock_timestamp()-interval '5 minutes' WHERE export_id=ANY($1)",[[sent.id,unsent.id]]);
    const x=await v649('worker_claim_orphan_assembly'),y=await v649('worker_claim_orphan_assembly');
    const duties=new Map([[x.export_id,x],[y.export_id,y]]);
    expect(duties.get(sent.id)).toMatchObject({provider_attempt_started_at:sentIntent.provider_attempt_started_at,provider_dispatched_at:d.provider_dispatched_at,dispatch_rollout_revision:d.dispatch_rollout_revision,provider_locator:null});
    expect(duties.get(unsent.id)).toMatchObject({provider_attempt_started_at:unsentIntent.provider_attempt_started_at,provider_dispatched_at:null,dispatch_rollout_revision:null,provider_locator:null});
    expect(await v646('worker_orphan_assembly_cleanup',[sent.id,duties.get(unsent.id).lease_token,true,true,true])).toBe(false);
    expect(await v646('worker_orphan_assembly_cleanup',[sent.id,duties.get(sent.id).lease_token,true,true,true])).toBe(true);
    expect(await v646('worker_orphan_assembly_cleanup',[unsent.id,duties.get(unsent.id).lease_token,true,true,true])).toBe(true);
  });
  it('receipt waiting behind exclusive OFF records known locator after commit and cannot authorize append',async()=>{
    await toggle(true);const b=await brand(),e=await exported(b,await line(b)),intent=await prepareIntent(e),d=await dispatch(e,intent);
    const other=new Client({connectionString:url});await other.connect();
    const otherPid=(await other.query('SELECT pg_backend_pid() n')).rows[0].n,mainPid=await value('SELECT pg_backend_pid() r');
    try{
      await db.query('BEGIN');expect(await value('SELECT private.genuine_set_rollout_649(false,$1,$2) r',[admin,'receipt lock fixture'])).toMatchObject({enabled:false});
      await other.query('BEGIN');await other.query('SET LOCAL ROLE service_role');
      const blocked=other.query('SELECT public.svc_genuine_worker_record_assembly_receipt_649($1,$2,$3,$4,$5,$6,$7,$8) r',receiptArgs(e,intent,d));
      await waitBlocked(db,otherPid,mainPid);
      expect(await value('SELECT id r FROM businesses WHERE id=$1 FOR UPDATE NOWAIT',[b.id])).toBe(b.id);
      await db.query('COMMIT');
      expect((await blocked).rows[0].r).toBe(true);
      await other.query('COMMIT');
      expect(await v649('worker_advance_assembly',[e.id,e.t,0,100,1,0,2,0])).toBe(false);
      await toggle(true);expect(await exportContext(e.id,e.t,false)).toMatchObject({provider_locator:'/storage/v1/upload/resumable/fixture',provider_dispatched_at:d.provider_dispatched_at});
    }finally{await db.query('ROLLBACK');await other.query('ROLLBACK');await other.end();}
  });
  it('rollback refuses audited transitions and durable work, with active facade grants still consistent',async()=>{
    await expect(script(rollback)).rejects.toThrow(/durable use or rollout transition/);
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_worker_claim_batch_649(boolean)','EXECUTE') r")).toBe(true);
    expect(await v649('rollout')).toBe(false);
  });
});
function v648Unauthorized(){return svc(648,'worker_batch_context',[randomUUID(),randomUUID()]);}
