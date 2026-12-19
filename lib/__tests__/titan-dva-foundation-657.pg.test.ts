/** M657 isolated Stage 1 DVA admission, consent and provider dispatch proof. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url=process.env.TITAN_DVA_657_TEST_DATABASE_URL;
if (!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/waaiio_titan_dva_657_test') throw Error('Dedicated disposable PostgreSQL17 required');
let db:Client;
const digest=()=>randomBytes(32).toString('hex');
const rows=async(sql:string,args:unknown[]=[],c=db)=>(await c.query(sql,args)).rows;
const val=async(sql:string,args:unknown[]=[],c=db)=>(await rows(sql,args,c))[0]?.r;
async function role(roleName:string,sql:string,args:unknown[]=[],c=db){await c.query(`SET ROLE ${roleName}`);try{return await val(sql,args,c);}finally{await c.query('RESET ROLE');}}
const api=async(name:string,args:unknown[],c=db)=>role('service_role',`SELECT public.svc_dva_${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) r`,args,c);
const migration=readFileSync('supabase/migrations/657_titan_dva_foundation.sql','utf8');
const rollback=readFileSync('docs/ops/657-titan-dva-foundation-rollback.sql','utf8');
let phoneSerial=100000;
async function user(){
  const id=randomUUID(),phone='+234801'+String(phoneSerial++).padStart(7,'0');
  await rows('INSERT INTO auth.users(id,email,email_confirmed_at,phone,phone_confirmed_at) VALUES($1,$2,now(),$3,now())',[id,id+'@example.com',phone.slice(1)]);
  return {id,phone,email:id+'@example.com'};
}
async function shop(){
  const id=randomUUID(),owner=await user();
  await rows("INSERT INTO businesses(id,owner_id,name,slug,address,city,phone,country_code,status,category,subscription_tier,payment_gateway,payout_mode,bot_code) VALUES($1,$2,'DVA Shop',$1::uuid::text,'Address','City',$3,'NG','active','restaurant','growth','paystack','platform_managed',$4)",[id,owner.id,owner.phone,'D'+id.replace(/-/g,'').slice(0,16).toUpperCase()]);
  await rows("INSERT INTO payout_accounts(business_id,gateway,bank_code,account_number,account_name,verified_at) VALUES($1,'paystack','044','1234567890','Merchant',now())",[id]);
  await rows('INSERT INTO private.dva_shop_enrollment_657(business_id,enabled) VALUES($1,true)',[id]);
  return id;
}
async function paidOrder(b:string,u:string){
  const order=(await rows("INSERT INTO orders(business_id,user_id,reference_code,total_amount) VALUES($1,$2,$3,100) RETURNING id",[b,u,randomUUID().slice(0,8)]))[0].id;
  await rows("INSERT INTO payments(business_id,order_id,user_id,amount,currency,gateway,gateway_reference,status,finalization_completed_at) VALUES($1,$2,$3,100,'NGN','paystack',$4,'success',now())",[b,order,u,'dva-fixture-'+randomUUID()]);
}
const enable=()=>rows("UPDATE private.dva_rollout_657 SET enabled=true,provider_certified=true,provider_domain='test',provider_integration_id=1853522 WHERE singleton");
const disable=()=>rows('UPDATE private.dva_rollout_657 SET enabled=false WHERE singleton');
async function challenge(b:string,u:Awaited<ReturnType<typeof user>>,email=u.email){
 const hash=digest(),j=await api('issue_email_challenge',[b,u.id,u.phone,email,hash]);expect(j.status).toBe('issued');
 expect(await api('verify_email_challenge',[b,u.id,u.phone,j.challenge_id,hash])).toEqual({status:'verified'});
 return j.challenge_id as string;
}
const begin=(b:string,u:Awaited<ReturnType<typeof user>>,ch:string,c=db)=>api('begin',[b,u.id,u.phone,ch,'Ada','Obi','v1',digest(),'wamid-'+randomUUID()],c);
async function enrolled(){await enable();const b=await shop(),u=await user();await paidOrder(b,u.id);const j=await begin(b,u,await challenge(b,u));expect(j.status).toBe('created');return {b,u,account:j.account_id as string};}
const claim=(b:string,u:Awaited<ReturnType<typeof user>>,account:string,c=db)=>api('claim_provider_create',[b,u.id,account,u.phone],c);
const providerCode=()=> 'CUS_'+randomBytes(10).toString('hex');
const record=(b:string,u:Awaited<ReturnType<typeof user>>,account:string,code:string)=>api('record_customer',[b,u.id,account,code,u.email,u.phone]);
const assignment=(b:string,u:Awaited<ReturnType<typeof user>>,account:string,code:string,id:number,number:string,domain='test',integration=1853522,bank='test-bank')=>api('record_assignment',[b,u.id,account,domain,integration,code,id,number,bank,'TEST-MANAGED-ACCOUNT']);

describe('M657 Titan DVA foundation',()=>{
 beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();expect(Number(await val("SELECT current_setting('server_version_num') r"))).toBeGreaterThanOrEqual(170000);await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');});
 afterAll(async()=>{await disable();await db.end();});
 it('installs inert, closes raw tables and exposes service-only RPCs with strict search paths, and pristine rollback succeeds',async()=>{
  expect(await val('SELECT enabled r FROM private.dva_rollout_657')).toBe(false);
  for(const t of ['private.dva_rollout_657','private.dva_shop_enrollment_657','private.dva_customer_allocations_657','private.dva_email_challenges_657','public.dva_consents','public.customer_virtual_accounts','private.virtual_account_seed_snapshots']){
   expect(await val('SELECT relrowsecurity r FROM pg_class WHERE oid=$1::regclass',[t])).toBe(true);
   for(const r of ['anon','authenticated','service_role'])for(const p of ['SELECT','INSERT','UPDATE','DELETE'])expect(await val('SELECT has_table_privilege($1,$2,$3) r',[r,t,p])).toBe(false);
  }
  const functions=await rows("SELECT n.nspname,p.proname,p.prosecdef,p.proconfig,p.oid::regprocedure::text signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE (n.nspname='private' AND p.proname LIKE 'dva%657') OR (n.nspname='public' AND p.proname LIKE 'svc_dva_%')");
  expect(functions).toHaveLength(22);
  for(const f of functions){expect(f.proconfig).toEqual(['search_path=""']);for(const r of ['anon','authenticated'])expect(await val("SELECT has_function_privilege($1,$2,'EXECUTE') r",[r,f.signature])).toBe(false);}
  await expect(role('anon','SELECT public.svc_dva_eligibility(NULL,NULL) r')).rejects.toMatchObject({code:'42501'});
  await db.query(rollback);expect(await val("SELECT to_regclass('public.customer_virtual_accounts') IS NULL r")).toBe(true);await db.query(migration);
 });
 it('denies disabled, unpaid, BYO, wrong country, wrong gateway, unverified payout and unenrolled business',async()=>{
  const b=await shop(),u=await user();expect(await api('eligibility',[b,u.id])).toEqual({available:false});await enable();expect(await api('eligibility',[b,u.id])).toEqual({available:false});await paidOrder(b,u.id);expect(await api('eligibility',[b,u.id])).toEqual({available:true});
  await rows("UPDATE businesses SET payout_mode='direct_split' WHERE id=$1",[b]);expect(await api('eligibility',[b,u.id])).toEqual({available:false});await rows("UPDATE businesses SET payout_mode='platform_managed',payment_gateway='stripe' WHERE id=$1",[b]);expect(await api('eligibility',[b,u.id])).toEqual({available:true});await db.query('BEGIN');try{await rows("UPDATE countries SET is_active=false WHERE code='NG'");expect(await api('eligibility',[b,u.id])).toEqual({available:false});}finally{await db.query('ROLLBACK');}await rows("UPDATE businesses SET payment_gateway='paystack',country_code='US' WHERE id=$1",[b]);expect(await api('eligibility',[b,u.id])).toEqual({available:false});await rows("UPDATE businesses SET country_code='NG' WHERE id=$1",[b]);await rows('UPDATE payout_accounts SET verified_at=NULL WHERE business_id=$1',[b]);expect(await api('eligibility',[b,u.id])).toEqual({available:false});await rows('UPDATE payout_accounts SET verified_at=now() WHERE business_id=$1',[b]);await rows('UPDATE private.dva_shop_enrollment_657 SET enabled=false WHERE business_id=$1',[b]);expect(await api('eligibility',[b,u.id])).toEqual({available:false});
 });
 it('auth confirmed email alone cannot grant DVA; OTP wrong phone, wrong shop, wrong customer, expiry and failed attempts denied',async()=>{
  await enable();const b=await shop(),other=await shop(),u=await user(),v=await user();await paidOrder(b,u.id);await paidOrder(other,u.id);
  expect((await begin(b,u,randomUUID())).status).toBe('verification_required');const hash=digest();const j=await api('issue_email_challenge',[b,u.id,u.phone,u.email,hash]);expect(j.status).toBe('issued');
  expect((await api('verify_email_challenge',[b,v.id,v.phone,j.challenge_id,hash])).status).not.toBe('verified');expect((await api('verify_email_challenge',[b,u.id,v.phone,j.challenge_id,hash])).status).not.toBe('verified');expect((await api('verify_email_challenge',[other,u.id,u.phone,j.challenge_id,hash])).status).toBe('invalid');
  for(let i=0;i<5;i++)expect((await api('verify_email_challenge',[b,u.id,u.phone,j.challenge_id,digest()])).status).toBe('invalid');expect((await api('verify_email_challenge',[b,u.id,u.phone,j.challenge_id,hash])).status).toBe('invalid');
  const j2=await api('issue_email_challenge',[b,u.id,u.phone,u.email,hash]);await rows("UPDATE private.dva_email_challenges_657 SET issued_at=now()-interval '20min',expires_at=now()-interval '10min' WHERE id=$1",[j2.challenge_id]);expect((await api('verify_email_challenge',[b,u.id,u.phone,j2.challenge_id,hash])).status).toBe('invalid');
 });
 it('one first-shop allocation wins concurrent opt-ins and retry does not authorize a second create',async()=>{
  await enable();const a=await shop(),b=await shop(),u=await user();await paidOrder(a,u.id);await paidOrder(b,u.id);
  const ch1=await challenge(a,u),ch2=await challenge(b,u);const c=new Client({connectionString:url});await c.connect();try{
   const res=await Promise.all([begin(a,u,ch1),begin(b,u,ch2,c)]);expect(res.map(x=>x.status).sort()).toEqual(['created','ineligible']);const winner=res[0].status==='created'?a:b,loser=winner===a?b:a;
   expect((await begin(winner,u,winner===a?ch1:ch2)).status).toBe('existing');expect(await api('eligibility',[loser,u.id])).toEqual({available:false});expect(await val('SELECT count(*)::int r FROM public.customer_virtual_accounts WHERE customer_id=$1',[u.id])).toBe(1);
   expect(await api('read_account',[loser,u.id,u.phone])).toEqual({status:'ineligible'});
  }finally{await c.end();}
 });
 it('different profiles cannot reserve the same verified provider email in two different shops',async()=>{
  await enable();const a=await shop(),b=await shop(),u=await user(),v=await user();await paidOrder(a,u.id);await paidOrder(b,v.id);
  const first=await challenge(a,u),second=await challenge(b,v,u.email);expect((await begin(a,u,first)).status).toBe('created');expect((await begin(b,v,second)).status).toBe('ineligible');
 });
 it('global reservation capacity is atomic even when provider status is unknown',async()=>{
  await enable();const a=await shop(),b=await shop(),u=await user(),v=await user();await paidOrder(a,u.id);await paidOrder(b,v.id);
  const ch1=await challenge(a,u),ch2=await challenge(b,v);await rows('UPDATE private.dva_rollout_657 SET integration_limit=(SELECT count(*)+1 FROM public.customer_virtual_accounts WHERE provider_deactivated_at IS NULL)');
  const c=new Client({connectionString:url});await c.connect();try{const result=await Promise.all([begin(a,u,ch1),begin(b,v,ch2,c)]);expect(result.map(x=>x.status).sort()).toEqual(['created','limited']);}finally{await c.end();await rows('UPDATE private.dva_rollout_657 SET integration_limit=1000');}
 });
 it('strict source customer and domain, one provider create claim, scoped active reads, immutable account id',async()=>{
  const {b,u,account}=await enrolled(),code=providerCode();
  expect((await claim(b,u,account)).status).toBe('unavailable');expect((await api('record_customer',[b,u.id,account,code,'wrong@example.com',u.phone])).status).toBe('review');expect((await record(b,u,account,code)).status).toBe('recorded');
  const c=new Client({connectionString:url});await c.connect();try{expect((await Promise.all([claim(b,u,account),claim(b,u,account,c)])).map(x=>x.status).sort()).toEqual(['claimed','unavailable']);}finally{await c.end();}
  expect((await assignment(b,u,account,code,12310001,'1030000001','live')).status).toBe('review');expect((await assignment(b,u,account,code,12310001,'1030000001','test',999)).status).toBe('review');expect((await assignment(b,u,account,code,12310001,'1030000001')).status).toBe('active');expect(await api('read_account',[b,u.id,u.phone])).toMatchObject({status:'active',account_number:'1030000001'});expect((await assignment(b,u,account,code,12310001,'1030000002')).status).toBe('review');
  await rows('UPDATE private.dva_rollout_657 SET provider_integration_id=999');try{expect(await api('read_account',[b,u.id,u.phone])).toEqual({status:'ineligible'});expect(await api('eligibility',[b,u.id])).toEqual({available:false});}finally{await enable();}
 });
 it('withdrawal or disable fences new provider create and display but already dispatched assignment is preserved paused',async()=>{
  const {b,u,account}=await enrolled(),code=providerCode();expect((await record(b,u,account,code)).status).toBe('recorded');await disable();expect((await claim(b,u,account)).status).toBe('unavailable');await enable();expect((await claim(b,u,account)).status).toBe('claimed');
  await disable();const recovery=await api('reconcile_identity',[b,u.id,u.phone,account]);expect(recovery).toMatchObject({status:'pending',provider_domain:'test',paystack_customer_code:code});expect(recovery.provider_create_started_at).toBeTruthy();expect((await api('withdraw',[b,u.id,u.phone,'v1',digest(),'wamid-'+randomUUID()])).status).toBe('withdrawn');expect((await assignment(b,u,account,code,12310002,'1030000002')).status).toBe('paused');await enable();expect((await api('read_account',[b,u.id,u.phone])).account_number).toBeUndefined();
 });
 it('rollback refuses to erase real consent or reserved account history',async()=>{await disable();await expect(db.query(rollback)).rejects.toThrow('requires pristine disabled DVA authority');await db.query('ROLLBACK');});
});
