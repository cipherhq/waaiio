/**
 * M608 fair-use warnings follow the current trial — real PostgreSQL tests (follow-up to M602 / #1315; reviews B P2-A
 * and A/B P3-A; coordinator/CTO 2026-12-09 option A; Owner 2026-12-09 "No, keep the old count").
 *
 * Runs against a database with every migration applied (a clone of the catalog oracle's replay), through
 * check_or_authorize_send and the svc_ status / claim functions as service_role, the role the app uses.
 *
 * Proves:
 *   - the trial start: set at sign-up, reset when an ended trial is revived, kept when a live trial is extended;
 *   - a revived trial is warned at 80%, 100% and credit-empty although an earlier non-trial month has all three stamps;
 *   - a revived trial whose trial replies were already used warns at 100% at once, once per trial;
 *   - once per trial still holds across a month boundary inside one trial;
 *   - a trial ending mid-month: its stamps do not silence the Free plan's warnings for the rest of that month;
 *   - the trial's never-counted total starts at the trial's month;
 *   - catalog: the table is private with RLS and no grants; the new functions have no app-role EXECUTE.
 *
 * This suite FAILS, never skips, without a database.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_m608_test \
 *     npx vitest run lib/__tests__/fair-use-trial-scope-608-db.test.ts
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M608 fair-use trial-scope tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(dbUrl).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/608_fair_use_trial_scope.sql', 'utf8');
pg.types.setTypeParser(20, Number);
let pool: pg.Pool;
type Row = Record<string, unknown>;

async function q<T = Row>(text: string, values: unknown[] = []): Promise<T[]> {
  return (await pool.query(text, values)).rows as T[];
}
/** Run as service_role, the role the app uses, in one transaction. */
async function svc<T = Row>(text: string, values: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN; SET LOCAL ROLE service_role');
    const r = await c.query(text, values);
    await c.query('COMMIT');
    return r.rows as T[];
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally { c.release(); }
}
async function svcError(text: string, values: unknown[] = []): Promise<string> {
  try { await svc(text, values); return ''; } catch (e) { return (e as Error).message; }
}

const OWNER = '00000000-0000-0000-0000-000000006081';
const ADMIN = '00000000-0000-0000-0000-000000006082';
const SESSION = 'session-608';
const SHARED = randomUUID();
const SHARED_PNID = `shared-608-${SHARED.slice(0, 6)}`;

/** Free plan 5 a month so 80% is reply 4 and 100% is reply 5; grace 2. */
const FAIR = { monthly_free_replies_by_tier: { free: 5, growth: 10, business: 20 }, trial_free_replies: 3,
  reply_grace_per_month: 2, payment_step_exempt_daily_cap: 2, soft_until: null, counting_starts_at: null };
const RATES = { marketing: 800, utility: 300, service: 5, '*': 500, sms_cost: 698, service_over_limit: 13, service_over_limit_max: 30 };
const pricing = (rates: Row = RATES, cap = 100000000) => ({ NGN: { default_cost_minor: 500, default_spend_cap_minor: cap, rates: { NG: rates } } });
const future = (days: number) => new Date(Date.now() + days * 86400000).toISOString();

async function setConfig(opts: { fair?: unknown; pricing?: unknown; gate?: unknown } = {}): Promise<string> {
  const snap: Row = { messaging_financial_gate: opts.gate === undefined ? true : opts.gate, messaging_pricing: opts.pricing ?? pricing() };
  if (opts.fair !== undefined) snap.reply_fair_use = opts.fair;
  const [r] = await q<{ id: string }>(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
    VALUES ($1::jsonb, clock_timestamp(), $2) RETURNING id`, [JSON.stringify(snap), OWNER]);
  return r.id;
}

async function shop(opts: { tier?: string; trialDays?: number | null; credit?: number } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, subscription_tier)
    VALUES ($1, 'm608', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', $4::subscription_tier)`, [id, `m608-${id.slice(0, 8)}`, OWNER, opts.tier ?? 'free']);
  await q(`UPDATE businesses SET feature_trial_ends_at = $2 WHERE id = $1`,
    [id, opts.trialDays === undefined || opts.trialDays === null ? null : future(opts.trialDays)]);
  if (opts.credit) await credit(id, opts.credit);
  return id;
}
async function credit(biz: string, amount: number) {
  await q(`INSERT INTO messaging_allowances (business_id, type, amount_minor, currency_code, remaining_minor, source_ref)
    VALUES ($1, 'purchased', $2, 'NGN', $2, $3)`, [biz, amount, `m608-${randomUUID()}`]);
}

type AttemptOpts = { purpose?: string | null; flow?: boolean | null; category?: string; estimated?: number | null };
async function attempt(biz: string, o: AttemptOpts = {}): Promise<string> {
  const [r] = await svc<{ id: string }>(`INSERT INTO message_send_attempts
    (business_id, attempt_scope, recipient_phone, recipient_country_code, message_category, phone_number_id, channel_id,
     billing_purpose, flow_active, estimated_cost_minor)
    VALUES ($1, 'business', '+2348000000002', 'NG', $2, $3, $4, $5, $6, $7) RETURNING id`,
  [biz, o.category ?? 'service', SHARED_PNID, SHARED, o.purpose ?? null, o.flow ?? null, o.estimated ?? null]);
  return r.id;
}
async function check(id: string): Promise<Row> {
  const [r] = await svc<{ r: Row }>(`SELECT public.check_or_authorize_send($1) AS r`, [id]);
  return r.r;
}
async function send(biz: string, o: AttemptOpts = {}) { const id = await attempt(biz, o); return { id, r: await check(id) }; }
async function usage(biz: string): Promise<Row> {
  const [r] = await q(`SELECT included_count, exempt_count, over_limit_count, grace_count, warned_80_at, warned_100_at, warned_no_credit_at
    FROM business_reply_usage WHERE business_id = $1
     AND period_start = date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`, [biz]);
  return r ?? { included_count: 0, exempt_count: 0, over_limit_count: 0, grace_count: 0, warned_80_at: null, warned_100_at: null, warned_no_credit_at: null };
}
async function status(biz: string): Promise<Row> {
  const [r] = await svc<{ r: Row }>(`SELECT public.svc_business_reply_status($1) AS r`, [biz]);
  return r.r;
}
async function claim(biz: string): Promise<Row> {
  const [r] = await svc<{ r: Row }>(`SELECT public.svc_claim_reply_usage_warning($1) AS r`, [biz]);
  return r.r;
}
async function fill(biz: string, n: number) {
  for (let i = 0; i < n; i++) expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included' });
}

const PREV = `date_trunc('month', (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 month') AT TIME ZONE 'UTC'`;
const past = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
async function setTrialEnd(biz: string, iso: string | null) {
  await q(`UPDATE businesses SET feature_trial_ends_at = $2 WHERE id = $1`, [biz, iso]);
}
async function trialStart(biz: string): Promise<Date | null> {
  const [r] = await q<{ started_at: Date }>(`SELECT started_at FROM private.feature_trial_starts WHERE business_id = $1`, [biz]);
  return r?.started_at ?? null;
}
/** Last month, when the shop was not in a trial: every warning already sent. */
async function lastMonthAllWarned(biz: string) {
  await q(`INSERT INTO business_reply_usage (business_id, period_start, included_count, exempt_count, warned_80_at, warned_100_at, warned_no_credit_at)
    VALUES ($1, ${PREV}, 5, 4, ${PREV} + interval '10 days', ${PREV} + interval '11 days', ${PREV} + interval '12 days')`, [biz]);
}
async function noCredit(biz: string) {
  await q(`UPDATE messaging_allowances SET remaining_minor = 0 WHERE business_id = $1`, [biz]);
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'owner-608@test.example', '{}'), ($2, 'admin-608@test.example', '{"role":"admin"}')
    ON CONFLICT (id) DO NOTHING`, [OWNER, ADMIN]);
  await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method)
    VALUES ($1, 'NG', 'shared', NULL, 'meta_cloud', $2, $3, 'shared')`, [SHARED, `2348${Date.now() % 1e9}`, SHARED_PNID]);
  await setConfig({ fair: FAIR });
}, 120000);
afterAll(async () => { await pool?.end(); });
beforeEach(async () => { await setConfig({ fair: { ...FAIR, trial_free_replies: 5 } }); });

describe('the start of the current trial', () => {
  it('is set at sign-up, kept when a live trial is extended, and reset when an ended trial is revived', async () => {
    const id = randomUUID();
    await q(`INSERT INTO platform_settings (key, value) VALUES ('trial_days', '14'::jsonb) ON CONFLICT (key) DO UPDATE SET value = '14'::jsonb`);
    await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, subscription_tier)
      VALUES ($1, 'm608', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', 'free')`, [id, `m608-${id.slice(0, 8)}`, OWNER]);
    const signUp = await trialStart(id);
    expect(signUp).not.toBeNull();
    await setTrialEnd(id, future(30));                      // extend a live trial
    expect(await trialStart(id)).toEqual(signUp);
    await setTrialEnd(id, past(1));                         // the trial ends
    expect(await trialStart(id)).toEqual(signUp);
    await setTrialEnd(id, future(7));                       // revived
    const revived = await trialStart(id);
    expect(revived!.getTime()).toBeGreaterThan(signUp!.getTime());
    // A shop with no trial clock at sign-up gets its start when a trial is first given.
    const none = await shop();
    // As if it signed up with no trial clock (trial_days unset): no start recorded.
    await q(`DELETE FROM private.feature_trial_starts WHERE business_id = $1`, [none]);
    expect(await trialStart(none)).toBeNull();
    await setTrialEnd(none, future(3));
    expect(await trialStart(none)).not.toBeNull();
  });
});

describe('B P2-A: a revived trial is warned again', () => {
  it('80%, 100% and credit-empty, although a non-trial month before it has all three stamps', async () => {
    const biz = await shop({ credit: 13 });
    await lastMonthAllWarned(biz);
    await setTrialEnd(biz, future(7));                      // revived: trial clock from empty to the future
    expect(await status(biz)).toMatchObject({ trial: true, used: 0, included: 5, level: 'ok',
      warned_80_at: null, warned_100_at: null, warned_no_credit_at: null, exempt_count: 0 });
    await fill(biz, 3);
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included', warn_due: true });
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '80' });
    expect(await claim(biz)).toMatchObject({ claimed: false });
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included', warn_due: true });
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '100' });
    expect(await claim(biz)).toMatchObject({ claimed: false });
    await noCredit(biz);
    expect(await status(biz)).toMatchObject({ level: 'no_credit', warned_no_credit_at: null });
    expect(await claim(biz)).toMatchObject({ claimed: true, level: 'no_credit' });
    expect(await claim(biz)).toMatchObject({ claimed: false });
  });

  it('Owner: a revived trial keeps the replies already used, so it warns at 100% at once, once per trial', async () => {
    const biz = await shop({ credit: 1000 });
    // The first trial used all 5 trial replies and was warned at 100% last month; then it ended.
    await q(`INSERT INTO business_reply_usage (business_id, period_start, included_count, trial_included_count, warned_80_at, warned_100_at)
      VALUES ($1, ${PREV}, 5, 5, ${PREV} + interval '3 days', ${PREV} + interval '4 days')`, [biz]);
    await q(`INSERT INTO business_reply_trial_usage (business_id, trial_replies_used) VALUES ($1, 5)`, [biz]);
    await setTrialEnd(biz, past(2));
    await setTrialEnd(biz, future(7));                      // revived
    expect(await status(biz)).toMatchObject({ trial: true, used: 5, included: 5, level: '100', warned_100_at: null });
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'over_limit', warn_due: true });
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '100' });
    expect(await claim(biz)).toMatchObject({ claimed: false });
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'over_limit', warn_due: false });
    expect(await claim(biz)).toMatchObject({ claimed: false });
  });

  it('inside one trial, once per trial still holds across a month boundary; never counted is for the trial', async () => {
    const biz = await shop({ trialDays: 10, credit: 1000 });
    await q(`UPDATE private.feature_trial_starts SET started_at = ${PREV} + interval '5 days' WHERE business_id = $1`, [biz]);
    await q(`INSERT INTO business_reply_usage (business_id, period_start, included_count, trial_included_count, exempt_count, warned_80_at)
      VALUES ($1, ${PREV}, 3, 3, 2, ${PREV} + interval '20 days')`, [biz]);
    await q(`INSERT INTO business_reply_trial_usage (business_id, trial_replies_used) VALUES ($1, 3)`, [biz]);
    expect((await send(biz)).r).toMatchObject({ authorized: true, warn_due: false });
    expect(await status(biz)).toMatchObject({ trial: true, used: 4, level: '80', exempt_count: 2 });
    expect(await claim(biz)).toMatchObject({ claimed: false });
    // A trial started this month: last month's never-counted replies are not this trial's.
    await q(`UPDATE private.feature_trial_starts SET started_at = clock_timestamp() - interval '1 second' WHERE business_id = $1`, [biz]);
    expect(await status(biz)).toMatchObject({ exempt_count: 0, warned_80_at: null });
  });
});

describe('A/B P3-A: a trial ending mid-month', () => {
  it('its stamps do not silence the Free plan warnings for the rest of the month', async () => {
    await setConfig({ fair: { ...FAIR, trial_free_replies: 3 } });
    const biz = await shop({ trialDays: 5, credit: 1000 });
    await fill(biz, 3);
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '100' });   // during the trial
    const during = await usage(biz);
    expect(during.warned_80_at).not.toBeNull();
    expect(during.warned_100_at).not.toBeNull();
    await setTrialEnd(biz, new Date(Date.now() + 1000).toISOString());
    await new Promise(r => setTimeout(r, 1100));             // the trial has now ended this month
    // The Free plan: 5 a month; the 3 trial replies count in this month.
    expect(await status(biz)).toMatchObject({ trial: false, used: 3, included: 5, level: 'ok', warned_80_at: null, warned_100_at: null });
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included', warn_due: true });
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '80' });
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included', warn_due: true });
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '100' });
    expect(await claim(biz)).toMatchObject({ claimed: false });
    // The 100 claim replaced the trial-time 80 stamp rather than keeping it.
    const after = await usage(biz);
    expect(new Date(after.warned_80_at as string).getTime()).toBeGreaterThan(new Date(during.warned_80_at as string).getTime());
  });

  it('a shop whose trial ended in an earlier month is warned per month as before', async () => {
    const biz = await shop({ credit: 1000 });
    await setTrialEnd(biz, future(3));
    await setTrialEnd(biz, past(40));
    await fill(biz, 4);
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '80' });
    expect(await claim(biz)).toMatchObject({ claimed: false });
  });
});

describe('catalog (DB-002, DB-003)', () => {
  it('the trial-start table is private, RLS on, no grants; the new functions have no app-role EXECUTE', async () => {
    const [t] = await q<{ rls: boolean; acl: string | null }>(`SELECT relrowsecurity AS rls, relacl::text AS acl FROM pg_class
      WHERE oid = 'private.feature_trial_starts'::regclass`);
    expect(t.rls).toBe(true);
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const [p] = await q<{ x: boolean }>(`SELECT has_table_privilege($1, 'private.feature_trial_starts', 'SELECT')
        OR has_table_privilege($1, 'private.feature_trial_starts', 'INSERT') OR has_table_privilege($1, 'private.feature_trial_starts', 'UPDATE') AS x`, [role]);
      expect(p.x).toBe(false);
    }
    expect(await svcError(`SELECT * FROM private.feature_trial_starts`)).toMatch(/permission denied/);
    for (const sig of ['private.reply_warning_floor(uuid,boolean,timestamptz,timestamptz)', 'private.record_feature_trial_start()',
      'private.reply_fair_use_authorize(uuid,uuid,jsonb,timestamptz)']) {
      const [p] = await q<{ x: boolean }>(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') OR has_function_privilege('authenticated', $1, 'EXECUTE')
        OR has_function_privilege('anon', $1, 'EXECUTE') AS x`, [sig]);
      expect(p.x).toBe(false);
    }
    const defs = await q<{ secdef: boolean; cfg: string[] | null }>(`SELECT prosecdef AS secdef, proconfig AS cfg FROM pg_proc
      WHERE oid IN ('private.business_reply_status(uuid,timestamptz)'::regprocedure, 'private.claim_reply_usage_warning(uuid)'::regprocedure,
        'private.record_feature_trial_start()'::regprocedure)`);
    expect(defs).toHaveLength(3);
    for (const d of defs) { expect(d.secdef).toBe(true); expect(d.cfg).toEqual(['search_path=""']); }
    for (const sig of ['public.svc_business_reply_status(uuid)', 'public.svc_claim_reply_usage_warning(uuid)']) {
      const [p] = await q<{ anon: boolean; auth: boolean; svc: boolean }>(`SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') AS auth, has_function_privilege('service_role', $1, 'EXECUTE') AS svc`, [sig]);
      expect(p).toEqual({ anon: false, auth: false, svc: true });
    }
    const [r] = await q<{ v: boolean }>(`SELECT private.reply_fair_use_release_ready() AS v`);
    expect(r.v).toBe(false);
  });
});
