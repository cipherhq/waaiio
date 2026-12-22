import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const h=vi.hoisted(()=>({rows:{} as Record<string, any>, admin:null as any, fetch:vi.fn(), read:vi.fn(), decrypt:vi.fn(), mutation:vi.fn()}));
vi.mock('@/lib/admin-auth',()=>({requirePlatformAdmin:async()=>h.admin}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>({from:(table:string)=>{
  const q:any={select:()=>q,eq:()=>q,maybeSingle:async()=>{h.read(table);return {data:h.rows[table],error:null};},then:(resolve:any)=>{h.read(table);return Promise.resolve({data:h.rows[table],error:null}).then(resolve);},insert:h.mutation,update:h.mutation,delete:h.mutation};return q;
}})}));
vi.mock('@/lib/encryption',()=>({decryptToken:(s:string)=>h.decrypt(s)}));
import { GET } from '@/app/api/admin/qa-byo-provider/route';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const pin={paymentId:id(1),businessId:id(2),connectionId:id(3),invoiceId:id(4),reference:'fixture-reference',amountMinor:100000,currency:'NGN',gatewayFeeMinor:1500,merchantMinor:97500,waaiioMinor:1000,issuedAt:'',expiresAt:''};
const request=(origin='https://admin-staging.waaiio.com',query='',authorization='Bearer fixture')=>new NextRequest(`https://staging.waaiio.com/api/admin/qa-byo-provider${query}`,{headers:{origin,authorization}});
const validPayload=()=>({status:true,data:{status:'success',reference:pin.reference,domain:'test',amount:100000,currency:'NGN',fees:1500,fees_split:{paystack:1500,integration:97500,subaccount:1000},subaccount:{subaccount_code:'ACCT_fixture'},authorization:{authorization_code:'private-fixture'},customer:{email:'private-fixture@example.test'}}});
const response=(value=validPayload())=>({ok:true,json:async()=>value});
const setPin=()=>{pin.issuedAt=new Date(Date.now()-1000).toISOString();pin.expiresAt=new Date(Date.now()+60000).toISOString();process.env.PAYOUT_BYO_PROVIDER_QA_PIN=JSON.stringify(pin);};
beforeEach(()=>{
  vi.resetAllMocks();vi.stubGlobal('fetch',h.fetch);
  process.env.WAAIIO_ENVIRONMENT='staging';process.env.VERCEL_ENV='production';process.env.VERCEL_PROJECT_ID='prj_h7YmC4fvpxhn429znCy34OjLZ6se';process.env.NEXT_PUBLIC_SUPABASE_URL='https://tqjvrzopvtczxfxiwmnz.supabase.co';delete process.env.ENABLE_PAYOUTS;setPin();
  h.admin={id:id(9),role:'admin',aal:'aal2',sessionId:'session'};
  h.rows={payments:{id:pin.paymentId,business_id:pin.businessId,invoice_id:pin.invoiceId,gateway:'paystack',gateway_reference:pin.reference,amount:1000,currency:'NGN',status:'success',finalization_completed_at:'now',gateway_fee:15,gateway_fee_contract_version:1,verified_gateway_fee:15,gateway_fee_claim_sealed_at:'now',gateway_fee_claim_snapshot:15,refund_amount:0,refunded_at:null,payment_origin:'byo',provider_connection_id:pin.connectionId,byo_business_id:pin.businessId},businesses:{id:pin.businessId,name:'TestBiz',status:'active',country_code:'NG',owner_id:id(5)},invoices:{id:pin.invoiceId,business_id:pin.businessId,status:'paid',reference_code:'WA-IN-1272',currency:'NGN',total_amount:1000,amount_paid:1000},platform_fees:[{id:id(6),payment_id:pin.paymentId,business_id:pin.businessId,is_direct_transfer:true,fee_total:10,gateway_fee:15,transaction_amount:1000,waived:false,refunded_at:null}],business_payment_credentials:{id:pin.connectionId,business_id:pin.businessId,gateway:'paystack',secret_key:'cipher-fixture',public_key:'pk_test_fixture',platform_subaccount_code:'ACCT_fixture',is_active:true,verified_at:'now',updated_at:'now',created_at:'before',connection_type:'manual'}};
  h.decrypt.mockReturnValue('sk_test_fixture');h.fetch.mockResolvedValue(response());
});
async function denied(req=request()) {const r=await GET(req);expect(await r.json()).not.toMatchObject({status:'confirmed'});expect(h.fetch).not.toHaveBeenCalled();expect(h.mutation).not.toHaveBeenCalled();}
describe('detached stage connected provider proof',()=>{
  it('checks only exact current credential and returns safe minor allocations',async()=>{
    const r=await GET(request());expect(r.status).toBe(200);expect(r.headers.get('cache-control')).toContain('no-store');expect(await r.json()).toEqual({status:'confirmed',reference:pin.reference,testMode:true,amountMinor:100000,currency:'NGN',providerStatus:'success',gatewayFeeMinor:1500,merchantMinor:97500,waaiioMinor:1000,subaccountMatches:true});expect(h.fetch).toHaveBeenCalledTimes(1);expect(h.fetch.mock.calls[0][0]).toContain('/transaction/verify/fixture-reference');expect(h.mutation).not.toHaveBeenCalled();
  });
  it.each(['production','wrong project','preview','global enable','expired','missing','wrong role','aal1','wrong origin','query','no bearer'])('denies %s before provider',async n=>{
    switch(n){case 'production':process.env.WAAIIO_ENVIRONMENT='production';break;case 'wrong project':process.env.VERCEL_PROJECT_ID='wrong';break;case 'preview':process.env.VERCEL_ENV='preview';break;case 'global enable':process.env.ENABLE_PAYOUTS='true';break;case 'expired':process.env.PAYOUT_BYO_PROVIDER_QA_PIN=JSON.stringify({...pin,expiresAt:new Date(Date.now()-10).toISOString()});break;case 'missing':delete process.env.PAYOUT_BYO_PROVIDER_QA_PIN;break;case 'wrong role':h.admin.role='finance';break;case 'aal1':h.admin.aal='aal1';break;case 'wrong origin':return denied(request('https://admin.waaiio.com'));case 'query':return denied(request(undefined,'?x=1'));case 'no bearer':return denied(request(undefined,'',''));}
    await denied();
  });
  it.each([['payments','status','pending'],['payments','amount',999],['payments','currency','USD'],['payments','gateway_fee_contract_version',null],['payments','gateway_fee',99],['payments','business_id','foreign'],['businesses','owner_id',null],['invoices','status','draft'],['invoices','amount_paid',999],['invoices','currency','USD'],['business_payment_credentials','business_id','foreign'],['business_payment_credentials','is_active',false],['business_payment_credentials','public_key',['pk','live','fixture'].join('_')],['business_payment_credentials','platform_subaccount_code',null]])('denies drift/missing %s.%s',async (table,key,value)=>{h.rows[table][key]=value;await denied();});
  it('denies live decrypted key before provider',async()=>{h.decrypt.mockReturnValue(['sk','live','fixture'].join('_'));await denied();});
  it('denies missing/held fee or incorrect fee snapshot',async()=>{h.rows.platform_fees[0].is_direct_transfer=false;await denied();});
  it.each(['session','expiry','key','subaccount'])('denies observed %s change during credential resolution',async change=>{
    let count=0; h.read.mockImplementation((table:string)=>{if(table==='business_payment_credentials'&&++count===1){queueMicrotask(()=>{ if(change==='session')h.admin=null; if(change==='expiry')delete process.env.PAYOUT_BYO_PROVIDER_QA_PIN; if(change==='key')h.rows.business_payment_credentials.secret_key='other'; if(change==='subaccount')h.rows.business_payment_credentials.platform_subaccount_code='ACCT_changed'; });}});
    // For credential changes, simulate replacement after first resolver has captured the old snapshot.
    if(change==='key'||change==='subaccount'){h.read.mockReset();let reads=0;h.decrypt.mockImplementation(()=>{if(++reads===1){if(change==='key')h.rows.business_payment_credentials={...h.rows.business_payment_credentials,secret_key:'other'};else h.rows.business_payment_credentials={...h.rows.business_payment_credentials,platform_subaccount_code:'ACCT_changed'};}return 'sk_test_fixture';});}
    await denied();
  });
  it.each(['key','subaccount'])('denies %s rotation during later exact payment read',async change=>{
    let paymentReads=0;
    h.read.mockImplementation((table:string)=>{
      if(table==='payments' && ++paymentReads===3) {
        if(change==='key') h.rows.business_payment_credentials={...h.rows.business_payment_credentials,secret_key:'changed'};
        else h.rows.business_payment_credentials={...h.rows.business_payment_credentials,platform_subaccount_code:'ACCT_changed'};
      }
    });
    await denied();
  });
  it('denies pin expiry during final credential read before any provider call',async()=>{
    let reads=0;h.read.mockImplementation((table:string)=>{if(table==='business_payment_credentials'&&++reads===2) delete process.env.PAYOUT_BYO_PROVIDER_QA_PIN;});await denied();
  });
  it.each(['key','subaccount','session','payment','expiry'])('suppresses result on %s drift during provider read',async change=>{h.fetch.mockImplementation(async()=>{if(change==='key')h.rows.business_payment_credentials.secret_key='other';if(change==='subaccount')h.rows.business_payment_credentials.platform_subaccount_code='ACCT_changed';if(change==='session')h.admin=null;if(change==='payment')h.rows.payments.status='refunded';if(change==='expiry')delete process.env.PAYOUT_BYO_PROVIDER_QA_PIN;return response();});const r=await GET(request());expect(r.status).toBe(409);expect(await r.json()).toEqual({status:'scope_changed'});expect(h.fetch).toHaveBeenCalledTimes(1);});
  it.each(['domain','amount','currency','reference','fee','subaccount','sum','absent'])('rejects false provider evidence %s',async change=>{const v:any=validPayload();if(change==='domain')v.data.domain='live';if(change==='amount')v.data.amount=1;if(change==='currency')v.data.currency='USD';if(change==='reference')v.data.reference='other';if(change==='fee')v.data.fees=0;if(change==='subaccount')v.data.subaccount.subaccount_code='ACCT_other';if(change==='sum')v.data.fees_split.integration=97499;if(change==='absent')delete v.data.fees_split;h.fetch.mockResolvedValue(response(v));const r=await GET(request());expect(await r.json()).not.toMatchObject({status:'confirmed'});expect(h.fetch).toHaveBeenCalledTimes(1);expect(h.mutation).not.toHaveBeenCalled();});
});
