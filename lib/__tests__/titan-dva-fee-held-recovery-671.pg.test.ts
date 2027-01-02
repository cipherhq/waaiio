/** M671 authority and visibility checks on an isolated, fully replayed PG17 database. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client, Pool } from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPgSupabase } from './helpers/pg-supabase';
vi.mock('@sentry/nextjs',()=>({captureException:vi.fn(),captureMessage:vi.fn()}));
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hashOperationParams } from '@/lib/admin-step-up';

const url=process.env.TITAN_DVA_671_TEST_DATABASE_URL;
if (!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname!=='/waaiio_titan_dva_671_test') throw Error('Dedicated disposable M671 PG17 required');
const migration=readFileSync('supabase/migrations/671_titan_dva_fee_held_recovery.sql','utf8');
const rollback=readFileSync('docs/ops/671-titan-dva-fee-held-recovery-rollback.sql','utf8');
// M727 (#1757) rewrote svc_dva_admit_order_payment_dispatch in place: roll it back before M671 and reapply it after.
const m727=readFileSync('supabase/migrations/727_waaiio_pay_table_ordering.sql','utf8');
const m727Rollback=readFileSync('docs/ops/727-waaiio-pay-table-ordering-rollback.sql','utf8');
const integration=67101, evidence='a'.repeat(64), acceptance='b'.repeat(64), reason='Synthetic staging acceptance';
let db: Client, serial=671200;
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
  await rows('INSERT INTO auth.users(id,email,phone,phone_confirmed_at,raw_app_meta_data) VALUES($1,$2,$3,now(),$4)',[id,id+'@m671.test',phone.slice(1),JSON.stringify({role})]);
  await rows('UPDATE public.profiles SET phone=$2,first_name=\'Synthetic\',last_name=\'Customer\' WHERE id=$1',[id,phone]);
  return {id,phone,email:id+'@m671.test'};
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
  return {business,owner,customer,account,code:'CUS_M671'+serial,receiver:'1234'+serial};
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
async function config(enabled=true, feePercentage=3) {
  const snapshot={fee_policy_enabled:enabled,pricing_tiers:{free:{feePercentage,feeFlat:0},growth:{feePercentage:1.5,feeFlat:0},business:{feePercentage:1,feeFlat:0}}};
  return (await one('INSERT INTO public.platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp()) RETURNING id',[JSON.stringify(snapshot)])).id as string;
}
async function receipt(s:Shop) {
  const id=++serial,event=`paystack-dva-charge-test-${integration}-${id}`;
  const claim=await service('claim_webhook_event',[event,'paystack','charge.success']);
  const result=await service('svc_dva_record_verified_transfer',[event,claim.claim_token,'test',integration,id,`m671-source-${id}`,s.code,s.receiver,20000,137,new Date()]);
  expect(result).toMatchObject({status:'recorded',state:'received'});
  return {transfer:result.transfer_id as string,event,claim:claim.claim_token as string};
}
const disposition=(s:Shop,o:string)=>service('svc_dva_ive_paid',[o,s.business,s.customer.id]);
const hint=(s:Shop,o:string)=>service('svc_dva_checkout_hint',[o,s.business,s.customer.id,s.customer.phone]);
const dispatch=(s:Shop,o:string,payment:string|null=null)=>service('svc_dva_admit_order_payment_dispatch',[o,s.business,payment]);
const state=(transfer:string)=>one('SELECT state,review_reason,decision_reason,matched_order_id,applied_payment_id,applied_amount_kobo,applied_fee_kobo FROM public.virtual_account_transfers WHERE id=$1',[transfer]);
const dvaCount=(s:Shop)=>value("SELECT count(*)::int r FROM public.payments WHERE business_id=$1 AND metadata->'dva'='true'::jsonb",[s.business]);
async function pending(s:Shop,o:string,userId:string|null=s.customer.id) {
  return (await one(`INSERT INTO public.payments(business_id,user_id,order_id,amount,currency,gateway,gateway_reference,status,provider_init_state)
    VALUES($1,$2,$3,200,'NGN','paystack',$4,'pending','pre_dispatch') RETURNING id`,[s.business,userId,o,randomUUID()])).id as string;
}
async function hold(s:Shop,o:string,r:Awaited<ReturnType<typeof receipt>>) {
  expect(await service('svc_dva_apply_verified_transfer',[r.transfer])).toMatchObject({status:'review',order_id:o,reason:'fee_authority_unavailable'});
  expect(await service('svc_dva_complete_receipt_claim',[r.transfer,r.event,r.claim])).toBe(true);
  expect(await dvaCount(s)).toBe(0);
}
async function fixture() {
  const a=await admin(),s=await shop();await config();await enabledShop(a,s);await account(s);
  const o=await order(s); await config(false);
  const r=await receipt(s);await hold(s,o,r);
  const version=await config();
  const proof=await value('SELECT private.dva_held_proof_671($1) r',[r.transfer]);
  expect(proof).toMatch(/^[0-9a-f]{64}$/);
  // The catalog-native SHA-256 must preserve the prior digest byte-for-byte,
  // including the complete immutable receipt and completed event binding.
  const previousProof=await value(`SELECT encode(extensions.digest(jsonb_build_array(
    t.id,t.business_id,t.customer_id,t.account_id,t.provider_domain,t.provider_integration_id,
    t.paystack_transaction_id,t.provider_reference,t.paystack_customer_code,t.receiver_fingerprint,t.receiver_last4,
    t.amount_kobo,t.gateway_fee_kobo,t.currency,t.custody_route,extract(epoch FROM t.paid_at),extract(epoch FROM t.received_at),
    t.matched_order_id,e.id,e.event_id,e.gateway,e.event_type,e.status,e.attempts,e.claim_token,extract(epoch FROM e.completed_at),
    w.reason,extract(epoch FROM w.created_at),h.state,extract(epoch FROM h.created_at))::text,'sha256'),'hex') r
    FROM public.virtual_account_transfers t JOIN public.processed_webhook_events e ON e.event_id=t.webhook_event_id
    JOIN private.dva_w30_659 w ON w.transfer_id=t.id AND w.reason='fee_authority_unavailable'
    JOIN private.dva_apply_events_659 h ON h.transfer_id=t.id AND h.reason=w.reason WHERE t.id=$1`,[r.transfer]);
  expect(proof).toBe(previousProof);
  return {a,s,o,...r,version,proof,request:randomUUID()};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
const params=(f:Fixture,overrides:Record<string,unknown>={})=>({business_id:f.s.business,integration_id:integration,transfer_id:f.transfer,order_id:f.o,request_id:f.request,proof_sha256:f.proof,config_version_id:f.version,reason,...overrides});
async function args(f:Fixture,action:string,overrides:Record<string,unknown>={},actor=f.a) {
  const p=params(f,overrides);
  const id=await step(actor,action,String(p.transfer_id),p);
  return [actor.id,actor.session,id,p.business_id,p.integration_id,p.transfer_id,p.order_id,p.request_id,p.proof_sha256,p.config_version_id,p.reason];
}
const grantAction='titan_dva_test_authorize_held_recovery', recoverAction='titan_dva_test_reconcile_held';
const authorize=async(f:Fixture,overrides:Record<string,unknown>={},actor=f.a)=>service('svc_dva_authorize_held_test_recovery',await args(f,grantAction,overrides,actor));
const recover=async(f:Fixture,overrides:Record<string,unknown>={},actor=f.a)=>service('svc_dva_reconcile_held_test_receipt',await args(f,recoverAction,overrides,actor));
async function expectHeld(f:Fixture) {
  expect(await state(f.transfer)).toMatchObject({state:'review',review_reason:'fee_authority_unavailable',decision_reason:'fee_authority_unavailable',matched_order_id:f.o,applied_payment_id:null,applied_amount_kobo:'0',applied_fee_kobo:'0'});
  expect(await dvaCount(f.s)).toBe(0);
  expect(await value('SELECT count(*)::int r FROM private.dva_w30_659 WHERE transfer_id=$1',[f.transfer])).toBe(1);
  expect(await value('SELECT count(*)::int r FROM private.dva_apply_events_659 WHERE transfer_id=$1',[f.transfer])).toBe(1);
}
beforeAll(async()=>{
  db=new Client({connectionString:url});await db.connect();
  await rows('CREATE TABLE IF NOT EXISTS auth.sessions(id uuid PRIMARY KEY,user_id uuid NOT NULL,aal text NOT NULL)');
  // Hosted service-role table grants are outside the migration-replay oracle.
  // Model only the actual staging SELECT columns needed by the real finalizer.
  await rows('GRANT SELECT(id,referral_id,delivery_phone,business_id,reference_code,total_amount,bot_session_id) ON public.orders TO service_role');
  await rows('GRANT SELECT(id,waaiio_delivery_amount,business_id,amount,currency,tax_allocation,tax_fee_basis,order_id) ON public.payments TO service_role');
  await rows('GRANT SELECT(id,config_snapshot) ON public.platform_config_versions TO service_role');
});
afterAll(async()=>{await db?.end();});

describe('M671 fee readiness, exact review and controlled sandbox recovery',()=>{
  it('has no initial grant, service-only entrypoints and exact pristine rollback/replay',async()=>{
    expect(await value('SELECT count(*)::int r FROM private.dva_held_recovery_grants_671')).toBe(0);
    for(const role of ['anon','authenticated','service_role']) {
      expect(await value("SELECT has_table_privilege($1,'private.dva_held_recovery_grants_671','SELECT,INSERT,UPDATE,DELETE') r",[role])).toBe(false);
      for(const signature of ['public.svc_dva_fee_preflight(uuid,numeric)','public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid)',
        'public.svc_dva_authorize_held_test_recovery(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text)',
        'public.svc_dva_reconcile_held_test_receipt(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text)']) {
        expect(await value('SELECT has_function_privilege($1,$2,\'EXECUTE\') r',[role,signature])).toBe(role==='service_role');
      }
      expect(await value("SELECT has_function_privilege($1,'private.dva_held_context_671(uuid,uuid,uuid,bigint,text,uuid)','EXECUTE') r",[role])).toBe(false);
    }
    const hasM727=await value("SELECT to_regprocedure('private.table_order_place_727(text,uuid,uuid,jsonb)') IS NOT NULL r");
    if(hasM727) await db.query(m727Rollback);
    await db.query(rollback);expect(await value("SELECT to_regclass('private.dva_held_recovery_grants_671') IS NULL r")).toBe(true);
    await db.query(migration);
    if(hasM727) await db.query(m727);
  });
  it('rejects positive setup under v0, retains original existing account lookup and withdrawal boundaries',()=>scenario(async()=>{
    const a=await admin(),s=await shop();await config(false);
    expect(await service('svc_dva_fee_preflight',[s.business,200])).toEqual({ready:false,config_version_id:null});
    expect(await configure(a,s)).toMatchObject({status:'ineligible_or_active'});
    await config();await enabledShop(a,s);await account(s);const o=await order(s);
    expect(await service('svc_dva_eligibility',[s.business,s.customer.id])).toEqual({available:true,can_enroll:true});
    expect(await hint(s,o)).toMatchObject({status:'active'});
    await config(false);
    expect(await service('svc_dva_eligibility',[s.business,s.customer.id])).toEqual({available:true,can_enroll:false});
    expect(await service('svc_dva_read_account',[s.business,s.customer.id,s.customer.phone])).toMatchObject({status:'active'});
    expect(await hint(s,o)).toMatchObject({status:'unavailable'});
    expect(await rollout(a,false,null,null)).toMatchObject({status:'configured',enabled:false});
    expect(await service('svc_dva_read_account',[s.business,s.customer.id,s.customer.phone])).toMatchObject({status:'ineligible'});
    expect(await service('svc_dva_withdraw',[s.business,s.customer.id,s.customer.phone,'stop',evidence,randomUUID()])).toMatchObject({status:'withdrawn'});
  }));
  it('rejects fresh enrollment after fee gate goes false and blocks invalid v1 rates',()=>scenario(async()=>{
    const a=await admin(),s=await shop();await config();await enabledShop(a,s);
    const o=await order(s);expect(await hint(s,o)).toMatchObject({status:'missing'});
    await config(false);
    const issue=await service('svc_dva_issue_email_challenge',[s.business,s.customer.id,s.customer.phone,'customer@example.com',evidence]);
    expect(issue.status).not.toBe('issued');expect(await hint(s,o)).toMatchObject({status:'unavailable'});
    await config(true,101);expect(await service('svc_dva_fee_preflight',[s.business,200])).toEqual({ready:false,config_version_id:null});
  }));
  it('blocks new link and exact pending CAS after original held receipt, even while paused, and denies wrong identity',()=>scenario(async()=>{
    const f=await fixture(), payment=await pending(f.s,f.o);
    expect(await disposition(f.s,f.o)).toMatchObject({status:'review',created_at:expect.any(String)});
    expect(await service('svc_dva_ive_paid',[f.o,f.s.business,randomUUID()])).toEqual({status:'invalid'});
    expect(await service('svc_dva_admit_order_payment_dispatch',[f.o,randomUUID(),payment])).toEqual({status:'blocked'});
    expect(await dispatch(f.s,f.o)).toEqual({status:'blocked'});
    expect(await dispatch(f.s,f.o,payment)).toEqual({status:'blocked'});
    expect(await value('SELECT provider_init_state r FROM public.payments WHERE id=$1',[payment])).toBe('pre_dispatch');
    expect(await hint(f.s,f.o)).toMatchObject({status:'unavailable'});
    await rollout(f.a,false,null,null);
    expect(await disposition(f.s,f.o)).toMatchObject({status:'review'});expect(await dispatch(f.s,f.o)).toEqual({status:'blocked'});
  }));
  it('retains ordinary unheld exact dispatch, historical null payer and one CAS without a DVA allocation',()=>scenario(async()=>{
    const s=await shop(),other=await shop(),o=await order(s),p=await pending(s,o,null),wrong=await pending(s,o,other.customer.id);
    expect(await disposition(s,o)).toEqual({status:'none'});
    expect(await dispatch(s,o)).toEqual({status:'authorized'});
    expect(await dispatch(s,o,wrong)).toEqual({status:'blocked'});
    expect(await dispatch(s,o,p)).toEqual({status:'authorized'});
    expect(await dispatch(s,o,p)).toEqual({status:'blocked'});
    expect(await value('SELECT provider_init_state r FROM public.payments WHERE id=$1',[p])).toBe('dispatched');
  }));
  it('never reveals or overlooks durable DVA linkage when the caller payer is absent',()=>scenario(async()=>{
    const f=await fixture(),ordinary=await order(f.s,221);
    expect(await service('svc_dva_ive_paid',[ordinary,f.s.business,null])).toEqual({status:'invalid'});
    expect(await service('svc_dva_ive_paid',[f.o,f.s.business,null])).toEqual({status:'invalid'});
    expect(await service('svc_dva_ive_paid',[f.o,randomUUID(),null])).toEqual({status:'invalid'});
    // Current stage requires orders.user_id NOT NULL; model a legacy nullable
    // row only inside this rolled-back synthetic test to prove defensive logic.
    await rows('ALTER TABLE public.orders ALTER COLUMN user_id DROP NOT NULL');
    await rows('UPDATE public.orders SET user_id=NULL WHERE id IN ($1,$2)',[ordinary,f.o]);
    expect(await service('svc_dva_ive_paid',[ordinary,f.s.business,null])).toEqual({status:'none'});
    expect(await dispatch(f.s,ordinary)).toEqual({status:'authorized'});
    expect(await service('svc_dva_ive_paid',[f.o,f.s.business,null])).toEqual({status:'invalid'});
    expect(await dispatch(f.s,f.o)).toEqual({status:'blocked'});
  }));
  it('requires separately authorized exact grant, current AAL2 and locked original proof',()=>scenario(async()=>{
    const f=await fixture(), low=await admin('admin','aal1'),merchant=await admin('user');
    expect(await recover(f)).toMatchObject({status:'ineligible'});
    await expect(authorize(f,{},low)).rejects.toThrow('dva_admin_required');
    await expect(authorize(f,{},merchant)).rejects.toThrow('dva_admin_required');
    expect(await authorize(f,{proof_sha256:'b'.repeat(64)})).toMatchObject({status:'ineligible'});
    expect(await authorize(f,{business_id:randomUUID()})).toMatchObject({status:'ineligible'});
    expect(await authorize(f,{integration_id:integration+1})).toMatchObject({status:'ineligible'});
    expect(await authorize(f)).toEqual({status:'authorized',request_id:f.request});
    expect(await authorize({...f,request:randomUUID()})).toMatchObject({status:'conflict'});
    const items=await service('svc_dva_admin_w30_list',[f.a.id,f.a.session,f.s.business,integration,100]);
    expect(items).toEqual(expect.arrayContaining([expect.objectContaining({transfer_id:f.transfer,matched_order_id:f.o,recovery_proof_sha256:f.proof,recovery_config_version_id:f.version,recovery_grant_state:'authorized',recovery_request_id:f.request})]));
    await expect(recover(f,{},low)).rejects.toThrow('dva_admin_required');
    await expect(recover(f,{},merchant)).rejects.toThrow('dva_admin_required');
    const wrong=await args(f,recoverAction);wrong[10]='Changed reason';
    await expect(service('svc_dva_reconcile_held_test_receipt',wrong)).rejects.toThrow();
    await expectHeld(f);
  }));
  it('forbids arbitrary terminal transition even with exact grant and generic session setting',()=>scenario(async()=>{
    const f=await fixture();await authorize(f);
    await rows('SAVEPOINT direct_edit');
    try {
      await rows("SET LOCAL waaiio.dva_held_recovery='true'");
      await expect(rows("UPDATE public.virtual_account_transfers SET state='received',review_reason=NULL WHERE id=$1",[f.transfer])).rejects.toThrow('dva_receipt_terminal');
    } finally {await rows('ROLLBACK TO SAVEPOINT direct_edit');await rows('RELEASE SAVEPOINT direct_edit');}
    await rows('SAVEPOINT service_edit');
    try {
      await rows('SET LOCAL ROLE service_role');
      await expect(rows("UPDATE public.virtual_account_transfers SET state='received',review_reason=NULL WHERE id=$1",[f.transfer])).rejects.toThrow();
    } finally {await rows('ROLLBACK TO SAVEPOINT service_edit');await rows('RELEASE SAVEPOINT service_edit');}
    await expectHeld(f);
  }));
  it('recovers the exact original receipt once, leaves original review evidence, and seals canonical provider fee',()=>scenario(async()=>{
    const f=await fixture();await authorize(f);const recovered=await recover(f);
    expect(recovered).toMatchObject({status:'applied',replay:false,order_id:f.o,transfer_id:f.transfer});
    expect(await state(f.transfer)).toMatchObject({state:'applied',matched_order_id:f.o,applied_payment_id:recovered.payment_id,applied_amount_kobo:'20000',applied_fee_kobo:'137'});
    expect(await dvaCount(f.s)).toBe(1);
    expect(await value('SELECT count(*)::int r FROM private.dva_w30_659 WHERE transfer_id=$1',[f.transfer])).toBe(1);
    expect(await rows('SELECT reason,state FROM private.dva_apply_events_659 WHERE transfer_id=$1 ORDER BY reason',[f.transfer])).toEqual([{reason:'exact_order',state:'applied'},{reason:'fee_authority_unavailable',state:'review'}]);
    expect(await value('SELECT state r FROM private.dva_held_recovery_grants_671 WHERE request_id=$1',[f.request])).toBe('applied');
    expect(await service('svc_dva_reconcile_held_test_receipt',[f.a.id,f.a.session,null,f.s.business,integration,f.transfer,f.o,f.request,f.proof,f.version,reason])).toMatchObject({status:'applied',replay:true,payment_id:recovered.payment_id,finalized:false});
    const claim=await service('svc_dva_claim_finalization',[recovered.payment_id,false]);expect(claim.claimed).toBe(true);
    expect(await one('SELECT amount,gateway_fee,verified_gateway_fee,config_version_id,fee_policy_version FROM public.payments WHERE id=$1',[recovered.payment_id])).toMatchObject({amount:'200.00',gateway_fee:'1.37',verified_gateway_fee:'1.37',config_version_id:f.version,fee_policy_version:1});
    expect(await service('svc_dva_claim_finalization',[recovered.payment_id,false])).toMatchObject({claimed:false});
    expect(await dispatch(f.s,f.o)).toEqual({status:'blocked'});
    expect(await value('SELECT count(*)::int r FROM public.virtual_account_refunds WHERE transfer_id=$1',[f.transfer])).toBe(0);
    expect(await value('SELECT count(*)::int r FROM public.business_payouts WHERE business_id=$1',[f.s.business])).toBe(0);
  }));
  it('consumes failed exact authority when fee configuration rotates, without a receipt reset or duplicate attempt',()=>scenario(async()=>{
    const f=await fixture();await authorize(f);const newVersion=await config(true,3);
    const stillBound=await service('svc_dva_admin_w30_list',[f.a.id,f.a.session,f.s.business,integration,100]);
    expect(stillBound).toEqual(expect.arrayContaining([expect.objectContaining({transfer_id:f.transfer,recovery_grant_state:'authorized',recovery_config_version_id:f.version})]));
    expect(await recover(f)).toMatchObject({status:'denied',reason:'ineligible'});
    const denied=await service('svc_dva_admin_w30_list',[f.a.id,f.a.session,f.s.business,integration,100]);
    expect(denied).toEqual(expect.arrayContaining([expect.objectContaining({transfer_id:f.transfer,recovery_grant_state:'denied',recovery_config_version_id:newVersion})]));
    expect(await value('SELECT state r FROM private.dva_held_recovery_grants_671 WHERE request_id=$1',[f.request])).toBe('denied');
    expect(await recover(f)).toMatchObject({status:'conflict'});await expectHeld(f);
  }));
  it('denies a cancelled matched order after authorization',()=>scenario(async()=>{
    const f=await fixture();await authorize(f);
    await rows("UPDATE public.orders SET status='cancelled' WHERE id=$1",[f.o]);
    expect(await recover(f)).toMatchObject({status:'denied'});await expectHeld(f);
  }));
  it('keeps a separately completed ordinary payment as winner and denies recovery',()=>scenario(async()=>{
    const f=await fixture();expect(await authorize(f)).toMatchObject({status:'authorized'});
    await rows(`INSERT INTO public.payments(business_id,user_id,order_id,amount,currency,gateway,gateway_reference,status,finalization_completed_at)
      VALUES($1,$2,$3,200,'NGN','paystack',$4,'success',clock_timestamp())`,[f.s.business,f.s.customer.id,f.o,randomUUID()]);
    expect(await recover(f)).toMatchObject({status:'denied'});await expectHeld(f);
    expect(await value("SELECT count(*)::int r FROM public.payments WHERE order_id=$1 AND status='success'",[f.o])).toBe(1);
  }));
  it('denies another verified unallocated same-amount receipt without reallocating either receipt',()=>scenario(async()=>{
    const f=await fixture();expect(await authorize(f)).toMatchObject({status:'authorized'});
    const competing=await receipt(f.s);
    expect(await recover(f)).toMatchObject({status:'denied'});await expectHeld(f);
    expect(await state(competing.transfer)).toMatchObject({state:'received',matched_order_id:null,applied_payment_id:null});
  }));
  it('denies a changed order amount and never adjusts verified principal or provider fee',()=>scenario(async()=>{
    const f=await fixture();expect(await authorize(f)).toMatchObject({status:'authorized'});
    await rows('UPDATE public.orders SET total_amount=201 WHERE id=$1',[f.o]);
    expect(await recover(f)).toMatchObject({status:'denied'});await expectHeld(f);
    expect(await one('SELECT amount_kobo,gateway_fee_kobo FROM public.virtual_account_transfers WHERE id=$1',[f.transfer])).toEqual({amount_kobo:'20000',gateway_fee_kobo:'137'});
  }));
  it('rolls back the entire inner temporary transition/payment when canonical apply refuses, and consumes outer grant',()=>scenario(async()=>{
    const f=await fixture();await authorize(f);
    await rows(`CREATE FUNCTION private.m671_force_apply_refusal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.metadata->'dva'='true'::jsonb THEN RAISE EXCEPTION 'synthetic injected payment failure'; END IF; RETURN NEW; END $$`);
    await rows('CREATE TRIGGER m671_force_apply_refusal BEFORE INSERT ON public.payments FOR EACH ROW EXECUTE FUNCTION private.m671_force_apply_refusal()');
    expect(await recover(f)).toMatchObject({status:'denied',reason:'application_refused'});
    expect(await value('SELECT state r FROM private.dva_held_recovery_grants_671 WHERE request_id=$1',[f.request])).toBe('denied');
    await expectHeld(f);
  }));
  it('denies when exact customer consent is withdrawn after grant, and preserves pending review',()=>scenario(async()=>{
    const f=await fixture();await authorize(f);
    expect(await service('svc_dva_withdraw',[f.s.business,f.s.customer.id,f.s.customer.phone,'stop',evidence,randomUUID()])).toMatchObject({status:'withdrawn'});
    expect(await recover(f)).toMatchObject({status:'denied'});await expectHeld(f);
  }));
  it('fails closed on missing original W30 evidence and refuses a stale proof',()=>scenario(async()=>{
    const f=await fixture();
    // Deliberate synthetic corruption in a rolled-back test transaction, not a runtime capability.
    await rows('ALTER TABLE private.dva_w30_659 DISABLE TRIGGER dva_w30_guard_659');
    await rows('DELETE FROM private.dva_w30_659 WHERE transfer_id=$1',[f.transfer]);
    await rows('ALTER TABLE private.dva_w30_659 ENABLE TRIGGER dva_w30_guard_659');
    expect(await disposition(f.s,f.o)).toEqual({status:'invalid'});
    expect(await dispatch(f.s,f.o)).toEqual({status:'blocked'});
    expect(await authorize(f)).toMatchObject({status:'ineligible'});
    expect(await dvaCount(f.s)).toBe(0);
  }));
  it('denies a newly eligible competing equal-amount historical order after the grant',()=>scenario(async()=>{
    const f=await fixture();expect(await authorize(f)).toMatchObject({status:'authorized'});
    await rows(`INSERT INTO public.orders(business_id,user_id,total_amount,status,reference_code,created_at)
      SELECT business_id,customer_id,amount_kobo::numeric/100,'pending',$2,paid_at-interval '1 minute' FROM public.virtual_account_transfers WHERE id=$1`,[f.transfer,randomUUID().slice(0,8)]);
    expect(await recover(f)).toMatchObject({status:'denied'});await expectHeld(f);
  }));
  it('does not use new authority after an exact grant expires or pilot pauses',()=>scenario(async()=>{
    const f=await fixture();expect(await authorize(f)).toMatchObject({status:'authorized'});
    await rows("UPDATE private.dva_held_recovery_grants_671 SET expires_at=clock_timestamp()-interval '1 second' WHERE request_id=$1",[f.request]);
    const newVersion=await config();
    const expired=await service('svc_dva_admin_w30_list',[f.a.id,f.a.session,f.s.business,integration,100]);
    expect(expired).toEqual(expect.arrayContaining([expect.objectContaining({transfer_id:f.transfer,recovery_grant_state:'expired',recovery_config_version_id:newVersion,recovery_proof_sha256:f.proof})]));
    expect(await value('SELECT state r FROM private.dva_held_recovery_grants_671 WHERE request_id=$1',[f.request])).toBe('authorized');
    const fresh={...f,version:newVersion,request:randomUUID()};expect(await authorize(fresh)).toMatchObject({status:'authorized'});
    expect(await value('SELECT outcome r FROM private.dva_held_recovery_grants_671 WHERE request_id=$1',[f.request])).toBe('expired');
    await rollout(f.a,false,null,null);
    expect(await recover(fresh)).toMatchObject({status:'denied'});await expectHeld(f);
  }));
  it('serializes committed hold vs new dispatch, two recovery callers, and real finalization/fee/stock on one payment',async()=>{
    // Only this last test commits synthetic rows to the disposable database.
    // Two independent connections and real DB locks prove the admission boundary.
    const second=new Client({connectionString:url}),third=new Client({connectionString:url});
    await second.connect();await third.connect();
    const pool=new Pool({connectionString:url});
    try {
      await db.query('BEGIN');
      const a=await admin(),s=await shop();await config();await enabledShop(a,s);await account(s);
      const o=await order(s),placeholder=await pending(s,o);
      const product=randomUUID();
      await rows("INSERT INTO public.products(id,business_id,name,price,is_active,track_inventory,stock_quantity) VALUES($1,$2,'Synthetic held-recovery item',200,true,true,10)",[product,s.business]);
      await rows('INSERT INTO public.order_items(order_id,product_id,quantity,unit_price) VALUES($1,$2,1,200)',[o,product]);
      await config(false);const r=await receipt(s);
      expect(await disposition(s,o)).toEqual({status:'none'});
      await db.query('COMMIT');
      await db.query('BEGIN');await hold(s,o,r);
      await second.query('SET ROLE service_role');
      let dispatchFinished=false;
      const pendingDispatch=second.query('SELECT public.svc_dva_admit_order_payment_dispatch($1,$2,$3) r',[o,s.business,placeholder]).then(res=>{dispatchFinished=true;return res.rows[0].r;});
      await new Promise(resolve=>setTimeout(resolve,50));expect(dispatchFinished).toBe(false);
      await db.query('COMMIT');
      expect(await pendingDispatch).toEqual({status:'blocked'});await second.query('RESET ROLE');
      expect(await value('SELECT provider_init_state r FROM public.payments WHERE id=$1',[placeholder])).toBe('pre_dispatch');
      await db.query('BEGIN');const version=await config(),proof=await value('SELECT private.dva_held_proof_671($1) r',[r.transfer]);
      const f:Fixture={a,s,o,...r,version,proof,request:randomUUID()};
      expect(await authorize(f)).toMatchObject({status:'authorized'});
      const oneArgs=await args(f,recoverAction),twoArgs=await args(f,recoverAction);
      await db.query('COMMIT');
      const call=async(c:Client,parameters:unknown[])=>{
        await c.query('SET ROLE service_role');
        try{return (await c.query('SELECT public.svc_dva_reconcile_held_test_receipt('+parameters.map((_,i)=>'$'+(i+1)).join(',')+') r',parameters)).rows[0].r;}
        finally{await c.query('RESET ROLE');}
      };
      const simultaneous=await Promise.all([call(second,oneArgs),call(third,twoArgs)]);
      const applied=simultaneous.filter(x=>x.status==='applied' && x.replay===false);
      expect(applied).toHaveLength(1);expect(simultaneous.every(x=>x.status==='applied'||x.status==='conflict')).toBe(true);
      const payment=applied[0].payment_id as string;
      expect(await dvaCount(s)).toBe(1);
      const adapter=createPgSupabase(pool) as unknown as SupabaseClient;
      const { resumeTitanDvaFinalization }=await import('@/lib/payments/authority');
      const { processSuccessfulPayment }=await import('@/lib/payments/process-success');
      const claim=await adapter.rpc('svc_dva_claim_finalization',{p_payment_id:payment,p_recovery:false});
      expect(claim.error).toBeNull();expect(claim.data.claimed).toBe(true);
      const notification=vi.fn(async()=>({status:'not_deliverable' as const,retryable:false as const,reason:'synthetic_no_provider'}));
      const finalized=await resumeTitanDvaFinalization(adapter,payment,claim.data.claim_token,processSuccessfulPayment,notification);
      expect(finalized.stages.businessFinalized).toBe(true);
      expect(await value('SELECT stock_quantity r FROM public.products WHERE id=$1',[product])).toBe(9);
      expect(await value("SELECT count(*)::int r FROM public.order_stock_applications WHERE order_id=$1 AND payment_id=$2 AND reservation_class='committed'",[o,payment])).toBe(1);
      expect(await one('SELECT transaction_amount,fee_total,gateway_fee,is_direct_transfer FROM public.platform_fees WHERE payment_id=$1',[payment])).toEqual({transaction_amount:'200.00',fee_total:'6.00',gateway_fee:'1.37',is_direct_transfer:false});
      expect(await value('SELECT finalization_completed_at IS NOT NULL r FROM public.payments WHERE id=$1',[payment])).toBe(true);
      const figures=await adapter.rpc('svc_payout_figures',{p_business_id:s.business,p_currency:'NGN',p_payout_id:null});
      expect(figures.error).toBeNull();expect(figures.data).toMatchObject({sales:200,platform_fees:6,gateway_fees:1.37,owed_now:192.63});
      expect(await value('SELECT count(*)::int r FROM public.virtual_account_refunds WHERE transfer_id=$1',[r.transfer])).toBe(0);
      expect(await value('SELECT count(*)::int r FROM public.business_payouts WHERE business_id=$1',[s.business])).toBe(0);
      expect(await value('SELECT status r FROM public.payments WHERE id=$1',[placeholder])).toBe('pending');
    } finally {await db.query('ROLLBACK');await pool.end();await second.end();await third.end();}
  });
});
