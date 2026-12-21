import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';

const mock = vi.hoisted(() => {
  const config = vi.fn(); const signingSecret = vi.fn(); const capture = vi.fn(); const apply = vi.fn(); const limit = vi.fn();
  const eq = vi.fn(); const select = vi.fn(); const from = vi.fn();
  const create = vi.fn();
  return { config, signingSecret, capture, apply, select, eq, limit, from, create };
});
vi.mock('@/lib/payments/titan-dva/config',()=>({titanDvaStagingConfig:mock.config,titanDvaWebhookSigningSecret:mock.signingSecret}));
vi.mock('@/lib/payments/titan-dva/paystack',()=>({TitanDvaPaystack:class {}}));
vi.mock('@/lib/payments/titan-dva/receipt-service',()=>({captureAuthenticatedTitanDvaCharge:mock.capture}));
vi.mock('@/lib/payments/titan-dva/apply-service',()=>({applyTitanDvaReceipt:mock.apply}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:mock.create}));
import { POST } from '@/app/api/webhooks/titan-dva/route';

const key='synthetic-test-only';
const secret='whsec_fixture_only';
const payload={event:'charge.success',data:{reference:'synthetic-dva-ref'}};
const currentSeconds=()=>Math.floor(Date.now()/1000);
const digest=(body:string,timestamp:number)=>createHmac('sha512',secret).update(String(timestamp)).update('.').update(body).digest('hex');
function signed(body=JSON.stringify(payload),signature?:string){
  const timestamp=currentSeconds();
  return new Request('https://staging.example.test/api/webhooks/titan-dva',{method:'POST',body,headers:{
    'paystack-signature':signature ?? `t=${timestamp},v1=whk_fixture:${digest(body,timestamp)}`,
  }});
}
beforeEach(()=>{
  vi.resetAllMocks();
  mock.config.mockReturnValue({provider:{domain:'test',integrationId:1,secretKey:key}});
  mock.signingSecret.mockReturnValue(secret);
  mock.create.mockReturnValue({from:mock.from}); mock.from.mockReturnValue({select:mock.select});
  mock.select.mockReturnValue({eq:mock.eq}); mock.eq.mockReturnValue({eq:mock.eq,limit:mock.limit});
  mock.limit.mockResolvedValue({data:[],error:null});
  mock.capture.mockResolvedValue({status:'receipt',transferId:'transfer',eventId:'event',claimToken:'token'});
  mock.apply.mockResolvedValue(true);
});
afterEach(()=>vi.unstubAllEnvs());

describe('isolated Titan DVA staging webhook HTTP boundary',()=>{
  it.each(['sk_test','rk_test'])('uses the real staging config to deny unsigned or incorrectly signed webhooks (key case %#)', async prefix=>{
    const real = await vi.importActual<typeof import('../config')>('../config');
    vi.stubEnv('WAAIIO_ENVIRONMENT','staging');
    vi.stubEnv('VERCEL_PROJECT_ID',STAGING_APP_PROJECT_ID);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL',STAGING_SUPABASE_URL);
    vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY',[prefix,'syntheticfixture'].join('_'));
    vi.stubEnv('PAYSTACK_DVA_TEST_INTEGRATION_ID','1234');
    vi.stubEnv('TITAN_DVA_EMAIL_HMAC_SECRET','synthetic-only-secret-at-least-32-bytes');
    vi.stubEnv('PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET',secret);
    mock.config.mockImplementation(real.titanDvaStagingConfig);
    mock.signingSecret.mockImplementation(real.titanDvaWebhookSigningSecret);
    const unsigned = new Request('https://staging.example.test/api/webhooks/titan-dva',{method:'POST',body:JSON.stringify(payload)});
    expect((await POST(unsigned)).status).toBe(401);
    expect((await POST(signed(undefined,'invalid'))).status).toBe(401);
    expect(mock.create).not.toHaveBeenCalled();
    expect(mock.capture).not.toHaveBeenCalled();
    expect(mock.apply).not.toHaveBeenCalled();
  });
  it('rejects disabled or non-staging configuration before database access',async()=>{
    mock.config.mockReturnValue(null);expect((await POST(signed())).status).toBe(404);expect(mock.create).not.toHaveBeenCalled();
  });
  it('rejects wrong signing authority before routing or receipt',async()=>{
    expect((await POST(signed(undefined,'a'.repeat(128)))).status).toBe(401);expect(mock.create).not.toHaveBeenCalled();expect(mock.capture).not.toHaveBeenCalled();
  });
  it('refuses delivery when the separate signing secret is absent',async()=>{
    mock.signingSecret.mockReturnValue(null);
    expect((await POST(signed())).status).toBe(404);expect(mock.create).not.toHaveBeenCalled();
  });
  it('rejects a legacy signature made with the restricted API key',async()=>{
    const body=JSON.stringify(payload);
    const request=new Request('https://staging.example.test/api/webhooks/titan-dva',{method:'POST',body,headers:{'x-paystack-signature':createHmac('sha512',key).update(body).digest('hex')}});
    expect((await POST(request)).status).toBe(401);expect(mock.create).not.toHaveBeenCalled();
  });
  it.each([[-301,401],[-300,200],[300,200],[301,401]])('enforces the inclusive 300-second timestamp window (%s)',async(offset,status)=>{
    const clock=vi.spyOn(Date,'now').mockReturnValue(1760270400000);
    try {
      const body=JSON.stringify(payload);const t=currentSeconds()+offset;
      expect((await POST(signed(body,`t=${t},v1=whk_fixture:${digest(body,t)}`))).status).toBe(status);
      if(status===401)expect(mock.create).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });
  it('never falls back to a valid legacy HMAC when the modern signature is invalid',async()=>{
    const body=JSON.stringify(payload);
    const request=new Request('https://staging.example.test/api/webhooks/titan-dva',{method:'POST',body,headers:{
      'paystack-signature':`t=${currentSeconds()},v1=whk_fixture:${'a'.repeat(128)}`,
      'x-paystack-signature':createHmac('sha512',key).update(body).digest('hex'),
    }});
    expect((await POST(request)).status).toBe(401);expect(mock.create).not.toHaveBeenCalled();
  });
  it('checks every rotation signature and preserves exact raw bytes',async()=>{
    const body=JSON.stringify(payload,null,2);const t=currentSeconds();
    const header=`t=${t},v1=whk_old:${'a'.repeat(128)},future=ignored,v1=whk_fixture:${digest(body,t)}`;
    expect((await POST(signed(body,header))).status).toBe(200);
    expect(mock.capture).toHaveBeenCalledWith(expect.anything(),expect.anything(),payload,false);
    mock.create.mockClear();
    expect((await POST(signed(JSON.stringify(payload),header))).status).toBe(401);expect(mock.create).not.toHaveBeenCalled();
  });
  it('rejects malformed or duplicate timestamps and invalid signature encodings',async()=>{
    const body=JSON.stringify(payload);const t=currentSeconds();const hash=digest(body,t);
    for(const header of [`v1=whk_fixture:${hash}`,`t=${t},t=${t},v1=whk_fixture:${hash}`,`t=not-a-time,v1=whk_fixture:${hash}`,`t=${t},v1=whk_fixture:zz`,`t=${t},v1=not-a-key:${hash}`]){
      expect((await POST(signed(body,header))).status).toBe(401);
    }
    expect(mock.create).not.toHaveBeenCalled();
  });
  it('returns 200 only after verified receipt and durable claimed outcome',async()=>{
    expect((await POST(signed())).status).toBe(200);expect(mock.capture).toHaveBeenCalledWith(expect.anything(),expect.anything(),payload,false);
    expect(mock.apply).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({transferId:'transfer',claimToken:'token'}));
  });
  it('returns 503 when the durable apply cannot complete',async()=>{
    mock.apply.mockResolvedValue(false);expect((await POST(signed())).status).toBe(503);
  });
  it('acknowledges a completed DVA duplicate without applying again',async()=>{
    mock.capture.mockResolvedValue({status:'complete'});expect((await POST(signed())).status).toBe(200);expect(mock.apply).not.toHaveBeenCalled();
  });
  it('preserves ordinary reference precedence and does not use the isolated provider for it',async()=>{
    mock.limit.mockResolvedValue({data:[{id:'ordinary'}],error:null});mock.capture.mockResolvedValue({status:'ordinary'});
    expect((await POST(signed())).status).toBe(409);expect(mock.capture).toHaveBeenCalledWith(expect.anything(),expect.anything(),payload,true);expect(mock.apply).not.toHaveBeenCalled();
  });
  it('returns retry for a database error before receipt invocation',async()=>{
    mock.limit.mockResolvedValue({data:null,error:{message:'unavailable'}});expect((await POST(signed())).status).toBe(503);expect(mock.capture).not.toHaveBeenCalled();
  });
  it('discards identification notification details before database access',async()=>{
    expect((await POST(signed(JSON.stringify({event:'customeridentification.success',data:{sensitive:'private'}})))).status).toBe(200);
    expect(mock.create).not.toHaveBeenCalled();
  });
});
