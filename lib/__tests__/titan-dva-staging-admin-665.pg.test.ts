/** M664 authority and visibility checks on an isolated, fully replayed PG17 database. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hashOperationParams } from '@/lib/admin-step-up';

const url=process.env.TITAN_DVA_665_TEST_DATABASE_URL;
if (!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname!=='/waaiio_titan_dva_665_test') throw Error('Dedicated disposable M664 PG17 required');
const migration=readFileSync('supabase/migrations/665_titan_dva_staging_administration.sql','utf8');
const rollback=readFileSync('docs/ops/665-titan-dva-staging-administration-rollback.sql','utf8');
const integration=66401, evidence='a'.repeat(64), acceptance='b'.repeat(64), reason='Synthetic staging acceptance';
let db: Client, serial=664200;
const rows=async(sql:string,args:unknown[]=[]) => (await db.query(sql,args)).rows;
const one=async(sql:string,args:unknown[]=[]) => (await rows(sql,args))[0];
const value=async(sql:string,args:unknown[]=[]) => (await one(sql,args))?.r;
async function service(name:string,args:unknown[]) {
  await db.query('SAVEPOINT svc');
  try {
    await db.query('SET LOCAL ROLE service_role');
    const result=await value(`SELECT public.${name}(${args.map((_,i)=>'$'+(i+1).toString()).join(',')}) r`,args);
    await db.query('RESET ROLE');
    await db.query('RELEASE SAVEPOINT svc');
    return result;
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT svc');
    await db.query('RELEASE SAVEPOINT svc');
    throw error;
  }
}
async function scenario(run:()=>Promise<void>) {
  await db.query('BEGIN');
  try { await run(); } finally { await db.query('ROLLBACK'); }
}
async function user(role='user') {
  const id=randomUUID(),phone='+234801'+String(++serial).padStart(7,'0');
  await rows('INSERT INTO auth.users(id,email,phone,phone_confirmed_at,raw_app_meta_data) VALUES($1,$2,$3,now(),$4)',[id,id+'@m664.test',phone.slice(1),JSON.stringify({role})]);
  await rows('UPDATE public.profiles SET phone=$2,first_name=\'Synthetic\',last_name=\'Customer\' WHERE id=$1',[id,phone]);
  return {id,phone,email:id+'@m664.test'};
}
async function admin(role='admin',aal='aal2') {
  const u=await user(role),session=randomUUID();
  await rows('INSERT INTO auth.sessions(id,user_id,aal) VALUES($1,$2,$3)',[session,u.id,aal]);
  return {...u,session};
}
type Admin=Awaited<ReturnType<typeof admin>>;
async function step(a:Admin,action:string,target:string,params:Record<string,unknown>,stale=false) {
  const result=await one(`INSERT INTO public.admin_step_up_authorizations(admin_user_id,session_id,action_type,target_id,params_hash,verified_at,expires_at)
    VALUES($1,$2,$3,$4,$5,now()-$6::interval,now()+interval '5 min') RETURNING id`,
    [a.id,a.session,action,target,hashOperationParams(params),stale?'6 minutes':'0 seconds']);
  return result.id as string;
}
async function shop() {
  const business=randomUUID(),owner=await user(),customer=await user(),account=randomUUID();
  await rows(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,country_code,status,subscription_tier,payout_mode,payment_gateway)
    VALUES($1,$2,'Synthetic Titan shop',$1::uuid::text,'Address','Lagos',$3,'NG','active','free','platform_managed','paystack')`,[business,owner.id,owner.phone]);
  await rows(`INSERT INTO public.payout_accounts(business_id,gateway,bank_code,account_number,account_name,verified_at)
    VALUES($1,'paystack','044','1234567890','Merchant',now())`,[business]);
  return {business,owner,customer,account,code:'CUS_M664'+serial,receiver:'1234'+serial};
}
type Shop=Awaited<ReturnType<typeof shop>>;
async function order(s:Shop,amount=200,status='pending') {
  return (await one(`INSERT INTO public.orders(business_id,user_id,total_amount,status,reference_code)
    VALUES($1,$2,$3,$4,$5) RETURNING id`,[s.business,s.customer.id,amount,status,randomUUID().slice(0,8)])).id as string;
}
async function paid(s:Shop,complete=true) {
  const id=await order(s,80,'confirmed');
  return (await one(`INSERT INTO public.payments(business_id,user_id,order_id,amount,currency,gateway,gateway_reference,status,finalization_completed_at)
    VALUES($1,$2,$3,80,'NGN','paystack',$4,'success',CASE WHEN $5::boolean THEN now() END) RETURNING id`,[s.business,s.customer.id,id,randomUUID(),complete])).id as string;
}
async function configure(a:Admin,s:Shop,boundReason=reason,actualReason=boundReason,stale=false) {
  const params={business_id:s.business,integration_id:integration,evidence_sha256:evidence,reason:boundReason};
  const id=await step(a,'titan_dva_test_configure',s.business,params,stale);
  return service('svc_dva_admin_configure_test',[a.id,a.session,id,s.business,integration,evidence,actualReason]);
}
async function enroll(a:Admin,s:Shop,enabled=true) {
  const id=await step(a,'titan_dva_shop_enrollment',s.business,{business_id:s.business,enabled,reason});
  return service('svc_dva_admin_set_shop',[a.id,a.session,id,s.business,enabled,reason]);
}
async function rollout(a:Admin,enabled=true,provider:number|null=integration,accepted:string|null=acceptance) {
  const id=await step(a,'titan_dva_test_rollout','titan-dva',{enabled,integration_id:provider,acceptance_sha256:accepted,reason});
  return service('svc_dva_admin_set_rollout',[a.id,a.session,id,enabled,provider,accepted,reason]);
}
async function enabledShop(a:Admin,s:Shop) {
  expect(await configure(a,s)).toMatchObject({status:'configured',enabled:false,domain:'test'});
  expect(await enroll(a,s)).toEqual({status:'configured',enabled:true});
  expect(await rollout(a)).toMatchObject({status:'configured',enabled:true,domain:'test',live_activation:'blocked',refund_dispatch_certified:false});
  await paid(s);
}
async function account(s:Shop) {
  const consent=randomUUID();
  await rows('INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email) VALUES($1,$2,$3)',[s.customer.id,s.business,s.customer.email]);
  await rows(`INSERT INTO public.dva_consents(id,business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
    VALUES($1,$2,$3,'agree','fixture',$4,$5,$6)`,[consent,s.business,s.customer.id,evidence,s.customer.phone,randomUUID()]);
  await rows(`INSERT INTO public.customer_virtual_accounts(id,business_id,customer_id,consent_id,provider_domain,provider_integration_id,
    paystack_customer_code,paystack_account_id,account_number,bank_slug,account_name,status,provider_create_started_at)
    VALUES($1,$2,$3,$4,'test',$5,$6,$7,$8,'test-bank','TEST ACCOUNT','active',now())`,[s.account,s.business,s.customer.id,consent,integration,s.code,++serial,s.receiver]);
  await rows(`INSERT INTO private.virtual_account_seed_snapshots(account_id,seed_first_name,seed_last_name,seed_source,verified_phone)
    VALUES($1,'Synthetic','Customer','profile',$2)`,[s.account,s.customer.phone]);
}
async function receipt(s:Shop) {
  const id=++serial,event=`paystack-dva-charge-test-${integration}-${id}`;
  const claim=await service('claim_webhook_event',[event,'paystack','charge.success']);
  const result=await service('svc_dva_record_verified_transfer',[event,claim.claim_token,'test',integration,id,`m664-source-${id}`,s.code,s.receiver,20000,137,new Date()]);
  expect(result).toMatchObject({status:'recorded',state:'received'});
  return result.transfer_id as string;
}
const hint=(s:Shop,id:string,customer=s.customer.id,phone=s.customer.phone)=>service('svc_dva_checkout_hint',[id,s.business,customer,phone]);
const ownerRefund=(s:Shop,id:string,owner=s.owner.id,b=s.business)=>service('svc_dva_reserve_owner_refund',[id,b,randomUUID(),5000,owner,reason,null]);
async function adminRefund(a:Admin,s:Shop,id:string,amount=5000,b=s.business) {
  const request=randomUUID(),params={business_id:b,request_id:request,amount_kobo:amount,reason,tax_selection:null};
  const proof=await step(a,'titan_dva_refund_reserve',id,params);
  return service('svc_dva_reserve_admin_refund',[a.id,a.session,proof,id,b,request,amount,reason,null]);
}
async function appliedSale(a:Admin,s:Shop) {
  await enabledShop(a,s);await account(s);
  const o=await order(s),id=await receipt(s);
  const sale=await service('svc_dva_apply_verified_transfer',[id]);
  expect(sale).toMatchObject({status:'applied',order_id:o});
  return {o,id,payment:sale.payment_id as string};
}
beforeAll(async()=>{
  db=new Client({connectionString:url});await db.connect();
  // The oracle excludes the hosted Auth infrastructure; model its actual aal/session columns in the disposable fixture.
  await rows('CREATE TABLE IF NOT EXISTS auth.sessions(id uuid PRIMARY KEY,user_id uuid NOT NULL,aal text NOT NULL)');
  const config={fee_policy_enabled:true,pricing_tiers:{free:{feePercentage:3,feeFlat:0},growth:{feePercentage:2,feeFlat:0},business:{feePercentage:1,feeFlat:0}},category_fee_rates:{ordering:{feePercentage:2.5}}};
  await rows('INSERT INTO public.platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify(config)]);
});
afterAll(async()=>{await db?.end();});

describe('M664 staging administration and derived sale visibility',()=>{
  it('is inert, limits privileges and restores pristine catalog on rollback/reapply',async()=>{
    expect(await value('SELECT enabled r FROM private.dva_rollout_657 WHERE singleton')).toBe(false);
    expect(await value('SELECT business_id r FROM private.dva_test_authority_664 WHERE singleton')).toBeNull();
    for(const role of ['anon','authenticated','service_role']) {
      expect(await value("SELECT has_table_privilege($1,'private.dva_test_authority_664','SELECT,INSERT,UPDATE,DELETE') r",[role])).toBe(false);
      expect(await value("SELECT has_function_privilege($1,'public.svc_dva_admin_status(uuid,text)','EXECUTE') r",[role])).toBe(role==='service_role');
      expect(await value("SELECT has_function_privilege($1,'public.svc_dva_admin_w30_list(uuid,text,uuid,bigint,integer)','EXECUTE') r",[role])).toBe(role==='service_role');
      expect(await value("SELECT has_column_privilege($1,'public.payments','dva_sale_visible','SELECT') r",[role])).toBe(role!=='anon');
    }
    await db.query(rollback);
    expect(await value("SELECT to_regclass('private.dva_test_authority_664') IS NULL r")).toBe(true);
    expect(await value("SELECT to_regprocedure('public.svc_dva_checkout_hint(uuid,uuid,uuid,text)') IS NULL r")).toBe(true);
    await db.query(migration);
  });
  it('scopes review rows to exact test integration and shop before LIMIT, retaining unknown numbers',()=>scenario(async()=>{
    const a=await admin(),s=await shop(),other=await shop();
    await enabledShop(a,s);await account(s);await account(other);
    const seed=async (owner:Shop|null,domain='test',provider=integration)=>{
      const id=++serial, why=owner?'shop_ineligible':'unknown_number';
      const row=await one(`INSERT INTO public.virtual_account_transfers(account_id,business_id,customer_id,provider_domain,provider_integration_id,paystack_transaction_id,provider_reference,paystack_customer_code,receiver_fingerprint,receiver_last4,amount_kobo,gateway_fee_kobo,paid_at,webhook_event_id,state,review_reason)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'1234',20000,137,now(),$10,'internal_review',$11) RETURNING id`,
        [owner?.account??null,owner?.business??null,owner?.customer.id??null,domain,provider,id,`m665-review-${id}`,owner?.code??'CUS_UNKNOWN',evidence,`m665-event-${id}`,why]);
      await service('svc_dva_apply_verified_transfer',[row.id]);return row.id;
    };
    const shopTransfer=await seed(s),unknownTransfer=await seed(null);
    const foreignShop=await seed(other),foreignIntegration=await seed(null,'test',integration+1),live=await seed(null,'live');
    const queue=await service('svc_dva_admin_w30_list',[a.id,a.session,s.business,integration,2]);
    expect(queue.map((item:{transfer_id:string})=>item.transfer_id)).toEqual([unknownTransfer,shopTransfer]);
    expect(queue[0]).toMatchObject({business_id:null,reason:'unknown_number'});
    expect(queue.map((item:{transfer_id:string})=>item.transfer_id)).not.toEqual(expect.arrayContaining([foreignShop,foreignIntegration,live]));
    expect(await service('svc_dva_admin_w30_list',[a.id,a.session,other.business,integration,100])).toEqual([]);
    expect(await service('svc_dva_admin_w30_list',[a.id,a.session,s.business,integration+1,100])).toEqual([]);
    const outsider=await admin('user');
    await expect(service('svc_dva_admin_w30_list',[outsider.id,outsider.session,s.business,integration,100])).rejects.toThrow('dva_admin_required');
  }));
  it('requires the live platform admin role and matching aal2 session',()=>scenario(async()=>{
    const a=await admin(),f=await admin('finance'),m=await admin('user'),weak=await admin('admin','aal1');
    expect(await service('svc_dva_admin_status',[a.id,a.session])).toMatchObject({status:'ok',test_rollout_enabled:false,live_activation:'blocked',refund_dispatch_certified:false});
    expect(await service('svc_dva_admin_status',[f.id,f.session])).toMatchObject({status:'ok'});
    for(const [id,session] of [[m.id,m.session],[weak.id,weak.session],[a.id,f.session],[a.id,'invalid']]) {
      await expect(service('svc_dva_admin_status',[id,session])).rejects.toThrow('dva_admin_required');
    }
  }));
  it('consumes exact current parameters once and refuses stale or mismatched step-up',()=>scenario(async()=>{
    const a=await admin(),s=await shop();
    await expect(configure(a,s,reason,'Different reason')).rejects.toThrow('step_up_invalid');
    await expect(configure(a,s,reason,reason,true)).rejects.toThrow('step_up_stale');
    const id=await step(a,'titan_dva_test_configure',s.business,{business_id:s.business,integration_id:integration,evidence_sha256:evidence,reason});
    const args=[a.id,a.session,id,s.business,integration,evidence,reason];
    expect(await service('svc_dva_admin_configure_test',args)).toMatchObject({status:'configured',enabled:false});
    await expect(service('svc_dva_admin_configure_test',args)).rejects.toThrow('step_up_consumed');
    expect(await value('SELECT consumed_at IS NOT NULL r FROM public.admin_step_up_authorizations WHERE id=$1',[id])).toBe(true);
  }));
  it('enrolls only the configured eligible test shop and requires exact acceptance and provider identity',()=>scenario(async()=>{
    const a=await admin(),s=await shop(),other=await shop();
    expect(await enroll(a,s)).toEqual({status:'ineligible'});
    await rows("UPDATE public.businesses SET payout_mode='direct_split' WHERE id=$1",[s.business]);
    expect(await configure(a,s)).toEqual({status:'ineligible_or_active'});
    await rows("UPDATE public.businesses SET payout_mode='platform_managed' WHERE id=$1",[s.business]);
    expect(await configure(a,s)).toMatchObject({status:'configured',enabled:false});
    expect(await enroll(a,other)).toEqual({status:'ineligible'});
    expect(await rollout(a)).toMatchObject({status:'activation_blocked'});
    expect(await enroll(a,s)).toEqual({status:'configured',enabled:true});
    expect(await rollout(a,true,integration+1)).toMatchObject({status:'activation_blocked'});
    expect(await rollout(a,true,integration,null)).toMatchObject({status:'activation_blocked'});
    expect(await rollout(a)).toMatchObject({status:'configured',domain:'test',enabled:true,live_activation:'blocked',refund_dispatch_certified:false});
    expect(await configure(a,other)).toEqual({status:'ineligible_or_active'});
    expect(await service('svc_dva_admin_status',[a.id,a.session])).toMatchObject({test_business_id:s.business,test_integration_id:integration,test_rollout_enabled:true,acceptance_recorded:true,enrolled:true});
    expect(await rollout(a,false,null,null)).toMatchObject({status:'configured',enabled:false});
    expect(await service('svc_dva_eligibility',[other.business,other.customer.id])).toEqual({available:false});
  }));
  it('returns only the exact paid-history customer open-order hint and excludes closed orders and wrong scope',()=>scenario(async()=>{
    const a=await admin(),s=await shop(),other=await shop();
    await enabledShop(a,s);
    const id=await order(s),closed=await order(s,200,'cancelled');
    expect(await hint(s,id)).toEqual({status:'missing'});
    await account(s);
    expect(await hint(s,id)).toEqual({status:'active',account_number:s.receiver,bank_slug:'test-bank',total_amount:200});
    expect(await hint(s,id,other.customer.id)).toEqual({status:'unavailable'});
    expect(await hint(s,id,s.customer.id,other.customer.phone)).toEqual({status:'unavailable'});
    expect(await hint(other,id)).toEqual({status:'unavailable'});
    expect(await hint(s,closed)).toEqual({status:'unavailable'});
    await rows("UPDATE public.orders SET balance_amount=1 WHERE id=$1",[id]);
    expect(await hint(s,id)).toEqual({status:'unavailable'});
    await enroll(a,s,false);
    expect(await hint(s,id)).toEqual({status:'unavailable'});
  }));
  it('preserves ordinary display and derives DVA visibility only after payment finalization',()=>scenario(async()=>{
    const a=await admin(),s=await shop(),sale=await appliedSale(a,s);
    expect(await value('SELECT dva_sale_visible r FROM public.payments WHERE id=$1',[await paid(s,false)])).toBe(true);
    expect(await value('SELECT dva_sale_visible r FROM public.payments WHERE id=$1',[sale.payment])).toBe(false);
    const report=()=>value("SELECT private.admin_platform_money(NULL,clock_timestamp()+interval '1 second','UTC',NULL,0) r");
    const before=(await report()).currencies.find((row:{currency:string})=>row.currency==='NGN').customer_payments;
    expect(before).toBe(16000);
    await rows('UPDATE public.payments SET dva_sale_visible=true WHERE id=$1',[sale.payment]);
    expect(await value('SELECT dva_sale_visible r FROM public.payments WHERE id=$1',[sale.payment])).toBe(false);
    const claim=await service('svc_dva_claim_finalization',[sale.payment,false]);
    expect(claim.claimed).toBe(true);
    expect(await service('complete_payment_finalization',[sale.payment,claim.claim_token])).toMatchObject({completed:true});
    expect(await value('SELECT dva_sale_visible r FROM public.payments WHERE id=$1',[sale.payment])).toBe(true);
    expect((await report()).currencies.find((row:{currency:string})=>row.currency==='NGN').customer_payments).toBe(before+20000);
  }));
  it('rejects wrong-owner and cross-shop refunds and unfinalized sales',()=>scenario(async()=>{
    const a=await admin(),s=await shop(),other=await shop(),sale=await appliedSale(a,s);
    expect(await ownerRefund(s,sale.id,other.owner.id)).toEqual({status:'ineligible'});
    expect(await ownerRefund(s,sale.id,s.owner.id,other.business)).toEqual({status:'ineligible'});
    expect(await adminRefund(a,s,sale.id,5000,other.business)).toEqual({status:'ineligible'});
    expect(await ownerRefund(s,sale.id)).toEqual({status:'not_finalized'});
    expect(await service('svc_dva_lookup_standard_refund',[randomUUID()])).toEqual({status:'none'});
    expect(await service('svc_dva_claim_refund_dispatch',[randomUUID(),'test',integration])).toEqual({status:'missing'});
  }));
  it('reserves an exact finalized owner refund, verifies its canonical lookup and refuses repeat dispatch',()=>scenario(async()=>{
    const a=await admin(),s=await shop(),sale=await appliedSale(a,s);
    const claim=await service('svc_dva_claim_finalization',[sale.payment,false]);
    expect(await service('complete_payment_finalization',[sale.payment,claim.claim_token])).toMatchObject({completed:true});
    const refund=await ownerRefund(s,sale.id);
    expect(refund).toMatchObject({status:'reserved'});
    expect(refund.refund_id).toBeTruthy();
    expect(await service('svc_dva_lookup_standard_refund',[refund.refund_id])).toMatchObject({status:'found',ledger_id:refund.ledger_id,refund_id:refund.refund_id,state:'reserved'});
    expect(await service('svc_dva_claim_refund_dispatch',[refund.ledger_id,'test',integration])).toEqual({status:'unavailable'});
    expect(await adminRefund(a,s,sale.id)).toEqual({status:'active_refund'});
  }));
  it('refuses held-owner refunds and reserves an exact held transfer only for the privileged stepped-up admin',()=>scenario(async()=>{
    const a=await admin(),s=await shop();
    await enabledShop(a,s);await account(s);
    const id=await receipt(s);
    expect(await service('svc_dva_apply_verified_transfer',[id])).toMatchObject({status:'held_unmatched'});
    expect(await ownerRefund(s,id)).toEqual({status:'ineligible'});
    const held=await one('SELECT held_amount_kobo,held_fee_kobo,charge_bearer FROM public.virtual_account_transfers WHERE id=$1',[id]);
    const amount=Number(held.held_amount_kobo)-(held.charge_bearer==='customer'?Number(held.held_fee_kobo):0);
    const result=await adminRefund(a,s,id,amount);
    if(held.charge_bearer==='shop' && Number(held.held_fee_kobo)>0) expect(result).toEqual({status:'held_charge_authority_required'});
    else {
      expect(result).toMatchObject({status:'reserved',refund_id:null});
      expect(await service('svc_dva_claim_refund_dispatch',[result.ledger_id,'test',integration])).toEqual({status:'unavailable'});
    }
  }));
  it('refuses rollback once a test configuration is recorded, preserving authority',async()=>{
    await db.query('BEGIN');
    const a=await admin(),s=await shop();
    expect(await configure(a,s)).toMatchObject({status:'configured'});
    await db.query('COMMIT');
    await expect(db.query(rollback)).rejects.toThrow('M664 rollback requires inactive unused DVA administration');
    await db.query('ROLLBACK');
    expect(await value('SELECT business_id r FROM private.dva_test_authority_664 WHERE singleton')).toBe(s.business);
  });
});
