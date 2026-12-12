import {parseCatalogJson} from '@/lib/onboarding/catalog-price';
import { NextRequest,NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { adminCorsHeaders,resolveAdminOrigin } from '@/lib/admin-cors';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { extractCatalog } from '@/lib/onboarding/catalog-extract';
import { catalogUrl,CatalogSourceError } from '@/lib/onboarding/catalog-fetch';
import { abandonCatalogImport,catalogStatus,catalogTarget,readCatalogInvite,runCatalogImport,CatalogRequestError } from '@/lib/onboarding/catalog-run';
export const runtime='nodejs';
export const maxDuration=180;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function OPTIONS(request:NextRequest) {
 return new NextResponse(null,{status:resolveAdminOrigin(request.headers.get('origin'))?204:403,headers:adminCorsHeaders(request.headers.get('origin'))});
}
async function readBody(request:NextRequest) {
 if(!request.headers.get('content-type')?.split(';')[0].trim().toLowerCase().match(/^application\/json$/))
  throw new CatalogRequestError('Send a JSON request.');
 const reader=request.body?.getReader();if(!reader) throw new CatalogRequestError('Request body is required.');
 const chunks:Uint8Array[]=[];let bytes=0;
 try {
  while(true){const result=await reader.read();if(result.done)break;bytes+=result.value.byteLength;
   if(bytes>256*1024) throw new CatalogRequestError('Review request is too large.',413);chunks.push(result.value);}
 } finally {await reader.cancel().catch(()=>{});}
 try{const data:unknown=parseCatalogJson(Buffer.concat(chunks).toString('utf8'));
  if(!data||typeof data!=='object'||Array.isArray(data))throw new Error();
  return data as Record<string,unknown>;}
 catch{throw new CatalogRequestError('Invalid JSON request.');}
}
export async function POST(request:NextRequest,{params}:{params:Promise<{id:string}>}) {
 const origin=request.headers.get('origin');
 const headers=adminCorsHeaders(origin);
 const reply=(data:unknown,status=200)=>NextResponse.json(data,{status,headers});
 try {
  if(!origin || (!resolveAdminOrigin(origin)&&origin!==request.nextUrl.origin)) return reply({error:'Unsupported request origin.'},403);
  const admin=await requirePlatformAdmin(request,{requiredRole:'admin'});
  if(!admin)return reply({error:'Full administrator access with verified MFA is required.'},403);
  const limit=await rateLimitResponseAsync('admin-catalog:'+admin.userId,20,60_000);
  if(limit){Object.entries(headers).forEach(([name,value])=>limit.headers.set(name,value));return limit;}
  const {id}=await params;if(!UUID.test(id))return reply({error:'Invalid onboarding identity.'},400);
  const body=await readBody(request);
  const service=createServiceClient({noStore:true});
  const invite=await readCatalogInvite(service,id);
  if(body.action==='status') {
   let metadata:{status:string;read_only:boolean;currency:string|null;capabilities:string[]}={status:invite.status,read_only:true,currency:null,capabilities:[]};
   if(invite.status==='customer_action_required'){
    try{const target=await catalogTarget(service,invite);metadata={...metadata,read_only:false,currency:target.currency,capabilities:target.capabilities};}
    catch{/* Immutable history remains readable when the live target is no longer eligible. */}
   }
   if(body.request_id!=null) {
    if(typeof body.request_id!=='string'||!UUID.test(body.request_id))return reply({error:'Invalid import identity.'},400);
    const state=catalogStatus(invite,body.request_id);
    return reply({request_id:body.request_id,found:!!state,...state,...metadata});
   }
   return reply({...metadata,
    imports:Object.values(invite.catalog_imports).map(snapshot=>catalogStatus(invite,snapshot.request_id))});
  }
  if(body.action==='abandon') {
   if(typeof body.request_id!=='string'||!UUID.test(body.request_id))return reply({error:'Invalid import identity.'},400);
   return reply(await abandonCatalogImport(service,invite,body.request_id,admin.userId));
  }
  await catalogTarget(service,invite);
  if(typeof body.source_url!=='string')return reply({error:'Enter a public website URL.'},400);
  const source=catalogUrl(body.source_url).href;
  if(body.action==='extract') {
   const extractionLimit=await rateLimitResponseAsync('admin-catalog-extract:'+admin.userId,5,60_000);
   if(extractionLimit){Object.entries(headers).forEach(([name,value])=>extractionLimit.headers.set(name,value));return extractionLimit;}
   return reply(await extractCatalog(source));
  }
  if(body.action==='import') {
   if(typeof body.request_id!=='string'||!UUID.test(body.request_id))return reply({error:'Invalid import identity.'},400);
   return reply(await runCatalogImport(service,invite,admin.userId,body.request_id,source,body.rows,body.consent));
  }
  return reply({error:'Unsupported catalogue action.'},400);
 } catch(error) {
  if(error instanceof CatalogRequestError) return reply({error:error.message},error.status);
  if(error instanceof CatalogSourceError) return reply({error:error.message},422);
  return reply({error:'The catalogue request could not be completed. Check import status before retrying.'},503);
 }
}
