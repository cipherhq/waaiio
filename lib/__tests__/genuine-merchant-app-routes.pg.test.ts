/** Actual Verify HTTP handlers/worker with a full-migration disposable PG17,
 * synthetic signed-in actors, and a private in-memory Storage adapter. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { randomUUID, createHash } from 'crypto';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { VerifyStorage } from '@/lib/genuine/storage';

const url=process.env.WAAIIO_VERIFY_PR6_TEST_DATABASE_URL;
if (!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname) || !['/waaiio_verify_pr6_app_test','/waaiio_verify_pr6_corrections_retest','/waaiio_verify_pr6_app_649_receipt_test'].includes(new URL(url).pathname)) {
  throw new Error('Dedicated disposable Verify PR6 PostgreSQL17 is required');
}
const h=vi.hoisted(()=>{
  process.env.WAAIIO_VERIFY_ENABLED='true';
  process.env.WAAIIO_VERIFY_MAINTENANCE_ENABLED='true';
  process.env.TOKEN_ENCRYPTION_KEY='ab'.repeat(32);
  process.env.PROMO_HMAC_KEY='promo-key-mock-only-0000000000000';
  process.env.GENUINE_CODE_HMAC_KEY='genuine-code-key-mock-only-000000';
  process.env.GENUINE_PHONE_HMAC_KEY='genuine-phone-key-mock-only-00000';
  return {
    auth:vi.fn(),storage:vi.fn(),sign:vi.fn(async()=>({data:{signedUrl:'https://local.test/private-export'},error:null})),
    grant:vi.fn(async()=>({data:{token:'synthetic-upload-token'},error:null})),
  };
});
vi.mock('@/lib/api-auth',()=>({authenticateRequest:h.auth}));
vi.mock('@/lib/genuine/storage',async(importOriginal)=>{
  const actual=await importOriginal<typeof import('@/lib/genuine/storage')>();
  return {...actual, createVerifyStorage:()=>h.storage(),resumableUploadEndpoint:()=> 'https://example.storage.supabase.co/storage/v1/upload/resumable'};
});
import { GET, POST } from '@/app/api/genuine-check/route';
import { runBatchJob, runExportJob, runVoidJob } from '@/lib/genuine/worker';
import { VerifyStorageError } from '@/lib/genuine/storage';
import { VERIFY_EXPORTS, VERIFY_IMPORTS, importPath, exportPath } from '@/lib/genuine/service';

let db:Client;
const businesses:string[]=[];
let actor:string;
let platformAdmin:string;
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const query=async(sql:string,args:unknown[]=[]) => (await db.query(sql,args)).rows;
const value=async(sql:string,args:unknown[]=[]) => (await query(sql,args))[0].r;
const rpc=async(name:string,args:Record<string,unknown>={})=>{
  if(!/^svc_genuine_[a-z_]+_64[5689]$/.test(name) || Object.keys(args).some(key=>!/^p_[a-z0-9_]+$/.test(key))) throw new Error('Unexpected RPC');
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE service_role');
    const entries=Object.entries(args);
    const result=await value('SELECT public.'+name+'('+entries.map(([key],index)=>key+'=>$'+(index+1)).join(',')+') r',
      entries.map(([key,v])=>v==null?null:key==='p_rows'||key==='p_errors'?JSON.stringify(v):v));
    await db.query('COMMIT');
    return {data:result,error:null};
  }catch(error){
    await db.query('ROLLBACK');
    return {data:null,error:{code:(error as{code?:string}).code??'unknown'}};
  }
};
const toggle=async(enabled:boolean)=>expect(await value('SELECT private.genuine_set_rollout_649($1,$2,$3) r',[enabled,platformAdmin,'disposable app fixture'])).toMatchObject({enabled});
const service={rpc,storage:{from:()=>({createSignedUploadUrl:h.grant,createSignedUrl:h.sign})}} as unknown as SupabaseClient;
const get=(id:string,op:string,params:Record<string,string>={})=>GET(new NextRequest('https://local.test/api/genuine-check?'+new URLSearchParams({businessId:id,op,...params})));
const post=(id:string,op:string,params:Record<string,unknown>={})=>POST(new NextRequest('https://local.test/api/genuine-check',{
  method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({businessId:id,op,...params}),
}));
async function brand(grant=true,botCode?:string|null){
  const id=randomUUID(),owner=randomUUID();
  await query('INSERT INTO auth.users(id,email) VALUES($1,$2)',[owner,owner+'@pr6.test']);
  await query("INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,bot_code) VALUES($1,$2,'Verify PR6',$1::uuid::text,'NG','Addr','City','15550000001','active',$3)",[id,owner,botCode!==undefined?botCode:'V'+id.replace(/-/g,'').slice(0,18).toUpperCase()]);
  businesses.push(id);
  if(grant) expect(await value("SELECT public.admin_grant_capability($1,'genuine_check',$2,'fixture contract') r",[id,owner])).toMatchObject({success:true});
  return {id,owner};
}
async function member(b:{id:string},role:string){
  const user=randomUUID();
  await query('INSERT INTO auth.users(id,email) VALUES($1,$2)',[user,user+'@pr6.test']);
  await query("INSERT INTO business_members(business_id,user_id,email,role,status) VALUES($1,$2,$3,$4,'active')",[b.id,user,user+'@pr6.test',role]);
  return user;
}
async function line(b:{id:string}){
  const response=await post(b.id,'create_line',{product_name:'Product',code_placement:'hidden',age_check:true,best_before_precision:'month',best_before:'2028-02'});
  expect(response.status).toBe(200);
  return (await response.json()).data as string;
}
function fakeStorage(){
  const objects=new Map<string,Buffer>();
  const key=(bucket:string,path:string)=>bucket+'/'+path;
  let bytes:Buffer<ArrayBufferLike>=Buffer.alloc(0),path='',total=0;
  const storage:VerifyStorage={
    identity:async(bucket,p)=>{
      const data=objects.get(key(bucket,p)); if(!data) throw new VerifyStorageError('missing');
      return {bytes:data.length,version:'"'+sha(data)+'"'};
    },
    range:async(bucket,p,identity,start,end)=>{
      const data=objects.get(key(bucket,p));
      if(!data||data.length!==identity.bytes||'"'+sha(data)+'"'!==identity.version) throw new VerifyStorageError('changed');
      return data.subarray(start,end+1);
    },
    putPart:async(p,data)=>{objects.set(key(VERIFY_EXPORTS,p),Buffer.from(data));},
    remove:async(bucket,p)=>{objects.delete(key(bucket,p));},
    beginArtifact:async(p,size)=>{path=p;total=size;bytes=Buffer.alloc(0);return '/storage/v1/upload/resumable/disposable-test';},
    artifactOffset:async()=>bytes.length,
    appendArtifact:async(_locator,offset,data)=>{
      if(offset!==bytes.length)throw new Error('Invalid synthetic offset');
      bytes=Buffer.concat([bytes,data]);if(bytes.length===total)objects.set(key(VERIFY_EXPORTS,path),bytes);
      return bytes.length;
    },
    abortArtifact:async()=>true, unknownArtifactSessionGone:()=>false, signedImportSessionGone:()=>false,
    removeExportParts:async()=>true,
  };
  return {storage,objects,key,set:(bucket:string,p:string,data:Buffer)=>objects.set(key(bucket,p),data)};
}
describe('Verify merchant actual HTTP + worker on disposable full-replayed PostgreSQL17',()=>{
  beforeAll(async()=>{
    db=new Client({connectionString:url});await db.connect();
    expect(Number((await query('SHOW server_version_num'))[0].server_version_num)).toBeGreaterThanOrEqual(170000);
    expect(Number((await query('SHOW server_version_num'))[0].server_version_num)).toBeLessThan(180000);
    h.auth.mockImplementation(async()=>({user:{id:actor},service}));
    expect(await rpc('svc_genuine_rollout_649')).toEqual({data:false,error:null});
    platformAdmin=randomUUID();
    await query('INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES($1,$2,$3::jsonb)',[platformAdmin,platformAdmin+'@pr6.test',JSON.stringify({role:'admin'})]);
  });
  beforeEach(async()=>{
    await toggle(true);
  });
  afterEach(async()=>{
    if(businesses.length)await query('DELETE FROM public.businesses WHERE id=ANY($1)',[businesses.splice(0)]);
    await toggle(false);
    h.sign.mockClear();h.grant.mockClear();
  });
  afterAll(async()=>{await db?.end();});
  it('actual durable OFF hides HTTP authority and post-sign upload confirmation refuses delivery',async()=>{
    const b=await brand();actor=b.owner;const l=await line(b);
    const admitted=await post(b.id,'admit_batch',{lineId:l,source:'uploaded',bytes:100,rows:1,requestId:randomUUID()});
    expect(admitted.status).toBe(200);const batchId=(await admitted.json()).data.batch_id as string;
    await toggle(false);
    expect((await get(b.id,'access')).status).toBe(404);
    expect((await post(b.id,'upload_token',{lineId:l,batchId})).status).toBe(404);
    expect(h.grant).not.toHaveBeenCalled();
    await toggle(true);
    vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','false');
    try{
      expect((await get(b.id,'access')).status).toBe(404);
      expect(h.grant).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
    h.grant.mockImplementationOnce(async()=>{
      await toggle(false);
      return {data:{token:'paused-private-upload'},error:null};
    });
    const denied=await post(b.id,'upload_token',{lineId:l,batchId});
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain('paused-private-upload');
    expect(await value('SELECT upload_token_valid_until IS NOT NULL r FROM public.genuine_batch_jobs WHERE batch_id=$1',[batchId])).toBe(true);
    await toggle(true);
    expect((await post(b.id,'upload_token',{lineId:l,batchId})).status).toBe(200);
  });
  it('actual role and tenant scoped handlers deny lower roles/foreign, preserve manager line precision and locked bot-code prerequisite',async()=>{
    const b=await brand(), outsider=await brand(false),invalid=await brand(true,null);
    const manager=await member(b,'manager'),staff=await member(b,'staff');
    actor=manager; const l=await line(b);
    const list=await (await get(b.id,'lines')).json();
    expect(list.data).toMatchObject([{id:l,best_before:'2028-02-29',best_before_precision:'month',flag_threshold:2,age_check:true}]);
    expect((await post(b.id,'admit_batch',{lineId:l,source:'generated',rows:1,requestId:randomUUID()})).status).toBe(403);
    actor=staff;expect((await get(b.id,'lines')).status).toBe(403);
    actor=outsider.owner;expect((await get(b.id,'lines')).status).toBe(403);
    expect((await get(outsider.id,'lines')).status).toBe(403);
    actor=invalid.owner;const invalidLine=await line(invalid);
    const refusal=await post(invalid.id,'admit_batch',{lineId:invalidLine,source:'generated',rows:1,requestId:randomUUID()});
    expect(refusal.status).toBe(409);expect((await refusal.json()).code).toBe('bot_code_unavailable');
    expect(await value('SELECT count(*)::int r FROM public.genuine_upload_batches WHERE business_id=$1',[invalid.id])).toBe(0);
  });
  it('actual generate worker seals all rows, masked HTTP inventory and owner-only historical export after revoke',async()=>{
    const b=await brand(),other=await brand();
    const admin=await member(b,'admin');
    actor=admin;const l=await line(b);
    const requestId=randomUUID();
    const admitted=await post(b.id,'admit_batch',{lineId:l,source:'generated',rows:3,requestId});
    expect(admitted.status).toBe(200);const batchId=(await admitted.json()).data.batch_id as string;
    expect((await (await post(b.id,'admit_batch',{lineId:l,source:'generated',rows:3,requestId})).json()).data.batch_id).toBe(batchId);
    const store=fakeStorage();h.storage.mockReturnValue(store.storage);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('completed');
    const items=await (await get(b.id,'items',{lineId:l,batchId})).json();
    expect(items.data).toHaveLength(3);
    expect(items.data.every((item:Record<string,unknown>)=>typeof item.display_suffix==='string'&&!('encrypted_code' in item)&&!('normalized_code_hash' in item))).toBe(true);
    expect((await post(b.id,'request_export',{lineId:l,batchId,requestId:randomUUID()})).status).toBe(403);
    await value("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'fixture revoke') r",[b.id,b.owner]);
    actor=b.owner;
    expect((await post(b.id,'admit_batch',{lineId:l,source:'generated',rows:1,requestId:randomUUID()})).status).toBe(403);
    const requested=await post(b.id,'request_export',{lineId:l,batchId,requestId:randomUUID()});
    expect(requested.status).toBe(200);const exportId=(await requested.json()).data.export_id as string;
    expect((await get(b.id,'export_status',{lineId:l,exportId})).status).toBe(200);
    expect(await runExportJob(service,store.storage,Date.now()+30_000,false)).toBe('complete');
    const artifact=store.objects.get(store.key(VERIFY_EXPORTS,exportPath(b.id,exportId)))!;
    expect(artifact.toString().split('\r\n').filter(Boolean)).toHaveLength(4);
    expect(await value('SELECT artifact_digest r FROM public.genuine_export_jobs WHERE id=$1',[exportId])).toBe(sha(artifact));
    actor=other.owner;expect((await post(other.id,'download_export',{lineId:l,exportId})).status).toBe(403);
    expect(h.sign).not.toHaveBeenCalled();
    actor=b.owner;
    h.sign.mockImplementationOnce(async()=>{
      await toggle(false);
      return {data:{signedUrl:'https://local.test/paused-private-export'},error:null};
    });
    const paused=await post(b.id,'download_export',{lineId:l,exportId});
    expect(paused.status).toBe(403);expect(await paused.text()).not.toContain('paused-private-export');
    await toggle(true);
    const downloaded=await post(b.id,'download_export',{lineId:l,exportId});
    expect(downloaded.status).toBe(200);expect(await downloaded.json()).toEqual({data:{url:'https://local.test/private-export'}});
    expect(await value('SELECT count(*)::int r FROM public.genuine_export_link_audit WHERE export_id=$1',[exportId])).toBe(2);
  });
  it('actual maintenance continues expired batch cleanup and committed void while pausing valid generation',async()=>{
    const b=await brand();actor=b.owner;const l=await line(b);
    const admit=async()=>{
      const response=await post(b.id,'admit_batch',{lineId:l,source:'generated',rows:2,requestId:randomUUID()});
      expect(response.status).toBe(200);return (await response.json()).data.batch_id as string;
    };
    const complete=await admit();
    const store=fakeStorage();h.storage.mockReturnValue(store.storage);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('completed');
    await query("UPDATE public.genuine_batch_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[complete]);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('cleanup');
    expect((await post(b.id,'void_batch',{lineId:l,batchId:complete})).status).toBe(200);
    const expired=await admit(), valid=await admit();
    await query("UPDATE public.genuine_batch_jobs SET deadline=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[expired]);
    await toggle(false);
    expect(await runVoidJob(service,Date.now()+30_000)).toBe('complete');
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,true)).toBe('failed');
    await query("UPDATE public.genuine_batch_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[expired]);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,true)).toBe('cleanup');
    expect(await value('SELECT phase r FROM public.genuine_batch_jobs WHERE batch_id=$1',[valid])).toBe('inserting');
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,true)).toBe('idle');
    await toggle(true);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('completed');
    // A revoked tenant's admitted work is now genuinely ineligible, even
    // when the global rollout remains paused.
    const revoked=await brand();actor=revoked.owner;const revokedLine=await line(revoked);
    const response=await post(revoked.id,'admit_batch',{lineId:revokedLine,source:'generated',rows:1,requestId:randomUUID()});
    expect(response.status).toBe(200);const revokedBatch=(await response.json()).data.batch_id as string;
    await value("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'fixture revoke') r",[revoked.id,revoked.owner]);
    await toggle(false);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,true)).toBe('failed');
    expect(await value('SELECT phase r FROM public.genuine_batch_jobs WHERE batch_id=$1',[revokedBatch])).toBe('failed_cleanup');
    await query("UPDATE public.genuine_batch_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[revokedBatch]);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,true)).toBe('cleanup');
  });
  it('actual known export assembly reconciles private provider receipt across durable pause',async()=>{
    const b=await brand();actor=b.owner;const l=await line(b);
    const admitted=await post(b.id,'admit_batch',{lineId:l,source:'generated',rows:3,requestId:randomUUID()});
    const batchId=(await admitted.json()).data.batch_id as string;
    const store=fakeStorage();h.storage.mockReturnValue(store.storage);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('completed');
    const requested=await post(b.id,'request_export',{lineId:l,batchId,requestId:randomUUID()});
    expect(requested.status).toBe(200);const exportId=(await requested.json()).data.export_id as string;
    const append=store.storage.appendArtifact.bind(store.storage);
    let writes=0;
    store.storage.appendArtifact=async(...args)=>{
      writes++;const acknowledged=await append(...args);await toggle(false);return acknowledged;
    };
    expect(await runExportJob(service,store.storage,Date.now()+30_000,false)).toBe('yield');
    expect(writes).toBe(1);
    expect(await value('SELECT state r FROM public.genuine_export_jobs WHERE id=$1',[exportId])).toBe('queued');
    await query("UPDATE public.genuine_export_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[exportId]);
    expect(await runExportJob(service,store.storage,Date.now()+30_000,true)).toBe('idle');
    expect(writes).toBe(1);
    await toggle(true);
    expect(await runExportJob(service,store.storage,Date.now()+30_000,false)).toBe('complete');
    expect(writes).toBe(1);
    const artifact=store.objects.get(store.key(VERIFY_EXPORTS,exportPath(b.id,exportId)))!;
    expect(await value('SELECT artifact_digest r FROM public.genuine_export_jobs WHERE id=$1',[exportId])).toBe(sha(artifact));
  });
  it('actual known successful private POST survives durable pause and resumes the original session',async()=>{
    const b=await brand();actor=b.owner;const l=await line(b);
    const admitted=await post(b.id,'admit_batch',{lineId:l,source:'generated',rows:1,requestId:randomUUID()});
    expect(admitted.status).toBe(200);const batchId=(await admitted.json()).data.batch_id;
    const store=fakeStorage();h.storage.mockReturnValue(store.storage);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('completed');
    const requested=await post(b.id,'request_export',{lineId:l,batchId,requestId:randomUUID()});
    expect(requested.status).toBe(200);const exportId=(await requested.json()).data.export_id;
    const begin=store.storage.beginArtifact.bind(store.storage);
    let sessions=0,aborts=0;
    store.storage.beginArtifact=async(...args)=>{
      sessions++;const locator=await begin(...args);await toggle(false);return locator;
    };
    store.storage.abortArtifact=async()=>{aborts++;return true;};
    let receipt:Record<string,unknown>|undefined;
    const captureReceipt={...service,rpc:async(name:string,args:Record<string,unknown>)=>{
      if(name==='svc_genuine_worker_record_assembly_receipt_649') receipt=args;
      return rpc(name,args);
    }} as unknown as SupabaseClient;
    expect(await runExportJob(captureReceipt,store.storage,Date.now()+30_000,false)).toBe('yield');
    expect({sessions,aborts}).toEqual({sessions:1,aborts:0});
    expect(receipt).toBeDefined();
    expect(await value('SELECT provider_locator r FROM private.genuine_export_assembly_646 WHERE export_id=$1',[exportId])).toBe('/storage/v1/upload/resumable/disposable-test');
    const job=(await query('SELECT state,lease_token FROM public.genuine_export_jobs WHERE id=$1',[exportId]))[0];
    expect(job.state).toBe('queued');
    expect(await rpc('svc_genuine_worker_export_fail_649',{p_export_id:exportId,p_token:job.lease_token,p_maintenance_only:false})).toEqual({data:false,error:null});
    expect(await rpc('svc_genuine_worker_record_assembly_receipt_649',{...receipt,p_token:randomUUID()})).toEqual({data:false,error:null});
    await query("UPDATE public.genuine_export_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[exportId]);
    expect(await runExportJob(service,store.storage,Date.now()+30_000,true)).toBe('idle');
    await toggle(true);
    // The manifest read itself must be fenced. Resuming the rollout before
    // returning its null response cannot turn an authorization denial into corruption.
    let fenced=false;
    const intermittent={...service,rpc:async(name:string,args:Record<string,unknown>)=>{
      if(name==='svc_genuine_worker_export_parts_649'&&!fenced){
        fenced=true;await toggle(false);const result=await rpc(name,args);await toggle(true);
        expect(result).toEqual({data:null,error:null});return result;
      }
      return rpc(name,args);
    }} as unknown as SupabaseClient;
    expect(await runExportJob(intermittent,store.storage,Date.now()+30_000,false)).toBe('yield');
    expect(fenced).toBe(true);
    expect(await value('SELECT state r FROM public.genuine_export_jobs WHERE id=$1',[exportId])).toBe('queued');
    await query("UPDATE public.genuine_export_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[exportId]);
    expect(await runExportJob(service,store.storage,Date.now()+30_000,false)).toBe('complete');
    expect({sessions,aborts}).toEqual({sessions:1,aborts:0});
    const artifact=store.objects.get(store.key(VERIFY_EXPORTS,exportPath(b.id,exportId)))!;
    expect(await value('SELECT artifact_digest r FROM public.genuine_export_jobs WHERE id=$1',[exportId])).toBe(sha(artifact));
  });
  it('actual prepared but unsent export is resumed without a duplicate prepare or provider dispatch',async()=>{
    const b=await brand();actor=b.owner;const l=await line(b);
    const admitted=await post(b.id,'admit_batch',{lineId:l,source:'generated',rows:1,requestId:randomUUID()});
    expect(admitted.status).toBe(200);const batchId=(await admitted.json()).data.batch_id;
    const store=fakeStorage();h.storage.mockReturnValue(store.storage);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('completed');
    const requested=await post(b.id,'request_export',{lineId:l,batchId,requestId:randomUUID()});
    expect(requested.status).toBe(200);const exportId=(await requested.json()).data.export_id;
    const begin=store.storage.beginArtifact.bind(store.storage);
    let sessions=0,prepares=0;
    store.storage.beginArtifact=async(...args)=>{sessions++;return begin(...args);};
    const pauseAfterPrepare={...service,rpc:async(name:string,args:Record<string,unknown>)=>{
      const result=await rpc(name,args);
      if(name==='svc_genuine_worker_prepare_assembly_649'){prepares++;await toggle(false);}
      return result;
    }} as unknown as SupabaseClient;
    expect(await runExportJob(pauseAfterPrepare,store.storage,Date.now()+30_000,false)).toBe('yield');
    expect({sessions,prepares}).toEqual({sessions:0,prepares:1});
    const intent=(await query('SELECT provider_attempt_started_at,provider_dispatched_at FROM private.genuine_export_assembly_646 WHERE export_id=$1',[exportId]))[0];
    expect(intent.provider_attempt_started_at).not.toBeNull();expect(intent.provider_dispatched_at).toBeNull();
    await query("UPDATE public.genuine_export_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[exportId]);
    expect(await runExportJob(service,store.storage,Date.now()+30_000,true)).toBe('idle');
    await toggle(true);
    expect(await runExportJob(pauseAfterPrepare,store.storage,Date.now()+30_000,false)).toBe('complete');
    expect({sessions,prepares}).toEqual({sessions:1,prepares:1});
  });
  it('actual dispatch with genuinely uncertain provider POST never starts another session after pause',async()=>{
    const b=await brand();actor=b.owner;const l=await line(b);
    const admitted=await post(b.id,'admit_batch',{lineId:l,source:'generated',rows:1,requestId:randomUUID()});
    expect(admitted.status).toBe(200);const batchId=(await admitted.json()).data.batch_id;
    const store=fakeStorage();h.storage.mockReturnValue(store.storage);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('completed');
    const requested=await post(b.id,'request_export',{lineId:l,batchId,requestId:randomUUID()});
    expect(requested.status).toBe(200);const exportId=(await requested.json()).data.export_id;
    const begin=store.storage.beginArtifact.bind(store.storage);
    let sessions=0,aborts=0;
    store.storage.beginArtifact=async(...args)=>{sessions++;await begin(...args);await toggle(false);throw new VerifyStorageError('unavailable');};
    store.storage.abortArtifact=async()=>{aborts++;return true;};
    await expect(runExportJob(service,store.storage,Date.now()+30_000,false)).rejects.toThrow('Verify storage unavailable');
    expect({sessions,aborts}).toEqual({sessions:1,aborts:0});
    const intent=(await query('SELECT provider_dispatched_at,provider_locator FROM private.genuine_export_assembly_646 WHERE export_id=$1',[exportId]))[0];
    expect(intent.provider_dispatched_at).not.toBeNull();expect(intent.provider_locator).toBeNull();
    await query("UPDATE public.genuine_export_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[exportId]);
    expect(await runExportJob(service,store.storage,Date.now()+30_000,true)).toBe('idle');
    await toggle(true);
    expect(await runExportJob(service,store.storage,Date.now()+30_000,false)).toBe('failed');
    expect({sessions,aborts}).toEqual({sessions:1,aborts:0});
    expect(store.objects.has(store.key(VERIFY_EXPORTS,exportPath(b.id,exportId)))).toBe(false);
  });
  it('actual valid immutable uploaded source passes both hash checkpoints and publishes only completed masked inventory',async()=>{
    const b=await brand();actor=b.owner;const l=await line(b);
    const store=fakeStorage();h.storage.mockReturnValue(store.storage);
    const source=Buffer.from('code\r\n"ABC-234567890"\r\nDEF987654321\n');
    expect((await post(b.id,'admit_batch',{lineId:l,source:'uploaded',bytes:0,rows:2,requestId:randomUUID()})).status).toBe(400);
    expect(await value('SELECT count(*)::int r FROM public.genuine_upload_batches WHERE business_id=$1',[b.id])).toBe(0);
    const admitted=await post(b.id,'admit_batch',{lineId:l,source:'uploaded',bytes:source.length,rows:2,requestId:randomUUID()});
    expect(admitted.status).toBe(200);const batchId=(await admitted.json()).data.batch_id as string;
    expect((await post(b.id,'upload_token',{lineId:l,batchId})).status).toBe(200);
    expect((await (await get(b.id,'batch_status',{lineId:l,batchId})).json()).data).toMatchObject({id:batchId,phase:'awaiting_upload'});
    store.set(VERIFY_IMPORTS,importPath(b.id,batchId),source);
    expect((await post(b.id,'finalize_upload',{lineId:l,batchId,bytes:source.length,digest:sha(source)})).status).toBe(200);
    expect((await get(b.id,'items',{lineId:l,batchId})).status).toBe(403);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('completed');
    const actual=(await (await get(b.id,'items',{lineId:l,batchId})).json()).data;
    expect(actual.map((item:{display_suffix:string})=>item.display_suffix).sort()).toEqual(['4321','7890']);
    expect(actual.every((item:Record<string,unknown>)=>!('encrypted_code' in item)&&!('normalized_code_hash' in item))).toBe(true);
    const checkpoints=await query('SELECT scan_hash_digest,insert_hash_digest FROM public.genuine_batch_jobs WHERE batch_id=$1',[batchId]);
    expect(checkpoints).toEqual([{scan_hash_digest:sha(source),insert_hash_digest:sha(source)}]);
    // Signed TUS lifetime not certified in this provider mock, so the raw
    // source remains pending verified cleanup rather than falsely deleted.
    expect(store.objects.has(store.key(VERIFY_IMPORTS,importPath(b.id,batchId)))).toBe(true);
  });
  it('actual signed admission/finalization and two-pass worker detect invalid rows before publication, preserve first hash checkpoint',async()=>{
    const b=await brand();actor=b.owner;const l=await line(b);
    const store=fakeStorage();h.storage.mockReturnValue(store.storage);
    const source=Buffer.from('code\n'+ 'Z'.repeat(1024*1024+17)+'\nABC234567890\nABC-234567890\nwrong\n');
    const admitted=await post(b.id,'admit_batch',{lineId:l,source:'uploaded',bytes:source.length,rows:4,requestId:randomUUID()});
    expect(admitted.status).toBe(200);const batchId=(await admitted.json()).data.batch_id as string;
    const signed=await post(b.id,'upload_token',{lineId:l,batchId});
    expect(signed.status).toBe(200);expect(h.grant).toHaveBeenCalledWith(importPath(b.id,batchId),{upsert:false});
    store.set(VERIFY_IMPORTS,importPath(b.id,batchId),source);
    const finalized=await post(b.id,'finalize_upload',{lineId:l,batchId,bytes:source.length,digest:sha(source)});
    expect(finalized.status).toBe(200);
    expect(await runBatchJob(service,store.storage,Date.now()+30_000,false)).toBe('failed');
    const batches=await (await get(b.id,'batches',{lineId:l})).json();
    expect(batches.data).toMatchObject([{id:batchId,status:'failed',error_count:3,error_rows:[{row:1,reason:'invalid_csv'},{row:3,reason:'duplicate_code'},{row:4,reason:'invalid_code'}]}]);
    expect(await value('SELECT count(*)::int r FROM public.genuine_item_codes WHERE batch_id=$1',[batchId])).toBe(0);
    expect((await get(b.id,'items',{lineId:l,batchId})).status).toBe(403);
  });
  it('actual M648 discard crosses multiple real leases, rejects stale version/lease, and preserves next row ordinals',async()=>{
    const b=await brand();actor=b.owner;const l=await line(b);
    const store=fakeStorage();h.storage.mockReturnValue(store.storage);
    const source=Buffer.from('code\n"'+ 'Z'.repeat(2*1024*1024+17)+'"\r\nABC234567890\nABC-234567890\nwrong\n');
    const admitted=await post(b.id,'admit_batch',{lineId:l,source:'uploaded',bytes:source.length,rows:4,requestId:randomUUID()});
    expect(admitted.status).toBe(200);const batchId=(await admitted.json()).data.batch_id as string;
    expect((await post(b.id,'upload_token',{lineId:l,batchId})).status).toBe(200);
    store.set(VERIFY_IMPORTS,importPath(b.id,batchId),source);
    expect((await post(b.id,'finalize_upload',{lineId:l,batchId,bytes:source.length,digest:sha(source)})).status).toBe(200);

    const realNow=Date.now.bind(Date);let now=realNow();
    const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
    const originalRange=store.storage.range.bind(store.storage);
    store.storage.range=async(...args)=>{now+=500;return originalRange(...args);};
    const context=async()=>(await query(`SELECT lease_token,object_version,scan_cursor,scan_byte,scan_error_count,scan_hash_offset,
      discard_record_start,discard_offset,discard_state,discard_reason,scan_hash_digest FROM public.genuine_batch_jobs WHERE batch_id=$1`,[batchId]))[0];
    const expire=()=>query("UPDATE public.genuine_batch_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[batchId]);
    const attempt=(row:Record<string,unknown>,leaseToken:unknown,version:unknown)=>rpc('svc_genuine_worker_discard_progress_649',{
      p_batch_id:batchId,p_token:leaseToken,p_object_version:version,p_record_start:Number(row.discard_record_start),
      p_expected_offset:Number(row.discard_offset),p_next_offset:Number(row.discard_offset)+1,
      p_expected_state:row.discard_state,p_parser_state:row.discard_state,p_reason:'invalid_csv',
      p_boundary:false,p_terminal_structure:false,
    });
    try{
      expect(await runBatchJob(service,store.storage,now+1800,false)).toBe('yield');
      const first=await context();
      expect(first).toMatchObject({scan_cursor:0,scan_error_count:0,discard_state:'quoted',discard_reason:'invalid_csv'});
      expect(Number(first.scan_byte)).toBe(5);
      expect(Number(first.scan_hash_offset)).toBe(0);
      expect(Number(first.discard_offset)).toBeGreaterThan(5);
      expect((await attempt(first,first.lease_token,'wrong-version')).data).toMatchObject({advanced:false});
      expect((await context()).discard_offset).toBe(first.discard_offset);

      await toggle(false);
      const staleFailure=await rpc('svc_genuine_worker_fail_batch_649',{
        p_batch_id:batchId,p_token:first.lease_token,p_reason:'object_changed',p_error_count:0,p_errors:null,p_maintenance_only:false,
      });
      expect(staleFailure).toEqual({data:false,error:null});
      await expire();now=realNow();
      const paused=await context();
      const rangeAt=now;
      expect(await runBatchJob(service,store.storage,now+1200,true)).toBe('idle');
      expect(await runBatchJob(service,store.storage,now+1200,false)).toBe('idle');
      expect(now).toBe(rangeAt);
      expect(await context()).toEqual(paused);
      await toggle(true);
      expect(await runBatchJob(service,store.storage,now+1200,false)).toBe('yield');
      const second=await context();
      expect(second.lease_token).not.toBe(first.lease_token);
      expect(Number(second.discard_offset)).toBeGreaterThan(Number(first.discard_offset));
      expect(second.scan_cursor).toBe(0);expect(Number(second.scan_hash_offset)).toBe(0);
      expect((await attempt(second,first.lease_token,second.object_version)).data).toMatchObject({advanced:false});
      expect((await context()).discard_offset).toBe(second.discard_offset);
      let result='yield';let leases=2;
      while(result==='yield'&&leases<30){
        await expire();now=realNow();
        result=await runBatchJob(service,store.storage,now+1600,false);
        leases++;
      }
      expect(leases).toBeGreaterThan(2);expect(result).toBe('failed');
      const final=await context();
      expect(final).toMatchObject({scan_cursor:4,scan_error_count:3,discard_offset:null,scan_hash_digest:sha(source)});
    }finally{clock.mockRestore();}
    const status=(await (await get(b.id,'batch_status',{lineId:l,batchId})).json()).data;
    expect(status).toMatchObject({id:batchId,status:'failed',error_count:3,error_rows:[
      {row:1,reason:'invalid_csv'},{row:3,reason:'duplicate_code'},{row:4,reason:'invalid_code'},
    ]});
    expect(await value('SELECT count(*)::int r FROM public.genuine_item_codes WHERE batch_id=$1',[batchId])).toBe(0);
  });

});
