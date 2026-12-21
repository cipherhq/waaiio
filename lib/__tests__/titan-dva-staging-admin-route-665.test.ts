import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';

const mocks=vi.hoisted(()=>({admin:vi.fn(),rpc:vi.fn()}));
vi.mock('@/lib/admin-auth',()=>({requirePlatformAdmin:mocks.admin}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>({rpc:mocks.rpc})}));
import { GET, POST } from '@/app/api/admin/titan-dva/route';

const shop='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const other='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const proof='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const actor='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const session='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const integration=66401;
const request=(body?:Record<string,unknown>)=>new NextRequest('https://staging.waaiio.com/api/admin/titan-dva',body ? {method:'POST',body:JSON.stringify(body)} : undefined);
const configure={action:'configure_test',businessId:shop,integrationId:integration,evidenceSha256:'a'.repeat(64),reason:'Test provider evidence',stepUpId:proof};

beforeEach(()=>{
  vi.resetAllMocks();
  vi.stubEnv('WAAIIO_ENVIRONMENT','staging');
  vi.stubEnv('VERCEL_PROJECT_ID',STAGING_APP_PROJECT_ID);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL',STAGING_SUPABASE_URL);
  vi.stubEnv('TITAN_DVA_STAGING_TEST_BUSINESS_ID',shop);
  vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY',['sk_test','syntheticfixture'].join('_'));
  vi.stubEnv('PAYSTACK_DVA_TEST_INTEGRATION_ID',String(integration));
  vi.stubEnv('TITAN_DVA_EMAIL_HMAC_SECRET','local-test-only-secret-not-a-real-token');
  vi.stubEnv('PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET','whsec_fixture_only');
  mocks.admin.mockResolvedValue({userId:actor,sessionId:session});
});
afterEach(()=>vi.unstubAllEnvs());

describe('M664 staging-only admin route',()=>{
  it.each(['sk_test','rk_test'])('denies a malformed provider key before configuration RPC (key case %#)', async prefix => {
    vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY',`${prefix}_fixture_not_a_key`);
    expect((await POST(request(configure))).status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('requires platform admin or finance and an authenticated admin session',async()=>{
    mocks.admin.mockResolvedValue(null);
    expect((await GET(request())).status).toBe(403);
    expect(mocks.admin).toHaveBeenCalledWith(expect.anything(),{requiredRole:['admin','finance']});
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.admin.mockResolvedValue({userId:actor});
    expect((await POST(request(configure))).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('refuses production and incorrect staging project/database identities',async()=>{
    for(const [name,value] of [['WAAIIO_ENVIRONMENT','production'],['VERCEL_PROJECT_ID','wrong'],['NEXT_PUBLIC_SUPABASE_URL','https://other.invalid']]) {
      vi.stubEnv(name,value);
      expect((await POST(request(configure))).status).toBe(403);
      vi.stubEnv(name,name==='WAAIIO_ENVIRONMENT'?'staging':name==='VERCEL_PROJECT_ID'?STAGING_APP_PROJECT_ID:STAGING_SUPABASE_URL);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('requires step-up, exact test shop and integration, evidence hash and test credential',async()=>{
    expect((await POST(request({...configure,stepUpId:null}))).status).toBe(403);
    expect((await POST(request({...configure,businessId:other}))).status).toBe(409);
    expect((await POST(request({...configure,integrationId:42}))).status).toBe(409);
    expect((await POST(request({...configure,evidenceSha256:'bad'}))).status).toBe(409);
    vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY',['sk', 'live', 'fixture', 'not', 'a', 'key'].join('_'));
    expect((await POST(request(configure))).status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('blocks certification and enabling without a signing secret while retaining disabling',async()=>{
    vi.stubEnv('PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET','');
    expect((await POST(request(configure))).status).toBe(409);
    expect((await POST(request({...configure,action:'set_shop',enabled:true}))).status).toBe(409);
    expect((await POST(request({...configure,action:'set_rollout',enabled:true,acceptanceSha256:'b'.repeat(64)}))).status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.rpc.mockResolvedValueOnce({data:{status:'configured',enabled:false},error:null});
    expect((await POST(request({...configure,action:'set_shop',enabled:false}))).status).toBe(200);
  });
  it.each(['sk_test','rk_test'])('passes exact canonical authorization fields to the database and reports step-up refusal (key case %#)',async prefix=>{
    vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY',[prefix,'syntheticfixture'].join('_'));
    mocks.rpc.mockResolvedValueOnce({data:{status:'configured',enabled:false},error:null});
    expect((await POST(request(configure))).status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('svc_dva_admin_configure_test',{
      p_admin_id:actor,p_session_id:session,p_step_up_id:proof,p_reason:configure.reason,
      p_test_business_id:shop,p_integration_id:integration,p_evidence_sha256:configure.evidenceSha256,
    });
    mocks.rpc.mockResolvedValueOnce({data:null,error:{message:'step_up_consumed'}});
    expect((await POST(request(configure))).status).toBe(403);
  });
  it('passes exact admin, test shop and integration scope to the database review query, including unknown accounts',async()=>{
    const reviews=[{business_id:shop,transfer_id:proof},{business_id:null,transfer_id:actor,reason:'unknown_number'}];
    mocks.rpc.mockResolvedValueOnce({data:{status:'ok',live_activation:'blocked'},error:null})
      .mockResolvedValueOnce({data:reviews,error:null});
    const response=await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({status:'ok',live_activation:'blocked',review_items:reviews,configured_test_business_id:shop,configured_test_integration_id:integration});
    expect(mocks.rpc.mock.calls.map(([name])=>name)).toEqual(['svc_dva_admin_status','svc_dva_admin_w30_list']);
    expect(mocks.rpc).toHaveBeenLastCalledWith('svc_dva_admin_w30_list',{
      p_admin_id:actor,p_session_id:session,p_test_business_id:shop,p_integration_id:integration,p_limit:100,
    });
  });
});
