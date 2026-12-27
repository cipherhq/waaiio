import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { launchManagedCard, verifyManagedCard } from '@/lib/shop/web-bank-card';
import type { ManagedAccess } from '@/lib/shop/web-bank-service';

const BIZ='11111111-1111-4111-8111-111111111111',ORDER='22222222-2222-4222-8222-222222222222',CUSTOMER='33333333-3333-4333-8333-333333333333';
const ATTEMPT='44444444-4444-4444-8444-444444444444',PAYMENT='55555555-5555-4555-8555-555555555555',CRED='66666666-6666-4666-8666-666666666666';
const REVISION='88888888-8888-4888-8888-888888888888';
const REQUEST='77777777-7777-4777-8777-777777777777',INTENT=`WB-${ORDER}-${REQUEST}`;
const f=vi.hoisted(()=>({ gateway:'paystack', classification:'platform', credential:null as any, historical:undefined as any }));
const fixtureKeys=vi.hoisted(()=>({original:'sk_test_byo_fixture',rotated:'sk_test_rotated_fixture'}));
vi.mock('@/lib/encryption',()=>({decryptToken:(stored:string)=>stored==='rotated-fixture'?fixtureKeys.rotated:fixtureKeys.original}));
vi.mock('@/lib/payments/gateway-resolver',()=>({resolveBusinessGateway:async()=>({gateway:f.gateway,currency:f.gateway==='paystack'?'NGN':'USD'})}));
vi.mock('@/lib/payments/saved-card-compat',async original=>({...(await original<typeof import('@/lib/payments/saved-card-compat')>()),classifyBusinessPaymentCredential:async()=>({classification:f.classification,credential:f.credential})}));
const fetchMock=vi.fn();
const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status});
const access:Extract<ManagedAccess,{kind:'managed'}>={kind:'managed',tender:{order_id:ORDER,business_id:BIZ,customer_user_id:CUSTOMER,winner_payment_id:null,verified_phone:'+2348011111111'},digest:'a'.repeat(64),status:{order_id:ORDER,reference_code:'ORD-1',order_status:'pending',method:'card',revision:1,state:'open',card_deadline:'2026-12-30T12:00:00Z',bank_deadline:null,offer_id:null,offer_state:null,accepted_proof_id:null,checkout_url:null}};
const attempt={id:ATTEMPT,business_id:BIZ,order_id:ORDER,payment_id:PAYMENT,gateway:'paystack' as const,intent_reference:INTENT};
function world(over:Record<string,unknown>={}){
 const route={locator_kind:'none',locator_id:null,payment_origin:'platform',provider_connection_id:null,payout_destination:null,byo_platform_subaccount:null,account_identity:'paystack:123:test',...over};
 const context={...route,metadata_connection_id:route.provider_connection_id,fee_total:5,credential_revision:route.locator_kind==='credential'?REVISION:null,attempt_id:ATTEMPT,payment_id:PAYMENT,revision:1,gateway:f.gateway,state:'dispatched',intent_reference:INTENT,provider_reference:null,amount:200,currency:f.gateway==='paystack'?'NGN':'USD'};
 const rpc=vi.fn(async(name:string,_args:unknown):Promise<{error:null;data:unknown}>=>({error:null,data:name.includes('card_prepare')?{attempt_id:ATTEMPT,payment_id:PAYMENT,state:'pre_dispatch'}:name.includes('card_context')?context:name.includes('card_dispatch')?{...context,route,fee_total:5,deadline:'2026-12-30T12:00:00Z',customer_id:CUSTOMER,verified_phone:'+2348011111111',verified_email:null}:true}));
 const from=(table:string)=>{const q:any={select:()=>q,eq:()=>q,maybeSingle:async()=>({error:null,data:table==='business_payment_credentials'?(f.historical===undefined?f.credential:f.historical):table==='payout_accounts'?{id:CRED,gateway:f.gateway,subaccount_code:'ACCT_dest',stripe_account_id:'acct_dest'}:{payout_mode:route.locator_kind==='payout_account'?'direct_split':'platform_managed',payment_channels:['card']}})};return q;};
 return {service:{rpc,from} as unknown as SupabaseClient,rpc,context,route};
}
beforeEach(()=>{vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','true');vi.stubEnv('PAYSTACK_SECRET_KEY','sk_test_fixture');vi.stubEnv('STRIPE_SECRET_KEY','sk_test_fixture');vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS',JSON.stringify({paystack:{platform:{id:'123',live:false},[CRED]:{id:'456',live:false}},stripe:{platform:{id:'acct_platform',live:false},[CRED]:{id:'acct_connected',live:false}}}));f.gateway='paystack';f.classification='platform';f.credential=null;f.historical=undefined;fetchMock.mockReset();vi.stubGlobal('fetch',fetchMock);});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
const identity=(integration=123)=>json({status:true,data:[{integration,domain:'test',email:'discard-me@example.test'}]});
const paystackCreated=()=>json({status:true,data:{reference:INTENT,authorization_url:'https://checkout.paystack.com/fixture',access_code:'fixture'}});

describe('managed provider launch and exact evidence',()=>{
 it('platform-held Paystack binds verified account and creates only after DB dispatch, using canonical fee and reference',async()=>{
  const w=world();fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(paystackCreated());
  expect(await launchManagedCard(w.service,access,REQUEST)).toBe('https://checkout.paystack.com/fixture');
  expect(w.rpc.mock.calls.map(x=>x[0])).toEqual(['svc_web_bank_card_prepare_651','svc_web_bank_card_context_651','svc_web_bank_card_dispatch_651','svc_web_bank_card_response_647']);
  const init=fetchMock.mock.calls[1][1];expect(JSON.parse(init.body)).toMatchObject({amount:20000,currency:'NGN',reference:INTENT,channels:['card','bank_transfer']});
  expect(JSON.parse(init.body)).not.toHaveProperty('subaccount');
  expect(w.rpc.mock.calls[0][1]).toMatchObject({p_account:'paystack:123:test',p_route:w.route,p_credential_revision:null});
  expect(w.rpc.mock.calls[2][1]).toMatchObject({p_route:w.route,p_credential_revision:null});
 });
 it('connected Paystack proves integration on the exact header before create and preserves configured split',async()=>{
  f.classification='connect';f.credential={id:CRED,web_bank_revision_651:REVISION,gateway:'paystack',connect_account_id:'connected-1',platform_subaccount_code:null};
  const w=world({locator_kind:'credential',locator_id:CRED,payment_origin:'connect',provider_connection_id:CRED,payout_destination:'connected-1',account_identity:'connected-1'});
  fetchMock.mockResolvedValueOnce(identity(456)).mockResolvedValueOnce(paystackCreated());
  expect(await launchManagedCard(w.service,access,REQUEST)).toBeTruthy();
  expect(fetchMock.mock.calls.every(c=>c[1].headers['X-Connect-Account']==='connected-1')).toBe(true);
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty('subaccount');
  expect(w.rpc.mock.calls[0][1]).toMatchObject({p_route:w.route,p_credential_revision:REVISION});
  expect(w.rpc.mock.calls[2][1]).toMatchObject({p_route:w.route,p_credential_revision:REVISION});
 });
 it('BYO Paystack uses its own authenticated integration and the reversed split, never the platform key',async()=>{
  f.classification='byo';f.credential={id:CRED,web_bank_revision_651:REVISION,gateway:'paystack',secret_key:'fixture-encrypted',platform_subaccount_code:'ACCT_platform'};
  const w=world({locator_kind:'credential',locator_id:CRED,payment_origin:'byo',provider_connection_id:CRED,byo_platform_subaccount:'ACCT_platform',account_identity:'paystack:456:test'});
  fetchMock.mockResolvedValueOnce(identity(456)).mockResolvedValueOnce(paystackCreated());expect(await launchManagedCard(w.service,access,REQUEST)).toBeTruthy();
  expect(fetchMock.mock.calls.every(c=>c[1].headers.Authorization==='Bearer sk_test_byo_fixture')).toBe(true);
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({subaccount:'ACCT_platform',transaction_charge:19500,bearer:'account'});
 });
 it('missing or mismatched immutable credential snapshot cannot dispatch',async()=>{
  f.classification='connect';f.credential={id:CRED,gateway:'paystack',connect_account_id:'connected-1',platform_subaccount_code:null};
  const w=world({locator_kind:'credential',locator_id:CRED,payment_origin:'connect',provider_connection_id:CRED,payout_destination:'connected-1',account_identity:'connected-1'});
  expect(await launchManagedCard(w.service,access,REQUEST)).toBeNull();expect(fetchMock).not.toHaveBeenCalled();expect(w.rpc).not.toHaveBeenCalled();
  f.credential.web_bank_revision_651=REVISION;w.context.credential_revision='changed-revision';fetchMock.mockResolvedValueOnce(identity(456));
  expect(await launchManagedCard(w.service,access,REQUEST)).toBeNull();expect(w.rpc.mock.calls.map(c=>c[0])).toEqual(['svc_web_bank_card_prepare_651','svc_web_bank_card_context_651']);expect(fetchMock).toHaveBeenCalledTimes(1);
 });
 it('disabled admission or missing account certification config never calls the provider',async()=>{
  const w=world();vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','false');expect(await launchManagedCard(w.service,access,REQUEST)).toBeNull();
  vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','true');vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS','{}');expect(await launchManagedCard(w.service,access,REQUEST)).toBeNull();expect(fetchMock).not.toHaveBeenCalled();expect(w.rpc).not.toHaveBeenCalled();
 });
 it('mismatched or empty provider identity cannot reserve or launch, even with valid configured key',async()=>{
  const w=world();fetchMock.mockResolvedValueOnce(identity(999));expect(await launchManagedCard(w.service,access,REQUEST)).toBeNull();
  fetchMock.mockResolvedValueOnce(json({status:true,data:[]}));expect(await launchManagedCard(w.service,access,REQUEST)).toBeNull();
  expect(w.rpc).not.toHaveBeenCalled();expect(fetchMock).toHaveBeenCalledTimes(2);
 });
 it('legacy payout-account Paystack split retains the exact merchant destination and zero-inclusive fee',async()=>{
  const w=world({locator_kind:'payout_account',locator_id:CRED,provider_connection_id:CRED,payout_destination:'ACCT_dest'});
  fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(paystackCreated());expect(await launchManagedCard(w.service,access,REQUEST)).toBeTruthy();
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({subaccount:'ACCT_dest',transaction_charge:500,bearer:'subaccount'});
 });
 it('a failed dispatch CAS or ambiguous create never returns a checkout or launches a second provider request',async()=>{
  const w=world();w.rpc.mockImplementationOnce(async()=>({error:null,data:{attempt_id:ATTEMPT,payment_id:PAYMENT,state:'pre_dispatch'}})).mockImplementationOnce(async()=>({error:null,data:w.context})).mockImplementationOnce(async()=>({error:null,data:null}));
  fetchMock.mockResolvedValueOnce(identity());expect(await launchManagedCard(w.service,access,REQUEST)).toBeNull();expect(fetchMock).toHaveBeenCalledTimes(1);
  const other=world();fetchMock.mockResolvedValueOnce(identity()).mockRejectedValueOnce(new Error('timeout'));expect(await launchManagedCard(other.service,access,REQUEST)).toBeNull();
  expect(other.rpc.mock.calls.some(x=>x[0].includes('card_response'))).toBe(false);expect(fetchMock).toHaveBeenCalledTimes(3);
 });
 it('connected Stripe uses authenticated account and Stripe-Account header for direct charge; response identity exact',async()=>{
  f.gateway='stripe';f.classification='connect';f.credential={id:CRED,web_bank_revision_651:REVISION,gateway:'stripe',connect_account_id:'acct_connected',platform_subaccount_code:null};
  const w=world({locator_kind:'credential',locator_id:CRED,payment_origin:'connect',provider_connection_id:CRED,payout_destination:'acct_connected',account_identity:'acct_connected'});
  fetchMock.mockResolvedValueOnce(json({id:'acct_connected'})).mockResolvedValueOnce(json({id:'cs_test_fixture',url:'https://checkout.stripe.com/c/pay/fixture',client_reference_id:INTENT,metadata:{order_id:ORDER},amount_total:20000,currency:'usd',livemode:false}));
  expect(await launchManagedCard(w.service,access,REQUEST)).toBeTruthy();
  expect(fetchMock.mock.calls.every(c=>c[1].headers['Stripe-Account']==='acct_connected')).toBe(true);
  const params=new URLSearchParams(fetchMock.mock.calls[1][1].body);expect(params.get('payment_intent_data[application_fee_amount]')).toBe('500');expect(params.has('payment_intent_data[transfer_data][destination]')).toBe(false);
 });
 it('provider terminal evidence requires exact amount and reference, recovers bound Paystack reference before observation',async()=>{
  const w=world();fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(json({status:true,data:{reference:INTENT,amount:19999,currency:'NGN',domain:'test',status:'failed'}}));
  expect((await verifyManagedCard(w.service,attempt)).status).toBe('retryable_error');expect(w.rpc.mock.calls.some(c=>c[0].includes('card_terminal'))).toBe(false);
  fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(json({status:true,data:{reference:INTENT,amount:20000,currency:'NGN',domain:'test',status:'failed'}}));
  expect((await verifyManagedCard(w.service,attempt)).status).toBe('not_paid');expect(w.rpc.mock.calls.map(c=>c[0]).slice(-2)).toEqual(['svc_web_bank_card_recover_reference_647','svc_web_bank_card_terminal_647']);
 });
 function rotatedByo(){
  const replacement='99999999-9999-4999-8999-999999999999';
  f.classification='byo';f.historical={id:CRED,gateway:'paystack',secret_key:'fixture-encrypted',platform_subaccount_code:'ACCT_platform',is_active:false,verified_at:'fixture'};
  f.credential={id:replacement,gateway:'paystack',secret_key:'rotated-fixture',platform_subaccount_code:'ACCT_new_platform'};
  vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS',JSON.stringify({paystack:{[CRED]:{id:'456',live:false},[replacement]:{id:'456',live:false}}}));
  return world({locator_kind:'credential',locator_id:CRED,payment_origin:'byo',provider_connection_id:CRED,byo_platform_subaccount:'ACCT_platform',account_identity:'paystack:456:test'});
 }
 it('unusable original BYO key can recover the same historical account using a separately certified replacement with a new fee subaccount',async()=>{
  const w=rotatedByo();vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','false');fetchMock.mockResolvedValueOnce(json({error:'fixture key rejected'},401)).mockResolvedValueOnce(identity(456)).mockResolvedValueOnce(json({status:true,data:{reference:INTENT,amount:20000,currency:'NGN',domain:'test',integration:456,status:'success'}}));
  expect((await verifyManagedCard(w.service,attempt)).status).toBe('verified');
  expect(fetchMock.mock.calls.map(c=>c[1].headers.Authorization)).toEqual([`Bearer ${fixtureKeys.original}`,`Bearer ${fixtureKeys.rotated}`,`Bearer ${fixtureKeys.rotated}`]);
  expect(fetchMock.mock.calls.every(c=>c[1].method==='GET')).toBe(true);
  expect(w.rpc.mock.calls.map(c=>c[0])).toEqual(['svc_web_bank_card_context_651','svc_web_bank_card_recover_reference_647']);
  expect(w.rpc.mock.calls[1][1]).toMatchObject({p_account:'paystack:456:test',p_intent:INTENT,p_reference:INTENT,p_payment:PAYMENT});
 });
 it('deactivated frozen BYO key remains first when it still attests the account; a stale key can only recover with the uniquely attested replacement',async()=>{
  const w=rotatedByo();expect(f.historical.is_active).toBe(false);
  fetchMock.mockResolvedValueOnce(identity(456)).mockResolvedValueOnce(json({status:true,data:{reference:INTENT,amount:20000,currency:'NGN',domain:'test',status:'success'}}));
  expect((await verifyManagedCard(w.service,attempt)).status).toBe('verified');expect(fetchMock.mock.calls.every(c=>c[1].headers.Authorization==='Bearer sk_test_byo_fixture')).toBe(true);
  fetchMock.mockClear().mockResolvedValueOnce(identity(999)).mockResolvedValueOnce(identity(456)).mockResolvedValueOnce(json({status:true,data:{reference:INTENT,amount:20000,currency:'NGN',domain:'test',status:'failed'}}));
  expect((await verifyManagedCard(w.service,attempt)).status).toBe('not_paid');expect(fetchMock.mock.calls.map(c=>c[1].headers.Authorization)).toEqual([`Bearer ${fixtureKeys.original}`,`Bearer ${fixtureKeys.rotated}`,`Bearer ${fixtureKeys.rotated}`]);
 });
 it.each(['ambiguous','missing','wrong gateway','unconfigured','different account','wrong domain','uncertain payment'])('rotated BYO verification fails closed on %s',async(reason)=>{
  const w=rotatedByo();
  if(reason==='ambiguous')f.classification='error';
  if(reason==='missing')f.credential=null;
  if(reason==='wrong gateway')f.credential.gateway='stripe';
  if(reason==='unconfigured')vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS','{}');
  else fetchMock.mockResolvedValueOnce(json({error:'fixture key rejected'},401));
  if(reason==='different account'){
    vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS',JSON.stringify({paystack:{[CRED]:{id:'456',live:false},[f.credential.id]:{id:'999',live:false}}}));fetchMock.mockResolvedValueOnce(identity(999));
  }
  if(reason==='wrong domain')fetchMock.mockResolvedValueOnce(json({status:true,data:[{integration:456,domain:'live'}]}));
  if(reason==='uncertain payment')fetchMock.mockResolvedValueOnce(identity(456)).mockResolvedValueOnce(json({status:true,data:{reference:INTENT,amount:20000,currency:'NGN',domain:'test',status:'pending'}}));
  expect((await verifyManagedCard(w.service,attempt)).status).toBe('retryable_error');expect(w.rpc.mock.calls.map(c=>c[0])).toEqual(['svc_web_bank_card_context_651']);
  expect(fetchMock.mock.calls.length).toBe(reason==='unconfigured'?0:reason==='uncertain payment'?3:['different account','wrong domain'].includes(reason)?2:1);
 });
 it('connected Stripe paid evidence requires the frozen application fee and exact connected account',async()=>{
  f.gateway='stripe';f.classification='connect';f.credential={id:CRED,web_bank_revision_651:REVISION,gateway:'stripe',connect_account_id:'acct_connected',platform_subaccount_code:null};
  const w=world({locator_kind:'credential',locator_id:CRED,payment_origin:'connect',provider_connection_id:CRED,payout_destination:'acct_connected',account_identity:'acct_connected'});
  const a={...attempt,gateway:'stripe' as const};const response={id:'cs_test_recovered',client_reference_id:INTENT,metadata:{order_id:ORDER},amount_total:20000,currency:'usd',livemode:false,status:'complete',payment_status:'paid',payment_intent:{id:'pi_fixture',status:'succeeded',amount_received:20000,currency:'usd',livemode:false,transfer_data:null,application_fee_amount:400}};
  fetchMock.mockResolvedValueOnce(json({id:'acct_connected'})).mockResolvedValueOnce(json(response));
  expect((await verifyManagedCard(w.service,a,'cs_test_recovered')).status).toBe('retryable_error');expect(w.rpc.mock.calls.some(c=>c[0].includes('recover_reference'))).toBe(false);
  fetchMock.mockResolvedValueOnce(json({id:'acct_connected'})).mockResolvedValueOnce(json({...response,payment_intent:{...response.payment_intent,application_fee_amount:500}}));
  expect((await verifyManagedCard(w.service,a,'cs_test_recovered')).status).toBe('verified');
  expect(fetchMock.mock.calls.every(c=>c[1].headers['Stripe-Account']==='acct_connected')).toBe(true);
 });
 it('Stripe recovered reference cannot bind unrelated metadata, exact paid verification binds for the shared authority',async()=>{
  f.gateway='stripe';const w=world({account_identity:'acct_platform'});const a={...attempt,gateway:'stripe' as const};
  const response={id:'cs_test_recovered',client_reference_id:INTENT,metadata:{order_id:ORDER},amount_total:20000,currency:'usd',livemode:false,status:'complete',payment_status:'paid',payment_intent:{id:'pi_fixture',status:'succeeded',amount_received:20000,currency:'usd',livemode:false,transfer_data:null}};
  fetchMock.mockResolvedValueOnce(json({id:'acct_platform'})).mockResolvedValueOnce(json({...response,client_reference_id:'other'}));
  expect((await verifyManagedCard(w.service,a,'cs_test_recovered')).status).toBe('retryable_error');
  fetchMock.mockResolvedValueOnce(json({id:'acct_platform'})).mockResolvedValueOnce(json(response));
  expect(await verifyManagedCard(w.service,a,'cs_test_recovered')).toMatchObject({status:'verified',result:{waaiioReference:'cs_test_recovered',amount:200,providerTransactionId:'pi_fixture'}});
  expect(w.rpc.mock.calls.at(-1)?.[0]).toBe('svc_web_bank_card_recover_reference_647');
 });
});

/**
 * G1b: where the passed-on payment fee lands on every split route of this path.
 *
 * The gate is provider-call-level on purpose: the money is divided by the figure in the outgoing
 * provider request, so a test that only reads the database cannot prove it. `amount` here is the
 * charge the database stored (200 = 20000 minor) and `SALE_MAJOR` is the order total the status
 * payload carries, so the line is the difference — 20 (2000 minor) — and Waaiio's own fee is 5
 * (500 minor). The merchant must keep the sale net of that fee on every shape, and Waaiio must
 * keep its fee and the line.
 */
const SALE_MAJOR = 180, LINE_MINOR = 2_000, WAAIIO_FEE_MINOR = 500, CHARGE_MINOR = 20_000;
const withSale = (total: number | undefined): Extract<ManagedAccess,{kind:'managed'}> =>
  ({ ...access, status: { ...access.status, total_amount: total } });

describe('G1b the passed-on payment fee stays with Waaiio on every split route',()=>{
 it('Paystack merchant subaccount: the main account takes its fee AND the line',async()=>{
  const w=world({locator_kind:'payout_account',locator_id:CRED,provider_connection_id:CRED,payout_destination:'ACCT_dest'});
  fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(paystackCreated());
  expect(await launchManagedCard(w.service,withSale(SALE_MAJOR),REQUEST)).toBeTruthy();
  const body=JSON.parse(fetchMock.mock.calls[1][1].body);
  expect(body.amount).toBe(CHARGE_MINOR);
  // transaction_charge is what Waaiio takes; the subaccount receives the rest of the charge.
  expect(body).toMatchObject({subaccount:'ACCT_dest',transaction_charge:WAAIIO_FEE_MINOR+LINE_MINOR,bearer:'subaccount'});
  // and therefore the merchant keeps the sale net of Waaiio's fee, not a kobo of the line.
  expect(body.amount-body.transaction_charge).toBe(CHARGE_MINOR-LINE_MINOR-WAAIIO_FEE_MINOR);
 });

 it('Paystack BYO: the merchant keeps the sale net of the fee, and no part of the line',async()=>{
  f.classification='byo';f.credential={id:CRED,web_bank_revision_651:REVISION,gateway:'paystack',secret_key:'fixture-encrypted',platform_subaccount_code:'ACCT_platform'};
  const w=world({locator_kind:'credential',locator_id:CRED,payment_origin:'byo',provider_connection_id:CRED,byo_platform_subaccount:'ACCT_platform',account_identity:'paystack:456:test'});
  fetchMock.mockResolvedValueOnce(identity(456)).mockResolvedValueOnce(paystackCreated());
  expect(await launchManagedCard(w.service,withSale(SALE_MAJOR),REQUEST)).toBeTruthy();
  const body=JSON.parse(fetchMock.mock.calls[1][1].body);
  // On this reversed shape transaction_charge is what the MERCHANT keeps: the sale less the fee.
  expect(body).toMatchObject({subaccount:'ACCT_platform',transaction_charge:CHARGE_MINOR-LINE_MINOR-WAAIIO_FEE_MINOR,bearer:'account'});
  // Waaiio's subaccount is left with its fee and the line.
  expect(body.amount-body.transaction_charge).toBe(WAAIIO_FEE_MINOR+LINE_MINOR);
 });

 it('Stripe: the application fee carries the line, so the connected account keeps only the sale',async()=>{
  f.gateway='stripe';f.classification='connect';f.credential={id:CRED,web_bank_revision_651:REVISION,gateway:'stripe',connect_account_id:'acct_connected',platform_subaccount_code:null};
  const w=world({locator_kind:'credential',locator_id:CRED,payment_origin:'connect',provider_connection_id:CRED,payout_destination:'acct_connected',account_identity:'acct_connected'});
  fetchMock.mockResolvedValueOnce(json({id:'acct_connected'})).mockResolvedValueOnce(json({id:'cs_test_fixture',url:'https://checkout.stripe.com/c/pay/fixture',client_reference_id:INTENT,metadata:{order_id:ORDER},amount_total:CHARGE_MINOR,currency:'usd',livemode:false}));
  expect(await launchManagedCard(w.service,withSale(SALE_MAJOR),REQUEST)).toBeTruthy();
  const sent=new URLSearchParams(fetchMock.mock.calls[1][1].body as string);
  expect(sent.get('line_items[0][price_data][unit_amount]')).toBe(String(CHARGE_MINOR));
  expect(sent.get('payment_intent_data[application_fee_amount]')).toBe(String(WAAIIO_FEE_MINOR+LINE_MINOR));
 });

 it('with no line the figures are exactly what they were: a payload without the order total charges the sale alone',async()=>{
  const w=world({locator_kind:'payout_account',locator_id:CRED,provider_connection_id:CRED,payout_destination:'ACCT_dest'});
  fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(paystackCreated());
  expect(await launchManagedCard(w.service,withSale(undefined),REQUEST)).toBeTruthy();
  const body=JSON.parse(fetchMock.mock.calls[1][1].body);
  expect(body).toMatchObject({subaccount:'ACCT_dest',transaction_charge:WAAIIO_FEE_MINOR,bearer:'subaccount'});

  // And the control: the same route with the order total present does carry the line, so the case
  // above is the missing figure's doing and not an assertion that can no longer fail.
  fetchMock.mockReset();
  const w2=world({locator_kind:'payout_account',locator_id:CRED,provider_connection_id:CRED,payout_destination:'ACCT_dest'});
  fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(paystackCreated());
  expect(await launchManagedCard(w2.service,withSale(SALE_MAJOR),REQUEST)).toBeTruthy();
  expect(JSON.parse(fetchMock.mock.calls[1][1].body).transaction_charge).toBe(WAAIIO_FEE_MINOR+LINE_MINOR);
 });
});
