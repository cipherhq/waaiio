/** M670 account-ready authority checks on an isolated, fully replayed PG17 database. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hashOperationParams } from '@/lib/admin-step-up';

const url=process.env.TITAN_DVA_670_TEST_DATABASE_URL;
if (!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname!=='/waaiio_titan_dva_670_test') throw Error('Dedicated disposable M670 PG17 required');
const migration=readFileSync('supabase/migrations/670_titan_dva_account_ready.sql','utf8');
const rollback=readFileSync('docs/ops/670-titan-dva-account-ready-rollback.sql','utf8');
const integration=67001, evidence='a'.repeat(64), acceptance='b'.repeat(64), reason='Synthetic staging acceptance';
let db: Client, serial=670200;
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
  await rows('INSERT INTO auth.users(id,email,phone,phone_confirmed_at,raw_app_meta_data) VALUES($1,$2,$3,now(),$4)',[id,id+'@m670.test',phone.slice(1),JSON.stringify({role})]);
  await rows('UPDATE public.profiles SET phone=$2,first_name=\'Synthetic\',last_name=\'Customer\' WHERE id=$1',[id,phone]);
  return {id,phone,email:id+'@m670.test'};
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
  return {business,owner,customer,account,code:'CUS_M670'+serial,receiver:'1234'+serial};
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

async function account(s:Shop, started=true) {
  const consent=randomUUID();
  await rows('INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email) VALUES($1,$2,$3)',[s.customer.id,s.business,s.customer.email]);
  await rows(`INSERT INTO public.dva_consents(id,business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
    VALUES($1,$2,$3,'agree','fixture',$4,$5,$6)`,[consent,s.business,s.customer.id,evidence,s.customer.phone,randomUUID()]);
  await rows(`INSERT INTO public.customer_virtual_accounts(id,business_id,customer_id,consent_id,provider_domain,provider_integration_id,
    paystack_customer_code,bank_slug,status,provider_create_started_at)
    VALUES($1,$2,$3,$4,'test',$5,$6,'test-bank','pending',CASE WHEN $7::boolean THEN now() END)`,[s.account,s.business,s.customer.id,consent,integration,s.code,started]);
  await rows(`INSERT INTO private.virtual_account_seed_snapshots(account_id,seed_first_name,seed_last_name,seed_source,verified_phone)
    VALUES($1,'Synthetic','Customer','profile',$2)`,[s.account,s.customer.phone]);
  return consent;
}
async function sender(s:Shop) {
  const id=randomUUID(), waba=String(++serial), phone=String(++serial);
  await rows(`INSERT INTO public.whatsapp_channels(id,country_code,phone_number,channel_type,provider,waba_id,phone_number_id,connection_method,connection_status,is_active)
    VALUES($1,'NG',$2,'shared','meta_cloud',$3,$4,'shared','active',true)`,[id,'+234806'+String(++serial).padStart(7,'0'),waba,phone]);
  await rows(`UPDATE public.businesses SET assigned_channel_id=$2,whatsapp_channel_id=NULL WHERE id=$1`,[s.business,id]);
  return {id,waba,phone};
}
type Sender=Awaited<ReturnType<typeof sender>>;
const scope=(s:Shop,w:Sender,phone=s.customer.phone)=>[s.account,s.business,s.customer.id,phone,integration,w.id,w.waba,w.phone];
async function active(s:Shop) {
  await rows(`UPDATE public.customer_virtual_accounts SET status='active',paystack_account_id=$2,account_number=$3,account_name='TEST ACCOUNT' WHERE id=$1`,[s.account,++serial,s.receiver]);
}
async function setup(started=true) {
  const a=await admin(),s=await shop();
  await enabledShop(a,s); const consent=await account(s,started),w=await sender(s);
  return {s,w,consent};
}
async function prompt(s:Shop,w:Sender) {
  const p=await service('svc_dva_ready_prompt',[...scope(s,w),null]);
  expect(p.status).toBe('pending');
  expect(await service('svc_dva_ready_prompt',[...scope(s,w),p.token])).toEqual(p);
  expect(await service('svc_dva_ready_prompt_done',[s.account,p.token])).toBe(true);
  return p;
}
const state=async(s:Shop)=>value('SELECT state r FROM private.dva_ready_notices_670 WHERE account_id=$1',[s.account]);

beforeAll(async()=>{
  db=new Client({connectionString:url});await db.connect();
  await rows('CREATE TABLE IF NOT EXISTS auth.sessions(id uuid PRIMARY KEY,user_id uuid NOT NULL,aal text NOT NULL)');
});
afterAll(async()=>{await db?.end();});

describe('M670 durable account-ready authority',()=>{
  it('has no initial intents, restricts access and rolls back/reapplies pristine catalog',async()=>{
    expect(await value('SELECT count(*)::int r FROM private.dva_ready_notices_670')).toBe(0);
    expect(await value('SELECT enabled r FROM private.dva_rollout_657 WHERE singleton')).toBe(false);
    for(const role of ['anon','authenticated','service_role']) {
      expect(await value("SELECT has_table_privilege($1,'private.dva_ready_notices_670','SELECT,INSERT,UPDATE,DELETE') r",[role])).toBe(false);
      expect(await value("SELECT has_function_privilege($1,'public.svc_dva_ready_dispatch(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid)','EXECUTE') r",[role])).toBe(role==='service_role');
    }
    await db.query(rollback);
    expect(await value("SELECT to_regclass('private.dva_ready_notices_670') IS NULL r")).toBe(true);
    await db.query(migration);
  });
  it('admits only original recoverable claim, consent, exact verified phone and channel',()=>scenario(async()=>{
    const {s,w}=await setup(false);
    expect(await service('svc_dva_ready_prompt',[...scope(s,w),null])).toEqual({status:'unavailable'});
    await rows('UPDATE public.customer_virtual_accounts SET provider_create_started_at=now() WHERE id=$1',[s.account]);
    expect(await service('svc_dva_ready_prompt',[...scope(s,w,'+2348000000000'),null])).toEqual({status:'unavailable'});
    expect(await service('svc_dva_ready_prompt',[...scope(s,{...w,waba:'99999'}),null])).toEqual({status:'unavailable'});
    await prompt(s,w);
    expect(await state(s)).toBe('pending');
  }));
  it('keeps one intent through pending, claim and active dispatch; never redispatches',()=>scenario(async()=>{
    const {s,w}=await setup();
    await prompt(s,w);
    expect(await service('svc_dva_ready_candidates',[integration,1])).toEqual([{account_id:s.account,business_id:s.business,customer_id:s.customer.id,phone:s.customer.phone}]);
    const claim=await service('svc_dva_ready_claim',scope(s,w));
    expect(claim).toMatchObject({status:'claimed',account_status:'pending'});
    expect(await service('svc_dva_ready_claim',scope(s,w))).toEqual({status:'unavailable'});
    expect(await service('svc_dva_ready_dispatch',[...scope(s,w),claim.token])).toEqual({status:'unavailable'});
    await active(s);
    expect(await service('svc_dva_ready_dispatch',[...scope(s,w),claim.token])).toMatchObject({status:'authorized',shop:'Synthetic Titan shop'});
    expect(await service('svc_dva_ready_finish',[s.account,claim.token,'sent','wamid.synthetic'])).toBe(true);
    expect(await state(s)).toBe('sent');
    expect(await service('svc_dva_ready_dispatch',[...scope(s,w),claim.token])).toEqual({status:'unavailable'});
    expect(await service('svc_dva_ready_finish',[s.account,claim.token,'pending',null])).toBe(false);
    expect(await service('svc_dva_ready_candidates',[integration,1])).toEqual([]);
  }));
  it('does not let worker overtake prompt; active transition can be handled inline once',()=>scenario(async()=>{
    const {s,w}=await setup();
    const p=await service('svc_dva_ready_prompt',[...scope(s,w),null]);
    expect(p.status).toBe('pending');
    expect(await service('svc_dva_ready_candidates',[integration,1])).toEqual([]);
    expect(await service('svc_dva_ready_claim',scope(s,w))).toEqual({status:'unavailable'});
    await active(s);
    const inline=await service('svc_dva_ready_prompt',[...scope(s,w),p.token]);
    expect(inline.status).toBe('inline');
    expect(await state(s)).toBe('claimed');
    expect(await service('svc_dva_ready_dispatch',[...scope(s,w),inline.token])).toMatchObject({status:'authorized'});
    expect(await service('svc_dva_ready_finish',[s.account,inline.token,'sent','wamid.inline'])).toBe(true);
    expect(await service('svc_dva_ready_prompt',[...scope(s,w),null])).toEqual({status:'notice'});
    expect(await service('svc_dva_ready_prompt',[...scope(s,w),p.token])).toEqual({status:'notice'});
    expect(await service('svc_dva_ready_candidates',[integration,1])).toEqual([]);
  }));
  it('releases an inline claim with proven no attempt and permits the later automatic notice',()=>scenario(async()=>{
    const {s,w}=await setup();await prompt(s,w);await active(s);
    const inline=await service('svc_dva_ready_prompt',[...scope(s,w),null]);
    expect(inline.status).toBe('inline');
    expect(await state(s)).toBe('claimed');
    expect(await service('svc_dva_ready_finish',[s.account,inline.token,'pending',null])).toBe(true);
    await rows(`UPDATE private.dva_ready_notices_670 SET next_check_at=clock_timestamp()-interval '1 second' WHERE account_id=$1`,[s.account]);
    const claim=await service('svc_dva_ready_claim',scope(s,w));
    expect(claim.status).toBe('claimed');expect(claim.token).not.toBe(inline.token);
    expect(await service('svc_dva_ready_dispatch',[...scope(s,w),inline.token])).toEqual({status:'unavailable'});
    expect(await service('svc_dva_ready_dispatch',[...scope(s,w),claim.token])).toMatchObject({status:'authorized'});
  }));
  it('denies pre-barrier withdrawal and a changed sender; post-barrier uncertainty cannot retry',()=>scenario(async()=>{
    const {s,w}=await setup();await prompt(s,w);await active(s);
    const c=await service('svc_dva_ready_claim',scope(s,w));
    const other=await sender(s);
    expect(await service('svc_dva_ready_dispatch',[...scope(s,w),c.token])).toEqual({status:'unavailable'});
    await rows('UPDATE public.businesses SET assigned_channel_id=$2,whatsapp_channel_id=NULL WHERE id=$1',[s.business,w.id]);
    await rows('SAVEPOINT before_withdraw');
    await rows(`INSERT INTO public.dva_consents(business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
      VALUES($1,$2,'withdraw','fixture',$3,$4,$5)`,[s.business,s.customer.id,evidence,s.customer.phone,randomUUID()]);
    expect(await service('svc_dva_ready_dispatch',[...scope(s,w),c.token])).toEqual({status:'unavailable'});
    await rows('ROLLBACK TO SAVEPOINT before_withdraw');
    expect(await service('svc_dva_ready_dispatch',[...scope(s,w),c.token])).toMatchObject({status:'authorized'});
    expect(await service('svc_dva_ready_finish',[s.account,c.token,'indeterminate',null])).toBe(true);
    expect(await service('svc_dva_ready_claim',scope(s,other))).toEqual({status:'unavailable'});
    expect(await state(s)).toBe('indeterminate');
  }));
  it('expires pre-dispatch claim and ignores stale token; permits bounded pending release',()=>scenario(async()=>{
    const {s,w}=await setup();await prompt(s,w);
    const c=await service('svc_dva_ready_claim',scope(s,w));
    await rows(`UPDATE private.dva_ready_notices_670 SET claim_until=clock_timestamp()-interval '1 second' WHERE account_id=$1`,[s.account]);
    const next=await service('svc_dva_ready_claim',scope(s,w));
    expect(next.status).toBe('claimed');expect(next.token).not.toBe(c.token);
    expect(await service('svc_dva_ready_finish',[s.account,c.token,'pending',null])).toBe(false);
    expect(await service('svc_dva_ready_finish',[s.account,next.token,'pending',null])).toBe(true);
    expect(await service('svc_dva_ready_candidates',[integration,1])).toEqual([]);
  }));
  it('terminalizes a review result and retains a later authenticated active lookup',()=>scenario(async()=>{
    const {s,w}=await setup();await prompt(s,w);
    const c=await service('svc_dva_ready_claim',scope(s,w));
    expect(await service('svc_dva_ready_finish',[s.account,c.token,'review',null])).toBe(true);
    expect(await state(s)).toBe('manual');
    expect(await value('SELECT terminal_reason r FROM private.dva_ready_notices_670 WHERE account_id=$1',[s.account])).toBe('review');
    expect(await service('svc_dva_ready_prompt',[...scope(s,w),null])).toEqual({status:'unavailable'});
    expect(await service('svc_dva_ready_candidates',[integration,1])).toEqual([]);
    await active(s);
    expect(await service('svc_dva_ready_prompt',[...scope(s,w),null])).toEqual({status:'active'});
  }));
  it('limits attempts and original claim age before making a pending promise',()=>scenario(async()=>{
    const {s,w}=await setup();
    await rows(`UPDATE public.customer_virtual_accounts SET provider_create_started_at=clock_timestamp()-interval '3 hours' WHERE id=$1`,[s.account]);
    expect(await service('svc_dva_ready_prompt',[...scope(s,w),null])).toEqual({status:'unavailable'});
    await rows(`UPDATE public.customer_virtual_accounts SET provider_create_started_at=clock_timestamp() WHERE id=$1`,[s.account]);
    await prompt(s,w);
    await rows('UPDATE private.dva_ready_notices_670 SET attempt_count=11 WHERE account_id=$1',[s.account]);
    const claim=await service('svc_dva_ready_claim',scope(s,w));
    expect(claim.status).toBe('claimed');
    expect(await service('svc_dva_ready_finish',[s.account,claim.token,'pending',null])).toBe(true);
    expect(await state(s)).toBe('manual');
    expect(await value('SELECT terminal_reason r FROM private.dva_ready_notices_670 WHERE account_id=$1',[s.account])).toBe('recovery_exhausted');
    expect(await service('svc_dva_ready_prompt',[...scope(s,w),null])).toEqual({status:'unavailable'});
  }));
  it('denies foreign account/customer/channel and original-consent mismatch, including composite FK scope',()=>scenario(async()=>{
    const {s,w}=await setup();const other=await shop();const otherConsent=await account(other);
    await prompt(s,w);await active(s);
    expect(await service('svc_dva_ready_claim',[...scope(other,w)])).toEqual({status:'unavailable'});
    await rows('SAVEPOINT wrong_consent');
    await expect(rows('UPDATE private.dva_ready_notices_670 SET consent_id=$2 WHERE account_id=$1',[s.account,otherConsent])).rejects.toThrow('foreign key constraint');
    await rows('ROLLBACK TO SAVEPOINT wrong_consent');
    const otherChannel=randomUUID();
    await rows(`INSERT INTO public.whatsapp_channels(id,country_code,phone_number,channel_type,business_id,provider,waba_id,phone_number_id,connection_method,connection_status,is_active)
      VALUES($1,'NG',$2,'dedicated',$3,'meta_cloud','6700001','6700002','waaiio_hosted','active',true)`,[otherChannel,'+234806'+String(++serial).padStart(7,'0'),other.business]);
    await rows('UPDATE public.businesses SET assigned_channel_id=$2 WHERE id=$1',[s.business,otherChannel]);
    expect(await service('svc_dva_ready_claim',scope(s,{id:otherChannel,waba:'6700001',phone:'6700002'}))).toEqual({status:'unavailable'});
    await rows('UPDATE public.businesses SET assigned_channel_id=$2 WHERE id=$1',[s.business,w.id]);
    const newConsent=randomUUID();
    await rows(`INSERT INTO public.dva_consents(id,business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
      VALUES($1,$2,$3,'agree','fixture',$4,$5,$6)`,[newConsent,s.business,s.customer.id,evidence,s.customer.phone,randomUUID()]);
    await rows('UPDATE public.customer_virtual_accounts SET consent_id=$2 WHERE id=$1',[s.account,newConsent]);
    expect(await service('svc_dva_ready_claim',scope(s,w))).toEqual({status:'unavailable'});
  }));
  it('serializes concurrent admissions and dispatches; refuses rollback of durable history',async()=>{
    // The final fixture is committed only in this dedicated disposable clone
    // so independent service connections can exercise real transaction locks.
    await db.query('BEGIN');
    const {s,w}=await setup();
    await db.query('COMMIT');
    const second=new Client({connectionString:url});await second.connect();
    const third=new Client({connectionString:url});await third.connect();
    const call=async(client:Client,name:string,args:unknown[])=>{
      await client.query('BEGIN');
      try {
        await client.query('SET LOCAL ROLE service_role');
        const result=await client.query(`SELECT public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) r`,args);
        await client.query('COMMIT');return result.rows[0].r;
      } catch(error) { await client.query('ROLLBACK');throw error; }
    };
    try {
      const prompts=await Promise.all([call(second,'svc_dva_ready_prompt',[...scope(s,w),null]),call(third,'svc_dva_ready_prompt',[...scope(s,w),null])]);
      expect(prompts.map(p=>p.status).sort()).toEqual(['pending','unavailable']);
      const first=prompts.find(p=>p.status==='pending');
      expect(await call(second,'svc_dva_ready_prompt_done',[s.account,first.token])).toBe(true);
      await active(s);
      const claim=await call(second,'svc_dva_ready_claim',scope(s,w));
      expect(claim.status).toBe('claimed');
      const pid=(await third.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      async function contested(scenarioShop:Shop, pin:Sender, claimToken:string, mutate:()=>Promise<unknown>) {
        await second.query('BEGIN');
        const checkLock=async()=>{
          for(let i=0;i<100;i++) {
            if(await value("SELECT wait_event_type='Lock' r FROM pg_stat_activity WHERE pid=$1",[pid])) return;
            await new Promise(resolve=>setTimeout(resolve,10));
          }
          throw Error('Expected contested transaction to wait on a held authority lock');
        };
        try {
          await mutate();
          const dispatch=call(third,'svc_dva_ready_dispatch',[...scope(scenarioShop,pin),claimToken]);
          await checkLock();
          await second.query('COMMIT');
          return await dispatch;
        } catch(error) { await second.query('ROLLBACK');throw error; }
      }
      expect(await contested(s,w,claim.token,()=>second.query('UPDATE auth.users SET phone=$2 WHERE id=$1',[s.customer.id,'2348999999999']))).toEqual({status:'unavailable'});
      await rows('UPDATE auth.users SET phone=$2 WHERE id=$1',[s.customer.id,s.customer.phone.slice(1)]);
      const other=await sender(s);
      await rows('UPDATE public.businesses SET assigned_channel_id=$2 WHERE id=$1',[s.business,w.id]);
      expect(await contested(s,w,claim.token,()=>second.query('UPDATE public.businesses SET assigned_channel_id=$2 WHERE id=$1',[s.business,other.id]))).toEqual({status:'unavailable'});
      await rows('UPDATE public.businesses SET assigned_channel_id=$2 WHERE id=$1',[s.business,w.id]);
      const dispatches=await Promise.all([call(second,'svc_dva_ready_dispatch',[...scope(s,w),claim.token]),call(third,'svc_dva_ready_dispatch',[...scope(s,w),claim.token])]);
      expect(dispatches.map(d=>d.status).sort()).toEqual(['authorized','unavailable']);
      expect(await state(s)).toBe('dispatched');
      expect(await call(third,'svc_dva_ready_claim',scope(s,w))).toEqual({status:'unavailable'});
      await rows(`UPDATE private.dva_ready_notices_670 SET claim_until=clock_timestamp()-interval '1 second' WHERE account_id=$1`,[s.account]);
      expect(await call(second,'svc_dva_ready_candidates',[integration,1])).toEqual([]);
      expect(await state(s)).toBe('indeterminate');
      const next={...s,customer:await user(),account:randomUUID(),code:'CUS_M670'+(++serial),receiver:'1234'+serial};
      await paid(next);await account(next);
      const pp=await call(second,'svc_dva_ready_prompt',[...scope(next,w),null]);expect(pp.status).toBe('pending');
      await call(second,'svc_dva_ready_prompt_done',[next.account,pp.token]);
      await active(next);const pc=await call(second,'svc_dva_ready_claim',scope(next,w));expect(pc.status).toBe('claimed');
      expect(await contested(next,w,pc.token,async()=>{
        await second.query('SET LOCAL ROLE service_role');
        const wd=await second.query('SELECT public.svc_dva_withdraw($1,$2,$3,$4,$5,$6) r',[next.business,next.customer.id,next.customer.phone,'fixture',evidence,randomUUID()]);
        expect(wd.rows[0].r).toEqual({status:'withdrawn'});
      })).toEqual({status:'unavailable'});
      await expect(db.query(rollback)).rejects.toThrow('M670 notice history exists');
      await db.query('ROLLBACK');
      expect(await state(s)).toBe('indeterminate');
    } finally { await second.end();await third.end(); }
  });

});
