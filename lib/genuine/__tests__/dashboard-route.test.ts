import { beforeEach,afterEach,describe,expect,it,vi } from 'vitest';
import { NextRequest } from 'next/server';
const h=vi.hoisted(()=>({auth:vi.fn(),rpc:vi.fn()}));
vi.mock('@/lib/api-auth',()=>({authenticateRequest:h.auth}));
import { GET,POST } from '@/app/api/genuine-check/dashboard/route';
const businessId='10000000-0000-4000-8000-000000000001',actor='20000000-0000-4000-8000-000000000001',lineId='30000000-0000-4000-8000-000000000001',batchId='40000000-0000-4000-8000-000000000001',itemId='50000000-0000-4000-8000-000000000001';
let values:Map<string,unknown>;
const access={active_contract:true,has_history:true,owner:true,can_manage_existing:true,can_generate:true,can_export:true,can_create_line:true};
const get=(op:string,params:Record<string,string>={},cookie?:string)=>new NextRequest('https://local.test/api/genuine-check/dashboard?'+new URLSearchParams({businessId,op,...params}),cookie?{headers:{cookie}}:undefined);
const post=(op:string,params:Record<string,unknown>={})=>new NextRequest('https://local.test/api/genuine-check/dashboard',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({businessId,op,...params})});
beforeEach(()=>{
 vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');values=new Map<string,unknown>([['svc_genuine_rollout_649',true],['svc_genuine_access_645',access]]);
 h.auth.mockReset().mockResolvedValue({user:{id:actor},service:{rpc:h.rpc}});
 h.rpc.mockReset().mockImplementation(async(name:string,args:Record<string,unknown>)=>({data:name==='svc_genuine_access_645'&&(args.p_business_id!==businessId||args.p_actor!==actor)?null:values.get(name)??null,error:null}));
});
afterEach(()=>vi.unstubAllEnvs());
describe('Verify dashboard authorization and data export',()=>{
 it('denies switched-off or impersonated routes and foreign business before its data RPC',async()=>{
  vi.stubEnv('WAAIIO_VERIFY_ENABLED','false');expect((await GET(get('counts'))).status).toBe(404);expect(h.auth).not.toHaveBeenCalled();vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');
  expect((await GET(get('flags',{},'impersonate_business_id=x'))).status).toBe(403);expect((await GET(get('counts',{businessId:lineId}))).status).toBe(403);expect(h.rpc).not.toHaveBeenCalledWith('svc_genuine_dashboard_counts_655',expect.anything());
 });
 it('pins actor to authenticated user, validates paired cursors and calls scoped database pages',async()=>{
  values.set('svc_genuine_dashboard_flags_655',[]);expect((await GET(get('flags',{afterAt:'2026-12-18T00:00:00Z'}))).status).toBe(400);
  expect((await GET(get('flags',{afterAt:'2026-12-18T00:00:00.123456Z',afterId:itemId,actor:'foreign'}))).status).toBe(200);
  expect(h.rpc).toHaveBeenCalledWith('svc_genuine_dashboard_flags_655',{p_business_id:businessId,p_actor:actor,p_after_at:'2026-12-18T00:00:00.123456Z',p_after_id:itemId,p_limit:100});
 });
 it('requires active contract and an audited service contact response; never reveals denied data',async()=>{
  values.set('svc_genuine_contact_655',{report_id:itemId,phone:'+15550000001',name:null});values.set('svc_genuine_access_645',{...access,active_contract:false});
  expect((await POST(post('contact',{reportId:itemId}))).status).toBe(403);expect(h.rpc).not.toHaveBeenCalledWith('svc_genuine_contact_655',expect.anything());
  values.set('svc_genuine_access_645',access);values.set('svc_genuine_contact_655',null);expect((await POST(post('contact',{reportId:itemId}))).status).toBe(403);
 });
 it('passes exact flag version and existing line/batch/item void authority',async()=>{
  values.set('svc_genuine_flag_action_655',true);values.set('svc_genuine_void_item_649',true);
  expect((await POST(post('flag_action',{itemId,expected:'2026-12-18T00:00:00.123456Z',action:'dismiss'}))).status).toBe(200);
  expect(h.rpc).toHaveBeenCalledWith('svc_genuine_flag_action_655',{p_business_id:businessId,p_actor:actor,p_item_id:itemId,p_expected:'2026-12-18T00:00:00.123456Z',p_action:'dismiss'});
  expect((await POST(post('void_flag',{lineId,batchId,itemId}))).status).toBe(200);
  expect(h.rpc).toHaveBeenCalledWith('svc_genuine_void_item_649',{p_business_id:businessId,p_actor:actor,p_line_id:lineId,p_batch_id:batchId,p_item_id:itemId});
 });
 it('streams only fixed masked CSV columns, escapes formulas and uses auditable export authority',async()=>{
  values.set('svc_genuine_data_export_655',[{id:itemId,product_name:'=SUM(1,2)',masked_phone:'••••0001',created_at:'2026-12-18T00:00:00Z',phone:'+15550000001',raw_code:'SECRET'}]);
  const response=await GET(get('download',{kind:'reports'}));expect(response.status).toBe(200);expect(response.headers.get('Cache-Control')).toBe('private, no-store');expect(response.headers.get('Content-Disposition')).toContain('attachment');const csv=await response.text();expect(csv).toContain('"\'=SUM(1,2)"');expect(csv).toContain('••••0001');expect(csv).not.toContain('+15550000001');expect(csv).not.toContain('SECRET');expect(h.rpc).toHaveBeenCalledWith('svc_genuine_data_export_655',{p_business_id:businessId,p_actor:actor,p_kind:'reports',p_after_at:null,p_after_id:null,p_limit:100});
 });
 it('refuses a denied export rather than delivering a CSV body',async()=>{expect((await GET(get('download',{kind:'reports'}))).status).toBe(403);expect((await GET(get('download',{kind:'raw_codes'}))).status).toBe(400);});
});
