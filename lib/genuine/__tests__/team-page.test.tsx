import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h=vi.hoisted(()=>({
  createClient:vi.fn(), createService:vi.fn(), auth:vi.fn(), twoStep:vi.fn(), rpc:vi.fn(), from:vi.fn(),
  cookies:vi.fn(), redirect:vi.fn(), notFound:vi.fn(), query:vi.fn(),
}));
vi.mock('next/navigation',()=>({redirect:h.redirect,notFound:h.notFound}));
vi.mock('next/headers',()=>({cookies:h.cookies}));
vi.mock('@/lib/supabase/server',()=>({createClient:h.createClient}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:h.createService}));
vi.mock('@/lib/auth/two-step-gate',()=>({sessionNeedsTwoStep:h.twoStep}));
import TeamVerifyPage from '@/app/verify/manage/page';
import type { ReactElement } from 'react';

const allowed='tenant-authorized', foreign='tenant-denied';
beforeEach(()=>{
  vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');
  vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');
  h.auth.mockReset().mockResolvedValue({data:{user:{id:'current-member'}}});
  h.createClient.mockReset().mockResolvedValue({auth:{getUser:h.auth}});
  h.createService.mockReset().mockReturnValue({from:h.from,rpc:h.rpc});
  h.twoStep.mockReset().mockResolvedValue(false);
  h.cookies.mockReset().mockResolvedValue({has:()=>false});
  h.redirect.mockReset().mockImplementation(()=>{throw new Error('redirect');});
  h.notFound.mockReset().mockImplementation(()=>{throw new Error('notFound');});
  h.rpc.mockReset().mockImplementation(async (name,args)=>({data:name==='svc_genuine_rollout_649'?true:args.p_business_id===allowed?{can_create_line:true,can_generate:true,can_export:false}:null,error:null}));
  h.query.mockReset();
  h.from.mockReset().mockImplementation((table:string)=>{
    if(table==='business_members'){
      const chain={
        select:(value:string)=>{h.query('select',value);return chain;},
        eq:(key:string,value:string)=>{h.query('eq',key,value);return chain;},
        in:async(key:string,values:string[])=>{h.query('in',key,values);return{data:[{business_id:allowed},{business_id:foreign}],error:null};}
      };
      return chain;
    }
    if(table==='businesses') {
      return {select:()=>({eq:(_key:string,id:string)=>({maybeSingle:async()=>({data:{id,name:id===allowed?'Allowed Verify':'Hidden foreign'}})})})};
    }
    throw new Error('Unexpected table');
  });
});
afterEach(()=>vi.unstubAllEnvs());
describe('scoped Verify team server entry',()=>{
  it('is inert before auth and rejects anonymous, incomplete two-step and impersonating sessions',async()=>{
    vi.stubEnv('WAAIIO_VERIFY_ENABLED','false');
    await expect(TeamVerifyPage()).rejects.toThrow('notFound');
    expect(h.createClient).not.toHaveBeenCalled();
    vi.stubEnv('WAAIIO_VERIFY_ENABLED','true'); h.auth.mockResolvedValueOnce({data:{user:null}});
    await expect(TeamVerifyPage()).rejects.toThrow('redirect');
    expect(h.redirect).toHaveBeenLastCalledWith('/login?redirect=/verify/manage');
    h.twoStep.mockResolvedValueOnce(true);
    await expect(TeamVerifyPage()).rejects.toThrow('redirect');
    expect(h.redirect).toHaveBeenLastCalledWith('/login/two-step?redirect=/verify/manage');
    h.cookies.mockResolvedValueOnce({has:(key:string)=>key==='impersonate_business_id'});
    await expect(TeamVerifyPage()).rejects.toThrow('notFound');
    expect(h.from).not.toHaveBeenCalled();
  });
  it('denies durable paused rollout before listing team memberships',async()=>{
    h.rpc.mockResolvedValueOnce({data:false,error:null});
    await expect(TeamVerifyPage()).rejects.toThrow('notFound');
    expect(h.from).not.toHaveBeenCalled();
  });
  it('selects only active admin/manager memberships and checks scoped authority before returning tenant names',async()=>{
    const page=await TeamVerifyPage() as ReactElement<{children:ReactElement<{shops:{id:string;name:string}[]}>}>;
    expect(page.props.children.props.shops).toEqual([{id:allowed,name:'Allowed Verify'}]);
    expect(h.query.mock.calls).toEqual([['select','business_id'],['eq','user_id','current-member'],['eq','status','active'],['in','role',['admin','manager']]]);
    expect(h.rpc).toHaveBeenCalledWith('svc_genuine_access_645',{p_business_id:allowed,p_actor:'current-member'});
    expect(h.rpc).toHaveBeenCalledWith('svc_genuine_access_645',{p_business_id:foreign,p_actor:'current-member'});
    expect(h.from.mock.calls.filter(([table])=>table==='businesses')).toHaveLength(1);
  });
});
