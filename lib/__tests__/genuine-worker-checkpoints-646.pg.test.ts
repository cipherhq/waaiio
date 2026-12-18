/** M646 worker checkpoint authority and predecessor rollback on full replay PostgreSQL 17. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url=process.env.GENUINE_WORKER_646_TEST_DATABASE_URL;
if(!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname!=='/waaiio_genuine_worker_646_test') throw new Error('Dedicated disposable PG17 required');
const migration=readFileSync('supabase/migrations/646_genuine_worker_checkpoints.sql','utf8');
const rollback=readFileSync('docs/ops/646-genuine-worker-checkpoints-rollback.sql','utf8');
let db:Client;
const businesses:string[]=[];
type Brand={id:string;owner:string};
const hex=(n=32)=>randomBytes(n).toString('hex');
const codes=(n:number,from=1)=>Array.from({length:n},(_,i)=>({row_number:from+i,item_hash:hex(),promo_hash:hex(),encrypted_code:hex(12)+':'+hex(16)+':'+hex(16),display_suffix:'N2WF'}));
type Code=ReturnType<typeof codes>[number];
const hashes=(c:Code)=>({row_number:c.row_number,item_hash:c.item_hash,promo_hash:c.promo_hash});
const errorRow=(row_number:number,reason:string)=>({row_number,reason});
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
const outcome=async(p:Promise<unknown>)=>{try{await p;return 'ok';}catch(e){return (e as {code?:string}).code;}};
async function script(sql:string){try{await db.query(sql);}catch(error){await db.query('ROLLBACK');throw error;}}
async function brand(grant=true):Promise<Brand>{
  const id=randomUUID(),owner=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[owner,owner+'@m646.test']);
  await rows("INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,bot_code) VALUES($1,$2,'Verify M646',$1::uuid::text,'NG','Addr','City','15550000001','active',$3)",[id,owner,'V'+id.replace(/-/g,'').slice(0,18).toUpperCase()]);
  businesses.push(id);
  if(grant) expect(await value("SELECT public.admin_grant_capability($1,'genuine_check',$2,'fixture contract') r",[id,owner])).toMatchObject({success:true});
  return {id,owner};
}
const line=(b:Brand)=>v645('create_line',[b.id,b.owner,'Sample product','Lot A',null,null,'2027-06-30','day',null,'hidden',null,false]);
const admit=(b:Brand,l:string,n:number,source='generated')=>v645('admit_batch',[b.id,l,b.owner,randomUUID(),source,n]);
async function claim(batch:string){
  const a=await v645('worker_claim_batch');expect(a.batch_id).toBe(batch);return a.lease_token as string;
}
async function upload(b:Brand,l:string,n:number,bytes=128){
  const a=await admit(b,l,n,'uploaded'),digest=hex(),version='immutable-source-v1';
  expect(await v645('upload_grant',[b.id,l,a.batch_id,b.owner])).not.toBeNull();
  expect(await v645('finalize_upload',[b.id,l,a.batch_id,b.owner,bytes,digest,version])).toBe(true);
  return {id:a.batch_id as string,token:await claim(a.batch_id),digest,version,bytes};
}
type Upload=Awaited<ReturnType<typeof upload>>;
const scan=(a:Upload,from:number,fromByte:number,toByte:number,rs:unknown[])=>v646('worker_validate_chunk',[a.id,a.token,from,fromByte,toByte,JSON.stringify(rs)]);
const sourceHash=(a:Upload,phase:'validating'|'inserting',from:number,to:number,state:string|null,digest:string|null,version=a.version)=>v646('worker_source_hash_checkpoint',[a.id,a.token,phase,version,from,to,state,digest]);
const finish=(a:Upload)=>v646('worker_finish_validation',[a.id,a.token,a.digest]);
const context=(a:Upload)=>v646('worker_batch_context',[a.id,a.token]);
async function completeGenerated(b:Brand,l:string,n=1){
  const a=await admit(b,l,n),t=await claim(a.batch_id),cs=codes(n);
  for(let i=0;i<n;i+=1000)expect(await v645('worker_insert_chunk',[a.batch_id,t,i,0,0,JSON.stringify(cs.slice(i,i+1000))])).toBe(true);
  expect(await v646('worker_complete_batch',[a.batch_id,t,null])).toMatchObject({state:'completed'});
  for(let i=0;i<n;i+=1000)expect(await v645('worker_cleanup_batch',[a.batch_id,t,false])).toMatchObject({done:false});
  expect(await v645('worker_cleanup_batch',[a.batch_id,t,false])).toEqual({done:true});
  return {id:a.batch_id as string,cs};
}
async function promo(b:Brand,promoHash:string,status='active',codeStatus='unused'){
  const id=randomUUID(),batch=randomUUID();
  await rows("INSERT INTO promo_campaigns(id,business_id,name,status,code_entry_mode,accept_bare_codes,keyword,rate_limit_max_attempts,rate_limit_window_minutes,max_attempts_per_phone,eligibility_mode) VALUES($1,$2,'Fixture promo',$3,'bare_code',true,NULL,10,60,50,'none')",[id,b.id,status]);
  await rows("INSERT INTO promo_code_batches(id,campaign_id,source,requested_count,generated_count,status) VALUES($1,$2,'generated',1,1,'completed')",[batch,id]);
  await rows("INSERT INTO promo_campaign_codes(id,business_id,campaign_id,batch_id,normalized_code_hash,display_suffix,outcome,status) VALUES($1,$2,$3,$4,$5,'X12','try_again',$6)",[randomUUID(),b.id,id,batch,promoHash,codeStatus]);
}
async function exportJob(b:Brand,l:string,n=1,commit=true){
  const a=await completeGenerated(b,l,n);
  const req=await v645('request_export',[b.id,l,a.id,b.owner,randomUUID()]);
  const j=await v645('worker_claim_export');expect(j.id).toBe(req.export_id);
  let cursor:string|null=null;
  const sizes:number[]=[];
  if(commit)for(let i=0;i<n;i+=1000){
    const page=await v645('worker_export_page',[j.id,j.lease_token,cursor]);
    const end=page.rows.at(-1).item_id as string,bytes=i===0?100:120;
    expect(await v645('worker_export_commit_part',[j.id,j.lease_token,cursor,end,page.rows.length,hex(),bytes])).toBe(true);
    sizes.push(bytes);cursor=end;
  }
  return {id:j.id as string,t:j.lease_token as string,sizes,bytes:sizes.reduce((a,b)=>a+b,0),brand:b,line:l};
}
type Export=Awaited<ReturnType<typeof exportJob>>;
const exContext=(e:Export)=>v646('worker_export_assembly_context',[e.id,e.t]);
const prepare=(e:Export)=>v646('worker_prepare_assembly',[e.id,e.t]);
const locator='/storage/v1/upload/resumable/fixture-session';
const begin=(e:Export,path=locator,bytes=e.bytes)=>v646('worker_begin_assembly',[e.id,e.t,path,bytes]);
const advance=(e:Export,from:number,to:number,fp:number,fo:number,tp:number,toff:number)=>v646('worker_advance_assembly',[e.id,e.t,from,to,fp,fo,tp,toff]);
const verify=(e:Export,from:number,to:number,fp:number,fo:number,tp:number,toff:number,state:string|null,digest:string|null,version='final-object-v1')=>
  v646('worker_verify_assembly',[e.id,e.t,version,from,to,fp,fo,tp,toff,state,digest]);

describe('M646 resumable Verify validation and artifact state (real PG17)',()=>{
  beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();const v=Number((await rows('SHOW server_version_num'))[0].server_version_num);expect(v).toBeGreaterThanOrEqual(170000);expect(v).toBeLessThan(180000);});
  afterEach(async()=>{
    if(businesses.length){
      const ids=businesses.splice(0);
      await rows('DELETE FROM public.businesses WHERE id=ANY($1)',[ids]);
      await rows('DELETE FROM private.genuine_export_assembly_646 WHERE business_id=ANY($1)',[ids]);
    }
  });
  afterAll(async()=>{await db?.end();});

  it('pristine rollback restores old callable grants and structural dependency prevents M645 rollback first',async()=>{
    const before=await value("SELECT count(*)::integer r FROM pg_proc WHERE proname LIKE '%_646'");
    expect(before).toBe(45);
    await expect(script(readFileSync('docs/ops/645-genuine-service-authority-rollback.sql','utf8'))).rejects.toThrow();
    await script(rollback);
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_worker_complete_batch_645(uuid,uuid,text)','EXECUTE') r")).toBe(true);
    expect(await value("SELECT has_function_privilege('service_role','private.genuine_service_worker_complete_batch_645(uuid,uuid,text)','EXECUTE') r")).toBe(true);
    await script(migration);await script(migration);
    expect(await value("SELECT count(*)::integer r FROM pg_proc WHERE proname LIKE '%_646'")).toBe(before);
  });
  it('grants only 18 named service pairs, retires all six bypass pairs and denies raw registry access',async()=>{
    const fs=await rows("SELECT n.nspname,p.oid::regprocedure::text signature,p.prosecdef,p.proconfig,pg_get_userbyid(p.proowner) owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.proname LIKE 'svc_genuine_%_646' OR p.proname LIKE 'genuine_service_%_646'");
    expect(fs).toHaveLength(36);
    for(const f of fs){
      expect(f).toMatchObject({owner:'postgres',prosecdef:f.nspname==='private',proconfig:['search_path=""']});
      expect(await value("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[f.signature])).toBe(true);
      for(const r of ['anon','authenticated'])expect(await value("SELECT has_function_privilege($1,$2,'EXECUTE') r",[r,f.signature])).toBe(false);
    }
    for(const [name,sig] of [['worker_validate_chunk','uuid,uuid,integer,bigint,bigint,jsonb'],['worker_finish_validation','uuid,uuid,text'],['worker_complete_batch','uuid,uuid,text'],['worker_batch_context','uuid,uuid'],['worker_export_complete','uuid,uuid,text,bigint'],['worker_export_cleanup','uuid,uuid,integer,boolean']]){
      for(const prefix of ['public.svc_genuine_','private.genuine_service_'])expect(await value("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[`${prefix}${name}_645(${sig})`])).toBe(false);
    }
    const internal=await rows("SELECT p.oid::regprocedure::text signature,pg_get_userbyid(p.proowner) owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private' AND p.proname LIKE 'genuine_%_646' AND p.proname NOT LIKE 'genuine_service_%_646'");
    expect(internal).toHaveLength(9);
    for(const f of internal){
      expect(f.owner).toBe('postgres');
      for(const r of ['service_role','authenticated','anon'])expect(await value("SELECT has_function_privilege($1,$2,'EXECUTE') r",[r,f.signature])).toBe(false);
    }
    expect(await outcome(asRole('service_role','SELECT public.svc_genuine_worker_complete_batch_645($1,$2,NULL) r',[randomUUID(),randomUUID()]))).toBe('42501');
    expect(await outcome(asRole('service_role','SELECT private.genuine_service_worker_export_complete_645($1,$2,$3,100) r',[randomUUID(),randomUUID(),hex()]))).toBe('42501');
    for(const r of ['service_role','authenticated','anon'])expect(await outcome(asRole(r,'SELECT count(*) r FROM private.genuine_export_assembly_646'))).toBe('42501');
  });
  it('upload status is exact actor, tenant and grant scoped without renewing signed upload envelope',async()=>{
    const b=await brand(),f=await brand(),l=await line(b),a=await admit(b,l,1,'uploaded');
    expect(await v646('upload_status',[b.id,l,a.batch_id,b.owner])).toMatchObject({phase:'awaiting_upload',source_path:`${b.id}/${a.batch_id}/source.csv`});
    expect(await value('SELECT upload_token_valid_until r FROM public.genuine_batch_jobs WHERE batch_id=$1',[a.batch_id])).toBeNull();
    expect(await v646('upload_status',[f.id,l,a.batch_id,f.owner])).toBeNull();
    await v645('upload_grant',[b.id,l,a.batch_id,b.owner]);const digest=hex();
    expect(await v645('finalize_upload',[b.id,l,a.batch_id,b.owner,128,digest,'source-v1'])).toBe(true);
    expect(await v646('upload_status',[b.id,l,a.batch_id,b.owner])).toMatchObject({phase:'validating',object_digest:digest,object_version:'source-v1'});
    await value("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'fixture revoke') r",[b.id,b.owner]);
    expect(await v646('upload_status',[b.id,l,a.batch_id,b.owner])).toBeNull();
  });
  it('rejects invalid shape, noncontiguous and stale checkpoint without scratch or cursor mutation',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l,3),cs=codes(2);
    expect(await scan(a,0,0,64,[{...hashes(cs[0]),raw:'raw123456'}])).toMatchObject({advanced:false,error:'invalid_rows'});
    expect(await scan(a,0,0,64,[hashes(cs[1])])).toMatchObject({advanced:false,error:'invalid_rows'});
    expect(await scan(a,0,0,64,[{row_number:'1',reason:'invalid_code'}])).toMatchObject({advanced:false,error:'invalid_rows'});
    expect(await scan({...a,token:randomUUID()},0,0,64,[hashes(cs[0])])).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await context(a)).toMatchObject({scan_cursor:0,scan_error_count:0,scan_byte:0});
    expect(await value('SELECT count(*)::integer r FROM genuine_validation_rows WHERE batch_id=$1',[a.id])).toBe(0);
  });
  it('counts unique invalid, duplicate intra/prior scratch, current item and live promo rows exactly',async()=>{
    const b=await brand(),l=await line(b),old=await completeGenerated(b,l),a=await upload(b,l,7),cs=codes(7);
    await promo(b,cs[5].promo_hash);
    expect(await scan(a,0,0,64,[hashes(cs[0]),{...hashes(cs[1]),item_hash:cs[0].item_hash},errorRow(3,'invalid_csv')])).toMatchObject({advanced:true});
    expect(await scan(a,3,64,128,[{...hashes(cs[3]),item_hash:cs[0].item_hash},{...hashes(cs[4]),item_hash:old.cs[0].item_hash},hashes(cs[5]),hashes(cs[6])])).toMatchObject({advanced:true});
    const x=await context(a);
    expect(x).toMatchObject({scan_cursor:7,scan_byte:128,scan_error_count:5,scan_errors:[{row:2,reason:'duplicate_code'},{row:3,reason:'invalid_csv'},{row:4,reason:'duplicate_code'},{row:5,reason:'existing_code'},{row:6,reason:'promo_conflict'}]});
    expect(await sourceHash(a,'validating',0,128,null,a.digest)).toMatchObject({advanced:true});
    expect(await finish(a)).toEqual({state:'failed'});
    expect(await v646('list_batches',[b.id,l,b.owner,null,20])).toContainEqual(expect.objectContaining({id:a.id,status:'failed',error_count:5,error_rows:x.scan_errors}));
  });
  it('counts every rejected row within the cap but limits sorted summaries to first 100 and preserves reservation',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l,1);
    const rs=Array.from({length:180},(_,i)=>errorRow(i+1,'invalid_code'));
    expect(await scan(a,0,0,128,rs)).toMatchObject({advanced:true});
    const x=await context(a);expect(x.scan_error_count).toBe(180);expect(x.scan_errors).toHaveLength(100);
    expect(x.scan_errors[0]).toEqual({row:1,reason:'invalid_code'});expect(x.scan_errors[99]).toEqual({row:100,reason:'row_limit'});
    expect(await sourceHash(a,'validating',0,128,null,a.digest)).toMatchObject({advanced:true});expect(await finish(a)).toEqual({state:'failed'});
    expect(await value('SELECT reserved_rows::integer r FROM genuine_brand_capacity WHERE business_id=$1',[b.id])).toBe(1);
  });
  it('absolute cap accepts only explicit overflow sentinel and fails without cursor overflow',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l,1);
    await rows('UPDATE genuine_batch_jobs SET scan_cursor=5000000,scan_byte=64 WHERE batch_id=$1',[a.id]);
    expect(await scan(a,5000000,64,128,[{...hashes(codes(1,5000001)[0])}])).toMatchObject({advanced:false,error:'scan_limit'});
    expect(await scan(a,5000000,64,128,[errorRow(5000001,'row_limit')])).toMatchObject({advanced:true,state:'failed'});
    expect(await value('SELECT scan_cursor r FROM genuine_batch_jobs WHERE batch_id=$1',[a.id])).toBe(5000000);
    expect(await value('SELECT error_rows r FROM genuine_upload_batches WHERE id=$1',[a.id])).toEqual([{row:5000001,reason:'row_limit'}]);
  });
  it('requires exact full scan hash before validation transition, rejects mismatch and stale version',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l,1),c=codes(1)[0];
    expect(await scan(a,0,0,128,[hashes(c)])).toMatchObject({advanced:true});
    expect(await finish(a)).toEqual({state:'stale'});
    expect(await sourceHash(a,'validating',0,63,hex(),null)).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await sourceHash(a,'validating',0,64,hex(),null,'wrong-version')).toMatchObject({advanced:false,error:'stale_worker'});
    const state=hex();expect(await sourceHash(a,'validating',0,64,state,null)).toMatchObject({advanced:true});
    expect(await context(a)).toMatchObject({scan_hash_offset:64,scan_hash_state_hex:state,scan_hash_verified:false});
    expect(await sourceHash(a,'validating',64,128,null,hex())).toMatchObject({advanced:false,error:'digest_mismatch'});
    expect(await sourceHash(a,'validating',64,128,null,a.digest)).toMatchObject({advanced:true});
    expect(await finish(a)).toEqual({state:'inserting'});
  });
  it('requires independent insertion hash and phase/cursor progress before completed publication',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l,1),c=codes(1)[0];
    await scan(a,0,0,128,[hashes(c)]);await sourceHash(a,'validating',0,128,null,a.digest);expect(await finish(a)).toEqual({state:'inserting'});
    expect(await sourceHash(a,'inserting',0,128,null,a.digest)).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await v645('worker_insert_chunk',[a.id,a.token,0,0,128,JSON.stringify([c])])).toBe(true);
    expect(await v646('worker_complete_batch',[a.id,a.token,a.digest])).toEqual({state:'stale'});
    expect(await sourceHash(a,'inserting',0,128,null,a.digest)).toMatchObject({advanced:true});
    expect(await v646('worker_complete_batch',[a.id,a.token,a.digest])).toEqual({state:'completed'});
  });
  it('empty input fails after exact EOF and hash proof with zero invented row errors',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l,1);
    expect(await scan(a,0,0,128,[])).toMatchObject({advanced:true});
    await sourceHash(a,'validating',0,128,null,a.digest);expect(await finish(a)).toEqual({state:'failed'});
    expect(await rows('SELECT error_count,failure_reason,error_rows FROM genuine_upload_batches WHERE id=$1',[a.id])).toEqual([{error_count:0,failure_reason:'empty_file',error_rows:null}]);
  });
  it('attributes current promo appearing after scan but before validation transition',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l,2),cs=codes(2);
    await scan(a,0,0,128,cs.map(hashes));await sourceHash(a,'validating',0,128,null,a.digest);
    await promo(b,cs[1].promo_hash);
    expect(await finish(a)).toEqual({state:'failed'});
    expect(await value('SELECT error_rows r FROM genuine_upload_batches WHERE id=$1',[a.id])).toEqual([{row:2,reason:'promo_conflict'}]);
  });
  it('final live promo snapshot attributes late conflicts and atomically enters failed cleanup',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l,2),cs=codes(2);
    await scan(a,0,0,128,cs.map(hashes));await sourceHash(a,'validating',0,128,null,a.digest);expect(await finish(a)).toEqual({state:'inserting'});
    expect(await v645('worker_insert_chunk',[a.id,a.token,0,0,128,JSON.stringify(cs)])).toBe(true);
    await sourceHash(a,'inserting',0,128,null,a.digest);await promo(b,cs[0].promo_hash);
    expect(await v646('worker_complete_batch',[a.id,a.token,a.digest])).toEqual({state:'failed'});
    expect(await rows('SELECT status,error_count,error_rows FROM genuine_upload_batches WHERE id=$1',[a.id])).toEqual([{status:'failed',error_count:1,error_rows:[{row:1,reason:'promo_conflict'}]}]);
    expect(await value('SELECT phase r FROM genuine_batch_jobs WHERE batch_id=$1',[a.id])).toBe('failed_cleanup');
    expect(await rows('SELECT reserved_rows::int,committed_rows::int FROM genuine_brand_capacity WHERE business_id=$1',[b.id])).toEqual([{reserved_rows:2,committed_rows:0}]);
  });
  it('generated jobs complete without source digest and retain v2 genuine check behavior',async()=>{
    const b=await brand(),l=await line(b),a=await completeGenerated(b,l);
    expect(await asRole('service_role',"SELECT public.svc_genuine_check_v2($1,$2,NULL,$3,NULL,$4,'explicit',NULL) r",[b.id,a.cs[0].item_hash,hex(),'wamid.'+randomUUID()])).toMatchObject({result:'first'});
  });
  it('export requires complete manifest and durable prepared intent; locator is immutable and scoped',async()=>{
    const b=await brand(),l=await line(b),e=await exportJob(b,l,1,false);
    expect(await prepare(e)).toEqual({prepared:false});
    const page=await v645('worker_export_page',[e.id,e.t,null]);
    expect(await v645('worker_export_commit_part',[e.id,e.t,null,page.rows[0].item_id,1,hex(),100])).toBe(true);
    e.bytes=100;
    expect(await begin(e)).toBe(false);
    expect(await prepare(e)).toMatchObject({prepared:true,replay:false});expect(await prepare(e)).toMatchObject({prepared:true,replay:true});
    expect(await begin(e,'https://example.invalid/x')).toBe(false);expect(await begin(e,locator,99)).toBe(false);
    expect(await begin(e)).toBe(true);expect(await begin(e)).toBe(true);expect(await begin(e,locator+'2')).toBe(false);
    expect(await exContext(e)).toMatchObject({manifest_complete:true,expected_bytes:100,provider_locator:locator,assembly_offset:0,next_part:1});
    expect(await exContext({...e,t:randomUUID()})).toBeNull();
  });
  it('cross-part assembly checkpoint geometry handles partial parts, CAS and full manifest boundary',async()=>{
    const b=await brand(),l=await line(b),e=await exportJob(b,l,1001);expect(e.sizes).toEqual([100,120]);
    expect(await prepare(e)).toMatchObject({prepared:true});expect(await begin(e)).toBe(true);
    expect(await advance(e,0,64,1,0,1,63)).toBe(false);
    expect(await advance(e,0,64,1,0,1,64)).toBe(true);
    expect(await advance(e,0,128,1,0,2,28)).toBe(false);
    expect(await advance(e,64,128,1,64,2,28)).toBe(true);
    expect(await advance(e,128,220,2,28,3,0)).toBe(true);
    expect(await exContext(e)).toMatchObject({assembly_offset:220,next_part:3,assembly_part_offset:0});
  });
  it('independent immutable final verification checkpoints gate export completion and full digest',async()=>{
    const b=await brand(),l=await line(b),e=await exportJob(b,l);
    await prepare(e);await begin(e);
    expect(await verify(e,0,64,1,0,1,64,hex(),null)).toBe(false);
    await advance(e,0,100,1,0,2,0);
    const state=hex(),digest=hex();
    expect(await verify(e,0,63,1,0,1,63,state,null)).toBe(false);
    expect(await verify(e,0,64,1,0,1,64,state,null)).toBe(true);
    expect(await exContext(e)).toMatchObject({verification_state_hex:state,verification_offset:64,object_version:'final-object-v1'});
    expect(await verify(e,64,100,1,64,2,0,null,digest,'changed-version')).toBe(false);
    expect(await v646('worker_export_finish',[e.id,e.t,digest,100])).toBe(false);
    expect(await verify(e,64,100,1,64,2,0,null,digest)).toBe(true);
    expect(await v646('worker_export_finish',[e.id,e.t,hex(),100])).toBe(false);
    expect(await v646('worker_export_finish',[e.id,e.t,digest,100])).toBe(true);
    expect(await value('SELECT artifact_digest r FROM genuine_export_jobs WHERE id=$1',[e.id])).toBe(digest);
  });
  it('ownership revision denies further assembly and cleanup requires all actual provider acknowledgements',async()=>{
    const b=await brand(),f=await brand(),l=await line(b),e=await exportJob(b,l);
    await prepare(e);await begin(e);
    await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,f.owner]);
    expect(await advance(e,0,100,1,0,2,0)).toBe(false);
    expect(await v645('worker_export_fail',[e.id,e.t])).toBe(true);
    expect(await v646('worker_export_cleanup',[e.id,e.t,null,true])).toBe(false);
    expect(await v646('worker_export_assembly_cleanup',[e.id,e.t,true,true,false])).toBe(false);
    expect(await v646('worker_export_assembly_cleanup',[e.id,e.t,true,true,true])).toBe(true);
    expect(await v646('worker_export_cleanup',[e.id,e.t,null,true])).toBe(false);
    expect(await v646('worker_export_cleanup_manifest_chunk',[e.id,e.t])).toEqual({done:false,removed:1});
    expect(await v646('worker_export_cleanup_manifest_chunk',[e.id,e.t])).toEqual({done:true,removed:0});
    expect(await v646('worker_export_cleanup',[e.id,e.t,null,true])).toBe(true);
  });
  it('parent deletion preserves durable cleanup duty and grace; orphan worker must fence and acknowledge all storage cleanup',async()=>{
    const b=await brand(),l=await line(b),e=await exportJob(b,l);await prepare(e);await begin(e);
    await rows('DELETE FROM public.businesses WHERE id=$1',[b.id]);
    expect(await value('SELECT count(*)::integer r FROM genuine_export_jobs WHERE id=$1',[e.id])).toBe(0);
    expect(await value('SELECT provider_locator r FROM private.genuine_export_assembly_646 WHERE export_id=$1',[e.id])).toBe(locator);
    expect(await v646('worker_claim_orphan_assembly')).toBeNull();
    await rows("UPDATE private.genuine_export_assembly_646 SET parent_deleted_at=clock_timestamp()-interval '10 minutes',last_worker_lease_until=clock_timestamp()-interval '5 minutes' WHERE export_id=$1",[e.id]);
    const other=await brand(),otherLine=await line(other),otherExport=await exportJob(other,otherLine);
    await prepare(otherExport);await begin(otherExport,locator+'-other');
    await rows('DELETE FROM public.businesses WHERE id=$1',[other.id]);
    await rows("UPDATE private.genuine_export_assembly_646 SET parent_deleted_at=clock_timestamp()-interval '10 minutes',last_worker_lease_until=clock_timestamp()-interval '5 minutes' WHERE export_id=$1",[otherExport.id]);
    const orphan=await v646('worker_claim_orphan_assembly');
    const secondOrphan=await v646('worker_claim_orphan_assembly');
    expect(orphan).toMatchObject({export_id:e.id,business_id:b.id,provider_locator:locator});
    expect(secondOrphan).toMatchObject({export_id:otherExport.id,business_id:other.id,provider_locator:locator+'-other'});
    expect(await v646('worker_orphan_assembly_cleanup',[otherExport.id,orphan.lease_token,true,true,true])).toBe(false);
    expect(await v646('worker_orphan_assembly_cleanup',[otherExport.id,secondOrphan.lease_token,true,true,true])).toBe(true);
    expect(await v646('worker_orphan_assembly_cleanup',[e.id,randomUUID(),true,true,true])).toBe(false);
    expect(await v646('worker_orphan_assembly_cleanup',[e.id,orphan.lease_token,true,false,true])).toBe(false);
    expect(await v646('worker_orphan_assembly_cleanup',[e.id,orphan.lease_token,true,true,true])).toBe(true);
    expect(await v646('worker_claim_orphan_assembly')).toBeNull();
    expect(await value('SELECT provider_locator r FROM private.genuine_export_assembly_646 WHERE export_id=$1',[e.id])).toBeNull();
  });
  it('rolls back only unused authority and refuses after durable activation or inventory deletion',async()=>{
    await expect(script(rollback)).rejects.toThrow(/durable use or activation/);
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_worker_validate_chunk_646(uuid,uuid,integer,bigint,bigint,jsonb)','EXECUTE') r")).toBe(true);
  });
});
