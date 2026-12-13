import {afterAll,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import {randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {setupCatalogDatabase,seedCatalogDatabase,closeCatalogDatabase,getPool,serviceQuery,
 adminId,owner,stranger,business,invite} from '@/lib/onboarding/__tests__/catalog-pg-fixture';
// Real handler, real admin-gate logic, real SQL/RLS/migration. Auth-provider verification,
// source transport and object storage are controlled boundaries, not hosted certification.
const boundary=vi.hoisted(()=>({client:null as unknown,role:'admin',aal:'aal2',valid:true,session:true,
 actor:'10000000-0000-4000-8000-000000000001',image:vi.fn(),rate:vi.fn(),loseCommit:false,loseFence:false,losePrepare:false}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>boundary.client}));
vi.mock('@/lib/supabase/server',()=>({createClient:async()=>({auth:{getSession:async()=>({data:{session:null}})}})}));
vi.mock('@/lib/rate-limit',()=>({rateLimitResponseAsync:boundary.rate}));
vi.mock('@/lib/onboarding/catalog-extract',()=>({extractCatalog:vi.fn(async()=>({candidates:[]}))}));
vi.mock('@/lib/onboarding/catalog-fetch',async original=>{
 const actual=await original<typeof import('@/lib/onboarding/catalog-fetch')>();
 return {...actual,createCatalogFetcher:()=>({image:boundary.image})};
});
import {POST} from '@/app/api/admin/onboarding/[id]/catalog/route';
if(process.env.CI&&!process.env.TEST_DATABASE_URL)throw new Error('TEST_DATABASE_URL required in CI');
const source='https://merchant.example/menu',storageOrigin='https://fixture.supabase.co';
const consent={merchant_name:'Fixture merchant',merchant_contact:'merchant@example.test',permission_at:'2026-01-01T00:00:00Z',
 evidence_reference:'message:fixture-merchant-request',source_rights_confirmed:true};
const row=(id='item_1',kind='product',image:string|null=null)=>({candidate_id:id,kind,name:'Fixture item',
 price:42,currency:'USD',description:'Reviewed',category:'Fixture',source_image_url:image,price_confirmed:true});
const objects=new Map<string,Buffer>();let events:string[]=[];
function query(table:string) {
 const allowed=['admin_onboarding_invites','businesses','countries','business_capabilities','admin_audit_logs'];
 if(!allowed.includes(table))throw new Error('Unexpected table');
 let columns='*';const filters:Array<[string,unknown]>=[];let inserted:Record<string,unknown>|undefined;
 const run=async(single=false)=>{
  try {
   if(inserted){
    const keys=Object.keys(inserted).filter(key=>key!=='ip_address');
    await serviceQuery('INSERT INTO public.'+table+'('+keys.join(',')+') VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',
     keys.map(key=>key==='details'?JSON.stringify(inserted![key]):inserted![key]));
    return {data:null,error:null};
   }
   const result=await serviceQuery('SELECT '+columns+' FROM public.'+table+
    (filters.length?' WHERE '+filters.map(([key],i)=>key+'=$'+(i+1)).join(' AND '):''),filters.map(([,value])=>value));
   return {data:single?result.rows[0]||null:result.rows,error:null};
  }catch(error){return {data:null,error:{message:(error as Error).message}};}
 };
 const chain={select(value:string){if(!/^[a-z_,*]+$/.test(value))throw new Error('Unsafe fixture column');columns=value;return chain;},
  eq(key:string,value:unknown){if(!/^[a-z_]+$/.test(key))throw new Error('Unsafe fixture filter');filters.push([key,value]);return chain;},
  insert(value:Record<string,unknown>){inserted=value;return chain;},maybeSingle:()=>run(true),
  then(onFulfilled:unknown,onRejected:unknown){return run().then(onFulfilled as never,onRejected as never);}};
 return chain;
}
function client(){
 return {
  from:query,
  auth:{
   getClaims:async()=>boundary.valid?{data:{claims:{sub:boundary.actor,aal:boundary.aal,session_id:'fixture-session'}},error:null}:{data:null,error:{message:'invalid'}},
   getUser:async()=>({data:{user:{id:boundary.actor,email:'admin@example.test',app_metadata:{role:boundary.role},factors:[]}},error:null}),
  },
  rpc(name:string,input:Record<string,unknown>){
   if(name==='check_session_exists')return {maybeSingle:async()=>({data:{session_exists:boundary.session},error:null})};
   const params:Record<string,string[]>={
    svc_prepare_onboarding_catalog:['p_onboarding_id','p_request_id','p_actor_id','p_source_url','p_storage_origin','p_consent','p_rows','p_review'],
    svc_commit_onboarding_catalog:['p_onboarding_id','p_request_id','p_actor_id','p_images'],
    svc_abandon_onboarding_catalog:['p_onboarding_id','p_request_id','p_actor_id']};
   if(!params[name])throw new Error('Unexpected RPC');
   return (async()=>{
    try{
     events.push(name);
     const result=await serviceQuery('SELECT public.'+name+'('+params[name].map((_,i)=>'$'+(i+1)).join(',')+') AS result',
      params[name].map(key=>typeof input[key]==='object'?JSON.stringify(input[key]):input[key]));
     if(name==='svc_commit_onboarding_catalog'&&boundary.loseCommit)throw new Error('Response lost after commit');
     if(name==='svc_abandon_onboarding_catalog'&&boundary.loseFence)throw new Error('Response lost after fence');
     if(name==='svc_prepare_onboarding_catalog'&&boundary.losePrepare)throw new Error('Response lost after prepare');
     return {data:result.rows[0].result,error:null};
    }catch(error){return {data:null,error:{message:(error as Error).message}};}
   })();
  },
  storage:{from:()=>({
   upload:async(path:string,data:Buffer)=>{
    events.push('upload');
    const count=await getPool().query('SELECT catalog_imports FROM public.admin_onboarding_invites WHERE id=$1',[invite]);
    if(!Object.keys(count.rows[0].catalog_imports).length)throw new Error('Image written before consent');
    if(objects.has(path))return {error:{message:'exists'}};
    objects.set(path,Buffer.from(data));return {error:null};
   },
   getPublicUrl:(path:string)=>({data:{publicUrl:storageOrigin+'/storage/v1/object/public/business-documents/'+path}}),
   download:async(path:string)=>({data:objects.has(path)?new Blob([new Uint8Array(objects.get(path)!)]):null,error:objects.has(path)?null:{message:'missing'}}),
   remove:async(paths:string[])=>{paths.forEach(path=>objects.delete(path));return {error:null};},
  })},
 };
}
async function request(body:unknown,options:{auth?:string|null;origin?:string;type?:string;id?:string}={}){
 const headers:Record<string,string>={'content-type':options.type||'application/json',origin:options.origin||'https://admin.waaiio.com'};
 if(options.auth!==null)headers.authorization=options.auth||'Bearer fixture';
 const req=new NextRequest('https://www.waaiio.com/api/admin/onboarding/'+invite+'/catalog',
  {method:'POST',headers,body:typeof body==='string'?body:JSON.stringify(body)});
 const response=await POST(req,{params:Promise.resolve({id:options.id||invite})});
 return {status:response.status,body:await response.json()};
}
describe.skipIf(!process.env.TEST_DATABASE_URL)('assisted catalogue HTTP handlers with disposable PostgreSQL',()=>{
 beforeAll(setupCatalogDatabase,30_000);afterAll(closeCatalogDatabase);
 beforeEach(async()=>{
  await seedCatalogDatabase();objects.clear();events=[];
  Object.assign(boundary,{role:'admin',aal:'aal2',valid:true,session:true,actor:adminId,loseCommit:false,loseFence:false,losePrepare:false});
  boundary.rate.mockReset().mockResolvedValue(null);boundary.image.mockReset();
  boundary.client=client();vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL',storageOrigin);
 });
 it.each(['aal1','support','merchant','revoked','invalid','missing'])('denies %s with the actual admin authorization helper',async mode=>{
  if(mode==='aal1')boundary.aal='aal1';
  if(['support','merchant'].includes(mode))boundary.role=mode;
  if(mode==='revoked')boundary.session=false;if(mode==='invalid')boundary.valid=false;
  const result=await request({action:'status'},{auth:mode==='missing'?null:'Bearer fixture'});
  expect(result.status).toBe(403);expect(events).toEqual([]);
 });
 it('allows a verified full admin and derives the business currency and capabilities',async()=>{
  const result=await request({action:'status'});
  expect(result.status).toBe(200);expect(result.body).toMatchObject({currency:'USD',capabilities:['ordering','scheduling']});
 });
 it.each(['origin','content','size','shape'])('rejects unsupported %s at the request boundary',async mode=>{
  const result=await request(mode==='size'?'x'.repeat(256*1024+1):mode==='shape'?'[]':{action:'status'},
   {origin:mode==='origin'?'https://untrusted.example':undefined,type:mode==='content'?'text/plain':undefined});
  expect(result.status).toBe(mode==='origin'?403:mode==='size'?413:400);expect(events).toEqual([]);
 });
 it('requires concrete permission before any import or image write',async()=>{
  const result=await request({action:'import',request_id:randomUUID(),source_url:source,rows:[row()],consent:{...consent,evidence_reference:'yes'}});
  expect(result.status).toBe(400);expect(events).toEqual([]);expect(objects.size).toBe(0);
 });
 it('imports actual products and inactive service drafts for the invitation-bound owner',async()=>{
  const key=randomUUID();const result=await request({action:'import',request_id:key,source_url:source,rows:[row(),row('service_1','service')],consent,business_id:'foreign'});
  expect(result.status).toBe(200);expect(result.body.outcomes).toHaveLength(2);
  expect((await getPool().query('SELECT business_id,is_active FROM public.products')).rows).toEqual([{business_id:business,is_active:true}]);
  expect((await getPool().query('SELECT business_id,is_active,status,duration_minutes FROM public.services')).rows).toEqual([{business_id:business,is_active:false,status:'inactive',duration_minutes:null}]);
  const saved=(await getPool().query('SELECT catalog_imports FROM public.admin_onboarding_invites')).rows[0].catalog_imports[key];
  expect(saved.input.actor_id).toBe(adminId);expect(saved.input.consent.evidence_reference).toBe(consent.evidence_reference);
 });
 it('preserves row errors and never silently rounds or drops an offered failed image',async()=>{
  boundary.image.mockRejectedValue(new Error('Unavailable image'));
  const key=randomUUID(),result=await request({action:'import',request_id:key,source_url:source,
   rows:[row('valid'),{...row('fraction'),price:1.2},row('image','product',source+'/image')],consent});
  expect(result.status).toBe(200);expect(result.body.outcomes.map((r:{candidate_id:string})=>r.candidate_id)).toEqual(['valid']);
  expect(result.body.errors.map((r:{candidate_id:string})=>r.candidate_id).sort()).toEqual(['fraction','image']);
  expect(result.body.abandoned).toBe(true);
  // Discard the invocation response: a new status request must recover both kinds of failed row.
  const original=(await getPool().query('SELECT catalog_imports FROM public.admin_onboarding_invites WHERE id=$1',[invite])).rows[0].catalog_imports;
  const recovered=await request({action:'status',request_id:key});
  expect(recovered.body.errors.map((error:{candidate_id:string})=>error.candidate_id).sort()).toEqual(['fraction','image']);
  expect(recovered.body.errors.find((error:{candidate_id:string})=>error.candidate_id==='image')).toMatchObject({row:3,reason:expect.stringContaining('This image was not imported.')});
  expect(recovered.body.snapshot.input.review.errors.map((error:{candidate_id:string})=>error.candidate_id)).toEqual(['fraction']);
  expect((await getPool().query('SELECT catalog_imports FROM public.admin_onboarding_invites WHERE id=$1',[invite])).rows[0].catalog_imports).toEqual(original);
  await expect(serviceQuery('SELECT public.svc_commit_onboarding_catalog($1,$2,$3,$4)',[invite,key,adminId,'[]'])).rejects.toThrow('abandoned');
 });
 it.each(['prepare','commit'])('reconciles a lost %s response without duplicate catalogue rows',async stage=>{
  boundary.losePrepare=stage==='prepare';boundary.loseCommit=stage==='commit';
  const key=randomUUID(),payload={action:'import',request_id:key,source_url:source,rows:[row()],consent};
  const first=await request(payload);expect(first.body.uncertain).toBe(false);expect(first.body.outcomes).toHaveLength(1);
  const retry=await request(payload);expect(retry.body.outcomes).toHaveLength(1);
  expect((await getPool().query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(1);
 });
 it('reconciles a lost fence response and records another authorized admin as abandoning actor',async()=>{
  const key=randomUUID();await request({action:'import',request_id:key,source_url:source,rows:[row()],consent});
  boundary.actor=stranger;boundary.loseFence=true;
  const result=await request({action:'abandon',request_id:key});
  expect(result.status).toBe(200);expect(result.body).toMatchObject({abandoned:true,marker:{actor_id:stranger}});
  expect(result.body.outcomes).toHaveLength(1);
 });
 it('fences a not-yet-prepared request so a late HTTP import cannot start',async()=>{
  const key=randomUUID();expect((await request({action:'abandon',request_id:key})).body.abandoned).toBe(true);
  const late=await request({action:'import',request_id:key,source_url:source,rows:[row()],consent});
  expect(late.status).toBe(409);expect((await getPool().query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(0);
 });
 it('returns read-only confirmed history after activation and refuses further imports',async()=>{
  const key=randomUUID();await request({action:'import',request_id:key,source_url:source,rows:[row()],consent});
  await getPool().query("UPDATE public.businesses SET status='active' WHERE id=$1",[business]);
  await getPool().query("UPDATE public.admin_onboarding_invites SET status='active' WHERE id=$1",[invite]);
  const status=await request({action:'status',request_id:key});expect(status.status).toBe(200);expect(status.body.outcomes).toHaveLength(1);
  expect((await request({action:'import',request_id:randomUUID(),source_url:source,rows:[row()],consent})).status).toBe(409);
 });

 it('rehosts sanitized images by prepared entity identity only after permission persistence',async()=>{
  const png=await sharp({create:{width:2,height:2,channels:3,background:'#008800'}}).png().toBuffer();
  boundary.image.mockResolvedValue({body:png,contentType:'image/png'});
  const key=randomUUID(),result=await request({action:'import',request_id:key,source_url:source,
   rows:[row('first','product',source+'/first.png'),row('second','service',source+'/second.png')],consent});
  expect(result.status).toBe(200);expect(result.body.outcomes).toHaveLength(2);expect(objects.size).toBe(2);
  expect(events).toEqual(['svc_prepare_onboarding_catalog','upload','upload','svc_commit_onboarding_catalog']);
  for(const outcome of result.body.outcomes){
   const path=business+'/catalog-imports/'+key+'/'+outcome.entity_id+'.png';
   expect(objects.has(path)).toBe(true);
   const table=outcome.kind==='product'?'products':'services';
   const stored=(await getPool().query('SELECT image_url FROM public.'+table+' WHERE id=$1',[outcome.entity_id])).rows[0];
   expect(stored.image_url).toBe(storageOrigin+'/storage/v1/object/public/business-documents/'+path);
   expect((await sharp(objects.get(path)!).metadata()).format).toBe('png');
  }
  await request({action:'abandon',request_id:key});
  expect(objects.size).toBe(2);
 });
 it('fences a paused old image worker before correction and cleans only its uncommitted object',async()=>{
  const png=await sharp({create:{width:2,height:2,channels:3,background:'#008800'}}).png().toBuffer();
  let release!:(value:{body:Buffer;contentType:string})=>void,started!:()=>void;
  const waiting=new Promise<void>(resolve=>{started=resolve;});
  boundary.image.mockImplementationOnce(()=>{started();return new Promise(resolve=>{release=resolve;});});
  const key=randomUUID(),old=request({action:'import',request_id:key,source_url:source,rows:[row('slow','product',source+'/slow.png')],consent});
  await waiting;
  const fence=await request({action:'abandon',request_id:key});expect(fence.body).toMatchObject({abandoned:true,outcomes:[]});
  const fresh=await request({action:'import',request_id:randomUUID(),source_url:source,rows:[row('slow')],consent});
  expect(fresh.body.outcomes).toHaveLength(1);
  release({body:png,contentType:'image/png'});
  const oldResult=await old;expect(oldResult.body.abandoned).toBe(true);expect(oldResult.body.outcomes).toEqual([]);
  expect((await getPool().query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(1);
  expect(objects.size).toBe(0);
 });
 it('allows owner draft edits and soft deletion after preload while denying foreign-owner mutation',async()=>{
  const result=await request({action:'import',request_id:randomUUID(),source_url:source,rows:[row('draft','service')],consent});
  const id=result.body.outcomes[0].entity_id;
  const c=await getPool().connect();
  try{
   await c.query('BEGIN');await c.query('SET LOCAL ROLE authenticated');
   await c.query("SELECT set_config('request.jwt.claims',$1,true)",[JSON.stringify({sub:stranger,role:'authenticated'})]);
   expect((await c.query('UPDATE public.services SET name=$1 WHERE id=$2',['Foreign',id])).rowCount).toBe(0);
   await c.query("SELECT set_config('request.jwt.claims',$1,true)",[JSON.stringify({sub:owner,role:'authenticated'})]);
   expect((await c.query('UPDATE public.services SET name=$1 WHERE id=$2',['Owner edited',id])).rowCount).toBe(1);
   expect((await c.query('UPDATE public.services SET deleted_at=now() WHERE id=$1',[id])).rowCount).toBe(1);
   await c.query('COMMIT');
  }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
  expect((await getPool().query('SELECT is_active,deleted_at FROM public.services WHERE id=$1',[id])).rows[0]).toMatchObject({is_active:false,deleted_at:expect.any(Date)});
 });


 it('retains rejected rows through read-only recovery before explicit corrected resubmission',async()=>{
  const key=randomUUID(),bad=row('rejected','product','https://cdn.example/photo.png');
  await request({action:'import',request_id:key,source_url:source,rows:[row('valid'),bad],consent});
  const recovered=await request({action:'status',request_id:key});
  expect(recovered.body.snapshot.input.review.rows.map((r:{candidate_id:string})=>r.candidate_id)).toEqual(['valid','rejected']);
  expect(recovered.body.snapshot.input.review.errors[0].candidate_id).toBe('rejected');
  expect(recovered.body.outcomes.map((r:{candidate_id:string})=>r.candidate_id)).toEqual(['valid']);
  expect(recovered.body.abandoned).toBe(true);
  const correction=recovered.body.snapshot.input.review.rows.filter((r:{candidate_id:string})=>r.candidate_id==='rejected')
   .map((r:Record<string,unknown>)=>({...r,source_image_url:null}));
  const result=await request({action:'import',request_id:randomUUID(),source_url:source,rows:correction,consent});
  expect(result.body.outcomes.map((r:{candidate_id:string})=>r.candidate_id)).toEqual(['rejected']);
  expect((await getPool().query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(2);
 });
 it('persists all-rejected review errors without generating any catalogue write identity',async()=>{
  const key=randomUUID();const result=await request({action:'import',request_id:key,source_url:source,
   rows:[row('rejected','product','https://cdn.example/photo.png')],consent});
  expect(result.status).toBe(200);expect(result.body.outcomes).toEqual([]);expect(result.body.errors).toHaveLength(1);
  const state=(await request({action:'status',request_id:key})).body;
  expect(state.snapshot.rows).toEqual([]);expect(state.snapshot.input.review.rows).toHaveLength(1);
  expect(state.snapshot.input.review.errors).toHaveLength(1);expect(state.abandoned).toBe(true);
  expect(objects.size).toBe(0);expect(boundary.image).not.toHaveBeenCalled();
 });
 it.each(['active','cancelled'])('permits default read-only history after %s, including cleared live links',async status=>{
  const key=randomUUID();await request({action:'import',request_id:key,source_url:source,rows:[row()],consent});
  await getPool().query('UPDATE public.admin_onboarding_invites SET status=$1 WHERE id=$2',[status,invite]);
  if(status==='cancelled')await getPool().query('DELETE FROM public.businesses WHERE id=$1',[business]);
  else await getPool().query("UPDATE public.businesses SET status='active' WHERE id=$1",[business]);
  const history=await request({action:'status'});
  expect(history.status).toBe(200);expect(history.body.read_only).toBe(true);
  expect(history.body.imports[0].snapshot.request_id).toBe(key);expect(history.body.imports[0].outcomes).toHaveLength(1);
  expect((await request({action:'extract',source_url:source})).status).toBe(409);
  expect((await request({action:'import',request_id:randomUUID(),source_url:source,rows:[row()],consent})).status).toBe(409);
 });
 it.each(['numeric','operator','quoted'])('rejects inexact or unapproved %s price ingress without a rounded catalogue amount',async mode=>{
  const key=randomUUID();let body:unknown={action:'import',request_id:key,source_url:source,rows:[row()],consent};
  if(mode==='numeric')body=JSON.stringify(body).replace('"price":42','"price":2147483647.0000001');
  if(mode==='operator')body={...(body as object),rows:[{...row(),price_text:'2147483647.0000001'}]};
  if(mode==='quoted')body={...(body as object),rows:[{...row(),price:'42'}]};
  const result=await request(body);
  expect(result.status).toBe(200);expect(result.body.outcomes).toEqual([]);expect(result.body.errors).toHaveLength(1);
  expect((await getPool().query('SELECT count(*)::int AS n FROM public.products')).rows[0].n).toBe(0);
 });

 it('fails closed for mismatched ownership without preparing consent',async()=>{
  await getPool().query('UPDATE public.admin_onboarding_invites SET target_user_id=$1',[stranger]);
  expect((await request({action:'import',request_id:randomUUID(),source_url:source,rows:[row()],consent})).status).toBe(409);
  expect(events).toEqual([]);
 });
});
