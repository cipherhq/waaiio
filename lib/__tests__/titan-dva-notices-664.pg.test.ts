/** M663 notice-state authority against disposable PostgreSQL 17. No provider or email calls. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.TITAN_DVA_664_TEST_DATABASE_URL;
if (!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname)
  || new URL(url).pathname !== '/waaiio_titan_dva_664_test') throw Error('Dedicated disposable PostgreSQL 17 required for M663');
let db: Client;
let serial = 663100;
const integration = 66301;
const migration = readFileSync('supabase/migrations/664_titan_dva_notice_authority.sql','utf8');
const rollback = readFileSync('docs/ops/664-titan-dva-notice-authority-rollback.sql','utf8');
const rows = async (q: string, args: unknown[] = [], c = db) => (await c.query(q,args)).rows;
const one = async (q: string, args: unknown[] = [], c = db) => (await rows(q,args,c))[0];
const scalar = async (q: string,args: unknown[] = [],c = db) => (await one(q,args,c))?.r;
async function service(q: string,args: unknown[] = [],c = db) {
  await c.query('SET ROLE service_role');
  try { return await scalar(q,args,c); } finally { await c.query('RESET ROLE'); }
}
const enable = () => rows("UPDATE private.dva_rollout_657 SET enabled=true,provider_certified=true,provider_domain='test',provider_integration_id=$1 WHERE singleton",[integration]);
const disable = () => rows('UPDATE private.dva_rollout_657 SET enabled=false WHERE singleton');
type Shop = { business: string; customer: string; owner: string; account: string; code: string; receiver: string };
type Late = { shop: Shop; recordId: string; transferId: string; paymentId: string };
async function order(s: Shop,amount: number,status='pending',age='1 minute') {
  return (await one(`INSERT INTO public.orders(business_id,user_id,total_amount,status,reference_code,created_at)
    VALUES($1,$2,$3,$4,$5,now()-$6::interval) RETURNING id`,
  [s.business,s.customer,amount,status,randomUUID().slice(0,8),age])).id as string;
}
async function fixture(): Promise<Late> {
  const id = ++serial;
  const s = { business:randomUUID(),customer:randomUUID(),owner:randomUUID(),account:randomUUID(),
    code:`CUS_m663${id}`,receiver:`1234${id}` };
  const consent = randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2),($3,$4)',[s.owner,`${s.owner}@m663.test`,s.customer,`${s.customer}@m663.test`]);
  await rows("UPDATE public.profiles SET first_name='Fixture',last_name='Customer' WHERE id=$1",[s.customer]);
  await rows(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,country_code,status,subscription_tier,payout_mode,payment_gateway)
    VALUES($1,$2,'Titan notice fixture',$1::uuid::text,'Address','Lagos',$3,'NG','active','free','platform_managed','paystack')`,[s.business,s.owner,`1555${id}`]);
  await rows('INSERT INTO private.dva_shop_enrollment_657(business_id,enabled) VALUES($1,true)',[s.business]);
  await rows(`INSERT INTO public.payout_accounts(business_id,gateway,bank_code,account_number,account_name,verified_at)
    VALUES($1,'paystack','044','1234567890','Merchant',now())`,[s.business]);
  await rows('INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email) VALUES($1,$2,$3)',
    [s.customer,s.business,`${s.customer}@m663.test`]);
  await rows(`INSERT INTO public.dva_consents(id,business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
    VALUES($1,$2,$3,'agree','fixture',$4,'+2348000000663',$5)`,[consent,s.business,s.customer,'a'.repeat(64),randomUUID()]);
  await rows(`INSERT INTO public.customer_virtual_accounts(id,business_id,customer_id,consent_id,provider_domain,provider_integration_id,
    paystack_customer_code,paystack_account_id,account_number,bank_slug,account_name,status,provider_create_started_at)
    VALUES($1,$2,$3,$4,'test',$5,$6,$7,$8,'test-bank','TEST ACCOUNT','active',now())`,
    [s.account,s.business,s.customer,consent,integration,s.code,id,s.receiver]);
  await rows(`INSERT INTO private.virtual_account_seed_snapshots(account_id,seed_first_name,seed_last_name,seed_source,verified_phone)
    VALUES($1,'Fixture','Customer','profile','+2348000000663')`,[s.account]);
  await rows(`INSERT INTO public.payments(business_id,user_id,order_id,amount,currency,gateway,gateway_reference,status,finalization_completed_at)
    VALUES($1,$2,$3,80,'NGN','paystack',$4,'success',now())`,[s.business,s.customer,await order(s,80,'confirmed','30 days'),randomUUID()]);
  await enable();
  const closed = await order(s,200,'cancelled');
  const event = `paystack-dva-charge-test-${integration}-${id}`;
  const claim = await service('SELECT public.claim_webhook_event($1,$2,$3) r',[event,'paystack','charge.success']);
  const receipt = await service(`SELECT public.svc_dva_record_verified_transfer($1,$2,'test',$3,$4,$5,$6,$7,20000,137,clock_timestamp()) r`,
    [event,claim.claim_token,integration,id,`m663-source-${id}`,s.code,s.receiver]);
  const applied = await service('SELECT public.svc_dva_apply_verified_transfer($1) r',[receipt.transfer_id]);
  expect(applied).toMatchObject({status:'late',order_id:closed});
  const record = await one('SELECT id,payment_id FROM public.late_payments WHERE id=$1',[applied.late_payment_id]);
  return { shop:s,recordId:record.id,transferId:receipt.transfer_id,paymentId:record.payment_id };
}
const dashboard = (f: Late,c=db) => service('SELECT public.svc_dva_notice_dashboard($1) r',[f.recordId],c);
const claim = (f: Late,which: 'w11a' | 'w11b',enabled=true,c=db) =>
  service("SELECT public.svc_dva_notice_claim($1,$2,'test',$3,$4) r",[f.recordId,which,integration,enabled],c);
const dispatch = (f: Late,which:string,token:string) =>
  service('SELECT public.svc_dva_notice_dispatch($1,$2,$3) r',[f.recordId,which,token]);
const stamp = (f: Late,which:string,token:string) =>
  service('SELECT public.svc_dva_notice_stamp($1,$2,$3) r',[f.recordId,which,token]);
const notice = (f: Late) => one('SELECT * FROM public.dva_late_notices WHERE late_payment_id=$1',[f.recordId]);

/**
 * Fixture models the exact committed M662/L7 terminal evidence. The future
 * standard late-refund start authority is not part of M663. Only this fixture
 * links the standard refund to the late record with both predecessor L7 guards
 * paused inside a transaction; M663's actual refund trigger remains active.
 */
async function verifiedReturn(f: Late,amountKobo=20000,chargeBearer='shop') {
  const ledgerId=randomUUID(), refundId=randomUUID();
  await rows(`INSERT INTO public.virtual_account_refunds(id,transfer_id,business_id,request_id,purpose,amount_kobo,charge_kobo,
    charge_bearer,provider_domain,provider_integration_id,initiated_by,initiated_by_role,reason)
    VALUES($1,$2,$3,$4,'late',$5,137,$6,'test',$7,$8,'admin','M663 exact returned fixture')`,
    [ledgerId,f.transferId,f.shop.business,randomUUID(),amountKobo,chargeBearer,integration,f.shop.owner]);
  await db.query('BEGIN');
  try {
    // M601 intentionally refuses L7 late-return starts until the separate
    // authority is built. Suspend only its two triggers in this rolled-back
    // or committed local fixture, not the M662 refund-ledger guard.
    await db.query('ALTER TABLE public.refunds DISABLE TRIGGER guard_late_payment_refund_601');
    await rows(`INSERT INTO public.refunds(id,payment_id,business_id,amount,status,gateway,reason,refund_type,initiated_by,initiated_by_role,
      provider_refund_id,provider_status,finalized_at)
      VALUES($1,$2,$3,$4,'success','paystack','Fixture','full',$5,'admin',$6,'processed',now())`,
      [refundId,f.paymentId,f.shop.business,amountKobo/100,f.shop.owner,String(++serial)]);
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
    await db.query('ALTER TABLE public.refunds ENABLE TRIGGER guard_late_payment_refund_601');
    await db.query('ALTER TABLE public.late_payments DISABLE TRIGGER late_payment_record_guard_601');
    await rows("UPDATE public.late_payments SET refund_id=$1,state='refunded' WHERE id=$2",[refundId,f.recordId]);
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
    await db.query('ALTER TABLE public.late_payments ENABLE TRIGGER late_payment_record_guard_601');
    await db.query('COMMIT');
  } catch(error) { await db.query('ROLLBACK'); throw error; }
  const returnedAt = new Date().toISOString();
  await rows(`UPDATE public.virtual_account_refunds SET refund_id=$1,state='returned',provider_status='processed',
    paystack_refund_id=$2,returned_at=$3 WHERE id=$4`,[refundId,String(++serial),returnedAt,ledgerId]);
  return returnedAt;
}

beforeAll(async () => {
  db = new Client({ connectionString:url }); await db.connect();
  const config={fee_policy_enabled:true,pricing_tiers:{free:{feePercentage:3,feeFlat:0},growth:{feePercentage:2,feeFlat:0},business:{feePercentage:1,feeFlat:0}},category_fee_rates:{ordering:{feePercentage:2.5}}};
  await rows('INSERT INTO public.platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify(config)]);
});
afterAll(async () => { await disable(); await db.end(); });

describe('M663 durable late account-number notices',()=>{
  it('permits only service authority and restores pristine predecessor on rollback',async()=>{
    for(const role of ['anon','authenticated','service_role']) {
      for(const fn of ['public.svc_dva_notice_dashboard(uuid)','public.svc_dva_notice_claim(uuid,text,text,bigint,boolean)',
        'public.svc_dva_notice_dispatch(uuid,text,uuid)','public.svc_dva_notice_stamp(uuid,text,uuid)',
        'public.svc_dva_notice_candidates(integer,boolean)','public.svc_dva_w30_list(integer)'])
        expect(await scalar('SELECT has_function_privilege($1,$2,\'EXECUTE\') r',[role,fn])).toBe(role==='service_role');
      expect(await scalar("SELECT has_table_privilege($1,'private.dva_notice_claims_663','SELECT,INSERT,UPDATE,DELETE') r",[role])).toBe(false);
    }
    await db.query(rollback);
    expect(await scalar("SELECT to_regprocedure('public.svc_dva_notice_dashboard(uuid)') IS NULL r")).toBe(true);
    await db.query(migration);
  });

  it('creates W30 once with the late row and the dashboard alert atomically, never a legacy notice',async()=>{
    const f=await fixture();const initial=await notice(f);
    expect(initial.w30_created_at).toBeTruthy();
    expect(initial.w11b_due_at).toBeNull();
    const c=new Client({connectionString:url});await c.connect();
    try {
      const results=await Promise.all([dashboard(f),dashboard(f,c)]);
      expect(results[0].status).toBe('told_dashboard');
      expect(results[1].alert_id).toBe(results[0].alert_id);
    } finally {await c.end();}
    expect(await scalar("SELECT count(*)::int r FROM public.alerts WHERE business_id=$1 AND metadata->>'dva_late_id'=$2",[f.shop.business,f.recordId])).toBe(1);
    expect(await notice(f)).toMatchObject({w22b_attempts:1,w22b_sent_at:expect.any(Date),w22b_alert_id:expect.any(String)});
    expect(await service("SELECT public.svc_late_payment_claim_notice($1,'shop') r",[f.recordId])).toMatchObject({status:'not_eligible'});
    expect(await service('SELECT public.svc_late_payment_claim_customer_notice($1) r',[f.recordId])).toMatchObject({status:'not_eligible'});
  });

  it('requires approved email enablement and active matching staging authority before any claim',async()=>{
    const f=await fixture();await dashboard(f);
    expect(await claim(f,'w11a',false)).toEqual({status:'unavailable'});
    await disable();
    expect(await claim(f,'w11a')).toEqual({status:'unavailable'});
    expect(await notice(f)).toMatchObject({w11a_attempts:0,w11a_claimed_at:null});
    await enable();
  });

  it('allows only one concurrent claim and one dispatch for the exact verified email',async()=>{
    const f=await fixture();await dashboard(f);
    const c=new Client({connectionString:url});await c.connect();
    try {
      const results=await Promise.all([claim(f,'w11a',true),claim(f,'w11a',true,c)]);
      expect(results.map(x=>x.status).sort()).toEqual(['claimed','in_progress']);
      const token=results.find(x=>x.status==='claimed').token;
      expect(await stamp(f,'w11a',token)).toBe(false);
      expect(await dispatch(f,'w11a',randomUUID())).toEqual({status:'unavailable'});
      expect(await dispatch(f,'w11a',token)).toMatchObject({status:'authorized',email:`${f.shop.customer}@m663.test`,amount_kobo:20000});
      expect(await dispatch(f,'w11a',token)).toEqual({status:'unavailable'});
      expect(await stamp(f,'w11a',token)).toBe(true);
      expect(await claim(f,'w11a')).toEqual({status:'already_sent'});
    } finally {await c.end();}
  });

  it('never creates W11b due solely from marking a record closed by hand',async()=>{
    const f=await fixture();await dashboard(f);
    await rows("UPDATE public.late_payments SET state='closed_by_hand',close_result='money_returned',closed_at=now() WHERE id=$1",[f.recordId]);
    expect(await claim(f,'w11a')).toEqual({status:'resolved_first'});
    expect(await claim(f,'w11b')).toEqual({status:'not_eligible'});
    expect((await notice(f)).w11b_due_at).toBeNull();
  });

  it('settles W11a as resolved-first before claiming W11b on exact verified full late return',async()=>{
    const f=await fixture();const returnedAt=await verifiedReturn(f);
    expect(new Date((await notice(f)).w11b_due_at).getTime()).toBe(new Date(returnedAt).getTime());
    expect(await claim(f,'w11b')).toEqual({status:'in_progress'});
    expect(await claim(f,'w11a')).toEqual({status:'resolved_first'});
    const b=await claim(f,'w11b');
    expect(b.status).toBe('claimed');
    expect(await dispatch(f,'w11b',b.token)).toMatchObject({status:'authorized',amount_kobo:20000});
    expect(await stamp(f,'w11b',b.token)).toBe(true);
    expect(await notice(f)).toMatchObject({w11a_outcome:'resolved_first',w11b_outcome:'sent'});
  });

  it('waits for in-flight W11a despite a verified return and only then permits W11b',async()=>{
    const f=await fixture();await dashboard(f);
    const a=await claim(f,'w11a');expect(a.status).toBe('claimed');
    expect(await dispatch(f,'w11a',a.token)).toMatchObject({status:'authorized'});
    await verifiedReturn(f);
    expect(await claim(f,'w11a')).toEqual({status:'in_progress'});
    expect(await claim(f,'w11b')).toEqual({status:'in_progress'});
    expect((await notice(f)).w11a_outcome).toBeNull();
    expect(await stamp(f,'w11a',a.token)).toBe(true);
    expect((await claim(f,'w11b')).status).toBe('claimed');
  });

  it('reclaims only after the hour, and late accepted stamp replaces resolved-first truthfully',async()=>{
    const f=await fixture();await dashboard(f);
    const a=await claim(f,'w11a');await dispatch(f,'w11a',a.token);
    await rows("UPDATE public.dva_late_notices SET w11a_claimed_at=now()-interval '2 hours' WHERE late_payment_id=$1",[f.recordId]);
    await verifiedReturn(f);
    expect(await claim(f,'w11a')).toEqual({status:'resolved_first'});
    expect(await stamp(f,'w11a',a.token)).toBe(true);
    expect((await notice(f)).w11a_outcome).toBe('sent');
  });

  it('expires old claims and never makes W11b due from a partial or customer-charge return',async()=>{
    const f=await fixture();await dashboard(f);
    await rows("UPDATE public.dva_late_notices SET w11a_due_at=now()-interval '25 hours' WHERE late_payment_id=$1",[f.recordId]);
    expect(await claim(f,'w11a')).toEqual({status:'expired'});
    await verifiedReturn(f,19863,'customer');
    expect((await notice(f)).w11b_due_at).toBeNull();
  });

  it('refuses to roll back durable notice history',async()=>{
    await disable();
    await expect(db.query(rollback)).rejects.toThrow('M663 rollback requires inactive notice authority');
    await db.query('ROLLBACK');
  });
});
