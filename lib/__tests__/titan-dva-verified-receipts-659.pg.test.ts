/** M658 receipt authority. Requires the dedicated disposable PostgreSQL 17 clone. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.TITAN_DVA_659_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname) ||
    new URL(url).pathname !== '/waaiio_titan_dva_659_test') {
  throw new Error('Dedicated disposable PostgreSQL 17 required for M658');
}

let db: Client;
let business: string;
let customer: string;
let accountId: string;
const integration = 900001;
const providerCode = 'CUS_titanreceipt658';
const receiver = '1230000658';
const paidAt = '2026-12-19T12:00:00Z';
const rows = async (query: string, args: unknown[] = []) => (await db.query(query, args)).rows;
const scalar = async (query: string, args: unknown[] = []) => (await rows(query, args))[0]?.r;
let sequence = 90000000;
const nextTx = () => ++sequence;
const eventId = (id: number) => `paystack-dva-charge-test-${integration}-${id}`;

async function asService<T>(fn: () => Promise<T>): Promise<T> {
  await db.query('SET LOCAL ROLE service_role');
  try { return await fn(); } finally { await db.query('RESET ROLE'); }
}

async function claim(id: number) {
  return asService(() => scalar('SELECT public.claim_webhook_event($1,$2,$3) r', [
    eventId(id), 'paystack', 'charge.success',
  ]));
}

type Overrides = {
  token?: string;
  event?: string;
  domain?: string;
  integration?: number;
  transaction?: number;
  reference?: string;
  customerCode?: string;
  receiver?: string;
  amount?: number;
  fee?: number;
};

async function receive(id: number, token: string, overrides: Overrides = {}) {
  const args = [
    overrides.event ?? eventId(id),
    overrides.token ?? token,
    overrides.domain ?? 'test',
    overrides.integration ?? integration,
    overrides.transaction ?? id,
    overrides.reference ?? `synthetic-dva-${id}`,
    overrides.customerCode ?? providerCode,
    overrides.receiver ?? receiver,
    overrides.amount ?? 1234500,
    overrides.fee ?? 12345,
    paidAt,
  ];
  return asService(() => scalar(
    'SELECT public.svc_dva_record_verified_transfer($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) r', args,
  ));
}

async function fixture() {
  business = randomUUID();
  customer = randomUUID();
  const owner = randomUUID();
  const consent = randomUUID();
  accountId = randomUUID();
  await db.query('INSERT INTO auth.users(id,email) VALUES ($1,$2),($3,$4)', [
    owner, `${owner}@m658.test`, customer, `${customer}@m658.test`,
  ]);
  await db.query(`INSERT INTO public.businesses
    (id,owner_id,name,slug,address,city,phone,country_code,status,subscription_tier,payout_mode)
    VALUES ($1,$2,'Titan fixture',$1::uuid::text,'Address','Lagos','15550000658','NG','active','free','platform_managed')`,
    [business,owner]);
  await db.query(`UPDATE private.dva_rollout_657 SET provider_domain='test',provider_integration_id=$1,
    provider_certified=true,enabled=false WHERE singleton`,[integration]);
  await db.query(`INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email)
    VALUES($1,$2,$3)`,[customer,business,`${customer}@m658.test`]);
  await db.query(`INSERT INTO public.dva_consents(id,business_id,customer_id,action,wording_version,
    wording_hash,phone,inbound_message_id) VALUES($1,$2,$3,'agree','fixture',$4,'+2348000000658',$5)`,
    [consent,business,customer,'a'.repeat(64),randomUUID()]);
  await db.query(`INSERT INTO public.customer_virtual_accounts
    (id,business_id,customer_id,consent_id,provider_domain,provider_integration_id,paystack_customer_code,
     paystack_account_id,account_number,bank_slug,account_name,status,provider_create_started_at)
    VALUES($1,$2,$3,$4,'test',$5,$6,1230658,$7,'test-bank','TEST-MANAGED-ACCOUNT','active',now())`,
    [accountId,business,customer,consent,integration,providerCode,receiver]);
}

beforeAll(async () => {
  db = new Client({ connectionString: url });
  await db.connect();
});
afterAll(async () => { await db.end(); });
beforeEach(async () => { await db.query('BEGIN'); await fixture(); });
afterEach(async () => { await db.query('ROLLBACK'); });

describe('M658 verified DVA receipt authority', () => {
  it('is default-deny: no direct browser or service-role table access and only the service RPC', async () => {
    const signature = 'public.svc_dva_record_verified_transfer(text,uuid,text,bigint,bigint,text,text,text,bigint,bigint,timestamptz)';
    expect(await scalar(`SELECT prosecdef AND proconfig = ARRAY['search_path=public, extensions'] r
      FROM pg_proc WHERE oid = $1::regprocedure`, [signature])).toBe(true);
    for (const role of ['anon','authenticated','service_role']) {
      for (const privilege of ['SELECT','INSERT','UPDATE','DELETE']) {
        expect(await scalar('SELECT has_table_privilege($1,$2,$3) r', [
          role, 'public.virtual_account_transfers', privilege,
        ])).toBe(false);
      }
      expect(await scalar('SELECT has_function_privilege($1,$2,$3) r', [role,signature,'EXECUTE']))
        .toBe(role === 'service_role');
    }
    expect(await scalar(`SELECT relrowsecurity r FROM pg_class
      WHERE oid='public.virtual_account_transfers'::regclass`)).toBe(true);
  });

  it('records a known credit even with rollout disabled, only as held review and no payment', async () => {
    const id = nextTx();
    const token = (await claim(id)).claim_token;
    const baseline = await scalar('SELECT count(*)::int r FROM public.payments WHERE business_id=$1', [business]);
    const result = await receive(id, token);
    expect(result).toMatchObject({status:'recorded',state:'internal_review'});
    const [receipt] = await rows('SELECT * FROM public.virtual_account_transfers WHERE id=$1',[result.transfer_id]);
    expect(receipt).toMatchObject({
      account_id: accountId, business_id: business, customer_id: customer,
      currency: 'NGN', custody_route: 'platform', review_reason: 'rollout_off',
      amount_kobo: '1234500', gateway_fee_kobo: '12345', receiver_last4: '0658',
    });
    expect(receipt.receiver_fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.values(receipt)).not.toContain(receiver);
    expect(await scalar('SELECT count(*)::int r FROM public.payments WHERE business_id=$1',[business])).toBe(baseline);
    expect(await scalar('SELECT status r FROM public.processed_webhook_events WHERE event_id=$1',[eventId(id)])).toBe('processing');
  });

  it('commits an eligible active-account receipt without creating a payment', async () => {
    await db.query("UPDATE private.dva_rollout_657 SET enabled=true WHERE singleton");
    await db.query("INSERT INTO private.dva_shop_enrollment_657(business_id,enabled) VALUES($1,true)",[business]);
    await db.query("INSERT INTO public.payout_accounts(business_id,gateway,bank_code,account_number,account_name,verified_at) VALUES($1,'paystack','044','1234567890','Merchant',now())",[business]);
    const [order] = await rows("INSERT INTO public.orders(business_id,user_id,reference_code,total_amount) VALUES($1,$2,$3,100) RETURNING id",[business,customer,randomUUID().slice(0,8)]);
    await db.query("INSERT INTO public.payments(business_id,order_id,user_id,amount,currency,gateway,gateway_reference,status,finalization_completed_at) VALUES($1,$2,$3,100,'NGN','paystack',$4,'success',now())",[business,order.id,customer,randomUUID()]);
    const id = nextTx();
    const result = await receive(id,(await claim(id)).claim_token);
    expect(result).toMatchObject({status:'recorded',state:'received'});
    expect(await scalar('SELECT review_reason r FROM public.virtual_account_transfers WHERE id=$1',[result.transfer_id])).toBeNull();
    expect(await scalar('SELECT count(*)::int r FROM public.payments WHERE business_id=$1',[business])).toBe(1);
  });

  it('deduplicates exact evidence and refuses a changed amount or reference without altering the receipt',async () => {
    const id = nextTx();
    const token = (await claim(id)).claim_token;
    const first = await receive(id,token);
    expect(await receive(id,token)).toEqual({
      status:'already_recorded',transfer_id:first.transfer_id,state:'internal_review',
    });
    expect(await receive(id,token,{amount:1234501})).toEqual({status:'conflicting_evidence'});
    expect(await receive(id,token,{reference:'different-synthetic-ref'})).toEqual({status:'conflicting_evidence'});
    expect(await scalar('SELECT count(*)::int r FROM public.virtual_account_transfers')).toBe(1);
  });

  it('refuses unknown or stolen claims and mismatched test/live/provider identity', async () => {
    const id = nextTx();
    expect(await receive(id,randomUUID())).toEqual({status:'claim_lost'});
    const token = (await claim(id)).claim_token;
    expect(await receive(id,randomUUID())).toEqual({status:'claim_lost'});
    expect(await receive(id,token,{domain:'live'})).toEqual({status:'invalid_evidence'});
    expect(await receive(id,token,{integration:integration+1})).toEqual({status:'invalid_evidence'});
    expect(await scalar('SELECT count(*)::int r FROM public.virtual_account_transfers')).toBe(0);
  });

  it.each([
    { amount:0 }, { amount:-10 }, { fee:1234501 }, { fee:-1 }, { receiver:'invalid' }, { reference:'' },
  ])('refuses malformed credit evidence: %s', async overrides => {
    const id = nextTx();
    expect(await receive(id,(await claim(id)).claim_token,overrides)).toEqual({status:'invalid_evidence'});
    expect(await scalar('SELECT count(*)::int r FROM public.virtual_account_transfers')).toBe(0);
  });

  it('preserves unknown receiving numbers as unassigned internal review with no tenant leakage',async () => {
    const id = nextTx();
    const result=await receive(id,(await claim(id)).claim_token,{receiver:'1230000999'});
    expect(result).toMatchObject({status:'recorded',state:'internal_review'});
    expect((await rows('SELECT account_id,business_id,customer_id,review_reason FROM public.virtual_account_transfers WHERE id=$1',
      [result.transfer_id]))[0]).toEqual({account_id:null,business_id:null,customer_id:null,review_reason:'unknown_number'});
  });

  it('holds customer mismatch and deactivated numbers instead of treating as active credit',async () => {
    const first=nextTx();
    const mismatch=await receive(first,(await claim(first)).claim_token,{customerCode:'CUS_otherSynthetic'});
    expect(await scalar('SELECT review_reason r FROM public.virtual_account_transfers WHERE id=$1',[mismatch.transfer_id]))
      .toBe('customer_mismatch');
    await db.query("UPDATE public.customer_virtual_accounts SET status='deactivated',provider_deactivated_at=now() WHERE id=$1",[accountId]);
    const second=nextTx();
    const inactive=await receive(second,(await claim(second)).claim_token);
    expect(await scalar('SELECT review_reason r FROM public.virtual_account_transfers WHERE id=$1',[inactive.transfer_id]))
      .toBe('inactive_number');
  });

  it('returns existing ordinary payment references to their original path',async () => {
    const id=nextTx();
    const reference=`synthetic-ordinary-${id}`;
    await db.query(`INSERT INTO public.payments(business_id,user_id,amount,currency,gateway,gateway_reference,status)
      VALUES($1,$2,100,'NGN','paystack',$3,'pending')`,[business,customer,reference]);
    expect(await receive(id,(await claim(id)).claim_token,{reference})).toEqual({status:'ordinary_reference'});
    expect(await scalar('SELECT count(*)::int r FROM public.virtual_account_transfers')).toBe(0);
  });

  it('refuses rollback after receipt evidence exists',async () => {
    const id=nextTx();
    await receive(id,(await claim(id)).claim_token);
    const rollback=readFileSync('docs/ops/659-titan-dva-verified-receipts-rollback.sql','utf8')
      .replace(/^BEGIN;$/m,'').replace(/^COMMIT;$/m,'');
    await db.query('SAVEPOINT rollback_test');
    await expect(db.query(rollback)).rejects.toThrow('M658 rollback requires inactive unused receipt foundation');
    await db.query('ROLLBACK TO SAVEPOINT rollback_test');
    expect(await scalar('SELECT count(*)::int r FROM public.virtual_account_transfers')).toBe(1);
  });
});
