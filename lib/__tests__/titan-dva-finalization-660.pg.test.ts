/** M660 DVA fee-seal, current-token and late authority against disposable PostgreSQL 17. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url=process.env.TITAN_DVA_660_TEST_DATABASE_URL;
if (!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname) ||
    new URL(url).pathname !== '/waaiio_titan_dva_660_test') throw Error('Dedicated disposable PostgreSQL 17 required for M660');
let db:Client;
let serial=660100;
const integration=66001;
const migration=readFileSync('supabase/migrations/660_titan_dva_finalization_claim.sql','utf8');
const rollback=readFileSync('docs/ops/660-titan-dva-finalization-claim-rollback.sql','utf8');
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
  const s={business:randomUUID(),customer:randomUUID(),account:randomUUID(),code:`CUS_m660${id}`,receiver:`1234${id}`};
  const owner=randomUUID(),consent=randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2),($3,$4)',[owner,`${owner}@m660.test`,s.customer,`${s.customer}@m660.test`]);
  await rows(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,country_code,status,subscription_tier,payout_mode,payment_gateway)
    VALUES($1,$2,'Titan apply fixture',$1::uuid::text,'Address','Lagos',$3,'NG','active','free','platform_managed','paystack')`,[s.business,owner,`1555${id}`]);
  await rows('INSERT INTO private.dva_shop_enrollment_657(business_id,enabled) VALUES($1,true)',[s.business]);
  await rows(`INSERT INTO public.payout_accounts(business_id,gateway,bank_code,account_number,account_name,verified_at)
    VALUES($1,'paystack','044','1234567890','Merchant',now())`,[s.business]);
  await rows('INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email) VALUES($1,$2,$3)',[s.customer,s.business,`${s.customer}@m660.test`]);
  await rows(`INSERT INTO public.dva_consents(id,business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
    VALUES($1,$2,$3,'agree','fixture',$4,'+2348000000660',$5)`,[consent,s.business,s.customer,'a'.repeat(64),randomUUID()]);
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
    [event,claim.claim_token,integration,id,`m660-source-${id}`,s.code,s.receiver,amount,fee]);
  expect(result).toMatchObject({status:'recorded',state:'received'});
  return result.transfer_id as string;
}

const claim=(id:string,recovery=false,c=db)=>service('SELECT public.svc_dva_claim_finalization($1,$2) r',[id,recovery],c);
const validate=(id:string,token:string)=>service('SELECT public.svc_dva_validate_finalization_claim($1,$2) r',[id,token]);
const getPayment=(id:string)=>one('SELECT * FROM public.payments WHERE id=$1',[id]);
const getTransfer=(id:string)=>one('SELECT * FROM public.virtual_account_transfers WHERE id=$1',[id]);
const w30=(id:string)=>scalar("SELECT count(*)::int r FROM private.dva_w30_659 WHERE transfer_id=$1 AND reason='stage2_refused'",[id]);
async function sale(){
  const s=await shop();const orderId=await order(s,200);const transferId=await receipt(s);
  const result=await apply(transferId);expect(result.status).toBe('applied');
  return {s,orderId,transferId,paymentId:result.payment_id as string};
}
async function setFeePolicy(){
  const config={fee_policy_enabled:true,pricing_tiers:{free:{feePercentage:3,feeFlat:0},growth:{feePercentage:2,feeFlat:0},business:{feePercentage:1,feeFlat:0}},category_fee_rates:{ordering:{feePercentage:2.5}}};
  await rows('INSERT INTO public.platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify(config)]);
}
beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();await setFeePolicy();});
afterAll(async()=>{await disable();await db.end();});

describe('M660 DVA finalization authority',()=>{
  it('is service-only with pristine rollback and exact predecessor restoration',async()=>{
    const signatures=['public.svc_dva_claim_finalization(uuid,boolean)','public.svc_dva_validate_finalization_claim(uuid,uuid)',
      'public.svc_dva_read_finalized_confirmation(uuid)','public.svc_dva_record_stage2_late(uuid,uuid,text)','public.svc_dva_review_stage2_failure(uuid,uuid)',
      'public.svc_dva_complete_receipt_claim(uuid,text,uuid)','public.svc_dva_list_recovery(text,bigint,integer)','public.svc_dva_ive_paid(uuid,uuid,uuid)'];
    for(const name of signatures)for(const role of ['anon','authenticated','service_role']){
      expect(await scalar("SELECT has_function_privilege($1,$2,'EXECUTE') r",[role,name])).toBe(role==='service_role');
    }
    await db.query(rollback);
    expect(await scalar("SELECT md5(pg_get_functiondef('public.claim_payment_finalization(uuid)'::regprocedure)) r")).toBe('6e64d658c5739dbb038a532e71fc922f');
    expect(await scalar("SELECT md5(pg_get_functiondef('private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)'::regprocedure)) r")).toBe('933160c38576146896f2f870680f417b');
    await db.query(migration);
  });
  it('seals the independently verified minor-unit fee and issues the same token in one committed claim',async()=>{
    const {paymentId,transferId}=await sale();const result=await claim(paymentId);expect(result.claimed).toBe(true);
    const c=new Client({connectionString:url});await c.connect();try{
      const p=await one('SELECT * FROM public.payments WHERE id=$1',[paymentId],c);
      expect(p).toMatchObject({gateway_fee:'1.37',verified_gateway_fee:'1.37',gateway_fee_claim_snapshot:'1.37',finalization_claim_token:result.claim_token,finalization_completed_at:null});
      expect(p.gateway_fee_claim_sealed_at).toBeTruthy();
    }finally{await c.end();}
    expect(await validate(paymentId,result.claim_token)).toMatchObject({allowed:true,claim_token:result.claim_token,custody_evidence:{transfer_id:transferId}});
    expect(await claim(paymentId)).toEqual({claimed:false,reason:'already_sealed'});
  });
  it('blocks the generic claim and generic supplied-fee entry before a DVA seal',async()=>{
    const {paymentId}=await sale();const p=await getPayment(paymentId);
    expect(await service('SELECT public.claim_payment_finalization($1) r',[paymentId])).toEqual({claimed:false,reason:'dva_managed'});
    expect(await service("SELECT public.claim_payment_finalization_with_verified_fee($1,'paystack',$2,$3,'NGN',true,99) r",[paymentId,p.gateway_reference,p.amount])).toEqual({claimed:false,reason:'dva_managed'});
    expect(await getPayment(paymentId)).toMatchObject({gateway_fee:'0.00',gateway_fee_claim_sealed_at:null,finalization_claim_token:null});
  });
  it('refuses non-DVA rows and leaves ordinary claims working',async()=>{
    const s=await shop(),o=await order(s,100);
    const id=(await one("INSERT INTO public.payments(business_id,user_id,order_id,amount,currency,gateway,gateway_reference,status,payment_authority_version) VALUES($1,$2,$3,100,'NGN','paystack',$4,'success',1) RETURNING id",[s.business,s.customer,o,randomUUID()])).id;
    expect(await claim(id)).toEqual({claimed:false,reason:'not_dva'});
    expect((await service("SELECT public.claim_payment_finalization($1) r",[id])).claimed).toBe(true);
  });
  it('refuses stale or stolen tokens and reclaims with a different token and unchanged seal',async()=>{
    const {paymentId}=await sale();const first=await claim(paymentId);
    expect(await validate(paymentId,randomUUID())).toMatchObject({allowed:false,reason:'claim_not_held'});
    expect((await claim(paymentId,true)).reason).toBe('processing_in_progress');
    await rows("UPDATE public.payments SET finalization_processing_at=now()-interval '6 minutes' WHERE id=$1",[paymentId]);
    expect(await validate(paymentId,first.claim_token)).toMatchObject({allowed:false,reason:'claim_not_held'});
    const second=await claim(paymentId,true);expect(second.claimed).toBe(true);expect(second.claim_token).not.toBe(first.claim_token);
    expect(await validate(paymentId,first.claim_token)).toMatchObject({allowed:false});
    expect(await validate(paymentId,second.claim_token)).toMatchObject({allowed:true,payment:{gateway_fee:1.37}});
  });
  it('concurrent claim requests produce one exact seal',async()=>{
    const {paymentId}=await sale();const c=new Client({connectionString:url});await c.connect();try{
      const results=await Promise.all([claim(paymentId,false),claim(paymentId,false,c)]);
      expect(results.filter(x=>x.claimed)).toHaveLength(1);expect(results.filter(x=>!x.claimed)[0].reason).toBe('already_sealed');
      expect((await getPayment(paymentId)).gateway_fee).toBe('1.37');
    }finally{await c.end();}
  });
  it('readmits already-finalized payment only for the existing confirmation path',async()=>{
    const {paymentId,s,orderId,transferId}=await sale();const token=(await claim(paymentId)).claim_token;
    const done=await service('SELECT public.complete_payment_finalization($1,$2) r',[paymentId,token]);expect(done.completed).toBe(true);
    expect(await claim(paymentId,true)).toEqual({claimed:false,reason:'already_finalized'});
    expect(await validate(paymentId,token)).toMatchObject({allowed:false});
    expect(await service('SELECT public.svc_dva_read_finalized_confirmation($1) r',[paymentId])).toMatchObject({allowed:true,payment:{id:paymentId}});
    expect(await service('SELECT public.svc_dva_ive_paid($1,$2,$3) r',[orderId,s.business,s.customer])).toMatchObject({status:'finalized',amount:200});
    // A later transfer disposition never makes an already-finalized sale payable again.
    await rows("UPDATE public.virtual_account_transfers SET state='review',review_reason='stage2_refused',decision_reason='stage2_refused' WHERE id=$1",[transferId]);
    expect(await service('SELECT public.svc_dva_ive_paid($1,$2,$3) r',[orderId,s.business,s.customer])).toMatchObject({status:'finalized',amount:200});
  });
  it('pairs a Stage1 closed order with its DVA late notice atomically and denies both legacy claims',async()=>{
    const s=await shop(),o=await order(s,200,'cancelled');const transferId=await receipt(s);const result=await apply(transferId);
    expect(result).toMatchObject({status:'late',order_id:o});
    const l=await one('SELECT dva_transfer_id,customer_notice_route FROM public.late_payments WHERE id=$1',[result.late_payment_id]);
    expect(l).toEqual({dva_transfer_id:transferId,customer_notice_route:'dva'});
    expect(await scalar('SELECT count(*)::int r FROM public.dva_late_notices WHERE late_payment_id=$1',[result.late_payment_id])).toBe(1);
    expect(await service("SELECT public.svc_late_payment_claim_notice($1,'shop') r",[result.late_payment_id])).toMatchObject({status:'not_eligible'});
    expect(await service('SELECT public.svc_late_payment_claim_customer_notice($1) r',[result.late_payment_id])).toMatchObject({status:'not_eligible'});
  });
  it('uses the same claim token for M607 cancellation and records the linked late transfer and notice',async()=>{
    const {paymentId,transferId,orderId}=await sale();const token=(await claim(paymentId)).claim_token;
    await rows("UPDATE public.orders SET status='cancelled' WHERE id=$1",[orderId]);
    const outcome=await service("SELECT public.svc_dva_record_stage2_late($1,$2,'order_cancelled') r",[paymentId,token]);
    expect(outcome).toMatchObject({outcome:'late',reason:'order_closed'});
    expect(await getTransfer(transferId)).toMatchObject({state:'late',late_payment_id:outcome.record_id,applied_amount_kobo:'0',held_amount_kobo:'20000'});
    expect(await scalar('SELECT count(*)::int r FROM public.dva_late_notices WHERE late_payment_id=$1',[outcome.record_id])).toBe(1);
    expect((await getPayment(paymentId)).status).toBe('failed');
  });
  it('retains the applied amount for an actual M607 internal review and pairs the notice',async()=>{
    const {paymentId,transferId}=await sale();const token=(await claim(paymentId)).claim_token;
    const outcome=await service("SELECT public.svc_dva_record_stage2_late($1,$2,'payment_conflict') r",[paymentId,token]);
    expect(outcome).toMatchObject({outcome:'internal_review',reason:'stage2_refused'});
    expect(await getTransfer(transferId)).toMatchObject({state:'review',late_payment_id:outcome.record_id,applied_payment_id:paymentId,applied_amount_kobo:'20000'});
    expect(await w30(transferId)).toBe(1);
    expect(await scalar("SELECT count(*)::int r FROM public.dva_late_notices WHERE late_payment_id=$1 AND w11a_outcome='not_due'",[outcome.record_id])).toBe(1);
    expect(await claim(paymentId,true)).toMatchObject({claimed:false,reason:'transfer_not_applied'});
  });
  it('writes durable review and exactly one W30 when M607 refuses a still-applied claim',async()=>{
    const {paymentId,transferId}=await sale();const token=(await claim(paymentId)).claim_token;
    expect(await service('SELECT public.svc_dva_review_stage2_failure($1,$2) r',[paymentId,randomUUID()])).toEqual({status:'not_admitted'});
    expect(await service('SELECT public.svc_dva_review_stage2_failure($1,$2) r',[paymentId,token])).toEqual({status:'review'});
    expect(await service('SELECT public.svc_dva_review_stage2_failure($1,$2) r',[paymentId,token])).toEqual({status:'not_admitted'});
    expect(await w30(transferId)).toBe(1);expect(await getTransfer(transferId)).toMatchObject({state:'review',applied_payment_id:paymentId,applied_amount_kobo:'20000'});
    expect(await claim(paymentId,true)).toMatchObject({claimed:false,reason:'transfer_not_applied'});
  });
  it('does not complete a receipt claim before a disposition, or from a wrong token',async()=>{
    const s=await shop();await order(s,200);const id=await receipt(s);const t=await getTransfer(id);
    const token=await scalar('SELECT claim_token r FROM public.processed_webhook_events WHERE event_id=$1',[t.webhook_event_id]);
    const complete=(claimToken:string)=>service('SELECT public.svc_dva_complete_receipt_claim($1,$2,$3) r',[id,t.webhook_event_id,claimToken]);
    expect(await complete(token)).toBe(false);
    expect((await apply(id)).status).toBe('applied');
    expect(await complete(randomUUID())).toBe(false);
    expect(await complete(token)).toBe(true);
    expect(await scalar('SELECT status r FROM public.processed_webhook_events WHERE event_id=$1',[t.webhook_event_id])).toBe('completed');
    const recovery=await service("SELECT public.svc_dva_list_recovery('test',$1,100) r",[integration]);
    expect(recovery.payments).toContainEqual({payment_id:(await getTransfer(id)).applied_payment_id});
    expect((await service("SELECT public.svc_dva_list_recovery('live',$1,100) r",[integration])).payments).toEqual([]);
  });
  it('serves the exact scoped DVA review and its durable date for Ive Paid recovery',async()=>{
    const {s,paymentId,orderId,transferId}=await sale();const token=(await claim(paymentId)).claim_token;
    const read=(business=s.business,customer=s.customer)=>service('SELECT public.svc_dva_ive_paid($1,$2,$3) r',[orderId,business,customer]);
    expect(await read()).toEqual({status:'invalid'});
    expect(await read(randomUUID())).toEqual({status:'invalid'});
    expect(await service('SELECT public.svc_dva_review_stage2_failure($1,$2) r',[paymentId,token])).toEqual({status:'review'});
    const result=await read();expect(result.status).toBe('review');
    expect(new Date(result.created_at).getTime()).toBe(new Date(await scalar('SELECT min(created_at) r FROM private.dva_w30_659 WHERE transfer_id=$1',[transferId])).getTime());
    expect(await read(s.business,randomUUID())).toEqual({status:'invalid'});
  });
  it('rolls no used DVA history back',async()=>{
    await disable();await expect(db.query(rollback)).rejects.toThrow('M660 rollback requires inactive unused payment finalization');await db.query('ROLLBACK');
  });
});
