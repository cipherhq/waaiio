import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';

const mocks=vi.hoisted(()=>({admin:vi.fn(),rpc:vi.fn(),finalize:vi.fn()}));
vi.mock('@/lib/admin-auth',()=>({requirePlatformAdmin:mocks.admin}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>({rpc:mocks.rpc})}));
vi.mock('@/lib/payments/titan-dva/finalization-service',()=>({finalizeTitanDvaPayment:mocks.finalize}));
import { GET, POST } from '@/app/api/admin/titan-dva/route';

const shop='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const other='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const proof='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const actor='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const session='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const integration=66401;
const request=(body?:Record<string,unknown>)=>new NextRequest('https://staging.waaiio.com/api/admin/titan-dva',body ? {method:'POST',headers:{Authorization:'Bearer fixture'},body:JSON.stringify(body)} : undefined);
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
      .mockResolvedValueOnce({data:reviews,error:null})
      .mockResolvedValueOnce({data:{ready:true,config_version_id:other},error:null});
    const response=await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({status:'ok',live_activation:'blocked',review_items:reviews,configured_test_business_id:shop,configured_test_integration_id:integration});
    expect(mocks.rpc.mock.calls.map(([name])=>name)).toEqual(['svc_dva_admin_status','svc_dva_admin_w30_list','svc_dva_fee_preflight']);
    expect(mocks.rpc).toHaveBeenCalledWith('svc_dva_admin_w30_list',{
      p_admin_id:actor,p_session_id:session,p_test_business_id:shop,p_integration_id:integration,p_limit:100,
    });
  });
});

describe('Held test transfer recovery route',()=>{
  const transfer='11111111-1111-4111-8111-111111111111';
  const order='22222222-2222-4222-8222-222222222222';
  const requestId='33333333-3333-4333-8333-333333333333';
  const digest='c'.repeat(64);
  const input={action:'authorize_held_recovery',businessId:shop,integrationId:integration,transferId:transfer,
    orderId:order,requestId,proofSha256:digest,configVersionId:other,reason:'Reviewed staged recovery',stepUpId:proof};
  beforeEach(()=>{
    vi.stubEnv('TITAN_DVA_STAGING_HELD_RECOVERY_TRANSFER_ID',transfer);
    vi.stubEnv('TITAN_DVA_STAGING_HELD_RECOVERY_ORDER_ID',order);
    vi.stubEnv('TITAN_DVA_STAGING_HELD_RECOVERY_PROOF_SHA256',digest);
    mocks.finalize.mockResolvedValue({status:'completed'});
  });
  it('denies absent allowlist and mismatched receipt, order or proof, before calling the database',async()=>{
    for(const changed of [{transferId:other},{orderId:other},{proofSha256:'d'.repeat(64)},{businessId:other},{integrationId:999}]) {
      expect((await POST(request({...input,...changed}))).status).toBe(409);
    }
    const cookieOnly=new NextRequest('https://staging.waaiio.com/api/admin/titan-dva',{method:'POST',body:JSON.stringify(input)});
    expect((await POST(cookieOnly)).status).toBe(409);
    vi.stubEnv('TITAN_DVA_STAGING_HELD_RECOVERY_PROOF_SHA256','');
    expect((await POST(request(input))).status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.finalize).not.toHaveBeenCalled();
  });
  it('authorizes only and does not finalize, using exact server-pinned scope',async()=>{
    mocks.rpc.mockResolvedValueOnce({data:{status:'authorized',request_id:requestId},error:null});
    expect(await (await POST(request(input))).json()).toEqual({status:'authorized',request_id:requestId});
    expect(mocks.rpc).toHaveBeenCalledWith('svc_dva_authorize_held_test_recovery',{
      p_admin_id:actor,p_session_id:session,p_step_up_id:proof,p_reason:input.reason,p_business_id:shop,
      p_integration_id:integration,p_transfer_id:transfer,p_order_id:order,p_request_id:requestId,
      p_proof_sha256:digest,p_config_version_id:other,
    });
    expect(mocks.finalize).not.toHaveBeenCalled();
  });
  it('finalizes only a new, exact applied receipt, and does not replay a finalization on success re-read',async()=>{
    const result={status:'applied',payment_id:actor,transfer_id:transfer,order_id:order};
    mocks.rpc.mockResolvedValueOnce({data:{...result,replay:false},error:null})
      .mockResolvedValueOnce({data:{...result,replay:true,finalized:true},error:null})
      .mockResolvedValueOnce({data:{...result,order_id:other},error:null});
    expect((await POST(request({...input,action:'reconcile_held_recovery'}))).status).toBe(200);
    expect(mocks.rpc.mock.calls[0][0]).toBe('svc_dva_reconcile_held_test_receipt');
    expect(mocks.finalize).toHaveBeenCalledTimes(1);
    expect(mocks.finalize).toHaveBeenCalledWith(expect.anything(),actor,true);
    expect((await POST(request({...input,action:'reconcile_held_recovery'}))).status).toBe(200);
    expect((await POST(request({...input,action:'reconcile_held_recovery'}))).status).toBe(409);
    expect(mocks.finalize).toHaveBeenCalledTimes(1);
  });
  it('returns only the pinned recovery candidate and keeps positive admission unavailable on fee lookup failure',async()=>{
    const matched={business_id:shop,transfer_id:transfer,matched_order_id:order,recovery_proof_sha256:digest,
      recovery_config_version_id:other,recovery_grant_state:null,recovery_request_id:null,amount_kobo:100000};
    mocks.rpc.mockResolvedValueOnce({data:{status:'ok'},error:null})
      .mockResolvedValueOnce({data:[{...matched,transfer_id:actor},matched],error:null})
      .mockResolvedValueOnce({data:null,error:{message:'unavailable'}});
    const response=await GET(request());
    const data=await response.json();
    expect(data.fee_policy_ready).toBe(false);
    expect(data.held_recovery).toEqual({transfer_id:transfer,order_id:order,proof_sha256:digest,
      config_version_id:other,amount_kobo:100000,grant_state:null,request_id:null});
    expect(data.review_items).toEqual([{business_id:shop,transfer_id:actor,amount_kobo:100000},{business_id:shop,transfer_id:transfer,amount_kobo:100000}]);
  });
});

describe('M672 exact finalized staging confirmation repair',()=>{
  const transfer='10000000-0000-4000-8000-000000000001';
  const order='10000000-0000-4000-8000-000000000002';
  const payment='10000000-0000-4000-8000-000000000003';
  const grant='10000000-0000-4000-8000-000000000004';
  const receiptProof='b'.repeat(64);
  const evidence='c'.repeat(64);
  const body={action:'repair_confirmation',stepUpId:proof,businessId:shop,integrationId:integration,
    transferId:transfer,paymentId:payment,requestId:grant,proofSha256:receiptProof,evidenceSha256:evidence,
    reason:'Verified test confirmation repair'};
  beforeEach(()=>{
    vi.stubEnv('TITAN_DVA_STAGING_HELD_RECOVERY_TRANSFER_ID',transfer);
    vi.stubEnv('TITAN_DVA_STAGING_HELD_RECOVERY_ORDER_ID',order);
    vi.stubEnv('TITAN_DVA_STAGING_HELD_RECOVERY_PROOF_SHA256',receiptProof);
    vi.stubEnv('TITAN_DVA_STAGING_CONFIRMATION_REPAIR_PAYMENT_ID',payment);
    vi.stubEnv('TITAN_DVA_STAGING_CONFIRMATION_REPAIR_EVIDENCE_SHA256',evidence);
  });
  it('binds repair to all server pins and current admin step-up, resuming the canonical finalizer once',async()=>{
    mocks.rpc.mockResolvedValueOnce({data:{status:'applied',payment_id:payment,transfer_id:transfer,replay:false},error:null});
    mocks.finalize.mockResolvedValueOnce({status:'completed'});
    expect((await POST(request(body))).status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('svc_dva_test_repair_confirmation',{
      p_admin_id:actor,p_session_id:session,p_step_up_id:proof,p_business_id:shop,p_integration_id:integration,
      p_transfer_id:transfer,p_payment_id:payment,p_request_id:grant,p_proof_sha256:receiptProof,
      p_evidence_sha256:evidence,p_reason:body.reason,
    });
    expect(mocks.finalize).toHaveBeenCalledWith(expect.anything(),payment,true);
    mocks.rpc.mockResolvedValueOnce({data:{status:'applied',payment_id:payment,transfer_id:transfer,replay:true},error:null});
    expect((await POST(request(body))).status).toBe(200);
    expect(mocks.finalize).toHaveBeenCalledTimes(1);
  });
  it.each([{paymentId:other},{transferId:other},{evidenceSha256:'a'.repeat(64)},{proofSha256:'a'.repeat(64)},{businessId:other}])(
    'refuses requests outside the exact deployed scope (%j)',async changed=>{
      expect((await POST(request({...body,...changed}))).status).toBe(409);
      expect(mocks.rpc).not.toHaveBeenCalled();
    });
  it('is disabled without the separate evidence pin',async()=>{
    vi.stubEnv('TITAN_DVA_STAGING_CONFIRMATION_REPAIR_EVIDENCE_SHA256','');
    expect((await POST(request(body))).status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('only exposes the candidate returned by DB when it agrees with every deployment pin',async()=>{
    const candidate={transfer_id:transfer,payment_id:payment,proof_sha256:receiptProof,evidence_sha256:evidence,state:'ready'};
    for (const supplied of [candidate,{...candidate,payment_id:other}]) {
      mocks.rpc.mockResolvedValueOnce({data:{status:'ok',live_activation:'blocked'},error:null})
        .mockResolvedValueOnce({data:[],error:null})
        .mockResolvedValueOnce({data:{ready:true,config_version_id:other},error:null})
        .mockResolvedValueOnce({data:{candidate:supplied},error:null});
      const response=await GET(request());
      expect(await response.json()).toMatchObject({confirmation_repair:supplied===candidate?candidate:null});
    }
  });
});
