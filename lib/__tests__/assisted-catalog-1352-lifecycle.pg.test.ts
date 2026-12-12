// @vitest-environment jsdom
import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import {randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {setupCatalogDatabase,seedCatalogDatabase,closeCatalogDatabase,extendCatalogLifecycleFixture,
 getPool,serviceQuery,authenticatedQuery,adminId,owner,stranger,business,invite} from '@/lib/onboarding/__tests__/catalog-pg-fixture';
import {pgTable,pgFixtureErrors} from '@/lib/onboarding/__tests__/catalog-pg-query';
// Actual handlers, actual finalizeOnboarding and actual ServicesPage Save/Delete.
// Auth verification, already-assigned channel, trial and storage/source are controlled boundaries.
// The reduced database fixture is not hosted/provider/full-schema certification.
const boundary=vi.hoisted(()=>({service:null as unknown,merchant:null as unknown,png:null as Buffer|null,
 trial:vi.fn(),unexpected:vi.fn(),actor:'10000000-0000-4000-8000-000000000002'}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>boundary.service}));
vi.mock('@/lib/supabase/server',()=>({createClient:async()=>boundary.merchant}));
vi.mock('@/lib/supabase/client',()=>({createClient:()=>boundary.merchant}));
vi.mock('@/lib/rate-limit',()=>({rateLimitResponseAsync:async()=>null}));
vi.mock('@/lib/auth/signin-bot-pass',()=>({checkSigninBotPass:async()=>({ok:true})}));
vi.mock('@/lib/onboarding/catalog-fetch',async original=>{
 const actual=await original<typeof import('@/lib/onboarding/catalog-fetch')>();
 return {...actual,createCatalogFetcher:()=>({image:async()=>({body:boundary.png!,contentType:'image/png'})})};
});
vi.mock('@/components/dashboard/DashboardProvider',()=>({useBusiness:()=>({id:'20000000-0000-4000-8000-000000000001',
 name:'Fixture merchant',country_code:'US',category:'salon',flow_type:'scheduling',subscription_tier:'free'})}));
vi.mock('@/hooks/useCategoryConfig',()=>({useCategoryConfig:()=>({labels:{defaultHasPrice:true,serviceName:'Service',serviceNamePlural:'Services',personLabelPlural:'Customers'}})}));
vi.mock('@/components/dashboard/PageHelp',()=>({PageHelp:()=>null}));
vi.mock('@/components/dashboard/ServiceIntakeSettings',()=>({ServiceIntakeSettings:()=>null}));
vi.mock('@/components/dashboard/ItemTaxFields',()=>({ItemTaxFields:()=>null}));
vi.mock('@/lib/observability/product-events',()=>({captureProductEvent:()=>{}}));
import {POST as importCatalog} from '@/app/api/admin/onboarding/[id]/catalog/route';
import {POST as recordConsent} from '@/app/api/account/consent/route';
import {POST as acceptInvite} from '@/app/api/onboarding/activate-admin-invite/route';
import {POST as verifyOnboarding} from '@/app/api/onboarding/verify/route';
import ServicesPage from '@/app/dashboard/services/page';
if(process.env.CI&&!process.env.TEST_DATABASE_URL)throw new Error('TEST_DATABASE_URL required in CI');
const origin='https://fixture.supabase.co',objects=new Map<string,Buffer>();
const merchantUser=()=>({id:boundary.actor,email:'merchant@example.test',email_confirmed_at:'2026-01-01T00:00:00Z',app_metadata:{},user_metadata:{}});
function makeClients(){
 const service={
  from:(table:string)=>pgTable(table,serviceQuery),
  auth:{
   getClaims:async(token:string)=>token==='fixture-admin'?{data:{claims:{sub:adminId,aal:'aal2',session_id:'fixture-session'}},error:null}:{data:null,error:{message:'invalid fixture token'}},
   getUser:async(token:string)=>({data:{user:token==='fixture-admin'?{id:adminId,email:'admin@example.test',app_metadata:{role:'admin'},factors:[]}:merchantUser()},error:null}),
  },
  rpc(name:string,input:Record<string,unknown>){
   if(name==='check_session_exists')return {maybeSingle:async()=>({data:{session_exists:true},error:null})};
   if(name==='activate_trial_if_eligible')return (async()=>{
    const row=(await getPool().query('SELECT status FROM public.businesses WHERE id=$1',[business])).rows[0];
    expect(row.status).toBe('active');boundary.trial(input);
    return {data:{activated:false,reason:'controlled trial boundary'},error:null};
   })();
   const parameters:Record<string,string[]>={
    svc_prepare_onboarding_catalog:['p_onboarding_id','p_request_id','p_actor_id','p_source_url','p_storage_origin','p_consent','p_rows','p_review'],
    svc_commit_onboarding_catalog:['p_onboarding_id','p_request_id','p_actor_id','p_images'],
    svc_abandon_onboarding_catalog:['p_onboarding_id','p_request_id','p_actor_id']};
   if(!parameters[name]){boundary.unexpected(name);throw new Error('Unexpected lifecycle RPC');}
   return (async()=>{try{
    const keys=parameters[name];const values=keys.map(key=>typeof input[key]==='object'?JSON.stringify(input[key]):input[key]);
    const result=await serviceQuery('SELECT public.'+name+'('+keys.map((_,i)=>'$'+(i+1)).join(',')+') AS result',values);
    return {data:result.rows[0].result,error:null};
   }catch(error){return {data:null,error:{message:(error as Error).message}};}})();
  },
  storage:{from:()=>({
   upload:async(path:string,buffer:Buffer)=>{if(objects.has(path))return {error:{message:'exists'}};objects.set(path,Buffer.from(buffer));return {error:null};},
   getPublicUrl:(path:string)=>({data:{publicUrl:origin+'/storage/v1/object/public/business-documents/'+path}}),
   download:async()=>({data:null,error:{message:'unexpected'}}),
   remove:async(paths:string[])=>{paths.forEach(path=>objects.delete(path));return {error:null};},
  })},
 };
 const merchant={
  from:(table:string)=>pgTable(table,(sql,values)=>authenticatedQuery(boundary.actor,sql,values)),
  auth:{getUser:async()=>({data:{user:merchantUser()},error:null}),getSession:async()=>({data:{session:{access_token:'fixture-owner'}}})},
 };
 boundary.service=service;boundary.merchant=merchant;
}
const request=(path:string,body:unknown,admin=false)=>new NextRequest('https://www.waaiio.com'+path,
 {method:'POST',headers:{'Content-Type':'application/json',Origin:admin?'https://admin.waaiio.com':'https://www.waaiio.com',
 ...(admin?{Authorization:'Bearer fixture-admin'}:{})},body:JSON.stringify(body)});
describe.skipIf(!process.env.TEST_DATABASE_URL)('actual assisted catalogue activation and merchant lifecycle',()=>{
 beforeAll(async()=>{
  await setupCatalogDatabase();await extendCatalogLifecycleFixture();await seedCatalogDatabase();
  await getPool().query('UPDATE public.businesses SET assigned_channel_id=$1 WHERE id=$2',['50000000-0000-4000-8000-000000000001',business]);
  boundary.png=await sharp({create:{width:2,height:2,channels:3,background:'#009900'}}).png().toBuffer();
  makeClients();vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL',origin);
  vi.stubGlobal('fetch',vi.fn(async()=>{boundary.unexpected('fetch');throw new Error('Unexpected external fetch');}));
  vi.stubGlobal('confirm',vi.fn(()=>true));vi.stubGlobal('alert',vi.fn());
 },30_000);
 afterAll(async()=>{cleanup();vi.unstubAllGlobals();vi.unstubAllEnvs();await closeCatalogDatabase();});
 it('preserves preload through actual consent/activation handlers and owner Save/Delete, denying foreign writes',async()=>{
  const key=randomUUID(),permission={merchant_name:'Fixture merchant',merchant_contact:'merchant@example.test',
   permission_at:'2026-01-01T00:00:00Z',evidence_reference:'message:fixture-merchant-request',source_rights_confirmed:true};
  const rows=['product','service'].map(kind=>({candidate_id:kind+'_1',kind,name:kind==='service'?'Imported haircut':'Imported retail',
   price:42,currency:'USD',price_confirmed:true,description:'Reviewed',category:'Fixture',
   source_image_url:'https://merchant.example/'+kind+'.png'}));
  const imported=await importCatalog(request('/api/admin/onboarding/'+invite+'/catalog',
   {action:'import',request_id:key,source_url:'https://merchant.example/menu',rows,consent:permission},true),{params:Promise.resolve({id:invite})});
  const importedBody=await imported.json();expect(imported.status,JSON.stringify(importedBody)).toBe(200);
  expect(importedBody.outcomes).toHaveLength(2);expect(objects.size).toBe(2);
  const serviceId=importedBody.outcomes.find((row:{kind:string})=>row.kind==='service').entity_id;
  const productId=importedBody.outcomes.find((row:{kind:string})=>row.kind==='product').entity_id;
  const before=(await getPool().query('SELECT catalog_imports,catalog_import_results FROM public.admin_onboarding_invites WHERE id=$1',[invite])).rows[0];

  const denied=await acceptInvite(request('/api/onboarding/activate-admin-invite',{}));expect(denied.status).toBe(409);
  const consentResponse=await recordConsent(request('/api/account/consent',
   {marketing_emails:false,analytics:false,ai_processing:true,terms_accepted:true}));
  const consentBody=await consentResponse.json();expect(consentResponse.status,JSON.stringify(consentBody)).toBe(200);
  expect(consentBody.consent).toMatchObject({terms_version:'fixture-terms',policy_version:'fixture-privacy',
   consented_at:expect.any(String),terms_accepted_at:expect.any(String)});
  const accepted=await acceptInvite(request('/api/onboarding/activate-admin-invite',{}));
  const acceptedBody=await accepted.json();expect(accepted.status,JSON.stringify({body:acceptedBody,errors:pgFixtureErrors})).toBe(200);expect(acceptedBody).toMatchObject({business_id:business,checkout_required:false});
  expect((await getPool().query('SELECT status FROM public.businesses WHERE id=$1',[business])).rows[0].status).toBe('pending');

  const verified=await verifyOnboarding(request('/api/onboarding/verify',{business_id:business,plan:'free'}));
  const verifiedBody=await verified.json();expect(verified.status,JSON.stringify(verifiedBody)).toBe(200);
  expect(verifiedBody).toMatchObject({status:'success',business_id:business,plan:'free'});
  expect((await getPool().query('SELECT status FROM public.businesses WHERE id=$1',[business])).rows[0].status).toBe('active');
  expect((await getPool().query('SELECT status,plan FROM public.subscriptions WHERE business_id=$1',[business])).rows[0]).toEqual({status:'active',plan:'free'});
  expect((await getPool().query('SELECT role FROM public.profiles WHERE id=$1',[owner])).rows[0].role).toBe('restaurant_owner');
  const after=(await getPool().query('SELECT status,catalog_imports,catalog_import_results FROM public.admin_onboarding_invites WHERE id=$1',[invite])).rows[0];
  expect(after.status).toBe('active');expect(after.catalog_imports).toEqual(before.catalog_imports);expect(after.catalog_import_results).toEqual(before.catalog_import_results);
  expect((await getPool().query('SELECT is_active FROM public.services WHERE id=$1',[serviceId])).rows[0].is_active).toBe(false);
  expect(boundary.trial).toHaveBeenCalledOnce();

  render(React.createElement(ServicesPage));
  const card=await screen.findByText('Imported haircut');await act(async()=>{fireEvent.click(card);});
  fireEvent.change(screen.getByDisplayValue('Imported haircut'),{target:{value:'Owner edited haircut'}});
  await act(async()=>{
   fireEvent.click(screen.getByRole('button',{name:'Save Changes'}));
   await waitFor(async()=>expect((await getPool().query('SELECT name FROM public.services WHERE id=$1',[serviceId])).rows[0].name,JSON.stringify(pgFixtureErrors)).toBe('Owner edited haircut'));
  });
  await waitFor(()=>expect(screen.getByText('Owner edited haircut')).toBeTruthy());
  await act(async()=>{fireEvent.click(screen.getByText('Owner edited haircut'));});
  await act(async()=>{
   fireEvent.click(screen.getByRole('button',{name:'Delete Service'}));
   await waitFor(async()=>expect((await getPool().query('SELECT deleted_at FROM public.services WHERE id=$1',[serviceId])).rows[0].deleted_at).not.toBeNull());
  });
  await waitFor(()=>expect(screen.queryByText('Owner edited haircut')).toBeNull());
  expect(vi.mocked(alert)).not.toHaveBeenCalled();

  expect((await authenticatedQuery(owner,'UPDATE public.products SET name=$1 WHERE id=$2',['Owner edited retail',productId])).rowCount).toBe(1);
  expect((await authenticatedQuery(stranger,'UPDATE public.products SET name=$1 WHERE id=$2',['Foreign edit',productId])).rowCount).toBe(0);
  expect((await authenticatedQuery(stranger,'UPDATE public.services SET name=$1 WHERE id=$2',['Foreign edit',serviceId])).rowCount).toBe(0);
  expect((await authenticatedQuery(owner,'UPDATE public.products SET deleted_at=now(),is_active=false WHERE id=$1',[productId])).rowCount).toBe(1);
  expect((await getPool().query('SELECT catalog_imports,catalog_import_results FROM public.admin_onboarding_invites WHERE id=$1',[invite])).rows[0]).toEqual(before);
  expect(objects.size).toBe(2);expect(boundary.unexpected).not.toHaveBeenCalled();
 },20_000);
});
