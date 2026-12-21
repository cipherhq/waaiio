/** M672 confirmation provenance and audited repair checks on an isolated, fully replayed PG17 database. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client, Pool } from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPgSupabase } from './helpers/pg-supabase';
vi.mock('@sentry/nextjs',()=>({captureException:vi.fn(),captureMessage:vi.fn()}));
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hashOperationParams } from '@/lib/admin-step-up';

const url=process.env.TITAN_DVA_672_TEST_DATABASE_URL;
if (!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname!=='/waaiio_titan_dva_672_test') throw Error('Dedicated disposable M672 PG17 required');
const migration=readFileSync('supabase/migrations/672_titan_dva_confirmation_provenance.sql','utf8');
const rollback=readFileSync('docs/ops/672-titan-dva-confirmation-provenance-rollback.sql','utf8');
const integration=67201, evidence='a'.repeat(64), acceptance='b'.repeat(64), reason='Synthetic staging acceptance';
let db: Client, serial=672200;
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
  await rows('INSERT INTO auth.users(id,email,phone,phone_confirmed_at,raw_app_meta_data) VALUES($1,$2,$3,now(),$4)',[id,id+'@m672.test',phone.slice(1),JSON.stringify({role})]);
  await rows('UPDATE public.profiles SET phone=$2,first_name=\'Synthetic\',last_name=\'Customer\' WHERE id=$1',[id,phone]);
  return {id,phone,email:id+'@m672.test'};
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
  return {business,owner,customer,account,code:'CUS_M672'+serial,receiver:'1234'+serial};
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
  const result=await service('svc_dva_record_verified_transfer',[event,claim.claim_token,'test',integration,id,`m672-source-${id}`,s.code,s.receiver,20000,137,new Date()]);
  expect(result).toMatchObject({status:'recorded',state:'received'});
  return {transfer:result.transfer_id as string,event,claim:claim.claim_token as string};
}
async function hold(s:Shop,o:string,r:Awaited<ReturnType<typeof receipt>>) {
  expect(await service('svc_dva_apply_verified_transfer',[r.transfer])).toMatchObject({status:'review',order_id:o,reason:'fee_authority_unavailable'});
  expect(await service('svc_dva_complete_receipt_claim',[r.transfer,r.event,r.claim])).toBe(true);
  expect(await value("SELECT count(*)::int r FROM public.payments WHERE business_id=$1 AND metadata->'dva'='true'::jsonb",[s.business])).toBe(0);
}
type Fixture=Awaited<ReturnType<typeof historicalFixture>>;
const params=(f:Fixture,overrides:Record<string,unknown>={})=>({business_id:f.s.business,integration_id:integration,transfer_id:f.transfer,order_id:f.o,request_id:f.request,proof_sha256:f.proof,config_version_id:f.version,reason,...overrides});
async function heldArgs(f:Fixture,action:string,overrides:Record<string,unknown>={},actor=f.a) {
  const p=params(f,overrides);
  const id=await step(actor,action,String(p.transfer_id),p);
  return [actor.id,actor.session,id,p.business_id,p.integration_id,p.transfer_id,p.order_id,p.request_id,p.proof_sha256,p.config_version_id,p.reason];
}
const grantAction='titan_dva_test_authorize_held_recovery', recoverAction='titan_dva_test_reconcile_held';
const authorize=async(f:Fixture,overrides:Record<string,unknown>={},actor=f.a)=>service('svc_dva_authorize_held_test_recovery',await heldArgs(f,grantAction,overrides,actor));
const recover=async(f:Fixture,overrides:Record<string,unknown>={},actor=f.a)=>service('svc_dva_reconcile_held_test_receipt',await heldArgs(f,recoverAction,overrides,actor));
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

type Source='v0'|'v1'|'direct'|'both'|'none'|'conflict'|'late'|'foreign';
async function checkout(s:Shop,source:Source='v0') {
  const o=await order(s), channel=randomUUID(), session=randomUUID(), product=randomUUID();
  await rows(`INSERT INTO public.whatsapp_channels(id,country_code,phone_number,channel_type,provider,waba_id,phone_number_id,connection_method,connection_status,is_active)
    VALUES($1,'NG',$2,'shared','meta_cloud',$3,$4,'shared','active',true)`,[channel,'+234806'+String(++serial).padStart(7,'0'),String(++serial),String(++serial)]);
  await rows('UPDATE public.businesses SET assigned_channel_id=$2 WHERE id=$1',[s.business,channel]);
  await rows(`INSERT INTO public.bot_sessions(id,whatsapp_number,business_id,user_id,current_step,session_data,is_active,expires_at)
    VALUES($1,$2,$3,$4,'await_order_payment',$5,true,now()+interval '1 hour')`,[session,s.customer.phone,s.business,s.customer.id,JSON.stringify({order_id:o,_inbound_channel_id:channel})]);
  await rows("UPDATE public.orders SET bot_session_id=$2,channel='whatsapp',delivery_phone=$3 WHERE id=$1",[o,session,s.customer.phone]);
  await rows("INSERT INTO public.products(id,business_id,name,price,is_active,track_inventory,stock_quantity) VALUES($1,$2,'Synthetic checkout item',200,true,true,10)",[product,s.business]);
  await rows('INSERT INTO public.order_items(order_id,product_id,quantity,unit_price) VALUES($1,$2,1,200)',[o,product]);
  let ordinary:string|null=null;
  if(source!=='none'&&source!=='direct') {
    const meta={order_id:o,_confirmation_origin:'whatsapp',_inbound_channel_id:source==='conflict'?randomUUID():channel,payment_origin:'platform',checkout_url:'https://checkout.test.invalid/example'};
    const fee=source==='v1'?await value('SELECT private.dva_fee_ready_671($1,200) r',[s.business]):null;
    ordinary=(await one(`INSERT INTO public.payments(business_id,user_id,order_id,amount,currency,gateway,gateway_reference,status,metadata,
      payment_authority_version,fee_policy_version,config_version_id,transaction_category,fee_basis,created_at,provider_init_state)
      VALUES($1,$2,$3,200,'NGN','paystack',$4,'pending',$5,1,$6,$7,'ordering',$8,CASE WHEN $9::boolean THEN now()+interval '1 hour' ELSE now() END,CASE WHEN $6=1 THEN 'pre_dispatch' ELSE NULL END) RETURNING id`,
      [s.business,source==='foreign'?s.owner.id:s.customer.id,o,randomUUID(),JSON.stringify(meta),source==='v1'?1:0,fee?.config_version_id??null,fee?.basis?JSON.stringify(fee.basis):null,source==='late'])).id;
    if(source==='v1') {
      await rows("UPDATE public.payments SET provider_init_state='dispatched' WHERE id=$1",[ordinary]);
      await rows("UPDATE public.payments SET provider_init_state='provider_confirmed' WHERE id=$1",[ordinary]);
    }
  }
  let direct:string|null=null;
  if(source==='direct'||source==='both') {
    await rows("INSERT INTO public.order_stock_applications(order_id,reservation_class,expires_at) VALUES($1,'instant',now()+interval '1 hour')",[o]);
    const d=await service('create_transfer_with_reservation',[o,s.business,s.customer.phone,'Synthetic Customer','NG',4]);
    expect(d).toMatchObject({inbound_channel_id:channel});
    direct=d.transfer_id;
  }
  return {o,channel,session,product,ordinary,direct};
}
async function future(source:Source='v0',beforeApply?:(s:Shop,c:Awaited<ReturnType<typeof checkout>>) => Promise<unknown>) {
  const a=await admin(),s=await shop();await config();await enabledShop(a,s);await account(s);
  const c=await checkout(s,source);
  await beforeApply?.(s,c);
  const r=await receipt(s);
  const result=await service('svc_dva_apply_verified_transfer',[r.transfer]);
  expect(result).toMatchObject({status:'applied',order_id:c.o});
  return {a,s,...c,...r,payment:result.payment_id as string};
}
const pinOf=(payment:string)=>value("SELECT metadata->>'_inbound_channel_id' r FROM public.payments WHERE id=$1",[payment]);
async function historicalFixture() {
  const a=await admin(),s=await shop();await config();await enabledShop(a,s);await account(s);
  const c=await checkout(s);await config(false);
  const r=await receipt(s);await hold(s,c.o,r);
  const version=await config(),proof=await value('SELECT private.dva_held_proof_671($1) r',[r.transfer]);
  return {a,s,...c,...r,version,proof,request:randomUUID()};
}
async function historicalFinalized() {
  const f=await historicalFixture();
  expect(await authorize(f)).toMatchObject({status:'authorized'});
  // Exercise the precise pre-M672 canonical application body to create a
  // genuine historical missing-pin row from the already-persisted checkout.
  const old=readFileSync('supabase/migrations/660_titan_dva_apply_authority.sql','utf8');
  const prior=old.slice(old.indexOf('CREATE FUNCTION public.svc_dva_apply_verified_transfer'),old.indexOf('-- A separately committed review')).replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION');
  const current=migration.slice(migration.indexOf('CREATE OR REPLACE FUNCTION public.svc_dva_apply_verified_transfer'),migration.indexOf('-- This is a recipient verification gate'));
  await rows(prior);
  const applied=await recover(f);expect(applied).toMatchObject({status:'applied'});
  await rows(current);
  const payment=applied.payment_id as string;
  expect(await pinOf(payment)).toBeNull();
  return {...f,payment};
}
const repairAction='titan_dva_test_repair_confirmation';
type Repair=Awaited<ReturnType<typeof historicalFinalized>> & {hash:string,repairRequest:string};
const repairParams=(f:Repair,changes:Record<string,unknown>={})=>({business_id:f.s.business,integration_id:integration,transfer_id:f.transfer,payment_id:f.payment,
  request_id:f.repairRequest,proof_sha256:f.proof,evidence_sha256:f.hash,reason,...changes});
async function repairArgs(f:Repair,changes:Record<string,unknown>={},actor=f.a) {
  const p=repairParams(f,changes),id=await step(actor,repairAction,String(p.transfer_id),p);
  return [actor.id,actor.session,id,p.business_id,p.integration_id,p.transfer_id,p.payment_id,p.request_id,p.proof_sha256,p.evidence_sha256,p.reason];
}
const recipient=(f:{payment:string;s:Shop;channel:string},token:string|null,phone=f.s.customer.phone,channel=f.channel,followup:string|null=null)=>
  service('svc_dva_confirmation_recipient',[f.payment,phone,channel,token,followup]);
const status=(f:Repair,actor=f.a)=>service('svc_dva_test_confirmation_repair_status',[actor.id,actor.session,f.s.business,integration]);

describe('M672 original checkout pin and exact historical confirmation repair',()=>{
  it('has service-only RPCs, no direct private grants, and pristine rollback/replay',async()=>{
    expect(await value('SELECT count(*)::int r FROM private.dva_confirmation_repair_672')).toBe(0);
    for(const role of ['anon','authenticated','service_role']) {
      expect(await value("SELECT has_table_privilege($1,'private.dva_confirmation_repair_672','SELECT,INSERT,UPDATE,DELETE') r",[role])).toBe(false);
      for(const signature of ['public.svc_dva_confirmation_recipient(uuid,text,uuid,uuid,uuid)','public.svc_dva_test_confirmation_repair_status(uuid,text,uuid,bigint)',
        'public.svc_dva_test_repair_confirmation(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,text,text)']) {
        expect(await value("SELECT has_function_privilege($1,$2,'EXECUTE') r",[role,signature])).toBe(role==='service_role');
      }
      expect(await value("SELECT has_function_privilege($1,'private.dva_confirmation_provenance_672(uuid,uuid)','EXECUTE') r",[role])).toBe(false);
    }
    await db.query(rollback);expect(await value("SELECT to_regclass('private.dva_confirmation_repair_672') IS NULL r")).toBe(true);
    await db.query(migration);
  });
  for(const source of ['v0','v1','direct','both'] as const) it(`freezes the canonical ${source} source pin without changing the application`,()=>scenario(async()=>{
    const f=await future(source);
    expect(await pinOf(f.payment)).toBe(f.channel);
    expect(await value("SELECT count(*)::int r FROM public.payments WHERE order_id=$1 AND status='success'",[f.o])).toBe(1);
    expect(await one('SELECT state,applied_amount_kobo,applied_fee_kobo FROM public.virtual_account_transfers WHERE id=$1',[f.transfer])).toEqual({state:'applied',applied_amount_kobo:'20000',applied_fee_kobo:'137'});
    if(f.ordinary) await rows("UPDATE public.payments SET metadata=metadata||jsonb_build_object('_inbound_channel_id',$2::text) WHERE id=$1",[f.ordinary,randomUUID()]);
    expect(await pinOf(f.payment)).toBe(f.channel);
  }));
  for(const source of ['none','conflict','late','foreign'] as const) it(`retains financial application and no invented pin for ${source} source`,()=>scenario(async()=>{
    const f=await future(source);expect(await pinOf(f.payment)).toBeNull();
  }));
  it('fails closed for changed originating-session pin and recipient',()=>scenario(async()=>{
    const f=await future('v0',(_s,c)=>rows("UPDATE public.bot_sessions SET session_data=session_data||jsonb_build_object('_inbound_channel_id',$2::text) WHERE id=$1",[c.session,randomUUID()]));
    expect(await pinOf(f.payment)).toBeNull();
  }));
  it('retains financial application with different current order delivery phone',()=>scenario(async()=>{
    const f=await future('v0',(_s,c)=>rows("UPDATE public.orders SET delivery_phone='+2348111111111' WHERE id=$1",[c.o]));
    expect(await pinOf(f.payment)).toBeNull();
  }));
  it('preserves an exact retired owned pin for the receipt-window resolver',()=>scenario(async()=>{
    const f=await future('v0',(s,c)=>rows("UPDATE public.whatsapp_channels SET channel_type='dedicated',business_id=$2,is_active=false,connection_method='embedded_signup' WHERE id=$1",[c.channel,s.business]));
    expect(await pinOf(f.payment)).toBe(f.channel);
  }));
  it('preserves shared transport semantics on a synthetic pre-M527 stale owner row',()=>scenario(async()=>{
    const f=await future('v0',async(_s,c)=>{
      const foreign=await shop();
      await rows('ALTER TABLE public.whatsapp_channels DROP CONSTRAINT chk_shared_channel_has_no_owner');
      await rows('UPDATE public.whatsapp_channels SET business_id=$2 WHERE id=$1',[c.channel,foreign.business]);
    });
    expect(await pinOf(f.payment)).toBe(f.channel);
  }));
  it('denies an exact source pin that is another merchant’s dedicated channel',()=>scenario(async()=>{
    const f=await future('v0',async(_s,c)=>{
      const foreign=await shop();
      await rows("UPDATE public.whatsapp_channels SET channel_type='dedicated',business_id=$2 WHERE id=$1",[c.channel,foreign.business]);
    });
    expect(await pinOf(f.payment)).toBeNull();
  }));
  it('continues verified financial application when the optional provenance read fails',()=>scenario(async()=>{
    const f=await future('v0',()=>rows(`CREATE OR REPLACE FUNCTION private.dva_confirmation_phone_672(p_account uuid,p_order uuid) RETURNS text
      LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$ BEGIN RAISE EXCEPTION 'synthetic provenance read error' USING ERRCODE='22000'; END $$`));
    expect(await pinOf(f.payment)).toBeNull();
    expect(await value("SELECT count(*)::int r FROM public.payments WHERE order_id=$1 AND status='success'",[f.o])).toBe(1);
  }));
  it('rejects arbitrary changes to DVA pin and origin',()=>scenario(async()=>{
    const f=await future('v0');
    for(const key of ['_inbound_channel_id','_confirmation_origin','channel']) {
      await db.query('SAVEPOINT forbidden');
      await expect(rows("UPDATE public.payments SET metadata=metadata||jsonb_build_object($2::text,$3::text) WHERE id=$1",[f.payment,key,randomUUID()])).rejects.toThrow(/immutable/);
      await db.query('ROLLBACK TO SAVEPOINT forbidden');await db.query('RELEASE SAVEPOINT forbidden');
    }
    expect(await pinOf(f.payment)).toBe(f.channel);
  }));
  it('repairs the exact historical receipt after real canonical finalization, preserving all financial and ambiguous prior effects',async()=>{
    const pool=new Pool({connectionString:url});
    const other=new Client({connectionString:url});await other.connect();
    try {
      await db.query('BEGIN');const h=await historicalFinalized();await db.query('COMMIT');
      const adapter=createPgSupabase(pool) as unknown as SupabaseClient;
      const {resumeTitanDvaFinalization}=await import('@/lib/payments/authority');
      const {processSuccessfulPayment}=await import('@/lib/payments/process-success');
      const claim=await adapter.rpc('svc_dva_claim_finalization',{p_payment_id:h.payment,p_recovery:false});
      expect(claim.error).toBeNull();expect(claim.data.claimed).toBe(true);
      const result=await resumeTitanDvaFinalization(adapter,h.payment,claim.data.claim_token,processSuccessfulPayment,
        vi.fn(async()=>({status:'retryable_failed' as const,retryable:true as const,reason:'synthetic_no_provider'})));
      expect(result.stages.businessFinalized).toBe(true);
      expect(await pinOf(h.payment)).toBeNull();
      await db.query('BEGIN');
      await rows("UPDATE public.bot_sessions SET is_active=false,current_step='complete' WHERE id=$1",[h.session]);
      await rows(`INSERT INTO public.payment_terminal_effects(payment_id,effect_key,category,execution_class,status,emission_started_at)
        VALUES($1,'customer_whatsapp','required_external','external','pending',NULL),
          ($1,'owner_notif_whatsapp','optional','external','indeterminate',now()),
          ($1,'owner_notif_email','optional','external','completed',now()),
          ($1,'crm_visit_increment','required_internal','internal','completed',NULL),
          ($1,'receipt_pdf_generation','required_internal','internal','completed',NULL),
          ($1,'receipt_pdf_delivery','required_external','external','pending',NULL),
          ($1,'feedback_marker','optional','internal','pending',NULL)
        ON CONFLICT(payment_id,effect_key) DO UPDATE SET status=EXCLUDED.status,emission_started_at=EXCLUDED.emission_started_at`,[h.payment]);
      await rows("UPDATE public.payment_terminal_effects SET claim_token=gen_random_uuid(),claim_expires_at=now()-interval '1 hour',completed_at=now() WHERE payment_id=$1 AND status IN ('completed','indeterminate')",[h.payment]);
      expect(await rollout(h.a,false,null,null)).toMatchObject({enabled:false});
      const prov=await value('SELECT private.dva_confirmation_provenance_672($1,$2) r',[h.transfer,h.o]);
      expect(prov).toMatchObject({channel_id:h.channel,evidence_sha256:expect.stringMatching(/^[0-9a-f]{64}$/)});
      const f:Repair={...h,hash:prov.evidence_sha256,repairRequest:randomUUID()};
      expect(await status(f)).toEqual({candidate:null});
      await rows(`INSERT INTO private.dva_confirmation_repair_672(business_id,integration_id,transfer_id,payment_id,proof_sha256,evidence_sha256)
        VALUES($1,$2,$3,$4,$5,$6)`,[f.s.business,integration,f.transfer,f.payment,f.proof,f.hash]);
      expect(await status(f)).toMatchObject({candidate:{state:'ready',transfer_id:f.transfer,payment_id:f.payment}});
      // Exact historical repair must retain the original terminal session
      // and the previously observed partially completed effects.
      for(const mutation of [
        "UPDATE public.bot_sessions SET is_active=true WHERE id=$1",
        "UPDATE public.bot_sessions SET current_step='await_order_payment' WHERE id=$1",
      ]) {
        await db.query('SAVEPOINT session_scope');await rows(mutation,[f.session]);
        expect(await status(f)).toEqual({candidate:null});await db.query('ROLLBACK TO SAVEPOINT session_scope');await db.query('RELEASE SAVEPOINT session_scope');
      }
      for(const effect of ['owner_notif_whatsapp','owner_notif_email','crm_visit_increment','receipt_pdf_generation','receipt_pdf_delivery','feedback_marker']) {
        await db.query('SAVEPOINT effect_scope');await rows("UPDATE public.payment_terminal_effects SET status='failed' WHERE payment_id=$1 AND effect_key=$2",[f.payment,effect]);
        expect(await status(f)).toEqual({candidate:null});await db.query('ROLLBACK TO SAVEPOINT effect_scope');await db.query('RELEASE SAVEPOINT effect_scope');
      }
      await db.query('SAVEPOINT unexpected_effect');
      await rows("INSERT INTO public.payment_terminal_effects(payment_id,effect_key,category,execution_class,status) VALUES($1,'unexpected_fixture_effect','optional','external','pending')",[f.payment]);
      expect(await status(f)).toEqual({candidate:null});
      await db.query('ROLLBACK TO SAVEPOINT unexpected_effect');await db.query('RELEASE SAVEPOINT unexpected_effect');
      const before=await one("SELECT to_jsonb(p)-'metadata' AS p,(SELECT to_jsonb(t) FROM public.virtual_account_transfers t WHERE t.id=$2) AS t,(SELECT to_jsonb(e) FROM public.payment_terminal_effects e WHERE e.payment_id=p.id AND e.effect_key='owner_notif_whatsapp') owner FROM public.payments p WHERE p.id=$1",[f.payment,f.transfer]);
      const aal1=await admin('admin','aal1');
      await expect(status(f,aal1)).rejects.toThrow('dva_admin_required');
      const otherActor=await admin('user');
      await expect(status(f,otherActor)).rejects.toThrow('dva_admin_required');
      // Even a stale populated master claim prevents a repair/status admission.
      await rows("UPDATE public.payments SET confirmation_claim_token=$2,confirmation_processing_at=now()-interval '1 hour' WHERE id=$1",[f.payment,randomUUID()]);
      expect(await status(f)).toEqual({candidate:null});
      await rows("UPDATE public.payments SET confirmation_claim_token=NULL,confirmation_processing_at=NULL WHERE id=$1",[f.payment]);
      await rows("UPDATE public.payment_terminal_effects SET emission_started_at=now() WHERE payment_id=$1 AND effect_key='customer_whatsapp'",[f.payment]);
      expect(await status(f)).toEqual({candidate:null});
      await rows("UPDATE public.payment_terminal_effects SET emission_started_at=NULL WHERE payment_id=$1 AND effect_key='customer_whatsapp'",[f.payment]);
      await rows("UPDATE public.orders SET delivery_phone='+2348111111111' WHERE id=$1",[f.o]);
      expect(await status(f)).toEqual({candidate:null});
      await rows('UPDATE public.orders SET delivery_phone=$2 WHERE id=$1',[f.o,f.s.customer.phone]);
      expect(await service('svc_dva_test_repair_confirmation',await repairArgs(f,{proof_sha256:'9'.repeat(64)}))).toEqual({status:'denied'});
      const wrongAction=await step(f.a,grantAction,f.transfer,repairParams(f));
      const wrongArgs=[f.a.id,f.a.session,wrongAction,f.s.business,integration,f.transfer,f.payment,f.repairRequest,f.proof,f.hash,reason];
      await expect(service('svc_dva_test_repair_confirmation',wrongArgs)).rejects.toThrow();
      const params=await repairArgs(f);
      const competing=await repairArgs({...f,repairRequest:randomUUID()});
      // Pristine rollback must wait for the concurrent history writer, then
      // observe committed scope/step-up rows and refuse without dropping authority.
      let rollbackFinished=false;
      const blockedRollback=other.query(rollback).then(()=>{rollbackFinished=true;return null;},error=>{rollbackFinished=true;return error as Error;});
      await new Promise(resolve=>setTimeout(resolve,50));expect(rollbackFinished).toBe(false);
      await db.query('COMMIT');
      expect((await blockedRollback)?.message).toMatch(/confirmation provenance history exists/);
      await other.query('ROLLBACK');
      await db.query('SET ROLE service_role');await other.query('SET ROLE service_role');
      const sql='SELECT public.svc_dva_test_repair_confirmation('+params.map((_,i)=>'$'+(i+1)).join(',')+') r';
      const outcomes=await Promise.all([db.query(sql,params),other.query(sql,competing)]);
      await db.query('RESET ROLE');await other.query('RESET ROLE');
      expect(outcomes.map(x=>x.rows[0].r.status).sort()).toEqual(['applied','denied']);
      expect(await pinOf(f.payment)).toBe(f.channel);
      const winner=outcomes[0].rows[0].r.status==='applied'?params:competing;
      expect(await db.query(sql,winner).then(x=>x.rows[0].r)).toMatchObject({status:'applied',replay:true});
      expect(await one("SELECT to_jsonb(p)-'metadata' AS p,(SELECT to_jsonb(t) FROM public.virtual_account_transfers t WHERE t.id=$2) AS t,(SELECT to_jsonb(e) FROM public.payment_terminal_effects e WHERE e.payment_id=p.id AND e.effect_key='owner_notif_whatsapp') owner FROM public.payments p WHERE p.id=$1",[f.payment,f.transfer])).toEqual(before);
      expect(await value("SELECT count(*)::int r FROM public.platform_fees WHERE payment_id=$1",[f.payment])).toBe(1);
      expect(await value("SELECT count(*)::int r FROM public.order_stock_applications WHERE order_id=$1 AND payment_id=$2 AND reservation_class='committed'",[f.o,f.payment])).toBe(1);
      expect(await value('SELECT stock_quantity r FROM public.products WHERE id=$1',[f.product])).toBe(9);
      expect(await value("SELECT count(*)::int r FROM public.admin_audit_logs WHERE action='titan_dva_test_confirmation_repair_applied' AND entity_id=$1",[f.s.business])).toBe(1);
      await db.query('BEGIN');
      const master=await service('claim_payment_confirmation',[f.payment]);expect(master.claimed).toBe(true);
      expect(await recipient(f,master.claim_token)).toEqual({allowed:true});
      expect(await recipient(f,master.claim_token,'+2348111111111')).toEqual({allowed:false});
      expect(await recipient(f,master.claim_token,f.s.customer.phone,randomUUID())).toEqual({allowed:false});
      expect(await recipient(f,randomUUID())).toEqual({allowed:false});
      await rows("UPDATE public.orders SET delivery_phone='+2348111111111' WHERE id=$1",[f.o]);
      expect(await recipient(f,master.claim_token)).toEqual({allowed:false});
      await rows('UPDATE public.orders SET delivery_phone=$2 WHERE id=$1',[f.o,f.s.customer.phone]);
      // Synthetic post-completion state models the existing followup CAS, not a provider send.
      await rows('UPDATE public.payments SET confirmation_sent_at=now(),confirmation_claim_token=NULL,confirmation_processing_at=NULL WHERE id=$1',[f.payment]);
      const followup=randomUUID();
      await rows("INSERT INTO public.transaction_followups(id,completion_key,business_id,phone,channel_id,payment_id,kind,state) VALUES($1,$2,$3,$4,$5,$6,'ordering','menu_sending')",[followup,randomUUID(),f.s.business,f.s.customer.phone,f.channel,f.payment]);
      expect(await recipient(f,null,f.s.customer.phone,f.channel,followup)).toEqual({allowed:true});
      expect(await recipient(f,null,f.s.customer.phone,f.channel,randomUUID())).toEqual({allowed:false});
      await rows("UPDATE public.transaction_followups SET state='done' WHERE id=$1",[followup]);
      expect(await recipient(f,null,f.s.customer.phone,f.channel,followup)).toEqual({allowed:false});
      await db.query('ROLLBACK');
    } finally {await db.query('ROLLBACK');await pool.end();await other.end();}
  });
});
