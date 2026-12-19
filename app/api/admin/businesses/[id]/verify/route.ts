import { NextResponse, type NextRequest } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { createServiceClient } from '@/lib/supabase/service';
import { isUuid, verifyRolloutEnabled, verifyRpc } from '@/lib/genuine/service';

export const dynamic='force-dynamic';
export const runtime='nodejs';
const headers=(request:NextRequest)=>({...adminCorsHeaders(request.headers.get('origin'),'GET, POST, OPTIONS'),'Cache-Control':'private, no-store'});
const reply=(request:NextRequest,data:unknown,status=200)=>NextResponse.json(data,{status,headers:headers(request)});
export async function OPTIONS(request:NextRequest){return new NextResponse(null,{status:204,headers:headers(request)});}
export async function GET(request:NextRequest,{params}:{params:Promise<{id:string}>}){
  const admin=await requirePlatformAdmin(request,{requiredRole:'admin'});if(!admin)return reply(request,{error:'Unauthorized'},403);
  if(!verifyRolloutEnabled())return reply(request,{error:'Verify is unavailable'},404);
  const {id}=await params,month=request.nextUrl.searchParams.get('month');
  if(!isUuid(id)||!month||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return reply(request,{error:'Invalid request'},400);
  try{const data=await verifyRpc(createServiceClient({noStore:true}),'admin_month',{p_business_id:id,p_actor:admin.id,p_month:month+'-01'},655);return data==null?reply(request,{error:'Verify data unavailable'},403):reply(request,{data});}
  catch{return reply(request,{error:'Verify data temporarily unavailable'},503);}
}
export async function POST(request:NextRequest,{params}:{params:Promise<{id:string}>}){
  const admin=await requirePlatformAdmin(request,{requiredRole:'admin'});if(!admin)return reply(request,{error:'Unauthorized'},403);
  // Audited rate ceiling only. This endpoint never grants the capability or activates Verify.
  if(!verifyRolloutEnabled())return reply(request,{error:'Verify is unavailable'},404);
  const {id}=await params;
  if(!isUuid(id))return reply(request,{error:'Invalid request'},400);
  let body:unknown;try{body=await request.json();}catch{return reply(request,{error:'Invalid request'},400);}
  if(!body||typeof body!=='object'||Array.isArray(body))return reply(request,{error:'Invalid request'},400);
  const {perHour,stepUpId}=body as Record<string,unknown>;
  if(typeof perHour!=='number'||!Number.isInteger(perHour)||perHour<0||perHour>2147483647)return reply(request,{error:'Invalid hourly ceiling'},400);
  try { await consumeStepUp(admin,typeof stepUpId==='string'?stepUpId:'','messaging_config',id,{operation:'verify_hourly_ceiling',per_hour:perHour}); }
  catch(error){return reply(request,{error:error instanceof StepUpError?error.message:'Step-up authorization required',code:'step_up_required'},403);}
  try{const data=await verifyRpc(createServiceClient({noStore:true}),'admin_ceiling',{p_business_id:id,p_actor:admin.id,p_per_hour:perHour},655);return data==null?reply(request,{error:'Verify data unavailable'},403):reply(request,{data});}
  catch{return reply(request,{error:'Verify ceiling could not be updated'},503);}
}
