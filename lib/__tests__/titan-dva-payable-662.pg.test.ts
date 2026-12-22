/** M661 DVA payable authority and partial-finalization regression against disposable PostgreSQL 17. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client, Pool } from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPgSupabase } from './helpers/pg-supabase';
vi.mock('@sentry/nextjs',()=>({captureException:vi.fn(),captureMessage:vi.fn()}));
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const productionVariant = process.env.TITAN_DVA_662_PRODUCTION_VARIANT === '1';
const url=process.env.TITAN_DVA_662_TEST_DATABASE_URL;
if (!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname) ||
    new URL(url).pathname !== (productionVariant ? '/waaiio_titan_dva_662_prod_test' : '/waaiio_titan_dva_662_test')) throw Error('Dedicated disposable PostgreSQL 17 required for M661');
let db:Client;
let serial=661100;
const integration=66101;
const migration=readFileSync(productionVariant ? 'supabase/production-variants/662_titan_dva_payable_exclusion.sql' : 'supabase/migrations/662_titan_dva_payable_exclusion.sql','utf8');
const rollback=readFileSync('docs/ops/662-titan-dva-payable-exclusion-rollback.sql','utf8');
const rows=async(query:string,args:unknown[]=[],c=db)=>(await c.query(query,args)).rows;
const one=async(query:string,args:unknown[]=[],c=db)=>(await rows(query,args,c))[0];
const scalar=async(query:string,args:unknown[]=[],c=db)=>(await one(query,args,c))?.r;
async function service(query:string,args:unknown[]=[],c=db){
  await c.query('SET ROLE service_role');
  try{return await scalar(query,args,c);}finally{await c.query('RESET ROLE');}
}
const apply=(id:string,c=db)=>service('SELECT public.svc_dva_apply_verified_transfer($1) r',[id],c);
const enable=()=>rows("UPDATE private.dva_rollout_657 SET enabled=true,provider_certified=true,provider_domain='test',provider_integration_id=$1 WHERE singleton",[integration]);
const disable=()=>rows('UPDATE private.dva_rollout_657 SET enabled=false WHERE singleton');
type Shop = { business: string; customer: string; account: string; code: string; receiver: string };
async function order(s: Shop, amount: number, status='pending', age='1 minute') {
  return (await one(`INSERT INTO public.orders(business_id,user_id,total_amount,status,reference_code,created_at)
    VALUES($1,$2,$3,$4,$5,now()-$6::interval) RETURNING id`,[s.business,s.customer,amount,status,randomUUID().slice(0,8),age])).id as string;
}
async function ordinaryPayment(s: Shop,orderId: string,amount: number,gateway='paystack') {
  return (await one(`INSERT INTO public.payments(business_id,user_id,order_id,amount,currency,gateway,gateway_reference,status,finalization_completed_at)
    VALUES($1,$2,$3,$4,'NGN',$5,$6,'success',now()) RETURNING id`,[s.business,s.customer,orderId,amount,gateway,randomUUID()])).id as string;
}
async function shop(): Promise<Shop> {
  const id=++serial;
  const s={business:randomUUID(),customer:randomUUID(),account:randomUUID(),code:`CUS_m661${id}`,receiver:`1234${id}`};
  const owner=randomUUID(),consent=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2),($3,$4)',[owner,`${owner}@m661.test`,s.customer,`${s.customer}@m661.test`]);
  await rows(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,country_code,status,subscription_tier,payout_mode,payment_gateway)
    VALUES($1,$2,'Titan apply fixture',$1::uuid::text,'Address','Lagos',$3,'NG','active','free','platform_managed','paystack')`,[s.business,owner,`1555${id}`]);
  await rows('INSERT INTO private.dva_shop_enrollment_657(business_id,enabled) VALUES($1,true)',[s.business]);
  await rows(`INSERT INTO public.payout_accounts(business_id,gateway,bank_code,account_number,account_name,verified_at)
    VALUES($1,'paystack','044','1234567890','Merchant',now())`,[s.business]);
  await rows('INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email) VALUES($1,$2,$3)',[s.customer,s.business,`${s.customer}@m661.test`]);
  await rows(`INSERT INTO public.dva_consents(id,business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
    VALUES($1,$2,$3,'agree','fixture',$4,'+2348000000661',$5)`,[consent,s.business,s.customer,'a'.repeat(64),randomUUID()]);
  await rows(`INSERT INTO public.customer_virtual_accounts(id,business_id,customer_id,consent_id,provider_domain,provider_integration_id,
    paystack_customer_code,paystack_account_id,account_number,bank_slug,account_name,status,provider_create_started_at)
    VALUES($1,$2,$3,$4,'test',$5,$6,$7,$8,'test-bank','TEST ACCOUNT','active',now())`,[s.account,s.business,s.customer,consent,integration,s.code,id,s.receiver]);
  await ordinaryPayment(s,await order(s,80,'confirmed','30 days'),80);
  await enable();
  return s;
}
async function receipt(s: Shop, amount=20000,fee=137) {
  const id=++serial;
  const event=`paystack-dva-charge-test-${integration}-${id}`;
  const claim=await service('SELECT public.claim_webhook_event($1,$2,$3) r',[event,'paystack','charge.success']);
  const result=await service(`SELECT public.svc_dva_record_verified_transfer($1,$2,'test',$3,$4,$5,$6,$7,$8,$9,clock_timestamp()) r`,
    [event,claim.claim_token,integration,id,`m661-source-${id}`,s.code,s.receiver,amount,fee]);
  expect(result).toMatchObject({status:'recorded',state:'received'});
  return result.transfer_id as string;
}

const claim=(id:string,recovery=false,c=db)=>service('SELECT public.svc_dva_claim_finalization($1,$2) r',[id,recovery],c);
const getPayment=(id:string)=>one('SELECT * FROM public.payments WHERE id=$1',[id]);
const getTransfer=(id:string)=>one('SELECT * FROM public.virtual_account_transfers WHERE id=$1',[id]);
async function sale(){
  const s=await shop();const orderId=await order(s,200);const transferId=await receipt(s);
  const result=await apply(transferId);expect(result.status).toBe('applied');
  return {s,orderId,transferId,paymentId:result.payment_id as string};
}
async function setFeePolicy(){
  const config={fee_policy_enabled:true,pricing_tiers:{free:{feePercentage:3,feeFlat:0},growth:{feePercentage:2,feeFlat:0},business:{feePercentage:1,feeFlat:0}},category_fee_rates:{ordering:{feePercentage:2.5}}};
  await rows('INSERT INTO public.platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify(config)]);
}
let pool: Pool;
const figures=(s: Shop,payoutId?:string)=>service('SELECT public.svc_payout_figures($1,\'NGN\',$2) r',[s.business,payoutId??null]);
const addOrdinaryFee=async(s:Shop,amount=100,direct=false)=>{
  const o=await order(s,amount,'confirmed','1 day');
  const p=(await one(`INSERT INTO public.payments(business_id,user_id,order_id,amount,currency,gateway,gateway_reference,status,metadata)
    VALUES($1,$2,$3,$4,'NGN',$5,$6,'success',$7) RETURNING id`,[s.business,s.customer,o,amount,direct?'stripe':'paystack',randomUUID(),{payment_origin:direct?'byo':'platform'}])).id;
  await rows(`INSERT INTO public.platform_fees(business_id,payment_id,order_id,transaction_amount,fee_percentage,fee_total,gateway_fee,is_direct_transfer,created_at)
    VALUES($1,$2,$3,$4,2.5,$5,1,$6,now()-interval '1 day')`,[s.business,p,o,amount,amount*0.025,direct]);
  return p as string;
};
async function commitStockAndFee() {
  const result=await sale();const token=(await claim(result.paymentId)).claim_token as string;
  const product=randomUUID();
  await rows("INSERT INTO public.products(id,business_id,name,price,is_active,track_inventory,stock_quantity) VALUES($1,$2,'M661 fixture item',200,true,true,10)",[product,result.s.business]);
  await rows('INSERT INTO public.order_items(order_id,product_id,quantity,unit_price) VALUES($1,$2,1,200)',[result.orderId,product]);
  expect(await service('SELECT public.apply_order_stock_once($1,$2) r',[result.orderId,result.paymentId])).toMatchObject({applied:true});
  expect(await scalar('SELECT stock_quantity r FROM public.products WHERE id=$1',[product])).toBe(9);
  const p=await getPayment(result.paymentId);
  const {recordPlatformFee}=await import('@/lib/payments/process-success');
  // Each adapter call uses a real committed service-role SQL transaction,
  // including the production fee-calculation and fee-row insertion code.
  await recordPlatformFee(createPgSupabase(pool) as unknown as SupabaseClient,{
    businessId:result.s.business,orderId:result.orderId,paymentId:result.paymentId,paymentAmount:200,gatewayFee:Number(p.gateway_fee),
    paymentRouting:'platform',feePolicyVersion:p.fee_policy_version,configVersionId:p.config_version_id,transactionCategory:p.transaction_category,feeBasis:p.fee_basis,
  });
  expect(await one('SELECT transaction_amount,fee_total,gateway_fee,is_direct_transfer FROM public.platform_fees WHERE payment_id=$1',[result.paymentId]))
    .toEqual({transaction_amount:'200.00',fee_total:'5.00',gateway_fee:'1.37',is_direct_transfer:false});
  return {...result,token};
}
const period=(s: Shop,from:Date,to:Date)=>({business_id:s.business,currency:'NGN',period_start:from.toISOString().slice(0,10),period_end:to.toISOString().slice(0,10),covered_from:from.toISOString(),covered_to:to.toISOString(),status:'pending',flags:[]});
async function createPayout(s:Shop,from:Date,to:Date){return service('SELECT public.svc_create_payout($1) r',[period(s,from,to)]);}

beforeAll(async()=>{
  db=new Client({connectionString:url});await db.connect();pool=new Pool({connectionString:url,max:2});await setFeePolicy();
  // Historical table SELECT grants are absent in the replay oracle (see the
  // existing PG tax lifecycle harness). Restore the existing API reads for
  // the production fee routine in this disposable test clone only.
  await rows('GRANT SELECT ON public.payments,public.platform_config_versions TO service_role');
});
afterAll(async()=>{await disable();await pool.end();await db.end();});

describe('M661 DVA authoritative payable exclusion',()=>{
  it('checks the reviewed payable functions and restricted helper; canonical rollback and reapply while unused',async()=>{
    for(const r of ['anon','authenticated','service_role'])expect(await scalar("SELECT has_function_privilege($1,'private.dva_payable_at_661(public.payments,timestamptz)','EXECUTE') r",[r])).toBe(false);
    if (productionVariant) {
      expect(await scalar("SELECT to_regprocedure('public.force_settle_executed_transfer(uuid,text,text,boolean,uuid)') r")).toBeNull();
      expect(await scalar("SELECT md5(pg_get_functiondef('private.payout_figures(uuid,text,uuid)'::regprocedure)) r")).toBe('2a78776dc02253b7e01e28fafee09bbf');
      expect(await scalar("SELECT md5(pg_get_functiondef('public.confirm_manual_settlement(uuid,text,boolean,uuid)'::regprocedure)) r")).toBe('325d62d0e9b8276fef403478f03e10e4');
      return;
    }
    await db.query(rollback);
    expect(await scalar("SELECT md5(pg_get_functiondef('private.payout_figures(uuid,text,uuid)'::regprocedure)) r")).toBe('95b86bf3a2c27196550e00b592a34a94');
    expect(await scalar("SELECT md5(pg_get_functiondef('public.confirm_manual_settlement(uuid,text,boolean,uuid)'::regprocedure)) r")).toBe('4e1406111feff3b5af3a3bc403022c44');
    await db.query(migration);
  });
  it('excludes a partial stock-and-fee finalization both before and after real Stage 2 review',async()=>{
    const {s,orderId,paymentId,transferId,token}=await commitStockAndFee();
    expect((await getPayment(paymentId)).finalization_completed_at).toBeNull();
    expect(await figures(s)).toMatchObject({sales:0,owed_now:0,platform_fees:0,gateway_fees:0});
    const cutoff=new Date();
    await expect(createPayout(s,new Date(+cutoff-86400000),cutoff)).rejects.toThrow('nothing_to_pay');
    // The first worker never completed. A shop status change precedes real
    // stock retry, causing M607's existing real-sale review outcome.
    await rows("UPDATE public.orders SET status='cancelled' WHERE id=$1",[orderId]);
    expect(await service('SELECT public.apply_order_stock_once($1,$2) r',[orderId,paymentId])).toEqual({applied:false,reason:'order_cancelled'});
    const review=await service("SELECT public.svc_dva_record_stage2_late($1,$2,'order_cancelled') r",[paymentId,token]);
    expect(review).toMatchObject({outcome:'internal_review',reason:'stage2_real_sale'});
    expect(await getTransfer(transferId)).toMatchObject({state:'review',applied_payment_id:paymentId,applied_amount_kobo:'20000'});
    expect(await getPayment(paymentId)).toMatchObject({status:'success',finalization_completed_at:null});
    expect(await scalar('SELECT count(*)::int r FROM public.platform_fees WHERE payment_id=$1',[paymentId])).toBe(1);
    expect(await figures(s)).toMatchObject({sales:0,owed_now:0,platform_fees:0,gateway_fees:0});
    expect(await scalar('SELECT count(*)::int r FROM public.business_payouts WHERE business_id=$1',[s.business])).toBe(0);
  });
  it('keeps regular unfinalized fee rows available and excludes connected-provider fees',async()=>{
    const s=await shop();await addOrdinaryFee(s,100);await addOrdinaryFee(s,400,true);
    expect(await figures(s)).toMatchObject({sales:100,platform_fees:2.5,gateway_fees:1,owed_now:96.5});
  });
  it('allows finalized exact DVA sale with authoritative fee on and after its completion timestamp',async()=>{
    const {s,paymentId,token}=await commitStockAndFee();
    const ordinaryId=await addOrdinaryFee(s,100);
    const before=new Date();await rows('SELECT pg_sleep(0.02)');
    const result=await service('SELECT public.complete_payment_finalization($1,$2) r',[paymentId,token]);expect(result.completed).toBe(true);
    const p=await getPayment(paymentId);expect(p.finalization_completed_at.valueOf()).toBeGreaterThan(+before);
    expect(await figures(s)).toMatchObject({sales:300,owed_now:290.13,platform_fees:7.5,gateway_fees:2.37});
    // The earlier payout's period cannot claim a DVA completed afterwards.
    const payout=await createPayout(s,new Date(+before-2*86400000),before);
    expect(payout).toMatchObject({gross_amount:100,platform_fee:2.5,gateway_fee:1,net_amount:96.5});
    expect(await figures(s,payout.payout_id)).toMatchObject({owed_at_week_end:96.5,payable:96.5});
    expect(await figures(s)).toMatchObject({sales:300,owed_now:193.63});
    const owner=(await one('SELECT owner_id FROM public.businesses WHERE id=$1',[s.business])).owner_id;
    await rows("UPDATE public.businesses SET verification_level='basic' WHERE id=$1",[s.business]);
    await rows('UPDATE public.business_payouts SET payout_account_id=(SELECT id FROM public.payout_accounts WHERE business_id=$2 AND is_active=true) WHERE id=$1',[payout.payout_id,s.business]);
    expect(await service('SELECT public.svc_approve_manual_payout($1,$2) r',[payout.payout_id,owner])).toMatchObject({status:'approved'});
    expect(await scalar('SELECT private.sale_paid_out($1) r',[ordinaryId])).toBe(true);
    expect(await scalar('SELECT private.sale_paid_out($1) r',[paymentId])).toBe(false);
    const transferRef = 'ordinary-bank-fixture';
    expect(await service('SELECT confirmed_id r FROM public.confirm_manual_settlement($1,$2,true,$3)',[payout.payout_id,transferRef,owner])).toBe(payout.payout_id);
    expect(await one('SELECT status,transfer_reference FROM public.business_payouts WHERE id=$1',[payout.payout_id])).toEqual({status:'paid',transfer_reference:transferRef});
    expect(await scalar("SELECT count(*)::int r FROM public.admin_audit_logs WHERE entity_id=$1 AND action='confirm_payout_settlement'",[payout.payout_id])).toBe(1);
    const after=new Date();const next=await createPayout(s,before,after);
    expect(next).toMatchObject({gross_amount:200,platform_fee:5,gateway_fee:1.37,net_amount:193.63});
  });
  it('cannot confirm an approved payout based solely on an unfinished DVA fee',async()=>{
    const {s}=await commitStockAndFee();const p=randomUUID();const cutoff=new Date();
    // Synthetic legacy approved payout. Confirmation must re-evaluate actual funds.
    await rows(`INSERT INTO public.business_payouts(id,business_id,currency,status,transfer_method,period_start,period_end,covered_from,covered_to,gross_amount,platform_fee,gateway_fee,net_amount)
      VALUES($1,$2,'NGN','approved','manual_bank',$3,$3,now()-interval '1 day',now(),200,5,1.37,193.63)`,[p,s.business,cutoff.toISOString().slice(0,10)]);
    const owner=(await one('SELECT owner_id FROM public.businesses WHERE id=$1',[s.business])).owner_id;
    await expect(service("SELECT to_jsonb(x) r FROM public.confirm_manual_settlement($1,'fixture-reference',true,$2) x",[p,owner])).rejects.toThrow('insufficient_balance');
    expect(await scalar('SELECT status r FROM public.business_payouts WHERE id=$1',[p])).toBe('approved');
  });
  it('excludes a retained DVA fee from the callable tax-refund lifetime settlement projection',async()=>{
    const {s}=await commitStockAndFee();
    const quote=await scalar('SELECT public.calculate_merchant_tax_quote_980($1,$2,$3,0) r',[
      JSON.stringify({enabled:true,label:'VAT',rateBps:2500,priceMode:'exclusive'}),'NGN',
      JSON.stringify([{id:'tax-item',description:'Two tax items',quantity:2,unitAmount:4000,lineDiscountAmount:0,tax:{treatment:'inherit'}}]),
    ]);
    const o=(await one(`INSERT INTO public.orders(business_id,user_id,total_amount,status,reference_code,tax_snapshot)
      VALUES($1,$2,100,'pending',$3,$4) RETURNING id`,[s.business,s.customer,randomUUID().slice(0,8),quote])).id;
    const config=await scalar('SELECT id r FROM public.platform_config_versions ORDER BY effective_from DESC,id DESC LIMIT 1');
    const basis={payment_routing:'platform',tier:'free',is_in_trial:false,custom_fee_percentage:null,custom_fee_flat:null};
    const intent={business_id:s.business,order_id:o,user_id:s.customer,amount:100,currency:'NGN',gateway:'paystack',gateway_reference:randomUUID(),fee_policy_version:1,config_version_id:config,transaction_category:'ordering',fee_basis:basis,metadata:{payment_origin:'platform'}};
    const reserved=await service('SELECT public.reserve_merchant_tax_payment_980($1) r',[intent]);
    const p=reserved.payment.id;expect(reserved.taxable).toBe(true);
    await service('SELECT public.bind_merchant_tax_fee_980($1) r',[p]);
    await rows("UPDATE public.payments SET provider_init_state='dispatched',status='success' WHERE id=$1",[p]);
    const ordinaryClaim=await service("SELECT public.claim_payment_finalization_with_verified_fee($1,'paystack',$2,100,'NGN',true,1) r",[p,intent.gateway_reference]);
    expect(ordinaryClaim.claimed).toBe(true);
    expect(await service('SELECT public.apply_order_stock_once($1,$2) r',[o,p])).toMatchObject({applied:true});
    const {recordPlatformFee}=await import('@/lib/payments/process-success');
    await recordPlatformFee(createPgSupabase(pool) as unknown as SupabaseClient,{businessId:s.business,orderId:o,paymentId:p,paymentAmount:100,gatewayFee:1,paymentRouting:'platform',feePolicyVersion:1,configVersionId:config,transactionCategory:'ordering',feeBasis:basis});
    expect(await service('SELECT public.complete_payment_finalization($1,$2) r',[p,ordinaryClaim.claim_token])).toMatchObject({completed:true});
    const owner=(await one('SELECT owner_id FROM public.businesses WHERE id=$1',[s.business])).owner_id;
    const refund=await service("SELECT public.reserve_merchant_tax_refund_980($1,$2,50,$3,$4,'fixture tax return',$5,'business') r",[p,s.business,{mode:'items',items:[{id:quote.lines[0].id,quantity:1}]},randomUUID(),owner]);
    await rows("UPDATE public.refunds SET status='provider_success_unfinalized' WHERE id=$1",[refund.refund_id]);
    expect(await service('SELECT public.finalize_refund_execution($1) r',[refund.refund_id])).toMatchObject({finalized:true});
    const projection=await service("SELECT public.tax_refund_payout_projection_980($1,'NGN') r",[s.business]);
    expect(projection).toMatchObject({affected:true,gross:100,platformFee:1,gatewayFee:1,adjustments:-50,netAvailable:48});
    expect(await figures(s)).toMatchObject({sales:100,owed_now:48});
  });
  it('the held force-settlement path stays absent in production, or refuses unfinished DVA credit in staging',async()=>{
    const {s}=await commitStockAndFee();const p=randomUUID();
    await rows(`INSERT INTO public.business_payouts(id,business_id,currency,status,transfer_method,period_start,period_end,gross_amount,platform_fee,gateway_fee,net_amount)
      VALUES($1,$2,'NGN','approved','manual_bank',current_date-1,current_date-1,200,5,1.37,193.63)`,[p,s.business]);
    const owner=(await one('SELECT owner_id FROM public.businesses WHERE id=$1',[s.business])).owner_id;
    // The legacy force-settlement path's existing adjustment provenance check
    // refuses its unauthenticated shortfall line. It cannot count the DVA fee
    // as available and mark the payout paid without valid reconciliation.
    const settlement = service("SELECT to_jsonb(x) r FROM public.force_settle_executed_transfer($1,'fixture-reference','fixture reason',true,$2) x",[p,owner]);
    if (productionVariant) await expect(settlement).rejects.toMatchObject({code:'42883'});
    else await expect(settlement).rejects.toMatchObject({code:'23514',constraint:'payout_adjustment_one_source_573'});
    expect(await scalar('SELECT status r FROM public.business_payouts WHERE id=$1',[p])).toBe('approved');
    expect(await scalar('SELECT count(*)::int r FROM public.payout_adjustments WHERE business_id=$1',[s.business])).toBe(0);
  });
  it('rejects restoring old payout calculations after DVA history exists',async()=>{
    await disable();
    if (productionVariant) {
      // The canonical rollback could recreate the held function and is never
      // used in production. Reapplying the reviewed variant must fail closed.
      await expect(db.query(migration)).rejects.toThrow('payout authority drift');
    } else await expect(db.query(rollback)).rejects.toThrow('requires inactive unused DVA authority');
    await db.query('ROLLBACK');
    if (productionVariant) expect(await scalar("SELECT to_regprocedure('public.force_settle_executed_transfer(uuid,text,text,boolean,uuid)') r")).toBeNull();
  });
});
