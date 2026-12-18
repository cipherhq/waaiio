/** M653: full-replay disposable PG17, actual persisted attempt and financial authority. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.GENUINE_BILLING_653_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname)
    || new URL(url).pathname !== '/waaiio_genuine_billing_653_test') {
  throw new Error('Dedicated disposable PostgreSQL 17 database required for M653');
}
const migration = readFileSync('supabase/migrations/653_genuine_check_billing_purpose.sql', 'utf8');
const rollback = readFileSync('docs/ops/653-genuine-check-billing-purpose-rollback.sql', 'utf8');
let pool: pg.Pool;
const admin = randomUUID();
const shared = randomUUID();
const phone = '+2348000000001';
const sharedPnid = 'm653-shared-' + shared;
const fair = { monthly_free_replies_by_tier: { free: 1, growth: 1, business: 1 },
  trial_free_replies: 1, reply_grace_per_month: 0, payment_step_exempt_daily_cap: 1,
  soft_until: null, counting_starts_at: null };
const rates = { marketing: 800, utility: 300, service: 5, '*': 500, sms_cost: 698,
  service_over_limit: 13, service_over_limit_max: 30 };
type Row = Record<string, unknown>;

async function q(sql: string, args: unknown[] = []): Promise<Row[]> {
  return (await pool.query(sql, args)).rows;
}
async function asRole(role: 'service_role' | 'authenticated' | 'anon', sql: string, args: unknown[] = []): Promise<Row[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    const r = await c.query(sql, args);
    await c.query('COMMIT');
    return r.rows;
  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  } finally { c.release(); }
}
const svc = (sql: string, args?: unknown[]) => asRole('service_role', sql, args);
async function script(sql: string) {
  const c = await pool.connect();
  try { await c.query(sql); }
  catch (error) { await c.query('ROLLBACK'); throw error; }
  finally { c.release(); }
}
async function toggle(enabled: boolean) {
  await q('SELECT private.genuine_set_rollout_649($1,$2,$3)', [enabled, admin, 'M653 disposable fixture']);
}
async function config(gate = true, starts: string | null = null) {
  const snapshot = { messaging_financial_gate: gate,
    messaging_pricing: { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: rates } } },
    reply_fair_use: { ...fair, counting_starts_at: starts } };
  await q('INSERT INTO platform_config_versions(config_snapshot,effective_from,created_by) VALUES($1,clock_timestamp(),$2)', [JSON.stringify(snapshot), admin]);
}
async function shop(trial = false): Promise<string> {
  const biz = randomUUID();
  await q(`INSERT INTO businesses(id,name,slug,owner_id,country_code,address,city,neighborhood,phone,subscription_tier)
    VALUES($1,'M653','m653-' || left($1::uuid::text,8),$2,'NG','Test','Test','Test','+1','free')`, [biz, admin]);
  await q('UPDATE businesses SET feature_trial_ends_at=$2 WHERE id=$1',
    [biz, trial ? new Date(Date.now() + 86400000).toISOString() : null]);
  return biz;
}
const claims = new Map<string, string>();
type Attempt = { purpose?: string | null; category?: string; scope?: string; channel?: string; pnid?: string; template?: string };
async function attempt(biz: string | null, o: Attempt = {}, role: 'service_role' | 'authenticated' | 'anon' = 'service_role') {
  const purpose = o.purpose === undefined ? 'genuine_check' : o.purpose;
  const claim = purpose === 'genuine_check' ? randomUUID() : null;
  const [row] = await asRole(role, `INSERT INTO message_send_attempts
    (business_id,attempt_scope,recipient_phone,recipient_country_code,message_category,channel_id,phone_number_id,billing_purpose,template_name,genuine_dispatch_claim_653)
    VALUES($1,$2,$3,'NG',$4,$5,$6,$7,$8,$9) RETURNING id`,
  [biz, o.scope ?? 'business', phone, o.category ?? 'service', o.channel ?? shared, o.pnid ?? sharedPnid,
    purpose, o.template ?? null, claim]);
  const id = String(row.id);
  if (claim) claims.set(id, claim);
  return id;
}
async function authorize(id: string) {
  const [row] = await svc('SELECT public.check_or_authorize_send($1) r', [id]);
  return row.r;
}
async function send(biz: string, o: Attempt = {}) {
  const id = await attempt(biz, o);
  return { id, r: await authorize(id) };
}
async function dispatch(id: string, biz: string, reserved: boolean, claim = claims.get(id)) {
  const [row] = await svc('SELECT public.svc_genuine_dispatch_653($1,$2,$3,$4) r', [id,biz,claim,reserved]);
  return row.r;
}
async function cancel(id: string, biz: string, claim = claims.get(id)) {
  const [row] = await svc('SELECT public.svc_genuine_cancel_dispatch_653($1,$2,$3) r', [id,biz,claim]);
  return row.r;
}
async function dispatchState(id: string) {
  const [row] = await q('SELECT status,sent_at,financial_disposition,genuine_dispatch_cancelled_at_653 FROM message_send_attempts WHERE id=$1', [id]);
  return row;
}
async function waitForBlocked(pid: number, blocker: number) {
  for (let i=0;i<100;i++) {
    const [r]=await q('SELECT $2::int = ANY(pg_blocking_pids($1)) blocked',[pid,blocker]);
    if (r.blocked) return;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  throw new Error('Expected the exact competing database session to block');
}
async function usage(biz: string) {
  const [row] = await q('SELECT included_count,exempt_count,over_limit_count,grace_count,trial_included_count FROM business_reply_usage WHERE business_id=$1', [biz]);
  return row;
}
async function stamp(id: string) {
  const [row] = await q('SELECT payer,reply_allowance,estimated_cost_minor,financial_disposition,rate_source,billing_purpose FROM message_send_attempts WHERE id=$1', [id]);
  return row;
}

beforeAll(async () => {
  pg.types.setTypeParser(20, Number);
  pool = new pg.Pool({ connectionString: url, max: 4 });
  const [v] = await q('SHOW server_version_num');
  expect(Number(v.server_version_num)).toBeGreaterThanOrEqual(170000);
  expect(Number(v.server_version_num)).toBeLessThan(180000);
  await q(`INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES($1,$2,'{"role":"admin"}')`, [admin, admin + '@m653.test']);
  await q(`INSERT INTO whatsapp_channels(id,country_code,channel_type,business_id,provider,phone_number,phone_number_id,connection_method)
    VALUES($1,'NG','shared',NULL,'meta_cloud',$2,$3,'shared')`, [shared, '2348' + (Date.now() % 1e9), sharedPnid]);
}, 120000);
beforeEach(async () => {
  await config();
});
afterAll(async () => { await pool?.end(); });

describe('M653 Verify-specific purpose and readiness on real PG17', () => {
  it('installs disabled, has exact reversible pristine rollback and restores idempotently', async () => {
    expect(await svc('SELECT public.svc_genuine_bot_ready_653() r')).toEqual([{ r: false }]);
    await script(rollback);
    expect(await q("SELECT to_regprocedure('public.svc_genuine_bot_ready_653()') IS NULL r")).toEqual([{ r: true }]);
    await script(migration);
    await script(migration);
    expect(await svc('SELECT public.svc_genuine_bot_ready_653() r')).toEqual([{ r: false }]);
  });

  it('rollout OFF denies Verify attempt for a guarded shop even when financial gate is off; ordinary reply remains admitted', async () => {
    const biz = await shop();
    await config(false);
    await expect(attempt(biz)).rejects.toMatchObject({ code: '42501' });
    const ordinary = await attempt(biz, { purpose: null });
    expect(await authorize(ordinary)).toMatchObject({ enforcement_required: false });
    expect(await svc('SELECT public.svc_genuine_bot_ready_653() r')).toEqual([{ r: false }]);
  });

  it('service-only readiness changes with rollout; no client role obtains RPC or attempt write permission', async () => {
    await toggle(true);
    expect(await svc('SELECT public.svc_genuine_bot_ready_653() r')).toEqual([{ r: true }]);
    const biz = await shop();
    for (const role of ['anon', 'authenticated'] as const) {
      await expect(asRole(role, 'SELECT public.svc_genuine_bot_ready_653()')).rejects.toMatchObject({ code: '42501' });
      await expect(attempt(biz, {}, role)).rejects.toMatchObject({ code: '42501' });
    }
    expect(await q(`SELECT has_function_privilege('service_role','private.genuine_billing_admission_653()','EXECUTE') r`)).toEqual([{ r: false }]);
  });

  it('rejects non-service, template, and tenantless purpose tagging; ordinary admissions still work', async () => {
    const biz = await shop();
    for (const o of [{ category: 'marketing' }, { category: 'utility' }, { category: 'sms' }, { template: 'template' }]) {
      await expect(attempt(biz, o)).rejects.toMatchObject({ code: '42501' });
    }
    await expect(attempt(null, { scope: 'platform' })).rejects.toMatchObject({ code: '42501' });
    expect(await attempt(biz, { purpose: 'payment_receipt' })).toBeTruthy();
  });

  it('shared service reply stays exempt at exhausted allowance and zero credit without increasing daily or billable-result counters', async () => {
    const biz = await shop();
    expect((await send(biz, { purpose: null })).r).toMatchObject({ authorized: true, reply_allowance: 'included' });
    for (let i = 0; i < 2; i++) await svc('SELECT public.record_customer_daily_reply($1,$2,1)', [biz, phone]);
    const beforeDaily = await q('SELECT reply_count FROM customer_daily_reply_usage WHERE business_id=$1', [biz]);
    const { r, id } = await send(biz);
    expect(r).toMatchObject({ authorized: true, reply_allowance: 'exempt', cost_minor: 0, price_class: 'exempt' });
    expect(await stamp(id)).toMatchObject({ billing_purpose: 'genuine_check', reply_allowance: 'exempt',
      estimated_cost_minor: 0, financial_disposition: 'reserved', rate_source: null });
    expect(await usage(biz)).toMatchObject({ included_count: 1, exempt_count: 1, grace_count: 0, over_limit_count: 0 });
    expect(await q('SELECT reply_count FROM customer_daily_reply_usage WHERE business_id=$1', [biz])).toEqual(beforeDaily);
    expect(await q('SELECT billable_checks FROM genuine_business_daily_counts WHERE business_id=$1', [biz])).toEqual([]);
    expect((await send(biz, { purpose: null })).r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit' });
  });

  it('does not consume trial or payment-step allowance and preserves existing exempt purposes', async () => {
    const biz = await shop(true);
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'exempt' });
    for (const purpose of ['payment_receipt', 'refund', 'paid_check', 'security', 'bill_sent', 'delivery_update']) {
      expect((await send(biz, { purpose })).r).toMatchObject({ authorized: true, reply_allowance: 'exempt' });
    }
    expect((await send(biz, { purpose: 'payment_step' })).r).toMatchObject({ authorized: true, reply_allowance: 'exempt' });
    expect(await usage(biz)).toMatchObject({ included_count: 0, trial_included_count: 0, exempt_count: 8 });
    expect(await q('SELECT trial_replies_used FROM business_reply_trial_usage WHERE business_id=$1', [biz])).toEqual([]);
    expect(await q('SELECT count FROM payment_step_reply_usage WHERE business_id=$1', [biz])).toEqual([{ count: 1 }]);
    expect((await send(biz, { purpose: null })).r).toMatchObject({ authorized: true, reply_allowance: 'included' });
  });

  it('own number preserves merchant payer and no stamp; hosted dedicated is exempt', async () => {
    for (const own of [true, false]) {
      const biz = await shop();
      const ch = randomUUID(), pnid = 'm653-' + ch;
      await q(`INSERT INTO whatsapp_channels(id,country_code,channel_type,business_id,provider,phone_number,phone_number_id,connection_method,meta_access_token)
        VALUES($1,'NG','dedicated',$2,'meta_cloud',$3,$4,$5,$6)`, [ch, biz, '2349' + (Date.now() % 1e9), pnid,
        own ? 'embedded_signup' : 'waaiio_hosted', own ? 'enc:test-own' : null]);
      const { id, r } = await send(biz, { channel: ch, pnid });
      if (own) {
        expect(r).toMatchObject({ enforcement_required: false, reason: 'merchant_account' });
        expect(await stamp(id)).toMatchObject({ payer: 'merchant', reply_allowance: null });
        expect(await usage(biz)).toBeUndefined();
      } else {
        expect(r).toMatchObject({ authorized: true, reply_allowance: 'exempt', cost_minor: 0 });
        expect(await usage(biz)).toMatchObject({ included_count: 0, exempt_count: 1 });
      }
    }
  });

  it('retains dedicated-channel mismatch refusal', async () => {
    const ownerShop = await shop(), other = await shop();
    const channel = randomUUID(), pnid = 'm653-mismatch-' + channel;
    await q(`INSERT INTO whatsapp_channels(id,country_code,channel_type,business_id,provider,phone_number,phone_number_id,connection_method,meta_access_token)
      VALUES($1,'NG','dedicated',$2,'meta_cloud',$3,$4,'embedded_signup','enc:test-own')`,
    [channel, ownerShop, '2347' + (Date.now() % 1e9), pnid]);
    const { id, r } = await send(other, { channel, pnid });
    expect(r).toMatchObject({ authorized: false, reason: 'channel_mismatch' });
    expect(await stamp(id)).toMatchObject({ payer: null, reply_allowance: null });
    expect(await usage(other)).toBeUndefined();
  });

  it('retains no-charge zero-count behavior before ordinary counting begins', async () => {
    await config(true, new Date(Date.now() + 86400000).toISOString());
    const biz = await shop();
    expect((await send(biz)).r).toMatchObject({ authorized: true, fair_use_started: false, cost_minor: 0 });
    expect(await usage(biz)).toBeUndefined();
  });

  it('releasing an exempt reply returns only its stamp and retry does not increase the count', async () => {
    const biz = await shop();
    const {id} = await send(biz);
    await authorize(id);
    expect(await usage(biz)).toMatchObject({ exempt_count: 1, included_count: 0 });
    expect((await svc('SELECT public.settle_message_cost($1,$2) r', [id, 'released']))[0].r).toMatchObject({ settled: true });
    expect(await usage(biz)).toMatchObject({ exempt_count: 0, included_count: 0 });
  });

  it('cannot change an ordinary attempt into a Verify attempt or a Verify attempt into an ordinary one', async () => {
    const biz = await shop();
    const ordinary = await attempt(biz, { purpose: null });
    const verify = await attempt(biz);
    await expect(svc("UPDATE message_send_attempts SET billing_purpose='genuine_check' WHERE id=$1", [ordinary])).rejects.toMatchObject({ code: '42501' });
    await expect(svc('UPDATE message_send_attempts SET billing_purpose=NULL WHERE id=$1', [verify])).rejects.toMatchObject({ code: '42501' });
  });

  it('dedicated marker is exact, service-only, one-shot and denies generic status or claim mutation', async () => {
    const biz = await shop(), other = await shop();
    const { id } = await send(biz);
    const claim = claims.get(id);
    await expect(svc("UPDATE message_send_attempts SET status='sending',sent_at=now() WHERE id=$1",[id])).rejects.toMatchObject({code:'42501'});
    await expect(svc('UPDATE message_send_attempts SET genuine_dispatch_claim_653=$2 WHERE id=$1',[id,randomUUID()])).rejects.toMatchObject({code:'42501'});
    for (const role of ['anon','authenticated'] as const) {
      await expect(asRole(role,'SELECT public.svc_genuine_dispatch_653($1,$2,$3,true)',[id,biz,claim])).rejects.toMatchObject({code:'42501'});
      await expect(asRole(role,'SELECT public.svc_genuine_cancel_dispatch_653($1,$2,$3)',[id,biz,claim])).rejects.toMatchObject({code:'42501'});
    }
    expect(await dispatch(id,other,true)).toBe(false);
    expect(await dispatch(id,biz,true,randomUUID())).toBe(false);
    expect(await dispatch(id,biz,false)).toBe(false);
    expect(await dispatch(id,biz,true)).toBe(true);
    expect(await dispatch(id,biz,true)).toBe(false);
    expect(await dispatchState(id)).toMatchObject({status:'sending',sent_at:expect.any(Date),financial_disposition:'reserved'});
    const ordinary = await attempt(biz,{purpose:null});
    await svc("UPDATE message_send_attempts SET status='sending',sent_at=now() WHERE id=$1",[ordinary]);
    expect(await dispatchState(ordinary)).toMatchObject({status:'sending'});
  });

  it('OFF after reserved shared attempt denies marker, cancels exact unused reservation and never manufactures failed send', async () => {
    const biz=await shop();
    const {id}=await send(biz);
    await toggle(false);
    try {
      expect(await dispatch(id,biz,true)).toBe(false);
      expect(await cancel(id,biz,randomUUID())).toBe(false);
      expect(await dispatchState(id)).toMatchObject({status:'pending_authorization',sent_at:null,financial_disposition:'reserved'});
      expect(await cancel(id,biz)).toBe(true);
      expect(await cancel(id,biz)).toBe(true);
      expect(await dispatchState(id)).toMatchObject({status:'pending_authorization',sent_at:null,financial_disposition:'released',genuine_dispatch_cancelled_at_653:expect.any(Date)});
      expect(await usage(biz)).toMatchObject({exempt_count:0});
    } finally {await toggle(true);}
    expect(await dispatch(id,biz,true)).toBe(false);
  });

  it('OFF after admission with financial gate OFF denies marker and cancellation prevents late reservation', async () => {
    await config(false);
    const biz=await shop();
    const {id,r}=await send(biz);
    expect(r).toMatchObject({enforcement_required:false});
    await toggle(false);
    try {
      expect(await dispatch(id,biz,false)).toBe(false);
      expect(await cancel(id,biz)).toBe(true);
      expect(await dispatchState(id)).toMatchObject({status:'pending_authorization',sent_at:null,financial_disposition:'pending_authorization',genuine_dispatch_cancelled_at_653:expect.any(Date)});
    } finally {await toggle(true);}
    await config(true);
    await expect(authorize(id)).rejects.toMatchObject({code:'42501'});
    expect(await dispatch(id,biz,false)).toBe(false);
    expect(await usage(biz)).toBeUndefined();
  });

  it('OFF after authorization of own-number payer also denies final marker and cancels without a platform charge', async () => {
    const biz=await shop(), channel=randomUUID(), pnid='m653-cutoff-'+channel;
    await q(`INSERT INTO whatsapp_channels(id,country_code,channel_type,business_id,provider,phone_number,phone_number_id,connection_method,meta_access_token)
      VALUES($1,'NG','dedicated',$2,'meta_cloud',$3,$4,'embedded_signup','enc:test-own')`,
    [channel,biz,'2346'+(Date.now()%1e9),pnid]);
    const {id,r}=await send(biz,{channel,pnid});
    expect(r).toMatchObject({enforcement_required:false,reason:'merchant_account'});
    await toggle(false);
    try {
      expect(await dispatch(id,biz,false)).toBe(false);
      expect(await cancel(id,biz)).toBe(true);
      expect(await dispatchState(id)).toMatchObject({status:'pending_authorization',sent_at:null,financial_disposition:'pending_authorization',genuine_dispatch_cancelled_at_653:expect.any(Date)});
      expect(await stamp(id)).toMatchObject({payer:'merchant',reply_allowance:null});
      expect(await usage(biz)).toBeUndefined();
    } finally {await toggle(true);}
  });

  it('ambiguous marker ACK reconciles only this exact unused marked claim, including after pause', async () => {
    const biz=await shop(), other=await shop();
    const {id}=await send(biz);
    expect(await dispatch(id,biz,true)).toBe(true); // marker commits; sender never receives positive ACK
    await toggle(false);
    try {
      expect(await cancel(id,other)).toBe(false);
      expect(await cancel(id,biz,randomUUID())).toBe(false);
      expect(await dispatchState(id)).toMatchObject({status:'sending',financial_disposition:'reserved'});
      expect(await cancel(id,biz)).toBe(true);
      expect(await cancel(id,biz)).toBe(true);
      expect(await dispatchState(id)).toMatchObject({status:'sending',sent_at:expect.any(Date),financial_disposition:'released',genuine_dispatch_cancelled_at_653:expect.any(Date)});
      expect(await usage(biz)).toMatchObject({exempt_count:0});
    } finally {await toggle(true);}
    expect(await dispatch(id,biz,true)).toBe(false);
    const {id: accepted}=await send(biz);
    expect(await dispatch(accepted,biz,true)).toBe(true);
    await svc("UPDATE message_send_attempts SET status='accepted',meta_message_id=$2,meta_accepted_at=now() WHERE id=$1",[accepted,'wamid.'+randomUUID()]);
    expect(await cancel(accepted,biz)).toBe(false);
    expect(await dispatchState(accepted)).toMatchObject({status:'accepted',financial_disposition:'reserved',genuine_dispatch_cancelled_at_653:null});
  });

  it('marker-first transaction holds rollout lock until commit; next attempts see OFF', async () => {
    const biz=await shop();
    const a=await send(biz), b=await send(biz);
    const marker=await pool.connect(), setter=await pool.connect();
    let pending:Promise<unknown>|undefined;
    try {
      const m=(await marker.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      const t=(await setter.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      await marker.query('BEGIN; SET LOCAL ROLE service_role');
      expect((await marker.query('SELECT public.svc_genuine_dispatch_653($1,$2,$3,true) r',[a.id,biz,claims.get(a.id)])).rows).toEqual([{r:true}]);
      pending=setter.query('SELECT private.genuine_set_rollout_649(false,$1,$2)',[admin,'marker-first fixture']);
      await waitForBlocked(t,m);
      await marker.query('COMMIT');
      await pending;
      expect(await dispatch(b.id,biz,true)).toBe(false);
      expect(await dispatchState(a.id)).toMatchObject({status:'sending'});
    } finally {
      await marker.query('ROLLBACK');
      await pending?.catch(()=>undefined);
      marker.release();setter.release();
      await toggle(true);
    }
  });

  it('cutoff-first transaction holds marker until committed OFF and denies provider authorization', async () => {
    const biz=await shop();
    const {id}=await send(biz);
    const setter=await pool.connect(), marker=await pool.connect();
    let pending:Promise<pg.QueryResult>|undefined;
    try {
      const s=(await setter.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      const m=(await marker.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      await setter.query('BEGIN');
      await setter.query('SELECT private.genuine_set_rollout_649(false,$1,$2)',[admin,'cutoff-first fixture']);
      await marker.query('BEGIN; SET LOCAL ROLE service_role');
      pending=marker.query('SELECT public.svc_genuine_dispatch_653($1,$2,$3,true) r',[id,biz,claims.get(id)]);
      await waitForBlocked(m,s);
      await setter.query('COMMIT');
      expect((await pending).rows).toEqual([{r:false}]);
      await marker.query('COMMIT');
      expect(await dispatchState(id)).toMatchObject({status:'pending_authorization',sent_at:null});
    } finally {
      await setter.query('ROLLBACK');
      await pending?.catch(()=>undefined);
      await marker.query('ROLLBACK');
      setter.release();marker.release();
      await toggle(true);
    }
  });

  it('rejects smuggled sending insert, missing claim and terminal financial attempt', async () => {
    const biz=await shop();
    await expect(svc(`INSERT INTO message_send_attempts(business_id,attempt_scope,recipient_phone,message_category,billing_purpose,status,sent_at,genuine_dispatch_claim_653)
      VALUES($1,'business',$2,'service','genuine_check','sending',now(),$3)`,[biz,phone,randomUUID()])).rejects.toMatchObject({code:'42501'});
    await expect(svc(`INSERT INTO message_send_attempts(business_id,attempt_scope,recipient_phone,message_category,billing_purpose)
      VALUES($1,'business',$2,'service','genuine_check')`,[biz,phone])).rejects.toMatchObject({code:'42501'});
    const {id}=await send(biz);
    await svc("SELECT public.settle_message_cost($1,'released')",[id]);
    expect(await dispatch(id,biz,true)).toBe(false);
    expect(await dispatch(id,biz,false)).toBe(false);
    expect(await dispatchState(id)).toMatchObject({status:'pending_authorization',financial_disposition:'released'});
  });

  it('rollback requires disabled rollout and preserves any historical purpose evidence', async () => {
    await expect(script(rollback)).rejects.toThrow(/disabled Verify rollout/);
    await toggle(false);
    await expect(script(rollback)).rejects.toThrow(/Verify billing history exists/);
    expect(await svc('SELECT public.svc_genuine_bot_ready_653() r')).toEqual([{ r: false }]);
  });
});
