/** M641 Verify worker/storage/cutoff authority on a dedicated full replay PG17.
 * Only the disposable migration owner invokes private inert authority. There
 * are no public or service admission grants in this migration.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url=process.env.GENUINE_BATCH_AUTHORITY_641_TEST_DATABASE_URL;
if(!url) throw new Error('GENUINE_BATCH_AUTHORITY_641_TEST_DATABASE_URL required');
const parsed=new URL(url);
if(!['localhost','127.0.0.1'].includes(parsed.hostname)||parsed.pathname!=='/waaiio_genuine_batch_authority_641_test'){
  throw new Error('Dedicated disposable PG17 database required');
}
const migration=readFileSync('supabase/migrations/641_genuine_code_batch_authority.sql','utf8');
const rollback=readFileSync('docs/ops/641-genuine-code-batch-authority-rollback.sql','utf8');
const catalogSql=readFileSync('scripts/release-v3/catalog-v3.sql','utf8');
let db:Client;
const businesses:string[]=[];
const rows=async(sql:string,args:unknown[]=[],c=db)=>(await c.query(sql,args)).rows;
const one=async(sql:string,args:unknown[]=[],c=db)=>(await rows(sql,args,c))[0];
const value=async(sql:string,args:unknown[]=[],c=db)=>(await one(sql,args,c)).r;
const hash=()=>createHash('sha256').update(randomUUID()).digest('hex');
type Brand={id:string;owner:string};
type Code={row_number:number;item_hash:string;promo_hash:string;encrypted_code:string;display_suffix:string};
function code(row:number):Code{return {row_number:row,item_hash:hash(),promo_hash:hash(),encrypted_code:'v1:fixture-ciphertext',display_suffix:'N2WF'};}
function scratch(c:Code){return {row_number:c.row_number,item_hash:c.item_hash,promo_hash:c.promo_hash};}
async function brand(grant=true):Promise<Brand>{
  const id=randomUUID(),owner=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[owner,owner+'@m641.test']);
  await rows("INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,bot_code) VALUES($1,$2,'Verify M641',$1::uuid::text,'NG','Addr','City','15550000001','active',$3)",[id,owner,'V'+id.replace(/-/g,'').slice(0,18).toUpperCase()]);
  businesses.push(id);
  if(grant)expect((await value("SELECT public.admin_grant_capability($1,'genuine_check',$2,'fixture contract') r",[id,owner])).success).toBe(true);
  return {id,owner};
}
const line=(b:Brand,actor=b.owner,placement='hidden',threshold:number|null=null,date:string|null=null,precision:string|null=null)=>
  value("SELECT private.genuine_create_line_641($1,$2,'Sample product','B001',NULL,'Lagos',$3,$4,NULL,$5,$6,false) r",[b.id,actor,date,precision,placement,threshold]);
const admit=(b:Brand,l:string,quantity:number,source='generated',request=randomUUID(),actor=b.owner,c=db)=>
  value('SELECT private.genuine_admit_batch_641($1,$2,$3,$4,$5,$6) r',[b.id,l,actor,request,source,quantity],c);
const claim=()=>value('SELECT private.genuine_claim_batch_641() r');
const job=(id:string)=>one('SELECT * FROM genuine_batch_jobs WHERE batch_id=$1',[id]);
const quota=(b:Brand)=>one('SELECT committed_rows::int,reserved_rows::int,completion_highwater::int FROM genuine_brand_capacity WHERE business_id=$1',[b.id]);
const insert=(id:string,t:string,prior:number,codes:Code[],before=0,after=0)=>value('SELECT private.genuine_insert_chunk_641($1,$2,$3,$4,$5,$6) r',[id,t,prior,before,after,JSON.stringify(codes)]);
const validate=(id:string,t:string,prior:number,codes:Code[],before:number,after:number)=>value('SELECT private.genuine_validate_chunk_641($1,$2,$3,$4,$5,$6) r',[id,t,prior,before,after,JSON.stringify(codes.map(scratch))]);
const complete=(id:string,t:string,digest:string|null=null)=>value('SELECT private.genuine_complete_batch_641($1,$2,$3) r',[id,t,digest]);
const fail=(id:string,t:string,reason='invalid_code',count=1,errors:unknown=[{row:1,reason:'invalid_code'}])=>value('SELECT private.genuine_fail_batch_641($1,$2,$3,$4,$5) r',[id,t,reason,count,errors===null?null:JSON.stringify(errors)]);
const clean=(id:string,t:string,deleted=false)=>value('SELECT private.genuine_cleanup_batch_641($1,$2,$3) r',[id,t,deleted]);
const revoke=(b:Brand)=>value("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'fixture revoke') r",[b.id,b.owner]);
const voidLine=(b:Brand,l:string,generation=0,archive=false)=>value('SELECT private.genuine_void_line_641($1,$2,$3,$4,$5) r',[b.id,l,b.owner,generation,archive]);
const exportRequest=(b:Brand,l:string,batch:string|null=null,actor=b.owner,request=randomUUID())=>value('SELECT private.genuine_request_export_641($1,$2,$3,$4,$5) r',[b.id,l,batch,actor,request]);
const exportClaim=()=>value('SELECT private.genuine_claim_export_641() r');
const exportPage=(id:string,t:string,cursor:string|null=null)=>value('SELECT private.genuine_export_page_641($1,$2,$3) r',[id,t,cursor]);
const exportPart=(id:string,t:string,cursor:string|null,end:string,count:number)=>value('SELECT private.genuine_export_commit_part_641($1,$2,$3,$4,$5,$6,100) r',[id,t,cursor,end,count,hash()]);
const exportComplete=(id:string,t:string)=>value('SELECT private.genuine_export_complete_641($1,$2,$3,100) r',[id,t,hash()]);
const exportAudit=(b:Brand,id:string,actor=b.owner,minutes=30)=>value("SELECT private.genuine_export_audit_link_641($1,$2,$3,clock_timestamp()+($4::int)*interval '1 minute') r",[b.id,id,actor,minutes]);
async function asRole<T>(role:'service_role'|'anon'|'authenticated',fn:()=>Promise<T>){await db.query('SET ROLE '+role);try{return await fn();}finally{await db.query('RESET ROLE');}}
async function member(b:Brand,role:string){
  const uid=randomUUID();await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[uid,uid+'@m641.test']);
  await rows("INSERT INTO business_members(business_id,user_id,email,role,status) VALUES($1,$2,$3,$4,'active')",[b.id,uid,uid+'@m641.test',role]);
  return uid;
}
async function finished(b:Brand,l:string,n=2){
  const a=await admit(b,l,n),j=await claim(),cs=Array.from({length:n},(_,i)=>code(i+1));
  expect(j.batch_id).toBe(a.batch_id);expect(await insert(a.batch_id,j.lease_token,0,cs)).toBe(true);
  expect(await complete(a.batch_id,j.lease_token)).toBe(true);
  expect(await clean(a.batch_id,j.lease_token)).toMatchObject({done:false,removed_scratch:n});
  expect(await clean(a.batch_id,j.lease_token)).toEqual({done:true});
  return {...a,codes:cs};
}
async function upload(b:Brand,l:string,max=5){
  const a=await admit(b,l,max,'uploaded'),digest=hash();
  expect(await value('SELECT private.genuine_finalize_upload_641($1,$2,$3,100,$4) r',[b.id,a.batch_id,b.owner,digest])).toBe(true);
  const j=await claim();expect(j.batch_id).toBe(a.batch_id);return {...a,digest,t:j.lease_token};
}
async function promo(b:Brand,promoHash:string,status='active',codeStatus='unused',keyword:string|null=null){
  const id=randomUUID(),batch=randomUUID();
  await rows("INSERT INTO promo_campaigns(id,business_id,name,status,code_entry_mode,accept_bare_codes,keyword,rate_limit_max_attempts,rate_limit_window_minutes,max_attempts_per_phone,eligibility_mode) VALUES($1,$2,'Fixture promo',$3,$4,$5,$6,10,60,50,'none')",[id,b.id,status,keyword===null?'bare_code':'keyword',keyword===null,keyword]);
  await rows("INSERT INTO promo_code_batches(id,campaign_id,source,requested_count,generated_count,status) VALUES($1,$2,'generated',1,1,'completed')",[batch,id]);
  await rows("INSERT INTO promo_campaign_codes(id,business_id,campaign_id,batch_id,normalized_code_hash,display_suffix,outcome,status) VALUES($1,$2,$3,$4,$5,'X12','try_again',$6)",[randomUUID(),b.id,id,batch,promoHash,codeStatus]);
  return id;
}
async function waitBlocked(a:number,b:number){
  const deadline=Date.now()+5000;
  while(Date.now()<deadline){
    if((await one('SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) blocked',[a,b])).blocked)return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw Error('Competing Verify writer did not wait on the actual lock');
}
async function catalog(){
  const r=await rows(catalogSql);
  return createHash('sha256').update(JSON.stringify(r.map(x=>[x.identity,x.digest]))).digest('hex');
}
async function runScript(text:string){try{await db.query(text);}catch(err){await db.query('ROLLBACK');throw err;}}
describe('M641 inert Verify worker and export authority (real PG17)',()=>{
  beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();const version=Number((await one('SHOW server_version_num')).server_version_num);expect(version).toBeGreaterThanOrEqual(170000);expect(version).toBeLessThan(180000);});
  afterEach(async()=>{if(businesses.length)await rows('DELETE FROM public.businesses WHERE id=ANY($1)',[businesses.splice(0)]);});
  afterAll(async()=>{await db?.end();});

  it('empty rollback restores and reapplication reproduces exact catalog and private buckets',async()=>{
    const before=await catalog();
    for(const name of ['627-genuine-check-tables','628-genuine-check-function','637-retired-bot-codes']){
      await expect(runScript(readFileSync('docs/ops/'+name+'-rollback.sql','utf8'))).rejects.toThrow(/roll back M641 first/);
    }
    expect(await catalog()).toBe(before);
    await runScript(rollback);
    expect(await value("SELECT to_regclass('public.genuine_batch_jobs') IS NULL r")).toBe(true);
    expect(await value("SELECT count(*)::int r FROM storage.buckets WHERE id IN ('genuine-imports','genuine-exports')")).toBe(0);
    await runScript(migration);expect(await catalog()).toBe(before);
    await runScript(migration);expect(await catalog()).toBe(before);
  });
  it('all new authority and tables are inert owner-only, legacy M628/M627 access preserved',async()=>{
    const functions=await rows("SELECT p.oid::regprocedure::text signature,p.proname,p.prosecdef,p.proconfig,pg_get_userbyid(p.proowner) owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private' AND p.proname LIKE 'genuine_%_641'");
    expect(functions).toHaveLength(36);
    for(const f of functions){
      const path=['genuine_claim_batch_641','genuine_claim_void_641','genuine_claim_export_641'].includes(f.proname)?'search_path=pg_catalog, extensions':'search_path=""';
      expect(f).toMatchObject({owner:'postgres',prosecdef:f.proname!=='genuine_managed_rows_guard_641',proconfig:[path]});
      for(const role of ['anon','authenticated','service_role'])expect(await value("SELECT has_function_privilege($1,$2,'EXECUTE') r",[role,f.signature])).toBe(false);
    }
    for(const table of ['genuine_brand_capacity','genuine_batch_jobs','genuine_validation_rows','genuine_void_jobs','genuine_export_jobs','genuine_export_parts','genuine_export_link_audit']){
      expect(await value("SELECT relrowsecurity r FROM pg_class WHERE oid=$1::regclass",['public.'+table])).toBe(true);
      for(const role of ['anon','authenticated','service_role'])expect(await value("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') r",[role,'public.'+table])).toBe(false);
    }
    expect(await value("SELECT has_table_privilege('service_role','public.genuine_item_codes','INSERT') r")).toBe(true);
    expect(await value("SELECT has_function_privilege('service_role','public.svc_genuine_check(uuid,text,text,text,text,text,text)','EXECUTE') r")).toBe(true);
    const b=await brand();
    await expect(asRole('service_role',()=>line(b))).rejects.toThrow(/permission denied/);
  });
  it('dedicated buckets are private and restrictive browser policy defeats even a permissive policy',async()=>{
    expect(await rows("SELECT id,public FROM storage.buckets WHERE id IN ('genuine-imports','genuine-exports') ORDER BY id")).toEqual([{id:'genuine-exports',public:false},{id:'genuine-imports',public:false}]);
    await db.query('BEGIN');
    try{
      await rows("GRANT USAGE ON SCHEMA storage TO anon,authenticated");
      await rows("GRANT SELECT,INSERT,UPDATE,DELETE ON storage.objects TO anon,authenticated");
      await rows('CREATE POLICY m641_test_broad ON storage.objects FOR ALL TO anon,authenticated USING(true) WITH CHECK(true)');
      await rows("INSERT INTO storage.objects(bucket_id,name) VALUES('genuine-imports','test/source.csv'),('genuine-exports','test/codes.csv')");
      for(const role of ['anon','authenticated']){
        await db.query('SET LOCAL ROLE '+role);
        expect(await value("SELECT count(*)::int r FROM storage.objects WHERE bucket_id IN ('genuine-imports','genuine-exports')")).toBe(0);
        await db.query('SAVEPOINT blocked_write');
        await expect(rows("INSERT INTO storage.objects(bucket_id,name) VALUES('genuine-imports','blocked.csv')")).rejects.toThrow(/row-level security/);
        await db.query('ROLLBACK TO SAVEPOINT blocked_write');await db.query('RESET ROLE');
      }
      expect(await asRole('service_role',()=>value("SELECT count(*)::int r FROM storage.objects WHERE bucket_id IN ('genuine-imports','genuine-exports')"))).toBe(2);
    }finally{await db.query('ROLLBACK');}
  });
  it('line date precision, placement defaults and edit preserve explicit threshold and scoped role',async()=>{
    const b=await brand(),manager=await member(b,'manager'),staff=await member(b,'staff');
    expect(await line(b,staff)).toBeNull();
    const l=await line(b,manager,'visible',null,'2028-02-29','month');expect(l).toBeTruthy();
    expect(await one('SELECT flag_threshold,code_placement,best_before::text,best_before_precision FROM genuine_product_lines WHERE id=$1',[l])).toEqual({flag_threshold:3,code_placement:'visible',best_before:'2028-02-29',best_before_precision:'month'});
    await expect(line(b,b.owner,'hidden',null,'2028-02-28','month')).rejects.toThrow(/genuine_line_authority_641/);
    const hidden=await line(b);expect((await one('SELECT flag_threshold FROM genuine_product_lines WHERE id=$1',[hidden])).flag_threshold).toBe(2);
    expect((await one('SELECT best_before_precision FROM genuine_product_lines WHERE id=$1',[hidden])).best_before_precision).toBeNull();
    const edit=()=>value("SELECT private.genuine_edit_line_641($1,$2,$3,'Edited',NULL,NULL,NULL,DATE '2028-03-01','day',NULL,'hidden',NULL,false) r",[b.id,l,manager]);
    expect(await edit()).toBe(true);expect((await one('SELECT flag_threshold,best_before_precision FROM genuine_product_lines WHERE id=$1',[l]))).toEqual({flag_threshold:3,best_before_precision:'day'});
    await revoke(b);expect(await edit()).toBe(true);expect(await line(b)).toBeNull();
  });
  it('admission binds role, current contract, tenant and exact idempotency',async()=>{
    const b=await brand(),other=await brand(false),l=await line(b),manager=await member(b,'manager'),admin=await member(b,'admin'),request=randomUUID();
    expect(await line(other)).toBeNull();
    expect(await admit(b,l,1,'generated',randomUUID(),manager)).toEqual({error:'not_authorized'});
    expect(await admit(other,l,1)).toEqual({error:'admission_refused'});
    const a=await admit(b,l,2,'generated',request,admin);expect(a.batch_id).toBeTruthy();
    expect(await admit(b,l,2,'generated',request,admin)).toEqual({batch_id:a.batch_id,replay:true});
    expect(await admit(b,l,3,'generated',request,admin)).toEqual({error:'request_conflict'});
    expect(await quota(b)).toMatchObject({reserved_rows:2,committed_rows:0});
    expect(await value("SELECT count(*)::int r FROM retired_bot_codes WHERE business_id=$1",[b.id])).toBe(1);
  });
  it('5m per batch and 50m per brand bounds are authoritative (small arithmetic fixture)',async()=>{
    const b=await brand(),l=await line(b);
    expect(await admit(b,l,5000001)).toEqual({error:'admission_refused'});
    expect(await admit(b,l,0)).toEqual({error:'admission_refused'});
    await rows('INSERT INTO genuine_brand_capacity(business_id,committed_rows) VALUES($1,49999998)',[b.id]);
    expect(await admit(b,l,3)).toEqual({error:'brand_capacity'});
    expect(await admit(b,l,2)).toMatchObject({replay:false});
    expect(await quota(b)).toMatchObject({committed_rows:49999998,reserved_rows:2});
  });
  it('two competing quota reservations serialize the last capacity under the brand lock',async()=>{
    const b=await brand(),l=await line(b);await rows('INSERT INTO genuine_brand_capacity(business_id,committed_rows) VALUES($1,49999998)',[b.id]);
    const a=new Client({connectionString:url}),c=new Client({connectionString:url});
    await Promise.all([a.connect(),c.connect()]);
    const ap=Number((await one('SELECT pg_backend_pid() pid',[],a)).pid),cp=Number((await one('SELECT pg_backend_pid() pid',[],c)).pid);
    try{
      await a.query('BEGIN');expect(await admit(b,l,2,'generated',randomUUID(),b.owner,a)).toMatchObject({replay:false});
      const waiting=admit(b,l,2,'generated',randomUUID(),b.owner,c);await waitBlocked(ap,cp);
      await a.query('COMMIT');expect(await waiting).toEqual({error:'brand_capacity'});
      expect(await quota(b)).toMatchObject({reserved_rows:2,committed_rows:49999998});
    }finally{await a.query('ROLLBACK').catch(()=>{});await Promise.all([a.end(),c.end()]);}
  });
  it('upload finalize only exact original immutable digest and bytes; no worker before finalize',async()=>{
    const b=await brand(),l=await line(b),a=await admit(b,l,10,'uploaded'),digest=hash();
    expect(a.file_path).toBe(b.id+'/'+a.batch_id+'/source.csv');expect(await claim()).toBeNull();
    const finalize=(bytes:number,d:string)=>value('SELECT private.genuine_finalize_upload_641($1,$2,$3,$4,$5) r',[b.id,a.batch_id,b.owner,bytes,d]);
    expect(await finalize(100,digest)).toBe(true);expect(await finalize(100,digest)).toBe(true);
    expect(await finalize(101,digest)).toBe(false);expect(await finalize(100,hash())).toBe(false);
    expect(await claim()).toMatchObject({batch_id:a.batch_id,phase:'validating'});
  });
  it('whole upload validates before insert, cursor and hashes constrain second pass',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l),c1=code(1),c2=code(2);
    expect(await insert(a.batch_id,a.t,0,[c1],0,40)).toBe(false);
    expect(await validate(a.batch_id,a.t,0,[c1],0,40)).toBe(true);
    expect(await validate(a.batch_id,a.t,0,[c2],0,40)).toBe(false);
    expect(await validate(a.batch_id,a.t,1,[c2],40,100)).toBe(true);
    expect(await value('SELECT count(*)::int r FROM genuine_item_codes WHERE batch_id=$1',[a.batch_id])).toBe(0);
    expect(await value('SELECT private.genuine_finish_validation_641($1,$2,$3) r',[a.batch_id,a.t,hash()])).toBe(false);
    expect(await value('SELECT private.genuine_finish_validation_641($1,$2,$3) r',[a.batch_id,a.t,a.digest])).toBe(true);
    expect(await insert(a.batch_id,a.t,0,[{...c1,item_hash:hash()}],0,40)).toBe(false);
    expect(await insert(a.batch_id,a.t,0,[c1],0,40)).toBe(true);
    expect(await complete(a.batch_id,a.t,a.digest)).toBe(false);
    expect(await insert(a.batch_id,a.t,1,[c2],40,100)).toBe(true);
    expect(await complete(a.batch_id,a.t,a.digest)).toBe(true);
    expect(await quota(b)).toEqual({committed_rows:2,reserved_rows:0,completion_highwater:1});
    expect(await clean(a.batch_id,a.t)).toMatchObject({removed_scratch:2});
    expect(await clean(a.batch_id,a.t)).toEqual({done:false,storage_cleanup_pending:true});
    expect(await clean(a.batch_id,a.t,true)).toEqual({done:true});
  });
  it('duplicate across validation chunks and malformed raw scratch fail without advancing cursor',async()=>{
    const b=await brand(),l=await line(b),a=await upload(b,l),c=code(1);
    expect(await validate(a.batch_id,a.t,0,[c],0,40)).toBe(true);
    await expect(validate(a.batch_id,a.t,1,[{...c,row_number:2}],40,100)).rejects.toThrow(/duplicate key/);
    expect(await value('SELECT private.genuine_validate_chunk_641($1,$2,1,40,100,$3) r',[a.batch_id,a.t,JSON.stringify([{...scratch(code(2)),raw_code:'RAW123'}])])).toBe(false);
    expect((await job(a.batch_id)).validation_cursor).toBe(1);
    expect(await fail(a.batch_id,a.t,'duplicate',1,[{row:2,reason:'duplicate'}])).toBe(true);
    expect(await clean(a.batch_id,a.t)).toMatchObject({removed_scratch:1});
    expect(await quota(b)).toMatchObject({reserved_rows:5});
    expect(await clean(a.batch_id,a.t,true)).toEqual({done:true});
    expect(await quota(b)).toMatchObject({reserved_rows:0,committed_rows:0});
  });
  it('live promo conflict committed after first-pass validation refuses final publication, other tenant does not',async()=>{
    const b=await brand(),other=await brand(),l=await line(b),a=await upload(b,l,1),c=code(1);
    await promo(other,c.promo_hash);
    expect(await validate(a.batch_id,a.t,0,[c],0,100)).toBe(true);
    expect(await value('SELECT private.genuine_finish_validation_641($1,$2,$3) r',[a.batch_id,a.t,a.digest])).toBe(true);
    expect(await insert(a.batch_id,a.t,0,[c],0,100)).toBe(true);
    await promo(b,c.promo_hash);
    expect(await complete(a.batch_id,a.t,a.digest)).toBe(false);
    expect((await one('SELECT status FROM genuine_upload_batches WHERE id=$1',[a.batch_id])).status).toBe('inserting');
    expect(await quota(b)).toMatchObject({committed_rows:0,reserved_rows:1});
    expect(await fail(a.batch_id,a.t,'promo_conflict',1,[{row:1,reason:'promo_conflict'}])).toBe(true);
  });
  it('generated candidates reroll same-brand live promo collisions without inserting or advancing, while inactive, void and foreign permit',async()=>{
    const b=await brand(),other=await brand(),l=await line(b),a=await admit(b,l,3),j=await claim();
    const liveCode=code(1),scheduledCode=code(2),inactiveCode=code(1),voidCode=code(2),foreignCode=code(3);
    await promo(b,liveCode.promo_hash,'active');
    await promo(b,scheduledCode.promo_hash,'scheduled','claimed','SCHEDULEDPROMO');
    await promo(b,inactiveCode.promo_hash,'ended');
    await promo(b,voidCode.promo_hash,'active','void','VOIDPROMO');
    await promo(other,foreignCode.promo_hash,'active');
    expect(await insert(a.batch_id,j.lease_token,0,[liveCode,scheduledCode,foreignCode])).toBe(false);
    expect(await insert(a.batch_id,j.lease_token,0,[inactiveCode,scheduledCode,foreignCode])).toBe(false);
    expect((await job(a.batch_id)).insertion_cursor).toBe(0);
    expect(await value('SELECT count(*)::int r FROM genuine_validation_rows WHERE batch_id=$1',[a.batch_id])).toBe(0);
    expect(await value('SELECT count(*)::int r FROM genuine_item_codes WHERE batch_id=$1',[a.batch_id])).toBe(0);
    expect(await quota(b)).toMatchObject({committed_rows:0,reserved_rows:3});
    expect(await insert(a.batch_id,j.lease_token,0,[inactiveCode,voidCode,foreignCode])).toBe(true);
    expect(await complete(a.batch_id,j.lease_token)).toBe(true);
    expect(await quota(b)).toMatchObject({committed_rows:3,reserved_rows:0});
  });
  it('generated batch final promo snapshot still refuses a collision committed after insertion',async()=>{
    const b=await brand(),l=await line(b),a=await admit(b,l,1),j=await claim(),c=code(1);
    expect(await insert(a.batch_id,j.lease_token,0,[c])).toBe(true);
    await promo(b,c.promo_hash);
    expect(await complete(a.batch_id,j.lease_token)).toBe(false);
    expect(await quota(b)).toMatchObject({committed_rows:0,reserved_rows:1});
    expect(await fail(a.batch_id,j.lease_token,'promo_conflict',1,[{row:1,reason:'promo_conflict'}])).toBe(true);
  });
  it('same digest in both key domains is refused and cross-brand genuine hash reuse remains allowed',async()=>{
    const a=await brand(),b=await brand(),l=await line(a),otherLine=await line(b),first=await finished(a,l,1);
    const id=await admit(b,otherLine,1),j=await claim(),c=code(1);
    expect(j.batch_id).toBe(id.batch_id);
    await expect(insert(id.batch_id,j.lease_token,0,[{...c,item_hash:c.promo_hash}])).rejects.toThrow(/genuine_validation_distinct_hashes_641/);
    expect(await insert(id.batch_id,j.lease_token,0,[{...c,item_hash:first.codes[0].item_hash}])).toBe(true);
    expect(await complete(id.batch_id,j.lease_token)).toBe(true);
  });
  it('expired lease is reclaimed on exact same job, stale token cannot insert or complete',async()=>{
    const b=await brand(),l=await line(b),a=await admit(b,l,2),j=await claim();
    expect(await insert(a.batch_id,j.lease_token,0,[code(1)])).toBe(true);
    await rows("UPDATE genuine_batch_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE batch_id=$1",[a.batch_id]);
    const again=await claim();expect(again.batch_id).toBe(a.batch_id);expect(again.lease_token).not.toBe(j.lease_token);
    expect(await insert(a.batch_id,j.lease_token,1,[code(2)])).toBe(false);
    expect(await insert(a.batch_id,again.lease_token,1,[code(2)])).toBe(true);
    expect(await complete(a.batch_id,j.lease_token)).toBe(false);
    expect(await complete(a.batch_id,again.lease_token)).toBe(true);
    expect(await quota(b)).toMatchObject({committed_rows:2,reserved_rows:0});
  });
  it('only one leased job per brand; independent brands proceed and queued job waits',async()=>{
    const b=await brand(),z=await brand(),l=await line(b),q=await line(z);
    const a=await admit(b,l,2),next=await admit(b,l,2),independent=await admit(z,q,1);
    const first=await claim(),second=await claim();
    expect(first.batch_id).toBe(a.batch_id);expect(second.batch_id).toBe(independent.batch_id);expect(await claim()).toBeNull();
    expect(await fail(a.batch_id,first.lease_token)).toBe(true);expect(await clean(a.batch_id,first.lease_token)).toEqual({done:true});
    expect(await claim()).toMatchObject({batch_id:next.batch_id});
  });
  it('partial item rows remain uncheckable and failure cleanup releases quota only after all rows are gone',async()=>{
    const b=await brand(),l=await line(b),a=await admit(b,l,3),j=await claim(),c=code(1);
    expect(await insert(a.batch_id,j.lease_token,0,[c])).toBe(true);
    const old=await asRole('service_role',()=>value("SELECT public.svc_genuine_check($1,$2,$3,'2348011111111',$4,'bare',NULL) r",[b.id,c.item_hash,hash(),'wamid.'+randomUUID()]));
    expect(old.result).toBe('pass_through');
    expect(await fail(a.batch_id,j.lease_token,'input_error',1,[{row:2,reason:'invalid_code'}])).toBe(true);
    expect(await clean(a.batch_id,j.lease_token)).toMatchObject({removed_items:1});
    expect(await quota(b)).toMatchObject({reserved_rows:3});
    expect(await clean(a.batch_id,j.lease_token)).toMatchObject({removed_scratch:1});
    expect(await quota(b)).toMatchObject({reserved_rows:3});
    expect(await clean(a.batch_id,j.lease_token)).toEqual({done:true});
    expect(await quota(b)).toMatchObject({reserved_rows:0,committed_rows:0});
    expect(await value('SELECT count(*)::int r FROM genuine_item_codes WHERE batch_id=$1',[a.batch_id])).toBe(0);
  });
  it('contract revoke and regrant cannot publish old jobs; authorized failure cleanup remains available',async()=>{
    const b=await brand(),l=await line(b),a=await admit(b,l,1),j=await claim();
    expect(await insert(a.batch_id,j.lease_token,0,[code(1)])).toBe(true);
    await revoke(b);expect(await complete(a.batch_id,j.lease_token)).toBe(false);
    await value("SELECT public.admin_grant_capability($1,'genuine_check',$2,'new contract') r",[b.id,b.owner]);
    expect(await complete(a.batch_id,j.lease_token)).toBe(false);
    expect(await fail(a.batch_id,j.lease_token,'contract_changed',0,null)).toBe(true);
    expect(await clean(a.batch_id,j.lease_token)).toMatchObject({removed_items:1});
    expect(await clean(a.batch_id,j.lease_token)).toMatchObject({removed_scratch:1});
    expect(await clean(a.batch_id,j.lease_token)).toEqual({done:true});
  });
  it('line cutoff invalidates unfinished publication and stamps only old completed generation with monotonic C6',async()=>{
    const b=await brand(),l=await line(b),old=await finished(b,l),a=await admit(b,l,1),j=await claim();
    expect(await insert(a.batch_id,j.lease_token,0,[code(1)])).toBe(true);
    const v=await voidLine(b,l);expect(v).toBeTruthy();expect(await voidLine(b,l)).toBeNull();
    expect((await one('SELECT admission_generation::int FROM genuine_product_lines WHERE id=$1',[l])).admission_generation).toBe(1);
    expect(await complete(a.batch_id,j.lease_token)).toBe(false);
    expect(await fail(a.batch_id,j.lease_token,'generation_changed',0,null)).toBe(true);
    expect(await clean(a.batch_id,j.lease_token)).toMatchObject({removed_items:1});
    expect(await clean(a.batch_id,j.lease_token)).toMatchObject({removed_scratch:1});
    expect(await clean(a.batch_id,j.lease_token)).toEqual({done:true});
    const fresh=await finished(b,l,1),oldItem=await one('SELECT id FROM genuine_item_codes WHERE batch_id=$1 ORDER BY id LIMIT 1',[old.batch_id]);
    await rows("UPDATE genuine_item_codes SET flagged_at=now()-interval '1 hour',review_state='open' WHERE id=$1",[oldItem.id]);
    const before=await one('SELECT state_changed_at FROM genuine_item_codes WHERE id=$1',[oldItem.id]);
    const worker=await value('SELECT private.genuine_claim_void_641() r');expect(worker.id).toBe(v);
    const chunk=await value('SELECT private.genuine_void_chunk_641($1,$2,NULL) r',[v,worker.lease_token]);
    expect(chunk.changed).toBe(2);
    expect(await value('SELECT private.genuine_void_chunk_641($1,$2,NULL) r',[v,worker.lease_token])).toEqual({error:'stale_worker'});
    expect(await value('SELECT private.genuine_void_chunk_641($1,$2,$3) r',[v,worker.lease_token,chunk.cursor])).toEqual({done:true});
    const after=await one('SELECT state_changed_at,status FROM genuine_item_codes WHERE id=$1',[oldItem.id]);
    expect(after.status).toBe('void');expect(after.state_changed_at.getTime()).toBeGreaterThan(before.state_changed_at.getTime());
    expect((await one('SELECT status FROM genuine_item_codes WHERE batch_id=$1',[fresh.batch_id])).status).toBe('active');
    expect(await quota(b)).toMatchObject({committed_rows:3,reserved_rows:0});
  });
  it('single item/batch void replay is monotonic and archive blocks future jobs',async()=>{
    const b=await brand(),l=await line(b),a=await finished(b,l,1),item=await one('SELECT id FROM genuine_item_codes WHERE batch_id=$1',[a.batch_id]);
    const single=()=>value('SELECT private.genuine_void_item_641($1,$2,$3,$4,$5) r',[b.id,l,a.batch_id,item.id,b.owner]);
    expect(await single()).toBe(true);const stamp=await one('SELECT voided_at FROM genuine_item_codes WHERE id=$1',[item.id]);
    expect(await single()).toBe(true);expect(await one('SELECT voided_at FROM genuine_item_codes WHERE id=$1',[item.id])).toEqual(stamp);
    const batchVoid=()=>value('SELECT private.genuine_void_batch_641($1,$2,$3,$4) r',[b.id,l,a.batch_id,b.owner]);
    const v=await batchVoid();expect(v).toBeTruthy();expect(await batchVoid()).toBe(v);
    expect(await voidLine(b,l,0,true)).toBeTruthy();expect(await admit(b,l,1)).toEqual({error:'line_unavailable'});
  });
  it('service role cannot directly change managed inventory or membership; legacy rows still permitted',async()=>{
    const b=await brand(),l=await line(b),a=await finished(b,l,1);
    await expect(asRole('service_role',()=>rows("UPDATE genuine_product_lines SET product_name='changed' WHERE id=$1",[l]))).rejects.toThrow(/managed Verify inventory/);
    await expect(asRole('service_role',()=>rows("UPDATE genuine_upload_batches SET status='failed' WHERE id=$1",[a.batch_id]))).rejects.toThrow(/managed Verify inventory/);
    await expect(asRole('service_role',()=>rows('DELETE FROM genuine_item_codes WHERE batch_id=$1',[a.batch_id]))).rejects.toThrow(/managed Verify inventory/);
    const old=await asRole('service_role',()=>one("INSERT INTO genuine_product_lines(business_id,product_name,code_placement,flag_threshold) VALUES($1,'Legacy','hidden',2) RETURNING id",[b.id]));
    expect(old.id).toBeTruthy();
  });
  it('owner historical export pins completed cohort across later completion, void, archive and revoke',async()=>{
    const b=await brand(),l=await line(b),a=await finished(b,l,2),manager=await member(b,'manager');
    expect(await exportRequest(b,l,null,manager)).toEqual({error:'not_authorized'});
    const q=await exportRequest(b,l);expect(q.expected_rows).toBe(2);
    const later=await finished(b,l,1);expect(later.batch_id).not.toBe(a.batch_id);
    expect(await voidLine(b,l,0,true)).toBeTruthy();await revoke(b);
    const h=await exportRequest(b,l,a.batch_id);expect(h.expected_rows).toBe(2);
    const worker=await exportClaim();expect(worker.id).toBe(q.export_id);
    const page=await exportPage(q.export_id,worker.lease_token);expect(page.rows).toHaveLength(2);
    expect(new Set(page.rows.map((c:{item_hash:string})=>c.item_hash))).toEqual(new Set(a.codes.map((c:{item_hash:string})=>c.item_hash)));
    const end=page.rows.at(-1).item_id;
    expect(await exportPart(q.export_id,worker.lease_token,null,end,1)).toBe(false);
    expect(await exportPart(q.export_id,worker.lease_token,null,end,2)).toBe(true);
    expect(await exportComplete(q.export_id,worker.lease_token)).toBe(true);
    expect(await exportAudit(b,q.export_id,b.owner,61)).toEqual({error:'export_unavailable'});
    const audit=await exportAudit(b,q.export_id);expect(audit.count).toBe(2);expect(audit.audit_id).toBeTruthy();
    expect(await one('SELECT owner_id,row_count::int FROM genuine_export_link_audit WHERE id=$1',[audit.audit_id])).toEqual({owner_id:b.owner,row_count:2});
  });
  it('incomplete and cross-tenant exports denied, ownership change invalidates old job and link audit',async()=>{
    const b=await brand(),other=await brand(),l=await line(b),a=await admit(b,l,1);
    expect(await exportRequest(b,l,a.batch_id)).toEqual({error:'batch_unavailable'});
    expect(await exportRequest(other,l)).toEqual({error:'line_unavailable'});
    const worker=await claim();expect(await insert(a.batch_id,worker.lease_token,0,[code(1)])).toBe(true);
    expect(await complete(a.batch_id,worker.lease_token)).toBe(true);
    const q=await exportRequest(b,l),exp=await exportClaim();
    await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,other.owner]);
    expect(await exportPage(q.export_id,exp.lease_token)).toEqual({error:'stale_export'});
    expect(await exportAudit(b,q.export_id)).toEqual({error:'export_unavailable'});
    expect(await value('SELECT private.genuine_export_fail_641($1,$2) r',[q.export_id,exp.lease_token])).toBe(true);
    expect(await exportRequest(b,l,null,other.owner)).toMatchObject({expected_rows:1});
  });
  it('ownership ABA fences queued export preparation and request replay; fresh new and restored owners may request independently',async()=>{
    const b=await brand(),other=await brand(),l=await line(b);await finished(b,l,1);
    const request=randomUUID(),old=await exportRequest(b,l,null,b.owner,request),worker=await exportClaim();
    expect(worker.owner_current).toBe(true);
    const originalPage=await exportPage(old.export_id,worker.lease_token),oldCursor=originalPage.rows[0].item_id;
    await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,other.owner]);
    expect(await exportPage(old.export_id,worker.lease_token)).toEqual({error:'stale_export'});
    const otherRequest=await exportRequest(b,l,null,other.owner);expect(otherRequest.expected_rows).toBe(1);
    await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,b.owner]);
    expect(await value('SELECT owner_revision::int r FROM genuine_brand_capacity WHERE business_id=$1',[b.id])).toBe(2);
    expect(await exportRequest(b,l,null,b.owner,request)).toEqual({error:'request_conflict'});
    expect(await exportPage(old.export_id,worker.lease_token)).toEqual({error:'stale_export'});
    expect(await exportPart(old.export_id,worker.lease_token,null,oldCursor,1)).toBe(false);
    expect(await exportComplete(old.export_id,worker.lease_token)).toBe(false);
    expect(await value('SELECT private.genuine_export_fail_641($1,$2) r',[old.export_id,worker.lease_token])).toBe(true);
    expect(await value('SELECT private.genuine_export_cleanup_641($1,$2,NULL,true) r',[old.export_id,worker.lease_token])).toBe(true);
    const staleOther=await exportClaim();expect(staleOther).toMatchObject({id:otherRequest.export_id,owner_current:false});
    expect(await exportPage(otherRequest.export_id,staleOther.lease_token)).toEqual({error:'stale_export'});
    expect(await value('SELECT private.genuine_export_fail_641($1,$2) r',[otherRequest.export_id,staleOther.lease_token])).toBe(true);
    const fresh=await exportRequest(b,l);expect(fresh).toMatchObject({expected_rows:1,replay:false});
  });
  it('completed export ABA prevents link reissue and request replay, while stale artifact cleanup and fresh owner export succeed',async()=>{
    const b=await brand(),other=await brand(),l=await line(b);await finished(b,l,1);
    const request=randomUUID(),old=await exportRequest(b,l,null,b.owner,request),j=await exportClaim(),page=await exportPage(old.export_id,j.lease_token);
    expect(await exportPart(old.export_id,j.lease_token,null,page.rows[0].item_id,1)).toBe(true);
    expect(await exportComplete(old.export_id,j.lease_token)).toBe(true);
    expect(await exportAudit(b,old.export_id)).toMatchObject({count:1});
    await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,other.owner]);
    expect(await exportAudit(b,old.export_id,other.owner)).toEqual({error:'export_unavailable'});
    await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.id,b.owner]);
    expect(await exportAudit(b,old.export_id)).toEqual({error:'export_unavailable'});
    expect(await exportRequest(b,l,null,b.owner,request)).toEqual({error:'request_conflict'});
    expect(await value('SELECT count(*)::int r FROM genuine_export_link_audit WHERE export_id=$1',[old.export_id])).toBe(1);
    const clean=await exportClaim();expect(clean).toMatchObject({id:old.export_id,owner_current:false});
    expect(await value('SELECT private.genuine_export_cleanup_641($1,$2,1,false) r',[old.export_id,clean.lease_token])).toBe(true);
    expect(await value('SELECT private.genuine_export_cleanup_641($1,$2,NULL,true) r',[old.export_id,clean.lease_token])).toBe(true);
    const fresh=await exportRequest(b,l);expect(fresh.expected_rows).toBe(1);
    const worker=await exportClaim();expect(worker).toMatchObject({id:fresh.export_id,owner_current:true});
    expect((await exportPage(fresh.export_id,worker.lease_token)).rows).toHaveLength(1);
  });
  it('export cleanup records actual part and artifact acknowledgements and refuses old bearer issuance',async()=>{
    const b=await brand(),l=await line(b);await finished(b,l,1);
    const q=await exportRequest(b,l),j=await exportClaim(),page=await exportPage(q.export_id,j.lease_token);
    expect(await exportPart(q.export_id,j.lease_token,null,page.rows[0].item_id,1)).toBe(true);
    expect(await exportComplete(q.export_id,j.lease_token)).toBe(true);
    await rows("UPDATE genuine_export_jobs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[q.export_id]);
    expect(await exportAudit(b,q.export_id)).toEqual({error:'export_unavailable'});
    const cleanup=await exportClaim();
    expect(await value('SELECT private.genuine_export_cleanup_641($1,$2,NULL,true) r',[q.export_id,cleanup.lease_token])).toBe(false);
    expect(await value('SELECT private.genuine_export_cleanup_641($1,$2,1,false) r',[q.export_id,cleanup.lease_token])).toBe(true);
    expect(await value('SELECT private.genuine_export_cleanup_641($1,$2,NULL,false) r',[q.export_id,cleanup.lease_token])).toBe(false);
    expect(await value('SELECT private.genuine_export_cleanup_641($1,$2,NULL,true) r',[q.export_id,cleanup.lease_token])).toBe(true);
    expect(await exportAudit(b,q.export_id)).toEqual({error:'export_unavailable'});
  });
  it('READ COMMITTED enforced and rollback refuses any durable managed state',async()=>{
    const b=await brand();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try{await expect(line(b)).rejects.toMatchObject({code:'25001'});}finally{await db.query('ROLLBACK');}
    expect(await line(b)).toBeTruthy();
    await expect(runScript(rollback)).rejects.toThrow(/M641 rollback refused: durable Verify state exists/);
  });
});
