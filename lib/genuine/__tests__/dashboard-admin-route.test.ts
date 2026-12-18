import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { NextRequest } from 'next/server';
const h=vi.hoisted(()=>({admin:vi.fn(),rpc:vi.fn(),consume:vi.fn()}));
vi.mock('@/lib/admin-auth',()=>({requirePlatformAdmin:h.admin}));
vi.mock('@/lib/admin-step-up',()=>({consumeStepUp:h.consume,StepUpError:class extends Error{}}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>({rpc:h.rpc})}));
import { GET,POST } from '@/app/api/admin/businesses/[id]/verify/route';
const id='10000000-0000-4000-8000-000000000001',actor='20000000-0000-4000-8000-000000000001';
const params={params:Promise.resolve({id})};
const get=()=>new NextRequest('https://waaiio.com/api/admin/businesses/'+id+'/verify?month=2026-12',{headers:{origin:'https://admin.waaiio.com'}});
const post=(body:unknown)=>new NextRequest('https://waaiio.com/api/admin/businesses/'+id+'/verify',{method:'POST',headers:{'Content-Type':'application/json',origin:'https://admin.waaiio.com'},body:JSON.stringify(body)});
beforeEach(()=>{vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');h.admin.mockReset().mockResolvedValue({id:actor});h.consume.mockReset().mockResolvedValue(undefined);h.rpc.mockReset().mockResolvedValue({data:{business_id:id,month:'2026-12-01',billable_checks:30,not_found_checks:3,not_found_ceiling:2000},error:null});});
afterEach(()=>vi.unstubAllEnvs());
describe('Verify platform admin controls',()=>{
 it('requires full AAL2 admin auth for both methods and fails closed when unavailable',async()=>{h.admin.mockResolvedValue(null);expect((await GET(get(),params)).status).toBe(403);expect((await POST(post({perHour:2000}),params)).status).toBe(403);expect(h.rpc).not.toHaveBeenCalled();expect(h.admin).toHaveBeenCalledWith(expect.anything(),{requiredRole:'admin'});});
 it('pins path business and authenticated actor for exact monthly breakdown and no-store cross origin',async()=>{const res=await GET(get(),params);expect(res.status).toBe(200);expect(res.headers.get('cache-control')).toBe('private, no-store');expect(h.rpc).toHaveBeenCalledWith('svc_genuine_admin_month_655',{p_business_id:id,p_actor:actor,p_month:'2026-12-01'});});
 it('uses the audited ceiling action only for a validated integer, ignoring caller actor or tenant overrides',async()=>{expect((await POST(post({perHour:-1}),params)).status).toBe(400);expect((await POST(post({action:'grant',perHour:'100'}),params)).status).toBe(400);expect((await POST(post({perHour:0,id:'bad',actor:'bad',stepUpId:'verified'}),params)).status).toBe(200);expect(h.consume).toHaveBeenCalledExactlyOnceWith({id:actor},'verified','messaging_config',id,{operation:'verify_hourly_ceiling',per_hour:0});expect(h.rpc).toHaveBeenCalledExactlyOnceWith('svc_genuine_admin_ceiling_655',{p_business_id:id,p_actor:actor,p_per_hour:0});});
 it('refuses a missing or mismatched step-up without calling the ceiling mutation',async()=>{h.consume.mockRejectedValueOnce(new Error('not authorized'));expect((await POST(post({perHour:1}),params)).status).toBe(403);expect(h.rpc).not.toHaveBeenCalled();});
});
