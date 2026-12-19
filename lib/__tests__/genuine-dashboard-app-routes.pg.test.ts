/** PR9 actual HTTP handlers with real full-replay PostgreSQL17 and synthetic authenticated actors. */
import { afterAll,afterEach,beforeAll,beforeEach,describe,expect,it,vi } from 'vitest';
import { Client } from 'pg';
import { randomBytes,randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
const url=process.env.WAAIIO_VERIFY_PR9_TEST_DATABASE_URL;
if(!url||!['localhost','127.0.0.1'].includes(new URL(url).hostname)||new URL(url).pathname!=='/waaiio_verify_pr9_app_test')throw new Error('Disposable Verify PR9 PostgreSQL17 required');
const h=vi.hoisted(()=>({auth:vi.fn(),admin:vi.fn(),service:vi.fn(),step:vi.fn()}));
vi.mock('@/lib/api-auth',()=>({authenticateRequest:h.auth}));
vi.mock('@/lib/admin-auth',()=>({requirePlatformAdmin:h.admin}));
vi.mock('@/lib/admin-step-up',()=>({consumeStepUp:h.step,StepUpError:class extends Error{}}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:h.service}));
import { GET,POST } from '@/app/api/genuine-check/dashboard/route';
import { GET as adminGet,POST as adminPost } from '@/app/api/admin/businesses/[id]/verify/route';
let db:Client,actor:string,admin:string;
const businesses:string[]=[];
const query=async(sql:string,args:unknown[]=[]) => (await db.query(sql,args)).rows;
const value=async(sql:string,args:unknown[]=[]) => (await query(sql,args))[0]?.r;
const hex=()=>randomBytes(32).toString('hex');
async function rpc(name:string,args:Record<string,unknown>={}){
 if(!/^svc_genuine_[a-z0-9_]+_64[569]$|^svc_genuine_[a-z0-9_]+_65[45]$/.test(name)||Object.keys(args).some(key=>!/^p_[a-z0-9_]+$/.test(key)))throw new Error('Unexpected RPC');
 await db.query('BEGIN');try{await db.query('SET LOCAL ROLE service_role');const entries=Object.entries(args);const data=await value('SELECT public.'+name+'('+entries.map(([key],i)=>key+'=>$'+(i+1)).join(',')+') r',entries.map(([key,v])=>v==null?null:key==='p_rows'?JSON.stringify(v):v));await db.query('COMMIT');return {data,error:null};}catch(error){await db.query('ROLLBACK');return {data:null,error:{code:(error as {code?:string}).code??'unknown'}};}
}
const service={rpc} as unknown as SupabaseClient;
const svc=async(suffix:number,name:string,args:Record<string,unknown>)=>{const result=await rpc(`svc_genuine_${name}_${suffix}`,args);expect(result.error).toBeNull();return result.data;};
const toggle=async(enabled:boolean)=>expect(await value('SELECT private.genuine_set_rollout_649($1,$2,$3) r',[enabled,admin,'disposable PR9 fixture'])).toMatchObject({enabled});
async function user(){const id=randomUUID();await query('INSERT INTO auth.users(id,email) VALUES($1,$2)',[id,id+'@pr9.test']);return id;}
async function brand(){const id=randomUUID(),owner=await user();await query("INSERT INTO businesses(id,owner_id,name,slug,country_code,address,city,phone,status,timezone,bot_code) VALUES($1,$2,'Verify PR9',$1::uuid::text,'NG','Addr','City','15550000001','active','Africa/Lagos',$3)",[id,owner,'VQ'+id.replaceAll('-','').slice(0,16).toUpperCase()]);businesses.push(id);expect(await value("SELECT public.admin_grant_capability($1,'genuine_check',$2,'fixture contract') r",[id,owner])).toMatchObject({success:true});return {id,owner};}
async function member(b:{id:string},role:string){const id=await user();await query("INSERT INTO business_members(business_id,user_id,email,role,status) VALUES($1,$2,$3,$4,'active')",[b.id,id,id+'@pr9.test',role]);return id;}
const get=(businessId:string,op:string,params:Record<string,string>={})=>GET(new NextRequest('https://local.test/api/genuine-check/dashboard?'+new URLSearchParams({businessId,op,...params})));
const post=(businessId:string,op:string,params:Record<string,unknown>={})=>POST(new NextRequest('https://local.test/api/genuine-check/dashboard',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({businessId,op,...params})}));
async function warning(){
 const b=await brand();await toggle(true);actor=b.owner;const scope={p_business_id:b.id,p_actor:b.owner};
 const line=await svc(649,'create_line',{...scope,p_name:'Coffee',p_batch:null,p_made_on:null,p_made_at:null,p_best_before:null,p_precision:null,p_note:null,p_placement:'hidden',p_threshold:2,p_age:false});
 const admit=await svc(649,'admit_batch',{...scope,p_line_id:line,p_request_id:randomUUID(),p_source:'generated',p_reserved_rows:1});
 const job=await svc(649,'worker_claim_batch',{p_maintenance_only:false});
 const code=hex(),row={row_number:1,item_hash:code,promo_hash:hex(),encrypted_code:randomBytes(12).toString('hex')+':'+randomBytes(16).toString('hex')+':'+randomBytes(16).toString('hex'),display_suffix:'N2WF'};
 await svc(649,'worker_insert_chunk',{p_batch_id:admit.batch_id,p_token:job.lease_token,p_expected_cursor:0,p_expected_byte:0,p_next_byte:0,p_rows:[row]});
 await svc(649,'worker_complete_batch',{p_batch_id:admit.batch_id,p_token:job.lease_token,p_digest:null});
 await svc(646,'worker_cleanup_batch',{p_batch_id:admit.batch_id,p_token:job.lease_token,p_object_deleted:false});
 await svc(646,'worker_cleanup_batch',{p_batch_id:admit.batch_id,p_token:job.lease_token,p_object_deleted:false});
 const check=(phone:string)=>svc(649,'check_v2',{p_business_id:b.id,p_genuine_hash:code,p_promo_hash:null,p_phone_key:phone,p_promo_phone:null,p_inbound_message_id:randomUUID(),p_mode:'explicit',p_age_answer:null});
 expect((await check(hex())).result).toBe('first');const phone=hex(),checkResult=await check(phone);expect(checkResult.result).toBe('repeat_warning');
 expect(await svc(654,'submit_report',{p_business_id:b.id,p_event_id:checkResult.check_event_id,p_phone_key:phone,p_reporter_phone:'+15550001234',p_shop_text:'Market',p_location_lat:6.5,p_location_lng:3.3})).toBe('created');
 const reportId=await value('SELECT id r FROM genuine_reports WHERE check_event_id=$1',[checkResult.check_event_id]);
 const itemId=await value('SELECT id r FROM genuine_item_codes WHERE business_id=$1 AND normalized_code_hash=$2',[b.id,code]);return {b,line:line as string,itemId,reportId,batchId:admit.batch_id,phone};
}
describe('Verify PR9 actual dashboard HTTP routes (disposable PG17)',()=>{
 beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();expect(Number(await value("SELECT current_setting('server_version_num') r"))).toBeGreaterThanOrEqual(170000);admin=await user();await query("UPDATE auth.users SET raw_app_meta_data='{\"role\":\"admin\"}'::jsonb WHERE id=$1",[admin]);});
 beforeEach(()=>{vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');h.auth.mockReset().mockImplementation(()=>({service,user:{id:actor}}));h.admin.mockReset().mockImplementation(()=>({id:actor,userId:actor,sessionId:'fixture'}));h.service.mockReturnValue(service);h.step.mockReset().mockResolvedValue(true);});
 afterEach(async()=>{await toggle(false);if(businesses.length){const ids=businesses.splice(0);await query('DELETE FROM businesses WHERE id=ANY($1)',[ids]);await query('DELETE FROM private.genuine_import_cleanup_646 WHERE business_id=ANY($1)',[ids]);await query('DELETE FROM private.genuine_export_assembly_646 WHERE business_id=ANY($1)',[ids]);}vi.unstubAllEnvs();});
 afterAll(async()=>{await db?.end();});
 it('returns exact counts and masked flag/report projections for a current owner',async()=>{
  const w=await warning();const counts=await get(w.b.id,'counts',{lineId:w.line});expect(counts.status).toBe(200);expect((await counts.json()).data).toMatchObject({business:{billable_checks:2},line:{codes_loaded:1,checks:2,distinct_checkers:2,warnings:1,reports:1,flagged_codes:1},permissions:{can_export_data:true,can_reveal_contact:true,can_flag_action:true}});
  const flags=await get(w.b.id,'flags');expect((await flags.json()).data[0]).toMatchObject({id:w.itemId,masked_code:'••••N2WF',reports:1});const reports=await get(w.b.id,'reports');const body=await reports.json();expect(body.data[0]).toMatchObject({id:w.reportId,masked_phone:'••••1234'});expect(JSON.stringify(body)).not.toContain('+15550001234');expect(JSON.stringify(body)).not.toContain(w.phone);
 });
 it('actual database denies staff and cross-tenant report reads and manager contact reveals',async()=>{
  const w=await warning(),other=await brand();actor=other.owner;expect((await get(w.b.id,'reports')).status).toBe(403);actor=await member(w.b,'staff');expect((await get(w.b.id,'reports')).status).toBe(403);actor=await member(w.b,'manager');expect((await get(w.b.id,'reports')).status).toBe(200);expect((await post(w.b.id,'contact',{reportId:w.reportId})).status).toBe(403);
 });
 it('one authorized contact reveal is audit-first, and historical revocation hides private contact and pin',async()=>{
  const w=await warning();const response=await post(w.b.id,'contact',{reportId:w.reportId});expect(response.status).toBe(200);expect((await response.json()).data).toMatchObject({phone:'+15550001234',report_id:w.reportId});expect(await value("SELECT count(*)::int r FROM private.genuine_dashboard_audit_655 WHERE business_id=$1 AND action='contact_reveal'",[w.b.id])).toBe(1);
  await value("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'fixture revoked') r",[w.b.id,w.b.owner]);const reports=await get(w.b.id,'reports');expect((await reports.json()).data[0]).toMatchObject({masked_phone:'••••1234',shop_text:null,location_lat:null,location_lng:null,contact_available:false});expect((await post(w.b.id,'contact',{reportId:w.reportId})).status).toBe(403);
 });
 it('marks reviewed through the exact version and rejects stale flag update',async()=>{
  const w=await warning();const flags=(await (await get(w.b.id,'flags')).json()).data;const expected=flags[0].state_changed_at;expect((await post(w.b.id,'flag_action',{itemId:w.itemId,expected,action:'mark_reviewed'})).status).toBe(200);const next=(await (await get(w.b.id,'flags')).json()).data;expect(next[0].review_state).toBe('reviewed');expect((await post(w.b.id,'flag_action',{itemId:w.itemId,expected,action:'dismiss'})).status).toBe(403);
 });
 it('exports masked rows through actual audited SQL and denies manager export',async()=>{
  const w=await warning();const csv=await get(w.b.id,'download',{kind:'reports'});expect(csv.status).toBe(200);const text=await csv.text();expect(text).toContain('••••1234');expect(text).not.toContain('+15550001234');expect(text).not.toContain(w.phone);actor=await member(w.b,'manager');expect((await get(w.b.id,'download',{kind:'reports'})).status).toBe(403);
 });
 it('platform admin monthly and audited ceiling actions use actual role and exact step-up-bound actor',async()=>{
  const w=await warning();const params={params:Promise.resolve({id:w.b.id})};const read=()=>adminGet(new NextRequest('https://local.test/api/admin/businesses/'+w.b.id+'/verify?month='+new Date().toISOString().slice(0,7)),params);actor=w.b.owner;expect((await read()).status).toBe(403);actor=admin;expect((await read()).status).toBe(200);const result=await adminPost(new NextRequest('https://local.test/api/admin/businesses/'+w.b.id+'/verify',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({perHour:42,stepUpId:'fixture'})}),params);expect(result.status).toBe(200);expect(h.step).toHaveBeenCalledWith(expect.objectContaining({id:admin}),'fixture','messaging_config',w.b.id,{operation:'verify_hourly_ceiling',per_hour:42});expect(await value('SELECT per_hour r FROM genuine_not_found_ceilings WHERE business_id=$1',[w.b.id])).toBe(42);
 });
});
