/** M678 exact admission and destination proof against a disposable full PostgreSQL replay. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required for M678');
pg.types.setTypeParser(1700, Number);
const pool = new pg.Pool({ connectionString: url, max: 8 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const actor = randomUUID();
const manualSQL = 'SELECT public.svc_approve_manual_payout_exact($1,$2,$3,NULL,NULL) AS value';
const claimSQL = 'SELECT public.svc_claim_payout_for_transfer_exact($1,$2,$3,$4,$5,$6,$7,$8) AS value';
const legacySQL = 'SELECT * FROM public.claim_payout_for_transfer($1,$2,$3)';

beforeAll(async () => {
  expect(Number((await q('SHOW server_version_num'))[0].server_version_num)).toBeGreaterThanOrEqual(170000);
  await q('INSERT INTO auth.users(id,email) VALUES($1,$2)', [actor, `${actor}@m678.test`]);
  await q('INSERT INTO public.profiles(id,email) VALUES($1,$2) ON CONFLICT(id) DO NOTHING', [actor, `${actor}@m678.test`]);
});
afterAll(() => pool.end());

async function service(sql: string, args: unknown[] = [], role = 'service_role') {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    const result = (await client.query(sql, args)).rows;
    await client.query('COMMIT');
    return result;
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}

async function world(country: 'NG' | 'US' = 'NG', level = 'basic') {
  const shop = randomUUID(); const currency = country === 'NG' ? 'NGN' : 'USD'; const gateway = country === 'NG' ? 'paystack' : 'stripe';
  await q(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,status,subscription_tier,country_code,payout_mode,verification_level)
    VALUES($1::uuid,$2,'M678 fixture','m678-'||$1::uuid::text,'Test','Test','+2348000000678','active','free',$3,'platform_managed',$4)`, [shop, actor, country, level]);
  const [account] = await q(`INSERT INTO public.payout_accounts(business_id,gateway,is_active,verified_at,country_code,bank_code,bank_name,account_number,account_name,stripe_account_id)
    VALUES($1,$2,true,now(),$3,$4,$5,$6,$7,$8) RETURNING id`, [shop, gateway, country, country==='NG'?'TEST':null, country==='NG'?'Fixture Bank':null, country==='NG'?'0000000000':null, country==='NG'?'Fixture Name':null, country==='US'?'acct_fixture':null]);
  return { shop, country, currency, gateway, account: account.id as string };
}
type World = Awaited<ReturnType<typeof world>>;

async function payout(w: World, gross=310000, index=0, linked=true) {
  const payment=randomUUID(); const start= new Date(Date.UTC(2026,10,2+index*7));
  const end=new Date(start.getTime()+7*86400000); const at=new Date(start.getTime()+3600000).toISOString();
  // Use exact ordinary fee/payable projection for a legacy synthetic test sale.
  await q(`INSERT INTO public.payments(id,business_id,amount,currency,gateway,gateway_reference,status,paid_at,created_at,gateway_fee)
    VALUES($1::uuid,$2,$3,$4,$5,$1::uuid::text,'success',$6,$6,0)`, [payment,w.shop,gross,w.currency,w.gateway,at]);
  await q(`INSERT INTO public.platform_fees(business_id,payment_id,is_direct_transfer,transaction_amount,fee_percentage,fee_flat,fee_total,gateway_fee,waived,tier,created_at)
    VALUES($1,$2,false,$3,0,0,0,0,true,'free',$4)`, [w.shop,payment,gross,at]);
  const [{value}] = await service('SELECT public.svc_create_payout($1::jsonb) AS value', [JSON.stringify({business_id:w.shop,currency:w.currency,
    period_start:start.toISOString().slice(0,10),period_end:new Date(end.getTime()-86400000).toISOString().slice(0,10),covered_from:start.toISOString(),covered_to:end.toISOString(),status:'pending',flags:[],payout_account_id:linked?w.account:null})]);
  expect(value.net_amount).toBe(gross); return {id:value.payout_id as string, amount:gross};
}
type Payout = Awaited<ReturnType<typeof payout>>;
const method = (w:World) => `${w.gateway}_transfer`;
const claimArgs = (w:World,p:Payout,account=w.account) => [p.id,method(w),actor,account,p.amount,w.currency,w.country,w.gateway];
const manual = async (w:World,p:Payout) => (await service(manualSQL,[p.id,actor,w.account]))[0].value;
const claim = async (w:World,p:Payout, args=claimArgs(w,p)) => (await service(claimSQL,args))[0].value;
const verify = async (snapshot:unknown) => (await service('SELECT public.svc_verify_payout_claim_snapshot($1::jsonb) AS value',[JSON.stringify(snapshot)]))[0].value;
const state = async (p:Payout) => (await q('SELECT status,payout_account_id,claim_token,provider_idempotency_key,gateway_transfer_code,paid_at,net_amount FROM public.business_payouts WHERE id=$1',[p.id]))[0];
const audit = async (p:Payout) => (await q("SELECT count(*)::int AS n FROM admin_audit_logs WHERE entity_id=$1 AND action='approve_payout'",[p.id]))[0].n;

async function race(first:[string,unknown[]], second:[string,unknown[]]) {
  const a=await pool.connect(), b=await pool.connect();
  try {
    for(const c of [a,b]){await c.query('BEGIN');await c.query('SET LOCAL ROLE service_role');await c.query("SET LOCAL statement_timeout='10s'");}
    const [{pid}]=(await b.query('SELECT pg_backend_pid() AS pid')).rows;
    const resultA=(await a.query(...first)).rows;
    const pending=b.query(...second);
    let blocked=false;
    for(let i=0;i<50;i++){if((await q('SELECT cardinality(pg_blocking_pids($1)) AS n',[pid]))[0].n>0){blocked=true;break;}await new Promise(resolve=>setTimeout(resolve,20));}
    expect(blocked).toBe(true);
    await a.query('COMMIT'); const resultB=(await pending).rows; await b.query('COMMIT');
    return [resultA,resultB];
  } finally {await a.query('ROLLBACK');await b.query('ROLLBACK');a.release();b.release();}
}

describe('M678 atomic cap and exact automated claim',()=>{
  it('two concurrently approved distinct payouts cannot exceed the finite configured cap',async()=>{
    const w=await world(), first=await payout(w), second=await payout(w,310000,1,false); const before=await state(second);
    const [a,b]=await race([manualSQL,[first.id,actor,w.account]],[manualSQL,[second.id,actor,w.account]]);
    expect(a[0].value).toEqual({status:'approved'}); expect(b[0].value).toEqual({status:'refused',reason:'verification_limit_exceeded'});
    expect(await state(second)).toEqual(before); expect(await audit(second)).toBe(0);
  });
  it('manual and automatic admission share the same serialized cap',async()=>{
    const w=await world(), first=await payout(w), second=await payout(w,310000,1,false); const before=await state(second);
    const [a,b]=await race([claimSQL,claimArgs(w,first)],[manualSQL,[second.id,actor,w.account]]);
    expect(a[0].value).toMatchObject({amount_minor:31000000,account_id:w.account}); expect(b[0].value).toEqual({status:'refused',reason:'verification_limit_exceeded'});
    expect(await state(second)).toEqual(before);
  });
  it('second concurrent claim cannot reuse same payout',async()=>{
    const w=await world(), p=await payout(w,1000,0,false);
    const [a,b]=await race([claimSQL,claimArgs(w,p)],[claimSQL,claimArgs(w,p)]);
    expect(a[0].value).toMatchObject({account_id:w.account,provider_key:`payout_${p.id}`}); expect(b[0].value).toBeNull();
  });
  it('exact cap equality, then refusal at one minor unit over',async()=>{
    const w=await world(), a=await payout(w,300000), b=await payout(w,200000,1), c=await payout(w,0.01,2,false);
    expect(await manual(w,a)).toEqual({status:'approved'}); expect(await claim(w,b)).toMatchObject({amount_minor:20000000}); expect(await manual(w,c)).toEqual({status:'refused',reason:'verification_limit_exceeded'});
  });
  it('previous UTC created-at month excluded and already-approved idempotent',async()=>{
    const w=await world(), first=await payout(w), second=await payout(w,310000,1);
    expect(await manual(w,first)).toEqual({status:'approved'});
    await q("UPDATE public.business_payouts SET created_at=(date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-interval '1 second' WHERE id=$1",[first.id]);
    expect(await manual(w,second)).toEqual({status:'approved'}); expect(await manual(w,second)).toEqual({status:'already_approved'}); expect(await audit(second)).toBe(1);
  });
  it('zero verification level denies and full unlimited retains valid entry',async()=>{
    const w=await world('NG','unverified'), p=await payout(w,500001);
    expect(await claim(w,p)).toBeNull(); expect(await manual(w,p)).toEqual({status:'refused',reason:'business_unverified'});
    await q("UPDATE public.businesses SET verification_level='full' WHERE id=$1",[w.shop]); expect(await claim(w,p)).toMatchObject({amount_minor:50000100});
  });
  it('configured zero, missing, malformed and inactive tiers deny inside isolated setting transactions', async () => {
    const w=await world(), p=await payout(w,1000);
    for(const [sql,args,reason] of [
      ["UPDATE countries SET verification_tiers=jsonb_set(verification_tiers,'{basic,limit}',$1::jsonb) WHERE code='NG'", ['0'], 'verification_limit_exceeded'],
      ["UPDATE countries SET verification_tiers=jsonb_set(verification_tiers,'{basic,limit}',$1::jsonb) WHERE code='NG'", ['"bad"'], 'verification_limit_unavailable'],
      ["UPDATE countries SET verification_tiers=verification_tiers-'basic' WHERE code='NG'", [], 'verification_limit_unavailable'],
      ["UPDATE countries SET is_active=false WHERE code='NG'", [], 'verification_limit_unavailable'],
    ] as const) {
      const client=await pool.connect();
      try {
        await client.query('BEGIN');await client.query(sql,[...args]);await client.query('SET LOCAL ROLE service_role');
        expect((await client.query(manualSQL,[p.id,actor,w.account])).rows[0].value).toEqual({status:'refused',reason});
        expect((await client.query(claimSQL,claimArgs(w,p))).rows[0].value).toBeNull();
      } finally {await client.query('ROLLBACK');client.release();}
    }
    expect(await manual(w,p)).toEqual({status:'approved'});
  });
  it('new tier re-evaluated and unknown/foreign historical currency refuses without a write',async()=>{
    const w=await world('NG','full'), first=await payout(w,310000), second=await payout(w,310000,1);expect(await manual(w,first)).toEqual({status:'approved'});
    await q("UPDATE businesses SET verification_level='basic' WHERE id=$1",[w.shop]);expect(await manual(w,second)).toEqual({status:'refused',reason:'verification_limit_exceeded'});
    await q("UPDATE business_payouts SET currency='USD' WHERE id=$1",[first.id]);
    expect((await q('SELECT private.payout_verification_cap_678($1,$2) AS value',[w.shop,second.id]))[0].value).toBe('verification_currency_reconciliation');
    expect((await state(second)).claim_token).toBeNull();
  });
  it('invalid requested stored net and malformed historical amount fail closed', async()=>{
    const w=await world(), first=await payout(w,1000), second=await payout(w,1000,1);
    await q("UPDATE business_payouts SET net_amount='NaN'::numeric WHERE id=$1",[second.id]);
    expect((await q('SELECT private.payout_verification_cap_678($1,$2) AS value',[w.shop,second.id]))[0].value).toBe('verification_amount_invalid');
    await q('UPDATE business_payouts SET net_amount=1000 WHERE id=$1',[second.id]);expect(await manual(w,first)).toEqual({status:'approved'});
    await q("UPDATE business_payouts SET net_amount='NaN'::numeric WHERE id=$1",[first.id]);
    expect((await q('SELECT private.payout_verification_cap_678($1,$2) AS value',[w.shop,second.id]))[0].value).toBe('verification_currency_reconciliation');
  });
  it('review_required remains owed reservation, but outside the existing finite verification-cap status cohort',async()=>{
    const w=await world(), first=await payout(w,310000), second=await payout(w,310000,1); const snapshot=await claim(w,first);
    await service('SELECT * FROM public.mark_payout_review_required($1,$2)',[first.id,snapshot.claim_token]);
    expect((await q('SELECT private.payout_verification_cap_678($1,$2) AS value',[w.shop,second.id]))[0].value).toBe('ok');
    const [{value}]=await service('SELECT public.svc_payout_figures($1,$2,$3) AS value',[w.shop,w.currency,second.id]);
    expect(value.owed_now_without_payout).toBe(310000);expect(await manual(w,second)).toEqual({status:'approved'});
  });
  it('legacy claim wrapper enforces exact linked account and shared cap',async()=>{
    const w=await world(), first=await payout(w), next=await payout(w,310000,1); const before=await state(next);
    expect(await manual(w,first)).toEqual({status:'approved'}); expect(await service(legacySQL,[next.id,method(w),actor])).toEqual([]); expect(await state(next)).toEqual(before);
  });
  it('legacy claim on unlinked refuses; exact claim atomically links',async()=>{
    const w=await world(), p=await payout(w,1000,0,false); const before=await state(p);
    expect(await service(legacySQL,[p.id,method(w),actor])).toEqual([]); expect(await state(p)).toEqual(before);
    const snapshot=await claim(w,p); expect(snapshot).toMatchObject({payout_id:p.id,business_id:w.shop,account_id:w.account,amount_minor:100000,currency:w.currency});
    expect(await state(p)).toMatchObject({status:'processing',payout_account_id:w.account,paid_at:null}); expect(await verify(snapshot)).toBe(true);
  });
  it('refuses stale preflight account after actual account swap, without link',async()=>{
    const w=await world(), p=await payout(w,1000,0,false), before=await state(p);
    await service("SELECT public.swap_payout_account($1,'paystack','TEST','Fixture Bank','0000000001','Fixture Two',NULL,now())",[w.shop]);
    expect(await claim(w,p)).toBeNull(); expect(await state(p)).toEqual(before);
  });
  it('refuses exact foreign account and wrong expected amount/currency/gateway/country',async()=>{
    const w=await world(), other=await world(), p=await payout(w,1000,0,false); const before=await state(p);
    expect(await claim(w,p,claimArgs(w,p,other.account))).toBeNull();
    for(const [index,value] of [[4,1001],[5,'USD'],[6,'US'],[7,'stripe']] as const){const args=claimArgs(w,p);args[index]=value;expect(await claim(w,p,args)).toBeNull();}
    expect(await state(p)).toEqual(before);
  });
  it('refuses missing current account destination and wrong method',async()=>{
    const w=await world(), p=await payout(w,1000); const bad=claimArgs(w,p);bad[1]='stripe_transfer';
    expect(await claim(w,p,bad)).toBeNull();await q('UPDATE payout_accounts SET account_name=NULL WHERE id=$1',[w.account]);expect(await claim(w,p)).toBeNull();
  });
  it('rejects a same-ID bank destination change after claim, retaining processing truth',async()=>{
    const w=await world(), p=await payout(w,1000), snapshot=await claim(w,p);expect(await verify(snapshot)).toBe(true);
    await q("UPDATE payout_accounts SET account_name='Other fixture name' WHERE id=$1",[w.account]);expect(await verify(snapshot)).toBe(false);expect((await state(p)).status).toBe('processing');
  });
  it('rejects account rotation after claim and does not select new account',async()=>{
    const w=await world(), p=await payout(w,1000), snapshot=await claim(w,p);
    await service("SELECT public.swap_payout_account($1,'paystack','TEST','Fixture Bank','0000000001','Fixture Two',NULL,now())",[w.shop]);expect(await verify(snapshot)).toBe(false);expect((await state(p)).payout_account_id).toBe(w.account);
  });
  it('rejects lost token, incorrect snapshot and already submitted provider result',async()=>{
    const w=await world(), p=await payout(w,1000), snapshot=await claim(w,p);
    for(const patch of [{claim_token:randomUUID()},{currency:'USD'},{net_amount:999},{amount_minor:999},{transfer_method:'stripe_transfer'},{account_id:randomUUID()},{bank_code:'changed'}])expect(await verify({...snapshot,...patch})).toBe(false);
    expect(await verify(snapshot)).toBe(true);
    await service('SELECT * FROM public.mark_payout_provider_submitted($1,$2,$3)',[p.id,snapshot.claim_token,'fixture-transfer-code']);expect(await verify(snapshot)).toBe(false);
  });
  it('denies changed current country currency with unchanged payout/account and provider', async()=>{
    const w=await world(), p=await payout(w,1000), snapshot=await claim(w,p);
    expect(snapshot.country_currency).toBe('NGN');expect(await verify(snapshot)).toBe(true);
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      // Active market currency cannot be changed in place: first prove that
      // existing guard, then seed the post-deactivate/reactivate row state in
      // this disposable transaction without changing unrelated plan/pricing fixtures.
      await client.query('SAVEPOINT active_market_guard');
      await expect(client.query("UPDATE countries SET currency_code='USD' WHERE code='NG'")).rejects.toThrow(/Cannot change currency on active market/);
      await client.query('ROLLBACK TO SAVEPOINT active_market_guard');
      await client.query('ALTER TABLE countries DISABLE TRIGGER trg_guard_country_activation');
      await client.query("UPDATE countries SET currency_code='USD' WHERE code='NG'");
      await client.query('ALTER TABLE countries ENABLE TRIGGER trg_guard_country_activation');
      await client.query('SET LOCAL ROLE service_role');
      expect((await client.query('SELECT public.svc_verify_payout_claim_snapshot($1::jsonb) AS value',[JSON.stringify(snapshot)])).rows[0].value).toBe(false);
    } finally {await client.query('ROLLBACK');client.release();}
    expect(await verify(snapshot)).toBe(true);
  });
  it('denies changed eligibility tier after claim, before any provider emission', async()=>{
    const w=await world(), p=await payout(w,1000), snapshot=await claim(w,p);
    expect(await verify(snapshot)).toBe(true);
    await q("UPDATE businesses SET verification_level='standard' WHERE id=$1",[w.shop]);expect(await verify(snapshot)).toBe(false);
  });
  it('Stripe exact snapshot and same-ID change; no Paystack route substituted',async()=>{
    const w=await world('US'), p=await payout(w,1000), snapshot=await claim(w,p);
    expect(snapshot).toMatchObject({stripe_account_id:'acct_fixture',currency:'USD',transfer_method:'stripe_transfer',bank_code:null});expect(await verify(snapshot)).toBe(true);
    await q("UPDATE payout_accounts SET stripe_account_id='acct_new_fixture' WHERE id=$1",[w.account]); expect(await verify(snapshot)).toBe(false);
  });
  it('service role cannot call internal-only cap/snapshot helpers directly', async()=>{
    const w=await world(), p=await payout(w,1000);
    await expect(service('SELECT private.payout_verification_cap_678($1,$2)',[w.shop,p.id])).rejects.toMatchObject({code:'42501'});
  });
  it.each(['anon','authenticated'])('ordinary %s cannot call exact claim/proof or legacy claim',async role=>{
    const w=await world(), p=await payout(w,1000);
    await expect(service(claimSQL,claimArgs(w,p),role)).rejects.toMatchObject({code:'42501'});
    await expect(service('SELECT public.svc_verify_payout_claim_snapshot($1::jsonb)',['{}'],role)).rejects.toMatchObject({code:'42501'});
    await expect(service(legacySQL,[p.id,method(w),actor],role)).rejects.toMatchObject({code:'42501'});
  });
});
