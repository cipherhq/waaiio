/** M677 exact-account manual approval, full catalog replay; no external transfers. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
  throw new Error('Disposable local PostgreSQL required for M677');
}
pg.types.setTypeParser(1700, Number);
const pool = new pg.Pool({ connectionString: url, max: 8 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const actor = randomUUID();
const exactSQL = 'SELECT public.svc_approve_manual_payout_exact($1,$2,$3,$4,$5) AS result';
const legacySQL = 'SELECT public.svc_approve_manual_payout($1,$2) AS result';
const swapSQL = "SELECT public.swap_payout_account($1,'paystack','TEST','Fixture Bank','0000000000','Fixture',NULL,now()) AS id";

afterAll(async () => { await pool.end(); });
beforeAll(async () => {
  await q('INSERT INTO auth.users(id,email) VALUES($1,$2)', [actor, `${actor}@m677.test`]);
  await q('INSERT INTO public.profiles(id,email) VALUES($1,$2) ON CONFLICT(id) DO NOTHING', [actor, `${actor}@m677.test`]);
});

async function service(sql: string, args: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    const result = (await c.query(sql, args)).rows;
    await c.query('COMMIT');
    return result;
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally { c.release(); }
}

async function world(linked = false, country: 'NG' | 'US' = 'NG') {
  const shop = randomUUID();
  const payment = randomUUID();
  const currency = country === 'NG' ? 'NGN' : 'USD';
  const gateway = country === 'NG' ? 'paystack' : 'stripe';
  await q(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,status,subscription_tier,country_code,payout_mode,verification_level)
    VALUES($1::uuid,$2,'M677 fixture','m677-'||$1::uuid::text,'Test','Test','+2348000000677','active','free',$3,'platform_managed',$4)`, [shop, actor, country, country === 'US' ? 'full' : 'basic']);
  const [account] = await q(`INSERT INTO public.payout_accounts(business_id,gateway,is_active,verified_at,country_code)
    VALUES($1,$2,true,now(),$3) RETURNING id`, [shop, gateway, country]);
  await q(`INSERT INTO public.payments(id,business_id,amount,currency,gateway,gateway_reference,status,paid_at,created_at,gateway_fee)
    VALUES($1::uuid,$2,100000,$3,$4,$1::uuid::text,'success','2026-11-03T10:00Z','2026-11-03T10:00Z',1600)`, [payment, shop, currency, gateway]);
  await q(`INSERT INTO public.platform_fees(business_id,payment_id,is_direct_transfer,transaction_amount,fee_percentage,fee_flat,fee_total,gateway_fee,waived,tier,created_at)
    VALUES($1,$2,false,100000,3,0,3000,1600,false,'free','2026-11-03T10:00Z')`, [shop, payment]);
  const [created] = await service('SELECT public.svc_create_payout($1::jsonb) AS result', [JSON.stringify({
    business_id: shop, currency, period_start: '2026-11-02', period_end: '2026-11-09',
    covered_from: '2026-11-02T00:00Z', covered_to: '2026-11-09T00:00Z', status: 'pending', flags: [],
    payout_account_id: linked ? account.id : null,
  })]);
  expect(created.result.net_amount).toBe(95400);
  return { shop, payment, account: account.id as string, payout: created.result.payout_id as string, currency };
}

type World = Awaited<ReturnType<typeof world>>;
const exact = async (w: World, account: string | null = w.account) => (await service(exactSQL, [w.payout, actor, account, 'fixture-reference', 'fixture-note']))[0].result;
const legacy = async (w: World) => (await service(legacySQL, [w.payout, actor]))[0].result;
const row = async (w: World) => (await q(`SELECT status,payout_account_id,approved_by,transfer_method,paid_at,net_amount FROM public.business_payouts WHERE id=$1`, [w.payout]))[0];
const audit = async (w: World) => q(`SELECT actor_id,entity_type,details FROM public.admin_audit_logs WHERE action='approve_payout' AND entity_id=$1`, [w.payout]);
async function expectUnchanged(w: World, before: Record<string, unknown>) {
  expect(await row(w)).toEqual(before);
  expect(await audit(w)).toEqual([]);
}
async function expectApproved(w: World, account = w.account) {
  expect(await row(w)).toMatchObject({ status: 'approved', payout_account_id: account, approved_by: actor, transfer_method: 'manual_bank', paid_at: null, net_amount: 95400 });
  expect(await audit(w)).toEqual([{ actor_id: actor, entity_type: 'business_payout', details: {
    business_id: w.shop, amount: 95400, transfer_method: 'manual_bank', gateway_transfer_code: null, currency: w.currency, status: 'approved',
  } }]);
}

async function race(first: [string, unknown[]], second: [string, unknown[]]) {
  const a = await pool.connect(); const b = await pool.connect();
  try {
    for (const c of [a, b]) {
      await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
      await c.query("SET LOCAL statement_timeout='5s'");
    }
    const [{ pid }] = (await b.query('SELECT pg_backend_pid() AS pid')).rows;
    const firstResult = (await a.query(...first)).rows[0];
    const pending = b.query(...second);
    // Wait for actual lock contention, not a scheduler-duration assumption.
    let blocked = false;
    for (let i = 0; i < 50; i++) {
      const [state] = await q('SELECT cardinality(pg_blocking_pids($1)) AS count', [pid]);
      if (state.count > 0) { blocked = true; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(blocked).toBe(true);
    await a.query('COMMIT');
    const secondResult = (await pending).rows[0];
    await b.query('COMMIT');
    return [firstResult, secondResult];
  } finally {
    await a.query('ROLLBACK'); await b.query('ROLLBACK');
    a.release(); b.release();
  }
}

describe('M677 manual merchant approval', () => {
  it.each(['NG', 'US'] as const)('atomically links, approves and audits already-owed %s without paid status', async country => {
    const w = await world(false, country);
    expect(await exact(w)).toEqual({ status: 'approved' });
    await expectApproved(w);
    expect(await exact(w)).toEqual({ status: 'already_approved' });
    await expectApproved(w);
    // Actual external settlement confirmation is separate and unchanged.
    expect(await service('SELECT * FROM public.confirm_manual_settlement($1,$2,true,$3)', [w.payout, 'fixture-bank-sent', actor])).toEqual([{ confirmed_id: w.payout }]);
    expect((await row(w)).status).toBe('paid');
    expect(await audit(w)).toHaveLength(1);
  });

  it('legacy linked caller works, unlinked legacy and null exact proof fail closed', async () => {
    const linked = await world(true);
    expect(await legacy(linked)).toEqual({ status: 'approved' });
    await expectApproved(linked);
    const unlinked = await world(false); const before = await row(unlinked);
    expect(await legacy(unlinked)).toEqual({ status: 'refused', reason: 'account_unavailable' });
    expect(await exact(unlinked, null)).toEqual({ status: 'refused', reason: 'account_unavailable' });
    await expectUnchanged(unlinked, before);
  });

  it.each(['missing', 'foreign', 'inactive', 'unverified', 'unlinked-stale'] as const)('refuses %s account without link, approval, audit or payment', async kind => {
    const w = await world(kind !== 'unlinked-stale');
    let account = w.account;
    if (kind === 'missing') account = randomUUID();
    if (kind === 'foreign') account = (await world()).account;
    if (kind === 'inactive') await q('UPDATE public.payout_accounts SET is_active=false WHERE id=$1', [account]);
    if (kind === 'unverified') await q('UPDATE public.payout_accounts SET verified_at=NULL WHERE id=$1', [account]);
    if (kind === 'unlinked-stale') await service(swapSQL, [w.shop]);
    const before = await row(w);
    expect(await exact(w, account)).toEqual({ status: 'refused', reason: 'account_unavailable' });
    await expectUnchanged(w, before);
  });

  it('foreign accounts cannot be linked to or approved for another shop', async () => {
    const w = await world(); const foreign = await world();
    const before = await row(w);
    expect(await exact(w, foreign.account)).toEqual({ status: 'refused', reason: 'account_unavailable' });
    await expectUnchanged(w, before);
    await q('UPDATE public.business_payouts SET payout_account_id=$1 WHERE id=$2', [foreign.account,w.payout]);
    const foreignLinked = await row(w);
    expect(await exact(w, foreign.account)).toEqual({ status: 'refused', reason: 'account_unavailable' });
    expect(await legacy(w)).toEqual({ status: 'refused', reason: 'account_unavailable' });
    await expectUnchanged(w, foreignLinked);
  });

  it('revoked verification and unknown payout fail closed', async () => {
    const w = await world(); await q("UPDATE public.businesses SET verification_level='unverified' WHERE id=$1", [w.shop]);
    const before = await row(w);
    expect(await exact(w)).toEqual({ status: 'refused', reason: 'business_unverified' });
    await expectUnchanged(w, before);
    expect((await service(exactSQL, [randomUUID(), actor, w.account, null, null]))[0].result).toEqual({ status: 'not_found' });
  });

  it('only one active account can exist within the canonical catalog', async () => {
    const w = await world();
    await expect(q("INSERT INTO public.payout_accounts(business_id,gateway,is_active,verified_at) VALUES($1,'paystack',true,now())", [w.shop])).rejects.toMatchObject({ code: '23505' });
    expect(await exact(w)).toEqual({ status: 'approved' });
    await expectApproved(w);
  });

  it('same candidate concurrent approvals produce one transition and one audit', async () => {
    const w = await world(); const call: [string, unknown[]] = [exactSQL, [w.payout, actor, w.account, null, null]];
    const [a, b] = await race(call, call);
    expect([a.result.status, b.result.status]).toEqual(['approved', 'already_approved']);
    await expectApproved(w);
  });

  it('concurrent different candidates do not turn a mismatched replay into success', async () => {
    const w = await world(); const foreign = await world();
    const [a,b] = await race([exactSQL,[w.payout,actor,w.account,null,null]],[exactSQL,[w.payout,actor,foreign.account,null,null]]);
    expect(a.result).toEqual({status:'approved'});
    expect(b.result).toEqual({status:'refused',reason:'account_unavailable'});
    await expectApproved(w);
  });

  it('account rotation wins before approval: old candidate cannot link or approve', async () => {
    const w = await world(); const before = await row(w);
    const [a, b] = await race([swapSQL, [w.shop]], [exactSQL, [w.payout, actor, w.account, null, null]]);
    expect(a.id).not.toBe(w.account);
    expect(b.result).toEqual({ status: 'refused', reason: 'account_unavailable' });
    await expectUnchanged(w, before);
    expect(await exact(w, a.id)).toEqual({ status: 'approved' });
    await expectApproved(w, a.id);
  });

  it('approval wins before rotation: historical linked account and audit stay exact', async () => {
    const w = await world();
    const [a,b] = await race([exactSQL, [w.payout, actor, w.account, null, null]], [swapSQL, [w.shop]]);
    expect(a.result.status).toBe('approved'); expect(b.id).not.toBe(w.account);
    await expectApproved(w);
    expect(await exact(w,b.id)).toEqual({status:'refused',reason:'account_unavailable'});
    await expectApproved(w);
    expect(await service('SELECT * FROM public.confirm_manual_settlement($1,$2,true,$3)', [w.payout, 'fixture-historic-sent', actor])).toEqual([{ confirmed_id: w.payout }]);
  });

  it('post-preflight audit failure rolls back both candidate link and approval; retry commits exactly once', async () => {
    const w = await world(); const before = await row(w);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("CREATE FUNCTION pg_temp.m677_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'M677 synthetic audit failure'; END$$");
      await c.query(`CREATE TRIGGER m677_fail_audit BEFORE INSERT ON public.admin_audit_logs FOR EACH ROW WHEN (NEW.action='approve_payout' AND NEW.entity_id='${w.payout}'::uuid) EXECUTE FUNCTION pg_temp.m677_fail_audit()`);
      await c.query('SAVEPOINT failure_case'); await c.query('SET LOCAL ROLE service_role');
      await expect(c.query(exactSQL,[w.payout,actor,w.account,null,null])).rejects.toThrow('M677 synthetic audit failure');
      await c.query('ROLLBACK TO SAVEPOINT failure_case');
      const [actual] = (await c.query('SELECT status,payout_account_id,approved_by,transfer_method,paid_at,net_amount FROM public.business_payouts WHERE id=$1',[w.payout])).rows;
      expect(actual).toEqual(before);
      await c.query('ROLLBACK');
    } finally { await c.query('ROLLBACK'); c.release(); }
    await expectUnchanged(w,before);
    expect(await exact(w)).toEqual({status:'approved'});
    await expectApproved(w);
  });

  it('new and legacy boundaries deny anon/auth and preserve service-only canonical wrappers',async()=>{
    for(const sig of ['private.approve_manual_payout_677(uuid,uuid,uuid,text,text)','private.approve_manual_payout(uuid,uuid,text,text)','public.svc_approve_manual_payout(uuid,uuid,text,text)','public.svc_approve_manual_payout_exact(uuid,uuid,uuid,text,text)']) {
      expect((await q(`SELECT has_function_privilege('anon',$1,'EXECUTE') AS anon,has_function_privilege('authenticated',$1,'EXECUTE') AS auth,has_function_privilege('service_role',$1,'EXECUTE') AS service`,[sig]))[0]).toEqual({anon:false,auth:false,service:true});
    }
    const w=await world(); const before=await row(w);
    for(const role of ['anon','authenticated']) {
      const c=await pool.connect();
      try {
        await c.query('BEGIN'); await c.query(`SET LOCAL ROLE ${role}`);
        await c.query('SAVEPOINT deny_call');
        await expect(c.query(exactSQL,[w.payout,actor,w.account,null,null])).rejects.toMatchObject({code:'42501'});
        await c.query('ROLLBACK TO SAVEPOINT deny_call');
        await expect(c.query('SELECT private.approve_manual_payout_677($1,$2,$3,$4,$5)',[w.payout,actor,w.account,null,null])).rejects.toMatchObject({code:'42501'});
      } finally { await c.query('ROLLBACK'); c.release(); }
    }
    await expectUnchanged(w,before);
  });
});
