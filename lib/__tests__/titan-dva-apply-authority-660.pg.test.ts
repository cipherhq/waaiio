/** M659 receipt application runs only against the dedicated disposable PG17 oracle. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.TITAN_DVA_660_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname) ||
    new URL(url).pathname !== '/waaiio_titan_dva_660_test') throw Error('Dedicated disposable PostgreSQL 17 required for M659');
let db: Client;
let serial = 659100;
const integration = 65901;
const sql = readFileSync('supabase/migrations/660_titan_dva_apply_authority.sql', 'utf8');
const rollback = readFileSync('docs/ops/660-titan-dva-apply-authority-rollback.sql', 'utf8');
const rows = async (query: string, args: unknown[] = [], c = db) => (await c.query(query,args)).rows;
const one = async (query: string, args: unknown[] = [], c = db) => (await rows(query,args,c))[0];
const scalar = async (query: string, args: unknown[] = [], c = db) => (await one(query,args,c))?.r;
async function service(query: string, args: unknown[] = [], c = db) {
  await c.query('SET ROLE service_role');
  try { return await scalar(query,args,c); } finally { await c.query('RESET ROLE'); }
}
const apply = (id: string,c = db) => service('SELECT public.svc_dva_apply_verified_transfer($1) r',[id],c);
const fail = (id: string,reason: string,sweep: boolean) => service('SELECT public.svc_dva_review_failed_apply($1,$2,$3) r',[id,reason,sweep]);
const enable = () => rows("UPDATE private.dva_rollout_657 SET enabled=true,provider_certified=true,provider_domain='test',provider_integration_id=$1 WHERE singleton",[integration]);
const disable = () => rows('UPDATE private.dva_rollout_657 SET enabled=false WHERE singleton');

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
  const s={business:randomUUID(),customer:randomUUID(),account:randomUUID(),code:`CUS_m659${id}`,receiver:`1234${id}`};
  const owner=randomUUID(),consent=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2),($3,$4)',[owner,`${owner}@m659.test`,s.customer,`${s.customer}@m659.test`]);
  await rows(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,country_code,status,subscription_tier,payout_mode,payment_gateway)
    VALUES($1,$2,'Titan apply fixture',$1::uuid::text,'Address','Lagos',$3,'NG','active','free','platform_managed','paystack')`,[s.business,owner,`1555${id}`]);
  await rows('INSERT INTO private.dva_shop_enrollment_657(business_id,enabled) VALUES($1,true)',[s.business]);
  await rows(`INSERT INTO public.payout_accounts(business_id,gateway,bank_code,account_number,account_name,verified_at)
    VALUES($1,'paystack','044','1234567890','Merchant',now())`,[s.business]);
  await rows('INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email) VALUES($1,$2,$3)',[s.customer,s.business,`${s.customer}@m659.test`]);
  await rows(`INSERT INTO public.dva_consents(id,business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
    VALUES($1,$2,$3,'agree','fixture',$4,'+2348000000659',$5)`,[consent,s.business,s.customer,'a'.repeat(64),randomUUID()]);
  await rows(`INSERT INTO public.customer_virtual_accounts(id,business_id,customer_id,consent_id,provider_domain,provider_integration_id,
    paystack_customer_code,paystack_account_id,account_number,bank_slug,account_name,status,provider_create_started_at)
    VALUES($1,$2,$3,$4,'test',$5,$6,$7,$8,'test-bank','TEST ACCOUNT','active',now())`,[s.account,s.business,s.customer,consent,integration,s.code,id,s.receiver]);
  await ordinaryPayment(s,await order(s,80,'confirmed','30 days'),80);
  await enable();
  return s;
}
async function receipt(s: Shop, amount=20000,fee=137,age=false,internalReview=false) {
  const id=++serial;
  const event=`paystack-dva-charge-test-${integration}-${id}`;
  if (age) {
    // The immutable received timestamp cannot be changed after insert. A test
    // fixture simulates a previously committed verified receipt older than 10m.
    return (await one(`INSERT INTO public.virtual_account_transfers(account_id,business_id,customer_id,provider_domain,provider_integration_id,
      paystack_transaction_id,provider_reference,paystack_customer_code,receiver_fingerprint,receiver_last4,amount_kobo,gateway_fee_kobo,paid_at,received_at,webhook_event_id,state)
      VALUES($1,$2,$3,'test',$4,$5,$6,$7,$8,$9,$10,$11,now()-interval '11 minutes',now()-interval '11 minutes',$12,'received') RETURNING id`,
      [s.account,s.business,s.customer,integration,id,`m659-source-${id}`,s.code,'a'.repeat(64),s.receiver.slice(-4),amount,fee,event])).id as string;
  }
  const claim=await service('SELECT public.claim_webhook_event($1,$2,$3) r',[event,'paystack','charge.success']);
  const result=await service(`SELECT public.svc_dva_record_verified_transfer($1,$2,'test',$3,$4,$5,$6,$7,$8,$9,clock_timestamp()) r`,
    [event,claim.claim_token,integration,id,`m659-source-${id}`,s.code,s.receiver,amount,fee]);
  expect(result).toMatchObject({status:'recorded',state:internalReview?'internal_review':'received'});
  return result.transfer_id as string;
}
const paymentCount = (s: Shop) => scalar("SELECT count(*)::int r FROM public.payments WHERE business_id=$1 AND metadata->'dva'='true'::jsonb",[s.business]);
const w30Count = (id: string) => scalar('SELECT count(*)::int r FROM private.dva_w30_659 WHERE transfer_id=$1',[id]);
const state = (id: string) => one('SELECT * FROM public.virtual_account_transfers WHERE id=$1',[id]);
async function setFeePolicy(on=true) {
  const config={fee_policy_enabled:on,pricing_tiers:{free:{feePercentage:3,feeFlat:0},growth:{feePercentage:2,feeFlat:0},business:{feePercentage:1,feeFlat:0}},category_fee_rates:{ordering:{feePercentage:2.5}}};
  await rows('INSERT INTO public.platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify(config)]);
}

beforeAll(async () => { db=new Client({connectionString:url}); await db.connect(); await setFeePolicy(); });
afterAll(async () => {await disable(); await db.end();});

describe('M659 Stage 1 exact credit application', () => {
  it('is service-only, and rolls back a pristine apply migration with predecessor intact',async()=>{
    for (const role of ['anon','authenticated','service_role']) {
      expect(await scalar("SELECT has_function_privilege($1,'public.svc_dva_apply_verified_transfer(uuid)','EXECUTE') r",[role])).toBe(role==='service_role');
      expect(await scalar("SELECT has_function_privilege($1,'public.svc_dva_review_failed_apply(uuid,text,boolean)','EXECUTE') r",[role])).toBe(role==='service_role');
      expect(await scalar("SELECT has_table_privilege($1,'private.dva_w30_659','SELECT') r",[role])).toBe(false);
    }
    await db.query(rollback);
    expect(await scalar("SELECT to_regprocedure('public.svc_dva_apply_verified_transfer(uuid)') IS NULL r")).toBe(true);
    expect(await scalar("SELECT to_regclass('public.virtual_account_transfers') IS NOT NULL r")).toBe(true);
    await db.query(sql);
  });
  it('applies oldest exact open total even when shop confirmed it, pins v1 fee basis, and never finalizes or creates fee/stock',async()=>{
    const s=await shop(); const oldest=await order(s,200,'confirmed','2 minutes');await order(s,200);
    const id=await receipt(s),result=await apply(id);
    expect(result).toMatchObject({status:'applied',order_id:oldest,reason:'exact_order'});
    expect(await apply(id)).toEqual(result);
    expect(await state(id)).toMatchObject({applied_payment_id:result.payment_id,applied_amount_kobo:'20000',applied_fee_kobo:'137',held_amount_kobo:'0',held_fee_kobo:'0'});
    const p=await one('SELECT * FROM public.payments WHERE id=$1',[result.payment_id]);
    expect(p).toMatchObject({status:'success',order_id:oldest,gateway:'paystack',payment_method:'dedicated_nuban',payment_authority_version:1,fee_policy_version:1,gateway_fee_contract_version:1,transaction_category:'ordering',amount:'200.00',gateway_fee:'0.00',finalization_completed_at:null});
    expect(p.metadata).toMatchObject({dva:true,dva_account_id:s.account,dva_transfer_id:id,order_id:oldest,payment_origin:'platform'});
    expect(p.gateway_reference).toMatch(/^dva_[0-9a-f-]{36}$/);expect(p.config_version_id).toBeTruthy();expect(p.fee_basis.tier).toBe('free');
    expect(await scalar('SELECT count(*)::int r FROM public.platform_fees WHERE payment_id=$1',[p.id])).toBe(0);
    expect(await scalar('SELECT count(*)::int r FROM public.order_stock_applications WHERE order_id=$1',[oldest])).toBe(0);
  });
  it('two simultaneous credits for one exact order yield one sale and one late record',async()=>{
    const s=await shop(),o=await order(s,200),a=await receipt(s),b=await receipt(s);
    const c=new Client({connectionString:url});await c.connect();
    try {
      const results=await Promise.all([apply(a),apply(b,c)]);
      expect(results.map(x=>x.status).sort()).toEqual(['applied','late']);
      expect(await scalar("SELECT count(*)::int r FROM public.payments WHERE order_id=$1 AND status='success'",[o])).toBe(1);
      expect(await scalar('SELECT count(*)::int r FROM public.late_payments WHERE order_id=$1',[o])).toBe(1);
    } finally {await c.end();}
  });
  it('never matches a different business/customer or creates a payment for unmatched funds',async()=>{
    const s=await shop(),other=await shop();await order({...other,customer:s.customer},200);await order({...s,customer:other.customer},200);
    const id=await receipt(s);expect((await apply(id)).status).toBe('held_unmatched');expect(await paymentCount(s)).toBe(0);expect(await state(id)).toMatchObject({held_amount_kobo:'20000',applied_payment_id:null});
  });
  it('holds short and over transfers without partial sale or duplicate first return link',async()=>{
    const s=await shop();const o=await order(s,200);const short=await receipt(s,19000),over=await receipt(s,21000);
    expect(await apply(short)).toMatchObject({status:'held_mismatch',order_id:o,reason:'amount_mismatch'});
    expect(await apply(over)).toMatchObject({status:'held_mismatch',order_id:o});
    expect(await state(short)).toMatchObject({charge_bearer:'shop',held_fee_kobo:'137'});
    expect(await state(over)).toMatchObject({charge_bearer:'customer',applied_payment_id:null});expect(await paymentCount(s)).toBe(0);
  });
  it('a tiny exact credit stays held and cannot become a sale',async()=>{
    const s=await shop();await order(s,50);const t=await receipt(s,5000);
    expect(await apply(t)).toMatchObject({status:'held_mismatch',reason:'below_minimum'});expect(await paymentCount(s)).toBe(0);
  });
  it('commits one private review duty for already-held unknown, mismatched and rollout-off credits',async()=>{
    const s=await shop();
    const unknown=await receipt({...s,receiver:'9999000659'},20000,137,false,true);
    const mismatch=await receipt({...s,code:'CUS_wrong659'},20000,137,false,true);
    await disable();const off=await receipt(s,20000,137,false,true);await enable();
    for(const [t,reason] of [[unknown,'unknown_number'],[mismatch,'customer_mismatch'],[off,'rollout_off']]){
      expect(await apply(t)).toMatchObject({status:'internal_review',reason});expect(await apply(t)).toMatchObject({status:'internal_review',reason});
      expect(await w30Count(t)).toBe(1);expect(await scalar('SELECT reason r FROM private.dva_w30_659 WHERE transfer_id=$1',[t])).toBe(reason);
    }
    expect(await state(unknown)).toMatchObject({account_id:null,business_id:null,customer_id:null});expect(await paymentCount(s)).toBe(0);
  });
  it('refuses apply when rollout or authority changes after the receipt committed',async()=>{
    const s=await shop();await order(s,200);const t=await receipt(s);await disable();
    expect(await apply(t)).toMatchObject({status:'review',reason:'custody_unproven'});expect(await paymentCount(s)).toBe(0);expect(await w30Count(t)).toBe(1);await enable();expect((await apply(t)).status).toBe('review');
  });
  it('uses exact M601 late writer for cancelled and already-paid orders, with whole receipt retained and no success',async()=>{
    const s=await shop(),cancelled=await order(s,200,'cancelled');const t=await receipt(s);const a=await apply(t);
    expect(a).toMatchObject({status:'late',order_id:cancelled,reason:'order_closed'});
    expect(await state(t)).toMatchObject({applied_amount_kobo:'0',held_amount_kobo:'20000',held_fee_kobo:'137',late_payment_id:a.late_payment_id});
    expect(await one('SELECT status,amount FROM public.payments WHERE id=$1',[a.payment_id])).toEqual({status:'failed',amount:'200.00'});
    expect(await one('SELECT custody,reason,provider_fee,amount FROM public.late_payments WHERE id=$1',[a.late_payment_id])).toMatchObject({custody:'waaiio_held',reason:'order_closed',provider_fee:'1.37',amount:'200.00'});
    for(const gateway of ['direct','paystack']){
      const s2=await shop(),o=await order(s2,200,'confirmed');await ordinaryPayment(s2,o,200,gateway);const q=await receipt(s2),r=await apply(q);
      expect(r).toMatchObject({status:'late',order_id:o,reason:gateway==='direct'?'paid_by_transfer':'paid_online'});
      expect(await one('SELECT status FROM public.payments WHERE id=$1',[r.payment_id])).toEqual({status:'failed'});
    }
  });
  it('holds committed-marker and balance orders, and prevents unsafe success',async()=>{
    const a=await shop(),o=await order(a,200);await rows("INSERT INTO public.order_stock_applications(order_id,reservation_class) VALUES($1,'committed')",[o]);
    const t=await receipt(a);expect(await apply(t)).toMatchObject({status:'review',reason:'committed_marker'});expect(await paymentCount(a)).toBe(0);expect(await w30Count(t)).toBe(1);
    const b=await shop(),p=await order(b,200);await rows('UPDATE public.orders SET balance_amount=100 WHERE id=$1',[p]);
    const u=await receipt(b);expect(await apply(u)).toMatchObject({status:'review',reason:'balance_order'});expect(await paymentCount(b)).toBe(0);
  });
  it('holds pay-on-delivery selected targets without writing ordinary or late payment',async()=>{
    const s=await shop();
    const o=(await one("INSERT INTO public.orders(business_id,user_id,total_amount,status,reference_code,payment_due,door_methods) VALUES($1,$2,200,'pending',$3,'on_delivery',ARRAY['link']) RETURNING id",[s.business,s.customer,randomUUID().slice(0,8)])).id;
    const t=await receipt(s);expect(await apply(t)).toMatchObject({status:'held_order_type',order_id:o,reason:'pay_on_delivery'});expect(await paymentCount(s)).toBe(0);expect(await w30Count(t)).toBe(1);
  });
  it('reserves and binds exact tax using existing authority; unresolved competing tax payment stays review',async()=>{
    async function taxedOrder(s: Shop) {
      const quote=await scalar('SELECT public.calculate_merchant_tax_quote_980($1,$2,$3,0) r',[
        JSON.stringify({enabled:true,label:'VAT',rateBps:2500,priceMode:'exclusive'}),'NGN',
        JSON.stringify([{id:'item',description:'Tax item',quantity:1,unitAmount:16000,lineDiscountAmount:0,tax:{treatment:'inherit'}}]),
      ]);
      return (await one(`INSERT INTO public.orders(business_id,user_id,total_amount,status,reference_code,tax_snapshot)
        VALUES($1,$2,200,'pending',$3,$4) RETURNING id`,[s.business,s.customer,randomUUID().slice(0,8),quote])).id as string;
    }
    const s=await shop(),o=await taxedOrder(s),t=await receipt(s),a=await apply(t);
    expect(a).toMatchObject({status:'applied',order_id:o});
    const p=await one('SELECT status,provider_init_state,tax_allocation,tax_fee_basis FROM public.payments WHERE id=$1',[a.payment_id]);
    expect(p).toMatchObject({status:'success',provider_init_state:'provider_confirmed',tax_allocation:{grossAmount:20000,netAmount:16000,taxAmount:4000},tax_fee_basis:{feeTotal:4}});
    expect(await scalar('SELECT count(*)::int r FROM public.merchant_tax_payment_ledger WHERE payment_id=$1 AND released_at IS NULL',[a.payment_id])).toBe(1);
    const s2=await shop(),o2=await taxedOrder(s2);
    const prior=await service('SELECT public.reserve_merchant_tax_payment_980($1) r',[{business_id:s2.business,order_id:o2,user_id:s2.customer,amount:200,currency:'NGN',gateway:'paystack',gateway_reference:randomUUID(),fee_policy_version:0,metadata:{payment_origin:'platform'}}]);
    expect(prior.taxable).toBe(true);
    const t2=await receipt(s2);expect(await apply(t2)).toMatchObject({status:'review',reason:'tax_unresolved'});expect(await paymentCount(s2)).toBe(0);
  });
  it('preserves a managed web tender and holds the matching receipt for review',async()=>{
    const s=await shop(),o=await order(s,200);
    await rows("UPDATE public.orders SET channel='web' WHERE id=$1",[o]);
    const token=(await one(`INSERT INTO public.web_checkout_tokens(business_id,phone_e164,phone_verified,name_first,name_last,code_hash,expires_at,used_at)
      VALUES($1,'+2348000000659',true,'Ada','Obi','fixture',now()+interval '10 minutes',now()) RETURNING id`,[s.business])).id;
    await rows(`INSERT INTO public.web_order_tenders(order_id,business_id,original_token_id,customer_user_id,verified_phone,name_first,name_last,consumed_at,method,card_deadline)
      VALUES($1,$2,$3,$4,'+2348000000659','Ada','Obi',now(),'card',now()+interval '30 minutes')`,[o,s.business,token,s.customer]);
    const t=await receipt(s);expect(await apply(t)).toMatchObject({status:'review',reason:'managed_web_order'});expect(await paymentCount(s)).toBe(0);
    expect(await one('SELECT state,method,winner_payment_id FROM public.web_order_tenders WHERE order_id=$1',[o])).toEqual({state:'open',method:'card',winner_payment_id:null});
  });
  it('does not attach a DVA payment to an order created after the provider paid',async()=>{
    const s=await shop();const t=await receipt(s);await order(s,200,'pending','-1 minute');
    expect((await apply(t)).status).toBe('held_unmatched');expect(await paymentCount(s)).toBe(0);
  });
  it('holds a receipt when current exact fee policy cannot be pinned',async()=>{
    const s=await shop();await order(s,200);const t=await receipt(s);await setFeePolicy(false);
    try{expect(await apply(t)).toMatchObject({status:'review',reason:'fee_authority_unavailable'});expect(await paymentCount(s)).toBe(0);}finally{await setFeePolicy();}
  });
  it('sweep counts three failed executions, writes one review/notice, and replay does not change the outcome',async()=>{
    const s=await shop(),t=await receipt(s,20000,137,true);
    expect((await fail(t,'could_not_apply',true)).status).toBe('received');expect((await fail(t,'could_not_apply',true)).status).toBe('received');
    expect(await fail(t,'could_not_apply',true)).toMatchObject({status:'review',reason:'could_not_apply'});expect(await state(t)).toMatchObject({apply_attempts:3});
    expect((await fail(t,'stage1_unexpected',false)).status).toBe('review');expect(await w30Count(t)).toBe(1);expect(await paymentCount(s)).toBe(0);
  });
  it('protects immutable provider and payment identity and permits only preserved stage2 review',async()=>{
    const s=await shop(),o=await order(s,200),t=await receipt(s),applied=await apply(t);
    await expect(rows('UPDATE public.virtual_account_transfers SET amount_kobo=amount_kobo+1 WHERE id=$1',[t])).rejects.toMatchObject({code:'23514'});
    await expect(rows("UPDATE public.payments SET metadata=metadata-'dva' WHERE id=$1",[applied.payment_id])).rejects.toMatchObject({code:'23514'});
    await expect(rows("UPDATE public.virtual_account_transfers SET state='review',review_reason='stage2_refused',applied_amount_kobo=0 WHERE id=$1",[t])).rejects.toMatchObject({code:'23514'});
    await rows("UPDATE public.virtual_account_transfers SET state='review',review_reason='stage2_refused' WHERE id=$1",[t]);
    expect(await state(t)).toMatchObject({state:'review',matched_order_id:o,applied_payment_id:applied.payment_id,applied_amount_kobo:'20000'});
  });
  it('refuses rollback when receipts and decision history exist',async()=>{
    await disable();await expect(db.query(rollback)).rejects.toThrow('requires inactive unused apply authority');await db.query('ROLLBACK');await enable();
  });
});
