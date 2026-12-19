import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => {
  const config = vi.fn(); const capture = vi.fn(); const apply = vi.fn(); const limit = vi.fn();
  const eq = vi.fn(); const select = vi.fn(); const from = vi.fn();
  const create = vi.fn();
  return { config, capture, apply, select, eq, limit, from, create };
});
vi.mock('@/lib/payments/titan-dva/config',()=>({titanDvaStagingConfig:mock.config}));
vi.mock('@/lib/payments/titan-dva/paystack',()=>({TitanDvaPaystack:class {}}));
vi.mock('@/lib/payments/titan-dva/receipt-service',()=>({captureAuthenticatedTitanDvaCharge:mock.capture}));
vi.mock('@/lib/payments/titan-dva/apply-service',()=>({applyTitanDvaReceipt:mock.apply}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:mock.create}));
import { POST } from '@/app/api/webhooks/titan-dva/route';

const key='synthetic-test-only';
const payload={event:'charge.success',data:{reference:'synthetic-dva-ref'}};
function signed(body=JSON.stringify(payload),signature?:string){
  return new Request('https://staging.example.test/api/webhooks/titan-dva',{method:'POST',body,headers:{
    'x-paystack-signature':signature ?? createHmac('sha512',key).update(body).digest('hex'),
  }});
}
beforeEach(()=>{
  vi.resetAllMocks();
  mock.config.mockReturnValue({provider:{domain:'test',integrationId:1,secretKey:key}});
  mock.create.mockReturnValue({from:mock.from}); mock.from.mockReturnValue({select:mock.select});
  mock.select.mockReturnValue({eq:mock.eq}); mock.eq.mockReturnValue({eq:mock.eq,limit:mock.limit});
  mock.limit.mockResolvedValue({data:[],error:null});
  mock.capture.mockResolvedValue({status:'receipt',transferId:'transfer',eventId:'event',claimToken:'token'});
  mock.apply.mockResolvedValue(true);
});

describe('isolated Titan DVA staging webhook HTTP boundary',()=>{
  it('rejects disabled or non-staging configuration before database access',async()=>{
    mock.config.mockReturnValue(null);expect((await POST(signed())).status).toBe(404);expect(mock.create).not.toHaveBeenCalled();
  });
  it('rejects wrong signing authority before routing or receipt',async()=>{
    expect((await POST(signed(undefined,'a'.repeat(128)))).status).toBe(401);expect(mock.create).not.toHaveBeenCalled();expect(mock.capture).not.toHaveBeenCalled();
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
