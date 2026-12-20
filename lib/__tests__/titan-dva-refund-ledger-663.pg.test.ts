/** M662 refund authority tested only in the dedicated disposable PostgreSQL 17 database. */
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { Client,Pool } from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPgSupabase } from './helpers/pg-supabase';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
const url=process.env.TITAN_DVA_663_TEST_DATABASE_URL;
if (!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname!=='/waaiio_titan_dva_663_test') throw Error('Dedicated disposable M662 PG17 required');
let db:Client;let serial=662100;const integration=66201;
const migration=readFileSync('supabase/migrations/663_titan_dva_refund_ledger.sql','utf8');
const rollback=readFileSync('docs/ops/663-titan-dva-refund-ledger-rollback.sql','utf8');
const rows=async(query:string,args:unknown[]=[],c=db)=>(await c.query(query,args)).rows;
const one=async(query:string,args:unknown[]=[],c=db)=>(await rows(query,args,c))[0];
const scalar=async(query:string,args:unknown[]=[],c=db)=>(await one(query,args,c))?.r;
async function service(query:string,args:unknown[]=[],c=db){await c.query('SET ROLE service_role');try{return await scalar(query,args,c);}finally{await c.query('RESET ROLE');}}
const apply=(id:string)=>service('SELECT public.svc_dva_apply_verified_transfer($1) r',[id]);
const enable=()=>rows("UPDATE private.dva_rollout_657 SET enabled=true,provider_certified=true,provider_domain='test',provider_integration_id=$1 WHERE singleton",[integration]);
const disable=()=>rows('UPDATE private.dva_rollout_657 SET enabled=false WHERE singleton');
const certify=()=>rows("UPDATE private.dva_refund_config_662 SET provider_certified=true,provider_domain='test',provider_integration_id=$1 WHERE singleton",[integration]);
const uncertify=()=>rows('UPDATE private.dva_refund_config_662 SET provider_certified=false WHERE singleton');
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
  const s={business:randomUUID(),customer:randomUUID(),account:randomUUID(),code:`CUS_m662${id}`,receiver:`1234${id}`};
  const owner=randomUUID(),consent=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2),($3,$4)',[owner,`${owner}@m662.test`,s.customer,`${s.customer}@m662.test`]);
  await rows(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,country_code,status,subscription_tier,payout_mode,payment_gateway)
    VALUES($1,$2,'Titan apply fixture',$1::uuid::text,'Address','Lagos',$3,'NG','active','free','platform_managed','paystack')`,[s.business,owner,`1555${id}`]);
  await rows('INSERT INTO private.dva_shop_enrollment_657(business_id,enabled) VALUES($1,true)',[s.business]);
  await rows(`INSERT INTO public.payout_accounts(business_id,gateway,bank_code,account_number,account_name,verified_at)
    VALUES($1,'paystack','044','1234567890','Merchant',now())`,[s.business]);
  await rows('INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email) VALUES($1,$2,$3)',[s.customer,s.business,`${s.customer}@m662.test`]);
  await rows(`INSERT INTO public.dva_consents(id,business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
    VALUES($1,$2,$3,'agree','fixture',$4,'+2348000000662',$5)`,[consent,s.business,s.customer,'a'.repeat(64),randomUUID()]);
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
  const webhookClaim=await service('SELECT public.claim_webhook_event($1,$2,$3) r',[event,'paystack','charge.success']);
  const result=await service(`SELECT public.svc_dva_record_verified_transfer($1,$2,'test',$3,$4,$5,$6,$7,$8,$9,clock_timestamp()) r`,[event,webhookClaim.claim_token,integration,id,`m662-source-${id}`,s.code,s.receiver,amount,fee]);
  expect(result).toMatchObject({status:'recorded',state:'received'});
  return result.transfer_id as string;
}
const ledger=(id:string)=>one('SELECT * FROM public.virtual_account_refunds WHERE id=$1',[id]);
const transfer=(id:string)=>one('SELECT * FROM public.virtual_account_transfers WHERE id=$1',[id]);
const claim=(id:string,c=db)=>service("SELECT public.svc_dva_claim_refund_dispatch($1,'test',$2) r",[id,integration],c);
const dispatchResult=(id:string,token:string,hint:string|null)=>service('SELECT public.svc_dva_record_refund_dispatch($1,$2,$3) r',[id,token,hint]);
const observe=async(id:string,providerId:string,status='processed',overrides:Record<string,unknown>={})=>{
 const l=await ledger(id),t=await transfer(l.transfer_id);
 return service('SELECT public.svc_dva_observe_refund($1,$2,$3,$4,$5,$6,$7,$8,$9) r',[
 id,overrides.domain??'test',overrides.integration??integration,providerId,overrides.transaction??t.paystack_transaction_id,
 t.provider_reference,overrides.amount??l.amount_kobo,status,overrides.note??null]);
};
async function reserve(s:Shop,transferId:string,amount:number,req=randomUUID(),role='admin',selection:unknown=null){
 const owner=await scalar('SELECT owner_id r FROM public.businesses WHERE id=$1',[s.business]);
 return scalar('SELECT private.dva_reserve_refund_662($1,$2,$3,$4,$5,$6,$7,$8) r',[transferId,s.business,req,amount,owner,role,'Synthetic refund',selection]);
}
async function held(){
 const s=await shop(),id=await receipt(s),outcome=await apply(id);expect(outcome.status).toBe('held_unmatched');
 const t=await transfer(id);const amount=Number(t.held_amount_kobo)-(t.charge_bearer==='customer'?Number(t.held_fee_kobo):0);
 const req=randomUUID(),res=await reserve(s,id,amount,req);expect(res.status).toBe('reserved');return {s,id,amount,req,ledgerId:res.ledger_id as string};
}
async function setFeePolicy(){const cfg={fee_policy_enabled:true,pricing_tiers:{free:{feePercentage:3,feeFlat:0},growth:{feePercentage:2,feeFlat:0},business:{feePercentage:1,feeFlat:0}},category_fee_rates:{ordering:{feePercentage:2.5}}};await rows('INSERT INTO public.platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify(cfg)]);}
beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();await setFeePolicy();
 // Existing API reads absent from the disposable replay are restored only for the historical fee routine, as M661 tests do.
 await rows('GRANT SELECT ON public.payments,public.platform_config_versions TO service_role');
});
afterAll(async()=>{await disable();await uncertify();await db.end();});

describe('M662 DVA refund ledger and one-attempt authority',()=>{
 it('is private by default, rejects browser/direct ledger access and rolls back pristine schema',async()=>{
   for(const role of ['anon','authenticated','service_role']){
     expect(await scalar("SELECT has_table_privilege($1,'public.virtual_account_refunds','SELECT,INSERT,UPDATE,DELETE') r",[role])).toBe(false);
     expect(await scalar("SELECT has_function_privilege($1,'private.dva_reserve_refund_662(uuid,uuid,uuid,bigint,uuid,text,text,jsonb)','EXECUTE') r",[role])).toBe(false);
     expect(await scalar("SELECT has_function_privilege($1,'public.svc_dva_claim_refund_dispatch(uuid,text,bigint)','EXECUTE') r",[role])).toBe(role==='service_role');
   }
   await db.query(rollback);expect(await scalar("SELECT to_regclass('public.virtual_account_refunds') IS NULL r")).toBe(true);await db.query(migration);
 });
 it('reserves held money once with correct exact return amount and no standard payment refund',async()=>{
   const {s,id,amount,req,ledgerId}=await held();expect((await reserve(s,id,amount,req)).ledger_id).toBe(ledgerId);
   expect(await reserve(s,id,amount-1,req)).toEqual({status:'request_conflict'});
   expect(await reserve(s,id,amount)).toEqual({status:'active_refund'});
   expect(await ledger(ledgerId)).toMatchObject({transfer_id:id,amount_kobo:String(amount),refund_id:null,purpose:'held_unmatched',state:'reserved'});
   expect(await scalar('SELECT count(*)::int r FROM public.refunds WHERE business_id=$1',[s.business])).toBe(0);
 });
 it('is provider-disabled until exact test certification and denies other credential domains',async()=>{
   const {ledgerId}=await held();await uncertify();expect(await claim(ledgerId)).toEqual({status:'unavailable'});
   await certify();expect(await service("SELECT public.svc_dva_claim_refund_dispatch($1,'live',$2) r",[ledgerId,integration])).toEqual({status:'unavailable'});
   expect(await scalar('SELECT count(*)::int r FROM private.dva_refund_attempts_662 WHERE ledger_id=$1',[ledgerId])).toBe(0);
 });
 it('two concurrent send claims produce a single lease; an unclear response can never resend',async()=>{
   const {ledgerId,id}=await held();await certify();const c=new Client({connectionString:url});await c.connect();try{
    const results=await Promise.all([claim(ledgerId),claim(ledgerId,c)]),won=results.find(x=>x.status==='claimed');
    expect(results.filter(x=>x.status==='claimed')).toHaveLength(1);expect(won.source.integrationId).toBe(integration);
    expect(await service("SELECT public.svc_dva_validate_refund_dispatch($1,$2,'test',$3) r",[ledgerId,won.lease_token,integration])).toBe(true);
    expect(await dispatchResult(ledgerId,randomUUID(),null)).toBe(false);expect(await dispatchResult(ledgerId,won.lease_token,null)).toBe(true);
    expect(await claim(ledgerId)).toEqual({status:'not_claimable'});expect((await ledger(ledgerId)).state).toBe('provider_unclear');expect((await transfer(id)).state).toBe('returning');
    expect(await scalar('SELECT count(*)::int r FROM private.dva_refund_attempts_662 WHERE ledger_id=$1',[ledgerId])).toBe(1);
   }finally{await c.end();}
 });
 it('expires a lost attempt response without granting a second dispatch',async()=>{
   const {ledgerId}=await held();await certify();const result=await claim(ledgerId);
   await rows("UPDATE public.virtual_account_refunds SET lease_expires_at=now()-interval '1 second' WHERE id=$1",[ledgerId]);
   expect(await service("SELECT public.svc_dva_validate_refund_dispatch($1,$2,'test',$3) r",[ledgerId,result.lease_token,integration])).toBe(false);
   expect(await service("SELECT public.svc_dva_expire_refund_lease($1,'test',$2) r",[ledgerId,integration])).toBe(true);
   expect(await claim(ledgerId)).toEqual({status:'not_claimable'});expect((await ledger(ledgerId)).state).toBe('provider_unclear');
 });
 it('accepts only independently observed exact refund evidence and completes the held return once',async()=>{
   const {ledgerId,id}=await held();await certify();const result=await claim(ledgerId);expect(await dispatchResult(ledgerId,result.lease_token,'7000001')).toBe(true);
   expect(await observe(ledgerId,'7000001','processed',{amount:1})).toEqual({status:'evidence_mismatch'});
   expect(await observe(ledgerId,'7000002','processed')).toEqual({status:'evidence_mismatch'});
   expect(await observe(ledgerId,'7000001','processed',{domain:'live'})).toEqual({status:'evidence_mismatch'});
   expect(await observe(ledgerId,'7000001')).toEqual({status:'verified_processed'});
   expect(await service('SELECT public.svc_dva_finalize_verified_refund($1) r',[ledgerId])).toEqual({status:'returned'});
   expect(await service('SELECT public.svc_dva_finalize_verified_refund($1) r',[ledgerId])).toEqual({status:'returned'});
   expect((await ledger(ledgerId)).returned_at).toBeTruthy();expect((await transfer(id)).state).toBe('returned');
 });
 it('adopts only the exact durable note after loss of provider ID; unknown or needs-attention stays review',async()=>{
   const {ledgerId,id}=await held();await certify();const result=await claim(ledgerId);await dispatchResult(ledgerId,result.lease_token,null);
   const read=await service("SELECT public.svc_dva_read_refund_work($1,'test',$2) r",[ledgerId,integration]);expect(read).toMatchObject({status:'ready',state:'provider_unclear',ledger_key:result.ledger_key});
   expect(await observe(ledgerId,'7000003','pending',{note:'other-key'})).toEqual({status:'evidence_mismatch'});
   expect(await observe(ledgerId,'7000003','needs-attention',{note:result.ledger_key})).toEqual({status:'review'});
   expect((await ledger(ledgerId)).needs_attention).toBe(true);expect((await transfer(id)).state).toBe('returning');
   expect(await claim(ledgerId)).toEqual({status:'not_claimable'});
 });
 it('definitive provider failure retains funds for administrator review and never claims the old part again',async()=>{
   const {ledgerId,id}=await held();await certify();const result=await claim(ledgerId);await dispatchResult(ledgerId,result.lease_token,'7000004');
   expect(await observe(ledgerId,'7000004','failed')).toEqual({status:'refund_failed'});expect((await transfer(id)).state).toBe('refund_failed');
   expect(await claim(ledgerId)).toEqual({status:'not_claimable'});
 });
 it('refuses generic DVA standard refund insertion without the dedicated ledger',async()=>{
   const s=await shop(),o=await order(s,200),id=await receipt(s),result=await apply(id);expect(result.status).toBe('applied');
   const owner=await scalar('SELECT owner_id r FROM public.businesses WHERE id=$1',[s.business]);
   await expect(db.query("INSERT INTO public.refunds(payment_id,business_id,amount,reason,status,gateway,refund_type,is_direct_split,initiated_by,initiated_by_role) VALUES($1,$2,100,'synthetic','pending','paystack','partial',false,$3,'admin')",[result.payment_id,s.business,owner])).rejects.toThrow('DVA refund ledger required');
   expect(await reserve(s,id,10000)).toEqual({status:'not_finalized'});
 });
 it('pairs an applied sale refund with the canonical standard row and finalizes exactly once',async()=>{
   const s=await shop(),o=await order(s,200),id=await receipt(s),sale=await apply(id);expect(sale.status).toBe('applied');
   const feeClaim=await service('SELECT public.svc_dva_claim_finalization($1,false) r',[sale.payment_id]);
   const product=randomUUID();await rows("INSERT INTO public.products(id,business_id,name,price,is_active,track_inventory,stock_quantity) VALUES($1,$2,'Refund fixture item',200,true,true,10)",[product,s.business]);
   await rows('INSERT INTO public.order_items(order_id,product_id,quantity,unit_price) VALUES($1,$2,1,200)',[o,product]);
   expect(await service('SELECT public.apply_order_stock_once($1,$2) r',[o,sale.payment_id])).toMatchObject({applied:true});
   const pay=await one('SELECT * FROM public.payments WHERE id=$1',[sale.payment_id]);
   const pool=new Pool({connectionString:url,max:2});try{
    const {recordPlatformFee}=await import('@/lib/payments/process-success');
    await recordPlatformFee(createPgSupabase(pool) as unknown as SupabaseClient,{businessId:s.business,orderId:o,paymentId:sale.payment_id,paymentAmount:200,gatewayFee:Number(pay.gateway_fee),paymentRouting:'platform',feePolicyVersion:pay.fee_policy_version,configVersionId:pay.config_version_id,transactionCategory:pay.transaction_category,feeBasis:pay.fee_basis});
   }finally{await pool.end();}
   expect(await service('SELECT public.complete_payment_finalization($1,$2) r',[sale.payment_id,feeClaim.claim_token])).toMatchObject({completed:true});
   const reservation=await reserve(s,id,5000);expect(reservation.status).toBe('reserved');expect(reservation.refund_id).toBeTruthy();
   expect(await scalar('SELECT count(*)::int r FROM public.refunds WHERE id=$1 AND payment_id=$2',[reservation.refund_id,sale.payment_id])).toBe(1);
   await certify();const sent=await claim(reservation.ledger_id);expect(sent.status).toBe('claimed');
   await dispatchResult(reservation.ledger_id,sent.lease_token,'7000005');
   expect(await observe(reservation.ledger_id,'7000005')).toEqual({status:'verified_processed'});
   expect(await service('SELECT public.svc_dva_finalize_verified_refund($1) r',[reservation.ledger_id])).toEqual({status:'returned'});
   expect(await service('SELECT public.svc_dva_finalize_verified_refund($1) r',[reservation.ledger_id])).toEqual({status:'returned'});
   expect(await scalar('SELECT status r FROM public.refunds WHERE id=$1',[reservation.refund_id])).toBe('success');
   expect(await scalar('SELECT refund_amount r FROM public.payments WHERE id=$1',[sale.payment_id])).toBe('50.00');
   expect((await transfer(id)).state).toBe('applied');
 });
 it('replays canonical taxed item selection order but refuses a different equal-price selection',async()=>{
   const s=await shop();
   const quote=await scalar('SELECT public.calculate_merchant_tax_quote_980($1,$2,$3,0) r',[
     JSON.stringify({enabled:true,label:'VAT',rateBps:2500,priceMode:'exclusive'}),'NGN',
     JSON.stringify(['item-a','item-b','item-c','item-d'].map(id=>({id,description:'Tax fixture '+id,quantity:1,unitAmount:4000,lineDiscountAmount:0,tax:{treatment:'inherit'}}))),
   ]);
   const o=(await one(`INSERT INTO public.orders(business_id,user_id,total_amount,status,reference_code,tax_snapshot)
     VALUES($1,$2,200,'pending',$3,$4) RETURNING id`,[s.business,s.customer,randomUUID().slice(0,8),quote])).id as string;
   const id=await receipt(s),sale=await apply(id);expect(sale.status).toBe('applied');
   const feeClaim=await service('SELECT public.svc_dva_claim_finalization($1,false) r',[sale.payment_id]);
   const product=randomUUID();await rows("INSERT INTO public.products(id,business_id,name,price,is_active,track_inventory,stock_quantity) VALUES($1,$2,'Refund fixture item',200,true,true,10)",[product,s.business]);
   await rows('INSERT INTO public.order_items(order_id,product_id,quantity,unit_price) VALUES($1,$2,1,200)',[o,product]);
   expect(await service('SELECT public.apply_order_stock_once($1,$2) r',[o,sale.payment_id])).toMatchObject({applied:true});
   const pay=await one('SELECT * FROM public.payments WHERE id=$1',[sale.payment_id]);
   const pool=new Pool({connectionString:url,max:2});try{
    const {recordPlatformFee}=await import('@/lib/payments/process-success');
    await recordPlatformFee(createPgSupabase(pool) as unknown as SupabaseClient,{businessId:s.business,orderId:o,paymentId:sale.payment_id,paymentAmount:200,gatewayFee:Number(pay.gateway_fee),paymentRouting:'platform',feePolicyVersion:pay.fee_policy_version,configVersionId:pay.config_version_id,transactionCategory:pay.transaction_category,feeBasis:pay.fee_basis});
   }finally{await pool.end();}
   expect(await service('SELECT public.complete_payment_finalization($1,$2) r',[sale.payment_id,feeClaim.claim_token])).toMatchObject({completed:true});
   const request=randomUUID(),a={id:'item-a',quantity:1},b={id:'item-b',quantity:1},c={id:'item-c',quantity:1};
   const initial=await reserve(s,id,10000,request,'admin',{mode:'items',items:[a,b]});
   expect(initial.status).toBe('reserved');
   expect(await reserve(s,id,10000,request,'admin',{mode:'items',items:[b,a]})).toEqual(initial);
   expect(await reserve(s,id,10000,request,'admin',{mode:'items',items:[a,c]})).toEqual({status:'request_conflict'});
   expect(await scalar('SELECT count(*)::int r FROM public.merchant_tax_refund_ledger WHERE refund_id=$1',[initial.refund_id])).toBe(1);
   expect(await scalar('SELECT count(*)::int r FROM public.virtual_account_refunds WHERE request_id=$1',[request])).toBe(1);
 });
 it('used refund history cannot roll back',async()=>{
   await disable();await uncertify();await expect(db.query(rollback)).rejects.toThrow('M662 rollback requires inactive unused refund ledger');await db.query('ROLLBACK');
 });
});
