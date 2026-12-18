/** M648 raw-free invalid CSV discard checkpoints on full-replay disposable PG17. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url=process.env.GENUINE_DISCARD_648_TEST_DATABASE_URL;
if(!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname!=='/waaiio_genuine_discard_648_test') throw new Error('Dedicated disposable PG17 required');
const migration=readFileSync('supabase/migrations/648_genuine_invalid_record_checkpoint.sql','utf8');
const rollback=readFileSync('docs/ops/648-genuine-invalid-record-checkpoint-rollback.sql','utf8');
let db:Client;
const businesses:string[]=[];
type Brand={id:string;owner:string};
const hex=()=>randomBytes(32).toString('hex');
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
const v648=(name:string,args:unknown[]=[])=>svc(648,name,args);
const outcome=async(p:Promise<unknown>)=>{try{await p;return 'ok';}catch(e){return (e as {code?:string}).code;}};
async function script(sql:string){try{await db.query(sql);}catch(error){await db.query('ROLLBACK');throw error;}}
async function brand():Promise<Brand>{
  const id=randomUUID(),owner=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[owner,owner+'@m648.test']);
  await rows("INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,bot_code) VALUES($1,$2,'Verify M648',$1::uuid::text,'NG','Addr','City','15550000001','active',$3)",[id,owner,'V'+id.replace(/-/g,'').slice(0,18).toUpperCase()]);
  businesses.push(id);
  expect(await value("SELECT public.admin_grant_capability($1,'genuine_check',$2,'fixture contract') r",[id,owner])).toMatchObject({success:true});
  return {id,owner};
}
const line=(b:Brand)=>v645('create_line',[b.id,b.owner,'Sample product','Lot A',null,null,'2027-06-30','day',null,'hidden',null,false]);
const admit=(b:Brand,l:string,n:number,source='uploaded')=>v646('admit_batch',[b.id,l,b.owner,randomUUID(),source,n]);
async function claim(batch:string){
  const a=await v645('worker_claim_batch');expect(a.batch_id).toBe(batch);return a.lease_token as string;
}
async function uploaded(b:Brand,l:string,n:number,bytes=256){
  const a=await admit(b,l,n),digest=hex(),version='immutable-source-v1';
  expect(await v646('upload_grant',[b.id,l,a.batch_id,b.owner])).not.toBeNull();
  expect(await v645('finalize_upload',[b.id,l,a.batch_id,b.owner,bytes,digest,version])).toBe(true);
  return {id:a.batch_id as string,token:await claim(a.batch_id),digest,version,bytes};
}
type Upload=Awaited<ReturnType<typeof uploaded>>;
type Mode='unquoted'|'quoted'|'after_quote'|'cr';
const context=(a:Upload)=>v648('worker_batch_context',[a.id,a.token]);
const scan=(a:Upload,cursor:number,byte:number,next:number,rs:unknown[]=[])=>v648('worker_validate_chunk',[a.id,a.token,cursor,byte,next,JSON.stringify(rs)]);
const header=(a:Upload)=>scan(a,0,0,6);
const finish=(a:Upload)=>v648('worker_finish_validation',[a.id,a.token,a.digest]);
const hashCheckpoint=(a:Upload,from:number,to:number,state:string|null,digest:string|null)=>v646('worker_source_hash_checkpoint',[a.id,a.token,'validating',a.version,from,to,state,digest]);
const discard=(a:Upload,start:number,expected:number,next:number,prior:Mode|null,mode:Mode,boundary=false,terminal=false,reason='invalid_csv')=>
  v648('worker_discard_progress',[a.id,a.token,a.version,start,expected,next,prior,mode,reason,boundary,terminal]);
const row=(n:number)=>({row_number:n,item_hash:hex(),promo_hash:hex()});
const status=async(a:Upload)=>(await rows('SELECT status,error_count,error_rows,failure_reason FROM genuine_upload_batches WHERE id=$1',[a.id]))[0];

describe('M648 resumable invalid CSV record discard (real PG17)',()=>{
  beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();const v=Number((await rows('SHOW server_version_num'))[0].server_version_num);expect(v).toBeGreaterThanOrEqual(170000);expect(v).toBeLessThan(180000);});
  afterEach(async()=>{
    if(businesses.length){
      const ids=businesses.splice(0);
      await rows('DELETE FROM public.businesses WHERE id=ANY($1)',[ids]);
      await rows('DELETE FROM private.genuine_import_cleanup_646 WHERE business_id=ANY($1)',[ids]);
      await rows('DELETE FROM private.genuine_export_assembly_646 WHERE business_id=ANY($1)',[ids]);
    }
  });
  afterAll(async()=>{await db?.end();});

  it('pristine rollback restores exact predecessor service grants and blocks M646 rollback while dependent M648 exists',async()=>{
    const before=await value("SELECT count(*)::integer r FROM pg_proc WHERE proname LIKE '%_648'");
    expect(before).toBe(9);
    await expect(script(readFileSync('docs/ops/646-genuine-worker-checkpoints-rollback.sql','utf8'))).rejects.toThrow();
    await script(rollback);
    for(const [name,sig] of [['worker_batch_context','uuid,uuid'],['worker_validate_chunk','uuid,uuid,integer,bigint,bigint,jsonb'],['worker_finish_validation','uuid,uuid,text']])
      for(const prefix of ['public.svc_genuine_','private.genuine_service_']) expect(await value("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[`${prefix}${name}_646(${sig})`])).toBe(true);
    await script(migration);await script(migration);
    expect(await value("SELECT count(*)::integer r FROM pg_proc WHERE proname LIKE '%_648'")).toBe(before);
  });
  it('limits four named pairs to service, denies direct state and retires both obsolete validation call surfaces',async()=>{
    const fs=await rows("SELECT n.nspname,p.oid::regprocedure::text signature,p.prosecdef,p.proconfig,pg_get_userbyid(p.proowner) owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.proname LIKE 'svc_genuine_%_648' OR p.proname LIKE 'genuine_service_%_648'");
    expect(fs).toHaveLength(8);
    for(const f of fs){
      expect(f).toMatchObject({owner:'postgres',prosecdef:f.nspname==='private',proconfig:['search_path=""']});
      expect(await value("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[f.signature])).toBe(true);
      for(const r of ['anon','authenticated'])expect(await value("SELECT has_function_privilege($1,$2,'EXECUTE') r",[r,f.signature])).toBe(false);
    }
    for(const [name,sig] of [['worker_batch_context','uuid,uuid'],['worker_validate_chunk','uuid,uuid,integer,bigint,bigint,jsonb'],['worker_finish_validation','uuid,uuid,text']])
      for(const prefix of ['public.svc_genuine_','private.genuine_service_']) expect(await value("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[`${prefix}${name}_646(${sig})`])).toBe(false);
    expect(await outcome(v646('worker_validate_chunk',[randomUUID(),randomUUID(),0,0,10,'[]']))).toBe('42501');
    expect(await outcome(asRole('service_role','SELECT private.genuine_service_worker_finish_validation_646($1,$2,$3) r',[randomUUID(),randomUUID(),hex()]))).toBe('42501');
    expect(await outcome(asRole('service_role','SELECT count(*) r FROM public.genuine_batch_jobs'))).toBe('42501');
    expect(await outcome(asRole('service_role','SELECT private.genuine_discard_unused_648() r'))).toBe('42501');
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_worker_source_hash_checkpoint_646(uuid,uuid,text,text,bigint,bigint,text,text)','EXECUTE') r")).toBe(true);
  });
  it('refuses discard before header, wrong source, unrecognized mode or reason, and stale or foreign lease',async()=>{
    const b=await brand(),l=await line(b),a=await uploaded(b,l,2);
    expect(await discard(a,0,0,100,null,'quoted')).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await header(a)).toMatchObject({advanced:true});
    expect(await discard({...a,version:'changed'},6,6,20,null,'quoted')).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await discard({...a,token:randomUUID()},6,6,20,null,'quoted')).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await discard(a,6,6,20,null,'quoted',false,false,'invalid_code')).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await v648('worker_discard_progress',[a.id,a.token,a.version,6,6,20,null,'raw_record','invalid_csv',false,false])).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    const f=await brand(),fa=await uploaded(f,await line(f),1);await header(fa);
    expect(await discard({...fa,token:a.token},6,6,20,null,'quoted')).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await context(a)).toMatchObject({scan_byte:6,scan_cursor:0,scan_error_count:0,discard_record_start:null});
    expect(await context(fa)).toMatchObject({scan_byte:6,scan_cursor:0,discard_record_start:null});
  });
  it('persists only finite partial offsets and mode; scan bytes, row count and errors stay committed at record start',async()=>{
    const b=await brand(),a=await uploaded(b,await line(b),2,512);await header(a);
    expect(await discard(a,6,6,128,null,'quoted')).toEqual({advanced:true,state:'discarding'});
    expect(await context(a)).toMatchObject({scan_byte:6,scan_cursor:0,scan_error_count:0,scan_errors:[],discard_record_start:6,discard_offset:128,discard_state:'quoted',discard_reason:'invalid_csv'});
    expect(await scan(a,0,6,130,[row(1)])).toMatchObject({advanced:false,error:'discard_in_progress'});
    expect(await finish(a)).toEqual({state:'stale'});
    expect(await hashCheckpoint(a,0,64,hex(),null)).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await discard(a,6,128,512,'quoted','quoted')).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await value('SELECT count(*)::integer r FROM genuine_validation_rows WHERE batch_id=$1',[a.id])).toBe(0);
    expect(await status(a)).toMatchObject({status:'validating',error_count:0,error_rows:null});
  });
  it('resumes a capped-size invalid record across fresh leases and commits exactly one boundary ordinal',async()=>{
    const b=await brand(),a=await uploaded(b,await line(b),2,1_290_000_000);await header(a);
    expect(await discard(a,6,6,262150,null,'quoted')).toEqual({advanced:true,state:'discarding'});
    await rows("UPDATE genuine_batch_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[a.id]);
    const t=await claim(a.id);expect(t).not.toBe(a.token);
    expect(await discard(a,6,262150,524294,'quoted','quoted')).toMatchObject({advanced:false,error:'stale_worker'});
    const reclaimed={...a,token:t};
    expect(await discard(reclaimed,6,262150,524294,'unquoted','quoted')).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await discard(reclaimed,6,262149,524294,'quoted','quoted')).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await discard(reclaimed,6,262150,524294,'quoted','quoted')).toMatchObject({advanced:true,state:'discarding'});
    // Simulate later bounded worker leases reaching a very large byte position;
    // no source data or provider calls are involved in this SQL test.
    expect(await discard(reclaimed,6,524294,1_289_999_999,'quoted','after_quote')).toMatchObject({advanced:true,state:'discarding'});
    expect(await discard(reclaimed,6,1_289_999_999,1_290_000_000,'after_quote','after_quote',true)).toMatchObject({advanced:true,state:'record_committed'});
    expect(await context(reclaimed)).toMatchObject({scan_cursor:1,scan_byte:1_290_000_000,scan_error_count:1,scan_errors:[{row:1,reason:'invalid_csv'}],discard_record_start:null,discard_offset:null,discard_state:null});
    expect(await discard(reclaimed,6,1_289_999_999,1_290_000_000,'after_quote','after_quote',true)).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await hashCheckpoint(reclaimed,0,64,hex(),null)).toMatchObject({advanced:true});
    expect(await context(reclaimed)).toMatchObject({scan_hash_offset:64,scan_hash_verified:false});
  });
  it('persisted CR allows zero-byte boundary without consuming next valid row; repeated boundary is stale',async()=>{
    const b=await brand(),a=await uploaded(b,await line(b),3,128);await header(a);
    expect(await discard(a,6,6,40,null,'cr')).toEqual({advanced:true,state:'discarding'});
    expect(await discard(a,6,40,60,'cr','quoted')).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await discard(a,6,40,42,'cr','unquoted',true)).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await discard(a,6,40,40,'cr','cr',true)).toEqual({advanced:true,state:'record_committed'});
    expect(await context(a)).toMatchObject({scan_byte:40,scan_cursor:1,scan_error_count:1,discard_offset:null});
    expect(await discard(a,6,40,40,'cr','cr',true)).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await scan(a,1,40,128,[row(2)])).toMatchObject({advanced:true});
    expect(await value('SELECT row_number r FROM genuine_validation_rows WHERE batch_id=$1',[a.id])).toBe(2);
    expect(await hashCheckpoint(a,0,128,null,a.digest)).toMatchObject({advanced:true});
    expect(await finish(a)).toEqual({state:'failed'});
    expect(await status(a)).toMatchObject({status:'failed',error_count:1,error_rows:[{row:1,reason:'invalid_csv'}]});
  });
  it('persisted CRLF consumes exactly one additional byte and allows following record',async()=>{
    const b=await brand(),a=await uploaded(b,await line(b),2,128);await header(a);
    expect(await discard(a,6,6,40,null,'cr')).toMatchObject({advanced:true});
    expect(await discard(a,6,40,41,'cr','cr',true)).toEqual({advanced:true,state:'record_committed'});
    expect(await scan(a,1,41,128,[row(2)])).toMatchObject({advanced:true});
    expect(await context(a)).toMatchObject({scan_cursor:2,scan_byte:128,scan_error_count:1});
  });
  it('unclosed quoted terminal structure records only next known ordinal and does not claim a complete boundary',async()=>{
    const b=await brand(),a=await uploaded(b,await line(b),3,128);await header(a);
    expect(await scan(a,0,6,20,[{row_number:1,reason:'invalid_code'}])).toMatchObject({advanced:true});
    expect(await discard(a,20,20,64,null,'quoted')).toMatchObject({advanced:true});
    expect(await discard(a,20,64,100,'quoted','quoted',false,true)).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await discard(a,20,64,128,'quoted','after_quote',false,true)).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await discard(a,20,64,128,'quoted','quoted',false,true)).toEqual({advanced:true,state:'failed'});
    expect(await context(a)).toMatchObject({phase:'failed_cleanup',scan_cursor:1,scan_byte:20,scan_error_count:2,
      scan_errors:[{row:1,reason:'invalid_code'},{row:2,reason:'invalid_csv'}],discard_offset:null,discard_record_start:null});
    expect(await status(a)).toEqual({status:'failed',error_count:2,error_rows:[{row:1,reason:'invalid_code'},{row:2,reason:'invalid_csv'}],failure_reason:'invalid_csv_structure'});
  });
  it('known EOF after closing quote commits one row, then full immutable hash proof precedes validation failure',async()=>{
    const b=await brand(),a=await uploaded(b,await line(b),2,128);await header(a);
    expect(await discard(a,6,6,64,null,'quoted')).toMatchObject({advanced:true});
    expect(await discard(a,6,64,128,'quoted','quoted',true)).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await discard(a,6,64,128,'quoted','after_quote',true)).toEqual({advanced:true,state:'record_committed'});
    expect(await finish(a)).toEqual({state:'stale'});
    expect(await hashCheckpoint(a,0,128,null,a.digest)).toMatchObject({advanced:true});
    expect(await finish(a)).toEqual({state:'failed'});
    expect(await status(a)).toMatchObject({error_count:1,error_rows:[{row:1,reason:'invalid_csv'}]});
  });
  it('preserves row-limit authority at the absolute cap and when a discarded row is beyond reservation',async()=>{
    const b=await brand(),a=await uploaded(b,await line(b),1,128);await header(a);
    expect(await scan(a,0,6,20,[row(1)])).toMatchObject({advanced:true});
    expect(await discard(a,20,20,64,null,'unquoted')).toMatchObject({advanced:true});
    expect(await discard(a,20,64,128,'unquoted','unquoted',true)).toMatchObject({advanced:true,state:'record_committed'});
    expect(await context(a)).toMatchObject({scan_cursor:2,scan_error_count:1,scan_errors:[{row:2,reason:'row_limit'}]});
    const other=await brand(),cap=await uploaded(other,await line(other),1,128);await header(cap);
    await rows('UPDATE genuine_batch_jobs SET scan_cursor=5000000,scan_byte=64 WHERE batch_id=$1',[cap.id]);
    expect(await discard(cap,64,64,100,null,'quoted')).toMatchObject({advanced:false,error:'invalid_checkpoint'});
    expect(await scan(cap,5000000,64,128,[{row_number:5000001,reason:'row_limit'}])).toMatchObject({advanced:true,state:'failed'});
    expect(await status(cap)).toMatchObject({error_count:1,error_rows:[{row:5000001,reason:'row_limit'}]});
  });
  it('contract revocation fences partial progress and ordinary worker failure can clean without counting a guessed row',async()=>{
    const b=await brand(),a=await uploaded(b,await line(b),2,128);await header(a);
    expect(await discard(a,6,6,64,null,'quoted')).toMatchObject({advanced:true});
    await value("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'fixture revoke') r",[b.id,b.owner]);
    expect(await discard(a,6,64,100,'quoted','after_quote',true)).toMatchObject({advanced:false,error:'stale_worker'});
    expect(await v645('worker_fail_batch',[a.id,a.token,'authority_or_deadline',0,null])).toBe(true);
    expect(await status(a)).toMatchObject({status:'failed',error_count:0,error_rows:null});
    expect(await context(a)).toMatchObject({phase:'failed_cleanup',scan_cursor:0,scan_byte:6,scan_error_count:0,discard_offset:64});
  });
  it('duplicate concurrent boundary CAS commits the invalid ordinal once and leaves no discarded checkpoint',async()=>{
    const b=await brand(),a=await uploaded(b,await line(b),2,128);await header(a);
    await discard(a,6,6,64,null,'unquoted');
    const other=new Client({connectionString:url});await other.connect();
    const params=[a.id,a.token,a.version,6,64,100,'unquoted','unquoted','invalid_csv',true,false];
    try{
      await db.query('BEGIN');await db.query('SET LOCAL ROLE service_role');
      expect(await value('SELECT public.svc_genuine_worker_discard_progress_648($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) r',params)).toEqual({advanced:true,state:'record_committed'});
      await other.query('BEGIN');await other.query('SET LOCAL ROLE service_role');
      const otherPid=(await other.query('SELECT pg_backend_pid() n')).rows[0].n;
      const mainPid=await value('SELECT pg_backend_pid() r');
      const blocked=other.query('SELECT public.svc_genuine_worker_discard_progress_648($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) r',params);
      let waiting=false;
      for(let i=0;i<200;i++){
        if(await value('SELECT $2::integer=ANY(pg_blocking_pids($1)) r',[otherPid,mainPid])){waiting=true;break;}
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      expect(waiting).toBe(true);
      await db.query('COMMIT');
      expect((await blocked).rows[0].r).toMatchObject({advanced:false,error:'stale_worker'});
      await other.query('COMMIT');
      expect(await context(a)).toMatchObject({scan_cursor:1,scan_error_count:1,discard_offset:null,scan_errors:[{row:1,reason:'invalid_csv'}]});
    }finally{await db.query('ROLLBACK');await other.query('ROLLBACK');await other.end();}
  });
  it('rollback refuses durable actual use even after fixtures have been deleted',async()=>{
    await expect(script(rollback)).rejects.toThrow(/durable use or activation/);
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_worker_discard_progress_648(uuid,uuid,text,bigint,bigint,bigint,text,text,text,boolean,boolean)','EXECUTE') r")).toBe(true);
  });
});
