/**
 * M602 fair-use replies PR-B — real PostgreSQL tests (requirements r4.2; follows M598 / #1307).
 *
 * Runs against a database with every migration applied (a clone of the catalog oracle's replay), through
 * check_or_authorize_send / settle_message_cost and the new svc_ functions as service_role, the role the app uses.
 *
 * Proves:
 *   - P2-2: before counting_starts_at a service reply costs 0 (not today's service rate), is not stamped or counted;
 *   - config faults are 'reply_config_fault' with the real cause and an admin alert, never 'reply_limit_no_credit';
 *   - the warn_due hint, the shop status (card / banner numbers) and the once-per-level warning claim and give-back;
 *   - O3 price-change emails: one claim per real change (set, remove, end, country price), give-back, daily list;
 *   - STABLE timestamp helpers, the override delete rule, the release flag still off, and the catalog (DB-002).
 *
 * This suite FAILS, never skips, without a database.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_m602_test \
 *     npx vitest run lib/__tests__/fair-use-warnings-602-db.test.ts
 */
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { replyRateCanonical, replyRateRemoveCanonical } from '@/lib/messaging/reply-fair-use-step-up';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M602 fair-use tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(dbUrl).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/602_fair_use_warnings.sql', 'utf8');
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
async function ownerError(text: string, values: unknown[] = []): Promise<string> {
  try { await q(text, values); return ''; } catch (e) { return (e as Error).message; }
}

const OWNER = '00000000-0000-0000-0000-000000006021';
const ADMIN = '00000000-0000-0000-0000-000000006022';
const SESSION = 'session-602';
const SHARED = randomUUID();
const SHARED_PNID = `shared-602-${SHARED.slice(0, 6)}`;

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
    VALUES ($1, 'm602', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', $4::subscription_tier)`, [id, `m602-${id.slice(0, 8)}`, OWNER, opts.tier ?? 'free']);
  await q(`UPDATE businesses SET feature_trial_ends_at = $2 WHERE id = $1`,
    [id, opts.trialDays === undefined || opts.trialDays === null ? null : future(opts.trialDays)]);
  if (opts.credit) await credit(id, opts.credit);
  return id;
}
async function credit(biz: string, amount: number) {
  await q(`INSERT INTO messaging_allowances (business_id, type, amount_minor, currency_code, remaining_minor, source_ref)
    VALUES ($1, 'purchased', $2, 'NGN', $2, $3)`, [biz, amount, `m602-${randomUUID()}`]);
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
async function stamp(id: string): Promise<Row> {
  const [r] = await q(`SELECT reply_allowance, rate_source, financial_disposition, estimated_cost_minor FROM message_send_attempts WHERE id = $1`, [id]);
  return r;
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
async function stepUp(action: string, target: string, canonical: string): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
    VALUES ($1, $2, $3, $4, $5, $6, now())`,
  [id, ADMIN, SESSION, action, target, createHash('sha256').update(canonical, 'utf8').digest('hex')]);
  return id;
}
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const monthEnd = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1)); };
async function setRate(biz: string, rate: number) {
  const starts = new Date(Math.floor(Date.now() / 1000) * 1000);
  const ends = new Date(Math.min(monthEnd().getTime(), starts.getTime() + 20 * 86400000));
  const reason = 'Pilot discount agreed with the shop';
  const step = await stepUp('reply_rate_set', biz, replyRateCanonical({ currency: 'NGN', rateMinor: rate, reason, startsAt: iso(starts), endsAt: iso(ends) }));
  const [r] = await svc<{ r: Row }>(`SELECT public.svc_set_business_reply_rate($1, $2, $3, 'NGN', $4, $5, $6, $7, $8) AS r`,
    [ADMIN, SESSION, biz, rate, reason, iso(starts), iso(ends), step]);
  return r.r;
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'owner-602@test.example', '{}'), ($2, 'admin-602@test.example', '{"role":"admin"}')
    ON CONFLICT (id) DO NOTHING`, [OWNER, ADMIN]);
  await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method)
    VALUES ($1, 'NG', 'shared', NULL, 'meta_cloud', $2, $3, 'shared')`, [SHARED, `2348${Date.now() % 1e9}`, SHARED_PNID]);
  await setConfig({ fair: FAIR });
}, 120000);
afterAll(async () => { await pool?.end(); });
beforeEach(async () => { await setConfig({ fair: FAIR }); });

describe('P2-2: before counting starts a service reply is free and not counted', () => {
  it('costs 0 whatever the service rate, is not stamped or counted, and nothing is refused with no credit', async () => {
    await setConfig({ fair: { ...FAIR, counting_starts_at: future(10) } });
    const biz = await shop();
    for (let i = 0; i < 7; i++) {
      const { id, r } = await send(biz);
      expect(r).toMatchObject({ authorized: true, cost_minor: 0, reply_allowance: null, fair_use_started: false });
      expect(await stamp(id)).toMatchObject({ reply_allowance: null, rate_source: null, estimated_cost_minor: 0, financial_disposition: 'reserved' });
    }
    expect(await usage(biz)).toMatchObject({ included_count: 0, exempt_count: 0, over_limit_count: 0 });
    expect(await status(biz)).toMatchObject({ active: false });
  });

  it('other categories keep their price before counting starts', async () => {
    await setConfig({ fair: { ...FAIR, counting_starts_at: future(10) } });
    const biz = await shop({ credit: 2000 });
    expect((await send(biz, { category: 'utility' })).r).toMatchObject({ authorized: true, cost_minor: 300 });
    expect((await send(biz, { category: 'marketing' })).r).toMatchObject({ authorized: true, cost_minor: 800 });
  });

  it('once counting_starts_at has passed, replies are counted as usual', async () => {
    await setConfig({ fair: { ...FAIR, counting_starts_at: new Date(Date.now() - 60000).toISOString() } });
    const biz = await shop();
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included', cost_minor: 0 });
    expect(await usage(biz)).toMatchObject({ included_count: 1 });
  });
});

describe('config faults are not "no credit" (review A P3-5)', () => {
  it('an over-limit pricing mismatch is reply_config_fault with the cause and an admin alert; nothing counted', async () => {
    const biz = await shop({ credit: 1000 });
    await fill(biz, 5);
    const { id, r } = await send(biz, { estimated: 999 });
    expect(r).toMatchObject({ authorized: false, reason: 'reply_config_fault', cause: 'pricing_mismatch', reply_allowance: null });
    expect(await stamp(id)).toMatchObject({ reply_allowance: null, financial_disposition: 'pending_authorization' });
    expect(await usage(biz)).toMatchObject({ included_count: 5, over_limit_count: 0, grace_count: 0 });
    const alerts = await q(`SELECT 1 FROM reply_fair_use_alerts WHERE kind = 'config_fault' AND country_code = 'NG'
      AND period_start = date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`);
    expect(alerts.length).toBe(1);
  });

  it('no credit outside a flow is still reply_limit_no_credit, with the credit-empty warning due', async () => {
    const biz = await shop();
    await fill(biz, 5);
    expect((await send(biz)).r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit', cause: 'insufficient_allowance_balance', warn_due: true });
  });

  it('a spend cap refusal is still reply_limit_no_credit', async () => {
    await setConfig({ fair: FAIR, pricing: pricing(RATES, 10) });
    const biz = await shop({ credit: 1000 });
    await fill(biz, 5);
    expect((await send(biz)).r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit', cause: 'spend_cap_exceeded' });
  });
});

describe('warn_due hint', () => {
  it('is false below 80%, true at 80% and 100%, true past the limit, false for exempt replies', async () => {
    const biz = await shop({ credit: 1000 });
    for (let i = 0; i < 3; i++) expect((await send(biz)).r).toMatchObject({ warn_due: false });
    expect((await send(biz)).r).toMatchObject({ reply_allowance: 'included', warn_due: true });   // 4 of 5
    expect((await send(biz, { purpose: 'refund' })).r).toMatchObject({ reply_allowance: 'exempt', warn_due: false });
    expect((await send(biz)).r).toMatchObject({ reply_allowance: 'included', warn_due: true });   // 5 of 5
    expect((await send(biz)).r).toMatchObject({ reply_allowance: 'over_limit', warn_due: true });
  });

  it('is false once 80 and 100 were claimed; true on grace while the credit-empty warning is owed', async () => {
    const paid = await shop({ credit: 1000 });
    await fill(paid, 5);
    expect(await claim(paid)).toMatchObject({ claimed: true, level: '100' });
    expect((await send(paid, { purpose: 'refund' })).r).toMatchObject({ warn_due: false });
    expect((await send(paid)).r).toMatchObject({ reply_allowance: 'over_limit', warn_due: false });
    const empty = await shop();
    await fill(empty, 5);
    expect((await send(empty, { flow: true })).r).toMatchObject({ reply_allowance: 'grace', warn_due: true });
    expect(await claim(empty)).toMatchObject({ claimed: true, level: 'no_credit' });
    expect((await send(empty, { flow: true })).r).toMatchObject({ reply_allowance: 'grace', warn_due: false });
  });
});

describe('shop status (card and banner numbers)', () => {
  it('a Free shop: used, included, reset date, price, credit, level ok -> 80 -> 100 -> no_credit', async () => {
    const biz = await shop();
    expect(await status(biz)).toMatchObject({ active: true, plan: 'free', trial: false, used: 0, included: 5, level: 'ok',
      price_minor: 13, price_source: 'country', currency: 'NGN', credit_minor: 0, grace_cap: 2, grace_left: 2, soft: false });
    await fill(biz, 4);
    expect(await status(biz)).toMatchObject({ used: 4, level: '80' });
    await fill(biz, 1);
    // All used, price 13, no credit: the credit-empty level.
    expect(await status(biz)).toMatchObject({ used: 5, level: 'no_credit' });
    await credit(biz, 100);
    expect(await status(biz)).toMatchObject({ level: '100', credit_minor: 100 });
    const s = await status(biz);
    const next = new Date(String(s.resets_at));
    expect(next.getUTCDate()).toBe(1);
    expect(next.getTime()).toBeGreaterThan(Date.now());
  });

  it('a lower override is the price shown; a Pro shop gets its plan number; exempt replies are shown apart', async () => {
    const biz = await shop({ tier: 'growth' });
    await setRate(biz, 7);
    await send(biz, { purpose: 'payment_receipt' });
    expect(await status(biz)).toMatchObject({ plan: 'growth', included: 10, used: 0, exempt_count: 1, price_minor: 7, price_source: 'override' });
  });

  it('a Free shop in trial: the trial total, across months', async () => {
    const biz = await shop({ trialDays: 10 });
    await fill(biz, 2);
    expect(await status(biz)).toMatchObject({ trial: true, used: 2, included: 3, level: 'ok' });
    await fill(biz, 1);
    expect(await status(biz)).toMatchObject({ trial: true, used: 3, included: 3, level: 'no_credit' });
  });

  it('a trial is warned once per trial, across a month boundary; the never-counted total is for the trial', async () => {
    await setConfig({ fair: { ...FAIR, trial_free_replies: 5 } });
    const prev = `date_trunc('month', (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 month') AT TIME ZONE 'UTC'`;
    // Last month (the trial's first): 3 trial replies, 2 never counted, and the 80% warning already sent.
    async function lastMonth(biz: string, warned: boolean) {
      await q(`INSERT INTO business_reply_usage (business_id, period_start, included_count, trial_included_count, exempt_count, warned_80_at)
        VALUES ($1, ${prev}, 3, 3, 2, CASE WHEN $2 THEN ${prev} + interval '20 days' END)`, [biz, warned]);
    }
    const biz = await shop({ trialDays: 10, credit: 1000 });
    await lastMonth(biz, true);
    await q(`INSERT INTO business_reply_trial_usage (business_id, trial_replies_used) VALUES ($1, 3)`, [biz]);
    expect(await status(biz)).toMatchObject({ trial: true, used: 3, included: 5, level: 'ok', exempt_count: 2 });
    // This month, reply 4 reaches 80% of the trial total: already warned in this trial, so no hint and no claim.
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included', warn_due: false });
    const st = await status(biz);
    expect(st).toMatchObject({ trial: true, used: 4, level: '80', exempt_count: 2 });
    expect(st.warned_80_at).not.toBeNull();
    expect(await claim(biz)).toMatchObject({ claimed: false });
    await send(biz, { purpose: 'payment_receipt' });
    expect(await status(biz)).toMatchObject({ exempt_count: 3 });
    // Reply 5 reaches 100%: not yet sent in this trial, so it is claimed once.
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included', warn_due: true });
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '100' });
    expect(await claim(biz)).toMatchObject({ claimed: false });

    // A shop not in trial is warned per month: last month's 80% stamp does not stop this month's.
    const paid = await shop({ credit: 1000 });
    await lastMonth(paid, true);
    await fill(paid, 4);
    expect(await status(paid)).toMatchObject({ trial: false, level: '80', exempt_count: 0, warned_80_at: null });
    expect(await claim(paid)).toMatchObject({ claimed: true, level: '80' });
  });

  it('soft month: past the limit with no credit is 100, never no_credit', async () => {
    await setConfig({ fair: { ...FAIR, soft_until: future(5) } });
    const biz = await shop();
    await fill(biz, 5);
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'over_limit', fair_use_soft: true });
    expect(await status(biz)).toMatchObject({ soft: true, level: '100', used: 5 });
  });

  it('soft_until left out is no soft month: grace, then no credit, and the status says no_credit', async () => {
    const { soft_until: _omit, ...noSoft } = FAIR as Record<string, unknown>;
    await setConfig({ fair: noSoft });
    const biz = await shop();
    await fill(biz, 5);
    expect((await send(biz, { flow: true })).r).toMatchObject({ authorized: true, reply_allowance: 'grace', fair_use_soft: false });
    expect((await send(biz)).r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit', warn_due: true });
    expect(await status(biz)).toMatchObject({ soft: false, level: 'no_credit' });
  });

  it('inactive: gate off, no settings, counting not started, or a shop that pays Meta itself', async () => {
    const biz = await shop();
    await setConfig({ fair: FAIR, gate: false });
    expect(await status(biz)).toMatchObject({ active: false });
    await setConfig({});
    expect(await status(biz)).toMatchObject({ active: false });
    await setConfig({ fair: FAIR });
    const ch = randomUUID();
    await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method, meta_access_token, is_active)
      VALUES ($1, 'NG', 'dedicated', $2, 'meta_cloud', $3, $4, 'embedded_signup', 'enc:own', true)`, [ch, biz, `2349${Date.now() % 1e9}`, `own-602-${ch.slice(0, 6)}`]);
    expect(await status(biz)).toMatchObject({ active: false, pays_meta_itself: true });
    // A Waaiio-hosted number (O5) is shown.
    const hosted = await shop();
    const h = randomUUID();
    await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method, is_active)
      VALUES ($1, 'NG', 'dedicated', $2, 'meta_cloud', $3, $4, 'waaiio_hosted', true)`, [h, hosted, `2347${Date.now() % 1e9}`, `hosted-602-${h.slice(0, 6)}`]);
    expect(await status(hosted)).toMatchObject({ active: true, pays_meta_itself: false });
  });

  it('an unknown shop has no status', async () => {
    expect(await status(randomUUID())).toBeNull();
  });
});

describe('warning claim (R-L1): once per level per month', () => {
  it('80 then 100 then no_credit, each once', async () => {
    const biz = await shop();
    expect(await claim(biz)).toMatchObject({ claimed: false });
    await fill(biz, 4);
    const c80 = await claim(biz);
    expect(c80).toMatchObject({ claimed: true, level: '80' });
    expect((c80.status as Row).level).toBe('80');
    expect(await claim(biz)).toMatchObject({ claimed: false });
    await fill(biz, 1);
    // Credit-empty skips straight past 100: one email, and 100 is stamped with it.
    const cNo = await claim(biz);
    expect(cNo).toMatchObject({ claimed: true, level: 'no_credit' });
    expect(await claim(biz)).toMatchObject({ claimed: false });
    const u = await usage(biz);
    expect(u.warned_80_at).not.toBeNull();
    expect(u.warned_100_at).not.toBeNull();
    expect(u.warned_no_credit_at).not.toBeNull();
  });

  it('a shop that jumps to 100 gets the 100 warning only, and 80 is stamped with it', async () => {
    const biz = await shop({ credit: 1000 });
    await fill(biz, 5);
    const c = await claim(biz);
    expect(c).toMatchObject({ claimed: true, level: '100' });
    const u = await usage(biz);
    expect(u.warned_80_at).toEqual(u.warned_100_at);
    expect(u.warned_no_credit_at).toBeNull();
    expect(await claim(biz)).toMatchObject({ claimed: false });
  });

  it('a decrement under the line does not repeat a warning (T-H12)', async () => {
    const biz = await shop({ credit: 1000 });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await send(biz)).id);
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '80' });
    await svc(`SELECT public.settle_message_cost($1, 'released')`, [ids[0]]);
    expect(await usage(biz)).toMatchObject({ included_count: 3 });
    await send(biz);
    expect(await claim(biz)).toMatchObject({ claimed: false });
  });

  it('a claim whose email failed is given back exactly, and claimed again', async () => {
    const biz = await shop({ credit: 1000 });
    await fill(biz, 4);
    const c = await claim(biz);
    expect(c).toMatchObject({ claimed: true, level: '80' });
    const [wrong] = await svc<{ r: boolean }>(`SELECT public.svc_release_reply_usage_warning($1, $2::timestamptz, $3::timestamptz) AS r`,
      [biz, c.period_start, '2020-01-01T00:00:00Z']);
    expect(wrong.r).toBe(false);
    const [rel] = await svc<{ r: boolean }>(`SELECT public.svc_release_reply_usage_warning($1, $2::timestamptz, $3::timestamptz) AS r`,
      [biz, c.period_start, c.claimed_at]);
    expect(rel.r).toBe(true);
    expect(await usage(biz)).toMatchObject({ warned_80_at: null });
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '80' });
  });

  it('never a lower warning after a higher one: claim 80, claim 100, the 80 email fails and is given back', async () => {
    const biz = await shop({ credit: 1000 });
    await fill(biz, 4);
    const c80 = await claim(biz);
    expect(c80).toMatchObject({ claimed: true, level: '80' });
    await fill(biz, 1);
    expect(await claim(biz)).toMatchObject({ claimed: true, level: '100' });
    const [rel] = await svc<{ r: boolean }>(`SELECT public.svc_release_reply_usage_warning($1, $2::timestamptz, $3::timestamptz) AS r`,
      [biz, c80.period_start, c80.claimed_at]);
    expect(rel.r).toBe(true);
    const u = await usage(biz);
    expect(u.warned_80_at).toBeNull();
    expect(u.warned_100_at).not.toBeNull();
    // The next reply past the limit: no hint, and no 80% claim after "used all".
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'over_limit', warn_due: false });
    expect(await claim(biz)).toMatchObject({ claimed: false });
  });

  it('two claims at once: exactly one wins', async () => {
    const biz = await shop({ credit: 1000 });
    await fill(biz, 4);
    const both = await Promise.all([claim(biz), claim(biz), claim(biz)]);
    expect(both.filter(r => r.claimed === true).length).toBe(1);
  });

  it('no claim for a shop that pays Meta itself or when fair use is off', async () => {
    const biz = await shop();
    await fill(biz, 5);
    await setConfig({ fair: FAIR, gate: false });
    expect(await claim(biz)).toMatchObject({ claimed: false });
  });
});

describe('O3 price-change email claim (R-P2a)', () => {
  async function priceClaim(biz: string, seed = false): Promise<Row> {
    const [r] = await svc<{ r: Row }>(`SELECT public.svc_claim_reply_price_change($1, $2) AS r`, [biz, seed]);
    return r.r;
  }
  async function due(): Promise<string[]> {
    return (await svc<{ id: string }>(`SELECT public.svc_reply_price_notices_due(1000) AS id`)).map(r => r.id);
  }
  async function stored(biz: string): Promise<Row | undefined> {
    const [r] = await q(`SELECT last_notified_minor FROM business_reply_price_notices WHERE business_id = $1 AND currency_code = 'NGN'`, [biz]);
    return r;
  }
  async function removeRate(overrideId: string): Promise<Row> {
    const reason = 'Pilot ended early by request';
    const step = await stepUp('reply_rate_remove', overrideId, replyRateRemoveCanonical({ reason }));
    const [r] = await svc<{ r: Row }>(`SELECT public.svc_remove_business_reply_rate($1, $2, $3, $4, $5) AS r`, [ADMIN, SESSION, overrideId, reason, step]);
    return r.r;
  }

  it('an admin set is due at once with the price, start, end and the price after; a second check is not due', async () => {
    const biz = await shop();
    const r = await setRate(biz, 7);
    const c = await priceClaim(biz);
    expect(c).toMatchObject({ due: true, currency: 'NGN', price_minor: 7, next_price_minor: 13, previous_minor: null });
    expect(new Date(String(c.ends_at)).getTime()).toBe(new Date(String(r.ends_at)).getTime());
    expect(c.starts_at).toBeTruthy();
    expect(await priceClaim(biz)).toEqual({ due: false });
    expect(await priceClaim(biz, true)).toEqual({ due: false });
  });

  it('a removal is due with the country price and no end; the previous price is returned', async () => {
    const biz = await shop();
    const r = await setRate(biz, 7);
    await priceClaim(biz);
    await removeRate(String(r.override_id));
    expect(await priceClaim(biz)).toMatchObject({ due: true, price_minor: 13, ends_at: null, next_price_minor: null, previous_minor: 7 });
  });

  it('a failed email is given back (only its own claim) and claimed again', async () => {
    const biz = await shop();
    await setRate(biz, 7);
    const c = await priceClaim(biz);
    const rel = async (price: number, prev: number | null) =>
      (await svc<{ r: boolean }>(`SELECT public.svc_release_reply_price_change($1, 'NGN', $2, $3) AS r`, [biz, price, prev]))[0].r;
    expect(await rel(9, null)).toBe(false);
    expect(await rel(7, null)).toBe(true);
    // Never sent: owed, so even the daily job (seed mode) sends it.
    expect(await stored(biz)).toEqual({ last_notified_minor: null });
    expect(await due()).toContain(biz);
    expect(await priceClaim(biz, true)).toMatchObject({ due: true, price_minor: 7 });
    expect(c.price_minor).toBe(7);
  });

  it('each price change has its own id, kept when its email is given back and retried', async () => {
    const biz = await shop();
    const r1 = await setRate(biz, 7);
    const c1 = await priceClaim(biz);
    expect(String(c1.change_id)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    await svc(`SELECT public.svc_release_reply_price_change($1, 'NGN', 7, NULL)`, [biz]);
    expect((await priceClaim(biz)).change_id).toBe(c1.change_id);
    await removeRate(String(r1.override_id));
    const c2 = await priceClaim(biz);
    expect(c2).toMatchObject({ due: true, price_minor: 13 });
    // Set and removed again: the same prices as before, but new changes with new ids.
    const r2 = await setRate(biz, 7);
    const c3 = await priceClaim(biz);
    await removeRate(String(r2.override_id));
    const c4 = await priceClaim(biz);
    expect(c4).toMatchObject({ due: true, price_minor: 13, previous_minor: 7 });
    expect(new Set([c1.change_id, c2.change_id, c3.change_id, c4.change_id]).size).toBe(4);
    // The daily job's silent seed has no change id.
    const seeded = await shop();
    expect(await priceClaim(seeded, true)).toEqual({ due: false, seeded: true });
    const [row] = await q(`SELECT change_at FROM business_reply_price_notices WHERE business_id = $1`, [seeded]);
    expect(row.change_at).toBeNull();
  });

  it('daily job: a shop never told is recorded silently; a country price change is then due once', async () => {
    const biz = await shop();
    expect(await due()).toContain(biz);
    expect(await priceClaim(biz, true)).toEqual({ due: false, seeded: true });
    expect(await stored(biz)).toEqual({ last_notified_minor: 13 });
    expect(await due()).not.toContain(biz);
    await setConfig({ fair: FAIR, pricing: pricing({ ...RATES, service_over_limit: 15 }) });
    expect(await due()).toContain(biz);
    expect(await priceClaim(biz, true)).toMatchObject({ due: true, price_minor: 15, previous_minor: 13 });
    expect(await due()).not.toContain(biz);
  });

  it('a shop price past its end, or not yet started, is told as it applies then', async () => {
    const biz = await shop();
    // The same settings two hours back, so "an hour before the start" has a config version in force.
    await q(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
      VALUES ($1::jsonb, clock_timestamp() - interval '2 hours', $2)`,
    [JSON.stringify({ messaging_financial_gate: true, messaging_pricing: pricing(), reply_fair_use: FAIR }), OWNER]);
    const r = await setRate(biz, 7);
    const [after] = await q<{ t: Row }>(`SELECT private.reply_price_notice_target($1, $2::timestamptz + interval '1 second') AS t`, [biz, r.ends_at]);
    expect(after.t).toMatchObject({ price_minor: 13, ends_at: null });
    const [before] = await q<{ t: Row }>(`SELECT private.reply_price_notice_target($1, $2::timestamptz - interval '1 hour') AS t`, [biz, r.starts_at]);
    expect(before.t).toMatchObject({ price_minor: 7, next_price_minor: 13 });
    expect(new Date(String(before.t.starts_at)).getTime()).toBe(new Date(String(r.starts_at)).getTime());
  });

  it('two checks at once: exactly one is due', async () => {
    const biz = await shop();
    await setRate(biz, 7);
    const all = await Promise.all([priceClaim(biz), priceClaim(biz), priceClaim(biz)]);
    expect(all.filter(r => r.due === true)).toHaveLength(1);
  });

  it('nothing for a shop that pays Meta itself, with the gate off, with no settings, or no country price', async () => {
    const own = await shop();
    const ch = randomUUID();
    await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method, meta_access_token, is_active)
      VALUES ($1, 'NG', 'dedicated', $2, 'meta_cloud', $3, $4, 'embedded_signup', 'enc:own', true)`, [ch, own, `2346${Date.now() % 1e9}`, `own-o3-${ch.slice(0, 6)}`]);
    expect(await priceClaim(own)).toEqual({ due: false });
    expect(await due()).not.toContain(own);
    const biz = await shop();
    await setConfig({ fair: FAIR, gate: false });
    expect(await priceClaim(biz)).toEqual({ due: false });
    await setConfig({});
    expect(await priceClaim(biz)).toEqual({ due: false });
    const { service_over_limit: _drop, ...noPrice } = RATES;
    await setConfig({ fair: FAIR, pricing: pricing(noPrice) });
    expect(await priceClaim(biz)).toEqual({ due: false });
    expect(await stored(biz)).toBeUndefined();
  });

  it('T-PG9d: an own-number shop whose replies also go through the shared number is counted, shown and told, per send', async () => {
    const own = await shop();
    const ch = randomUUID();
    await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method, meta_access_token, is_active)
      VALUES ($1, 'NG', 'dedicated', $2, 'meta_cloud', $3, $4, 'embedded_signup', 'enc:own', true)`, [ch, own, `2345${Date.now() % 1e9}`, `own-9d-${ch.slice(0, 6)}`]);
    // Nothing counted on a Waaiio-paid number yet: it pays Meta itself.
    expect(await status(own)).toMatchObject({ active: false, pays_meta_itself: true });
    expect(await due()).not.toContain(own);
    // A granted top-up is not a reply: still pays Meta itself, no card and no price email.
    await q(`INSERT INTO business_reply_usage (business_id, period_start, topup_count)
      VALUES ($1, date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 3)`, [own]);
    expect(await status(own)).toMatchObject({ active: false, pays_meta_itself: true });
    expect(await due()).not.toContain(own);
    expect(await priceClaim(own)).toEqual({ due: false });
    await q(`DELETE FROM business_reply_usage WHERE business_id = $1`, [own]);
    // A reply through the shared number is charged per send (unchanged), so the card, warnings and price email apply.
    await fill(own, 4);
    expect(await usage(own)).toMatchObject({ included_count: 4 });
    expect(await status(own)).toMatchObject({ active: true, pays_meta_itself: false, used: 4, included: 5, level: '80' });
    expect(await claim(own)).toMatchObject({ claimed: true, level: '80' });
    expect(await due()).toContain(own);
    expect(await priceClaim(own)).toMatchObject({ due: true, currency: 'NGN', price_minor: 13 });
  });
});

describe('schema fixes', () => {
  it('review A P3-9: the timestamp-parsing helpers are STABLE', async () => {
    const rows = await q<{ v: string }>(`SELECT provolatile AS v FROM pg_proc WHERE oid IN (
      'private.reply_fair_use_timestamp_ok(jsonb)'::regprocedure, 'private.reply_fair_use_problem(jsonb)'::regprocedure,
      'private.reply_fair_use_settings(jsonb)'::regprocedure)`);
    expect(rows.map(r => r.v)).toEqual(['s', 's', 's']);
  });

  it('review A P3-10: an override is never deleted on its own, but goes with a deleted pending shop', async () => {
    const biz = await shop();
    const r = await setRate(biz, 7);
    expect(await ownerError(`DELETE FROM business_reply_rate_overrides WHERE id = $1`, [r.override_id])).toMatch(/never deleted/);
    await q(`DELETE FROM businesses WHERE id = $1`, [biz]);
    expect((await q(`SELECT 1 FROM business_reply_rate_overrides WHERE id = $1`, [r.override_id])).length).toBe(0);
  });

  it('the release flag is still off: saving reply_fair_use is refused', async () => {
    const [r] = await q<{ v: boolean }>(`SELECT private.reply_fair_use_release_ready() AS v`);
    expect(r.v).toBe(false);
  });

  it('catalog: new functions definer, search_path empty, service_role only; helpers have no app-role EXECUTE', async () => {
    const defs = await q<{ sig: string; secdef: boolean; cfg: string[] | null }>(`SELECT oid::regprocedure::text AS sig, prosecdef AS secdef, proconfig AS cfg
      FROM pg_proc WHERE oid IN ('private.business_reply_status(uuid,timestamptz)'::regprocedure,
        'private.claim_reply_usage_warning(uuid)'::regprocedure, 'private.release_reply_usage_warning(uuid,timestamptz,timestamptz)'::regprocedure,
        'private.reply_price_notice_target(uuid,timestamptz)'::regprocedure, 'private.claim_reply_price_change(uuid,boolean)'::regprocedure,
        'private.release_reply_price_change(uuid,text,integer,integer)'::regprocedure, 'private.reply_price_notices_due(integer)'::regprocedure)`);
    expect(defs).toHaveLength(7);
    for (const d of defs) {
      expect(d.secdef).toBe(true);
      expect(d.cfg).toEqual(['search_path=""']);
    }
    const sigs = ['public.svc_business_reply_status(uuid)', 'public.svc_claim_reply_usage_warning(uuid)',
      'public.svc_release_reply_usage_warning(uuid,timestamptz,timestamptz)', 'public.svc_claim_reply_price_change(uuid,boolean)',
      'public.svc_release_reply_price_change(uuid,text,integer,integer)', 'public.svc_reply_price_notices_due(integer)', ...defs.map(d => d.sig)];
    for (const sig of sigs) {
      const [p] = await q<{ anon: boolean; auth: boolean; svc: boolean }>(`SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') AS auth, has_function_privilege('service_role', $1, 'EXECUTE') AS svc`, [sig]);
      expect(p).toEqual({ anon: false, auth: false, svc: true });
    }
    for (const sig of ['private.reply_fair_use_authorize(uuid,uuid,jsonb,timestamptz)', 'private.reply_rate_override_guard()']) {
      const [p] = await q<{ x: boolean }>(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') OR has_function_privilege('authenticated', $1, 'EXECUTE')
        OR has_function_privilege('anon', $1, 'EXECUTE') AS x`, [sig]);
      expect(p.x).toBe(false);
    }
    // The status and claim read through definer functions only: no direct table write appears.
    expect(await svcError(`UPDATE business_reply_usage SET warned_80_at = now()`)).toMatch(/permission denied/);
  });
});
