/**
 * M598 fair-use limit on WhatsApp replies — real PostgreSQL tests (requirements r4.2 §11.1, §18.3).
 *
 * Runs against a database with every migration applied (a clone of the catalog oracle's replay),
 * through check_or_authorize_send / settle_message_cost as service_role, the role the app uses.
 * Month and day edges call the same functions with a chosen decision time (as the owner), because the
 * live entry point reads the clock.
 *
 * This suite FAILS, never skips, without a database.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_m598_test \
 *     npx vitest run lib/__tests__/fair-use-replies-598-db.test.ts
 */
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { replyRateCanonical, replyTopupCanonical, trimReason } from '@/lib/messaging/reply-fair-use-step-up';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M598 fair-use tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(dbUrl).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/598_fair_use_replies.sql', 'utf8');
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

const OWNER = '00000000-0000-0000-0000-000000005981';
const ADMIN = '00000000-0000-0000-0000-000000005982';
const SESSION = 'session-598';
const SHARED = randomUUID();
const SHARED_PNID = `shared-598-${SHARED.slice(0, 6)}`;

/** The decided numbers (§0a): 100 / 300 / 600, trial 300, grace 100, payment-step cap 30. */
const DECIDED = { monthly_free_replies_by_tier: { free: 100, growth: 300, business: 600 }, trial_free_replies: 300,
  reply_grace_per_month: 100, payment_step_exempt_daily_cap: 30, soft_until: null, counting_starts_at: null };
/** Small numbers so each case runs few sends. */
const SMALL = { monthly_free_replies_by_tier: { free: 2, growth: 3, business: 4 }, trial_free_replies: 3,
  reply_grace_per_month: 2, payment_step_exempt_daily_cap: 2, soft_until: null, counting_starts_at: null };
const RATES = { marketing: 800, utility: 300, service: 5, '*': 500, sms_cost: 698, service_over_limit: 13, service_over_limit_max: 30 };
const pricing = (rates: Row = RATES, cap = 100000000) => ({ NGN: { default_cost_minor: 500, default_spend_cap_minor: cap, rates: { NG: rates } } });

let configId = '';
async function setConfig(opts: { fair?: unknown; pricing?: unknown; gate?: unknown } = {}): Promise<string> {
  const snap: Row = { messaging_financial_gate: opts.gate === undefined ? true : opts.gate, messaging_pricing: opts.pricing ?? pricing() };
  if (opts.fair !== undefined) snap.reply_fair_use = opts.fair;
  const [r] = await q<{ id: string }>(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
    VALUES ($1::jsonb, clock_timestamp(), $2) RETURNING id`, [JSON.stringify(snap), OWNER]);
  configId = r.id;
  return r.id;
}

/** A config from raw JSON text, for numbers JSON.stringify cannot write (such as 100.0). */
async function setConfigRaw(json: string): Promise<string> {
  const [r] = await q<{ id: string }>(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
    VALUES ($1::jsonb, clock_timestamp(), $2) RETURNING id`, [json, OWNER]);
  configId = r.id;
  return r.id;
}

/** A config effective since 2020, for calls with a past decision time (the live one is effective from now). */
let pastConfigId = '';
async function pastConfig(): Promise<string> {
  if (pastConfigId) return pastConfigId;
  // effective_from is unique: a random second in 2020, so a re-run on the same database never collides.
  const [r] = await q<{ id: string }>(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
    VALUES ($1::jsonb, '2020-01-01T00:00:00Z'::timestamptz + floor(random() * 31536000) * interval '1 second', $2) RETURNING id`,
  [JSON.stringify({ messaging_financial_gate: true, messaging_pricing: pricing(), reply_fair_use: SMALL }), OWNER]);
  pastConfigId = r.id;
  return r.id;
}
async function authorizeAt(id: string, cfg: string, at: string): Promise<Row> {
  const [r] = await q<{ r: Row }>(`SELECT private.reply_fair_use_authorize($1, $2, (SELECT config_snapshot FROM platform_config_versions WHERE id = $2), ${at}) AS r`, [id, cfg]);
  return r.r;
}
async function totalIncluded(biz: string): Promise<number> {
  const [r] = await q<{ n: string }>(`SELECT COALESCE(SUM(included_count), 0) AS n FROM business_reply_usage WHERE business_id = $1`, [biz]);
  return Number(r.n);
}

async function shop(opts: { tier?: string; trialDays?: number | null; credit?: number } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, subscription_tier)
    VALUES ($1, 'm598', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', $4::subscription_tier)`, [id, `m598-${id.slice(0, 8)}`, OWNER, opts.tier ?? 'free']);
  // The M525 trigger sets the trial clock at insert; set it explicitly for each case.
  await q(`UPDATE businesses SET feature_trial_ends_at = $2 WHERE id = $1`,
    [id, opts.trialDays === undefined || opts.trialDays === null ? null : new Date(Date.now() + opts.trialDays * 86400000).toISOString()]);
  if (opts.credit) await credit(id, opts.credit);
  return id;
}
async function credit(biz: string, amount: number, type = 'purchased') {
  await q(`INSERT INTO messaging_allowances (business_id, type, amount_minor, currency_code, remaining_minor, source_ref)
    VALUES ($1, $2, $3, 'NGN', $3, $4)`, [biz, type, amount, `m598-${randomUUID()}`]);
}

type AttemptOpts = { purpose?: string | null; flow?: boolean | null; phone?: string; category?: string; channel?: string; pnid?: string; units?: number };
async function attempt(biz: string, o: AttemptOpts = {}): Promise<string> {
  const [r] = await svc<{ id: string }>(`INSERT INTO message_send_attempts
    (business_id, attempt_scope, recipient_phone, recipient_country_code, message_category, phone_number_id, channel_id,
     billing_purpose, flow_active, units)
    VALUES ($1, 'business', $2, 'NG', $3, $4, $5, $6, $7, $8) RETURNING id`,
  [biz, o.phone ?? '+2348000000001', o.category ?? 'service', o.pnid ?? SHARED_PNID, o.channel ?? SHARED,
    o.purpose ?? null, o.flow ?? null, o.units ?? 1]);
  return r.id;
}
async function check(id: string): Promise<Row> {
  const [r] = await svc<{ r: Row }>(`SELECT public.check_or_authorize_send($1) AS r`, [id]);
  return r.r;
}
async function send(biz: string, o: AttemptOpts = {}) { const id = await attempt(biz, o); return { id, r: await check(id) }; }
async function settle(id: string, outcome: 'charged' | 'released') {
  const [r] = await svc<{ r: Row }>(`SELECT public.settle_message_cost($1, $2) AS r`, [id, outcome]);
  return r.r;
}
async function usage(biz: string, period?: string): Promise<Row> {
  const [r] = await q(`SELECT included_count, exempt_count, over_limit_count, grace_count, topup_count FROM business_reply_usage
    WHERE business_id = $1 AND period_start = COALESCE($2::timestamptz, date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`,
  [biz, period ?? null]);
  return r ?? { included_count: 0, exempt_count: 0, over_limit_count: 0, grace_count: 0, topup_count: 0 };
}
async function stamp(id: string): Promise<Row> {
  const [r] = await q(`SELECT reply_allowance, reply_trial, rate_source, rate_override_id, financial_disposition, estimated_cost_minor, payer
    FROM message_send_attempts WHERE id = $1`, [id]);
  return r;
}
async function balance(biz: string): Promise<number> {
  const [r] = await q<{ b: string }>(`SELECT COALESCE(SUM(remaining_minor), 0) AS b FROM messaging_allowances WHERE business_id = $1`, [biz]);
  return Number(r.b);
}
async function moneyRows(id: string): Promise<number> {
  const [r] = await q<{ n: string }>(`SELECT (SELECT count(*) FROM messaging_allowance_events WHERE attempt_id = $1)
    + (SELECT count(*) FROM message_cost_events WHERE attempt_id = $1) AS n`, [id]);
  return Number(r.n);
}
/** Fill a shop's month to its allowance with included replies. */
async function fill(biz: string, n: number) { for (let i = 0; i < n; i++) expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included' }); }

async function stepUp(action: string, target: string, canonical: string, over: Row = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
    VALUES ($1, $2, $3, $4, $5, $6, now())`,
  [id, over.admin ?? ADMIN, over.session ?? SESSION, action, target, createHash('sha256').update(canonical, 'utf8').digest('hex')]);
  return id;
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'owner-598@test.example', '{}'), ($2, 'admin-598@test.example', '{"role":"admin"}')
    ON CONFLICT (id) DO NOTHING`, [OWNER, ADMIN]);
  await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method)
    VALUES ($1, 'NG', 'shared', NULL, 'meta_cloud', $2, $3, 'shared')`, [SHARED, `2348${Date.now() % 1e9}`, SHARED_PNID]);
  await setConfig({ fair: SMALL });
}, 120000);
afterAll(async () => { await pool?.end(); });
beforeEach(async () => { await setConfig({ fair: SMALL }); });

describe('counting (R-C)', () => {
  it('T-PG1 under the allowance: included, nothing reserved, counter +1, even with a service rate above 0 (T-PG3c)', async () => {
    const biz = await shop({ credit: 1000 });
    const { id, r } = await send(biz);
    expect(r).toMatchObject({ authorized: true, reply_allowance: 'included', cost_minor: 0, price_class: 'included', fair_use_soft: false });
    expect(await stamp(id)).toMatchObject({ reply_allowance: 'included', financial_disposition: 'reserved', estimated_cost_minor: 0, rate_source: null });
    expect(await usage(biz)).toMatchObject({ included_count: 1, over_limit_count: 0 });
    expect(await balance(biz)).toBe(1000);
  });

  it('T-PG2 past the allowance with credit: over_limit at the country price, reserved from credit, charged on delivery', async () => {
    const biz = await shop({ credit: 1000 });
    await fill(biz, 2);
    const { id, r } = await send(biz);
    expect(r).toMatchObject({ authorized: true, reply_allowance: 'over_limit', cost_minor: 13, rate_source: 'country' });
    expect(await balance(biz)).toBe(987);
    expect(await settle(id, 'charged')).toMatchObject({ settled: true });
    expect(await usage(biz)).toMatchObject({ included_count: 2, over_limit_count: 1 });
  });

  it('T-PG2 the spend cap still applies to a priced extra reply', async () => {
    await setConfig({ fair: SMALL, pricing: pricing(RATES, 20) });
    const biz = await shop({ credit: 1000 });
    await fill(biz, 2);
    expect((await send(biz)).r).toMatchObject({ authorized: true, cost_minor: 13 });
    const { id, r } = await send(biz);
    expect(r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit', cause: 'spend_cap_exceeded' });
    expect(await stamp(id)).toMatchObject({ reply_allowance: null, financial_disposition: 'pending_authorization' });
    expect(await usage(biz)).toMatchObject({ over_limit_count: 1 });
  });

  it('T-PG3 no credit, flow in progress: grace at 0; after the grace cap refused, nothing reserved or counted', async () => {
    const biz = await shop();
    await fill(biz, 2);
    for (let i = 0; i < 2; i++) {
      const { id, r } = await send(biz, { flow: true });
      expect(r).toMatchObject({ authorized: true, reply_allowance: 'grace', cost_minor: 0 });
      expect(await stamp(id)).toMatchObject({ reply_allowance: 'grace', rate_source: null, rate_override_id: null }); // T-P17
    }
    const { id, r } = await send(biz, { flow: true });
    expect(r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit', cause: 'insufficient_allowance_balance' });
    expect(await stamp(id)).toMatchObject({ reply_allowance: null, financial_disposition: 'pending_authorization' });
    expect(await moneyRows(id)).toBe(0);
    expect(await usage(biz)).toMatchObject({ included_count: 2, grace_count: 2, over_limit_count: 0 });
  });

  it('T-PG3a refusals leave no trace: no credit outside a flow; settle on it changes nothing', async () => {
    const biz = await shop();
    await fill(biz, 2);
    const { id, r } = await send(biz, { flow: false });
    expect(r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit' });
    expect(await settle(id, 'released')).toMatchObject({ settled: false, reason: 'not_yet_authorized' });
    expect(await usage(biz)).toMatchObject({ included_count: 2, over_limit_count: 0, grace_count: 0 });
    expect(await moneyRows(id)).toBe(0);
  });

  it('T-PG3c included and exempt cost 0 even with every rate above 0; the spend cap is not checked at 0', async () => {
    await setConfig({ fair: SMALL, pricing: pricing({ ...RATES, service: 900, '*': 900 }, 1) });
    const biz = await shop({ credit: 1 });
    expect((await send(biz)).r).toMatchObject({ authorized: true, cost_minor: 0, reply_allowance: 'included' });
    expect((await send(biz, { purpose: 'payment_receipt' })).r).toMatchObject({ authorized: true, cost_minor: 0, reply_allowance: 'exempt' });
    expect(await balance(biz)).toBe(1);
  });

  it('T-PG3d SMS and every other category price exactly as before, through the 3-arg wrapper and the 4-arg overload', async () => {
    const biz = await shop({ credit: 100000 });
    const cases: [string, number, number][] = [['marketing', 1, 800], ['utility', 1, 300], ['authentication', 1, 500], ['sms', 3, 2514]];
    for (const [category, units, cost] of cases) {
      const viaCheck = await send(biz, { category, units, channel: category === 'sms' ? null as unknown as string : SHARED });
      expect(viaCheck.r).toMatchObject({ authorized: true, cost_minor: cost });
      expect(viaCheck.r).not.toHaveProperty('reply_allowance');
      expect(await stamp(viaCheck.id)).toMatchObject({ reply_allowance: null, rate_source: null });
      const id = await attempt(biz, { category, units });
      const [w] = await svc<{ r: Row }>(`SELECT public.authorize_message_send($1, $2, clock_timestamp()) AS r`, [id, configId]);
      expect(w.r).toMatchObject({ authorized: true, cost_minor: cost, price_class: null });
    }
    // A service reply with no price class (fair use off) keeps today's service rate.
    const id = await attempt(biz);
    const [w] = await svc<{ r: Row }>(`SELECT public.authorize_message_send($1, $2, clock_timestamp()) AS r`, [id, configId]);
    expect(w.r).toMatchObject({ authorized: true, cost_minor: 5 });
    // SMS still refused abroad, and a price class is refused on a non-service send.
    const abroad = await svc<{ id: string }>(`INSERT INTO message_send_attempts (business_id, attempt_scope, recipient_phone, recipient_country_code, message_category)
      VALUES ($1, 'business', '+447700900000', 'GB', 'sms') RETURNING id`, [biz]);
    expect(await check(abroad[0].id)).toMatchObject({ authorized: false, reason: 'sms_country_not_allowed' });
    const util = await attempt(biz, { category: 'utility' });
    const [bad] = await q<{ r: Row }>(`SELECT public.authorize_message_send($1, $2, clock_timestamp(), 'included') AS r`, [util, configId]);
    expect(bad.r).toMatchObject({ authorized: false, reason: 'invalid_price_class' });
    // Review B P1-3: the app role cannot pick a price class itself; only check_or_authorize_send does.
    expect(await svcError(`SELECT public.authorize_message_send($1, $2, clock_timestamp(), 'included')`, [util, configId])).toContain('permission denied');
  });

  it('T-PG3f an attempt already reserved before release is not stamped or counted when checked again', async () => {
    const biz = await shop({ credit: 1000 });
    const id = await attempt(biz);
    const [w] = await svc<{ r: Row }>(`SELECT public.authorize_message_send($1, $2, clock_timestamp()) AS r`, [id, configId]);
    expect(w.r).toMatchObject({ authorized: true, cost_minor: 5 });
    expect(await check(id)).toMatchObject({ authorized: true, reason: 'already_reserved', idempotent: true });
    expect(await stamp(id)).toMatchObject({ reply_allowance: null });
    expect(await usage(biz)).toMatchObject({ included_count: 0 });
  });

  it('T-PG3g no extra-reply price for the country: counted, priced 0, never refused, admin flag set', async () => {
    const { service_over_limit: _a, service_over_limit_max: _b, ...noPrice } = RATES;
    await setConfig({ fair: SMALL, pricing: pricing(noPrice) });
    const biz = await shop();
    await fill(biz, 2);
    const { id, r } = await send(biz);
    expect(r).toMatchObject({ authorized: true, reply_allowance: 'over_limit', cost_minor: 0, rate_source: 'none' });
    expect(await stamp(id)).toMatchObject({ rate_source: 'none', rate_override_id: null });
    expect((await q(`SELECT 1 FROM reply_fair_use_alerts WHERE kind = 'missing_service_over_limit' AND country_code = 'NG'`)).length).toBe(1);
  });

  it.each([['missing', undefined], ['malformed', { monthly_free_replies_by_tier: { free: -1 } }], ['not an object', 'x'],
    ['not a whole number', { ...SMALL, trial_free_replies: 1.5 }]])(
    'T-PG3h reply_fair_use %s: every reply included, never charged or refused, admin alert', async (_label, fair) => {
      await setConfig({ fair });
      const biz = await shop();
      for (let i = 0; i < 5; i++) expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'included', cost_minor: 0 });
      expect((await send(biz, { purpose: 'refund' })).r).toMatchObject({ reply_allowance: 'exempt' });
      const kind = fair === undefined ? 'config_missing' : 'config_malformed';
      expect((await q(`SELECT 1 FROM reply_fair_use_alerts WHERE kind = $1`, [kind])).length).toBe(1);
    });

  it('review B P1-2: whole numbers written as 2.0 or 13.0 work everywhere; a price that is not whole is no price (0, alert)', async () => {
    const snap = JSON.stringify({ messaging_financial_gate: true, messaging_pricing: pricing(), reply_fair_use: SMALL })
      .replace('"free":2,', '"free":2.0,').replace('"growth":3,', '"growth":3.0,').replace('"trial_free_replies":3,', '"trial_free_replies":3.0,')
      .replace('"reply_grace_per_month":2,', '"reply_grace_per_month":2.0,').replace('"payment_step_exempt_daily_cap":2,', '"payment_step_exempt_daily_cap":2.0,')
      .replace('"service_over_limit":13,', '"service_over_limit":13.0,').replace('"service_over_limit_max":30', '"service_over_limit_max":30.0');
    expect(snap).toContain('"free":2.0');
    expect(snap).toContain('"service_over_limit":13.0');
    await setConfigRaw(snap);
    const biz = await shop({ credit: 1000 });
    await fill(biz, 2);
    expect((await send(biz)).r).toMatchObject({ authorized: true, reply_allowance: 'over_limit', cost_minor: 13, rate_source: 'country' });
    const [price] = await q<{ p: number }>(`SELECT private.business_reply_country_price($1, 'NGN') AS p`, [biz]);
    expect(price.p).toBe(13);
    const phone = '+2348000000555';
    for (let i = 0; i < 2; i++) expect((await send(biz, { purpose: 'payment_step', phone })).r).toMatchObject({ reply_allowance: 'exempt' });
    const trial = await shop({ trialDays: 7 });
    for (let i = 0; i < 3; i++) expect((await send(trial)).r).toMatchObject({ reply_allowance: 'included' });
    for (let i = 0; i < 2; i++) expect((await send(trial, { flow: true })).r).toMatchObject({ reply_allowance: 'grace' });
    expect((await send(trial, { flow: true })).r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit' });

    await setConfigRaw(snap.replace('"service_over_limit":13.0', '"service_over_limit":13.5'));
    const half = await shop({ credit: 1000 });
    await fill(half, 2);
    expect((await send(half)).r).toMatchObject({ authorized: true, reply_allowance: 'over_limit', cost_minor: 0, rate_source: 'none' });
    expect(await balance(half)).toBe(1000);
    const [none] = await q<{ p: number | null }>(`SELECT private.business_reply_country_price($1, 'NGN') AS p`, [half]);
    expect(none.p).toBeNull();
    expect((await q(`SELECT 1 FROM reply_fair_use_alerts WHERE kind = 'missing_service_over_limit' AND country_code = 'NG'`)).length).toBe(1);
  });

  it('T-PG3b a credit top-up landing between the over-limit and the grace authorize: exactly one outcome, counted once', async () => {
    for (const flow of [true, false]) {
      const biz = await shop();
      await fill(biz, 2);
      const id = await attempt(biz, { flow });
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        // Test-only, rolled back: the price-class overload adds 1000 of credit right after the over-limit call,
        // as a top-up committed by another session would appear to the next statement (READ COMMITTED).
        await c.query(`ALTER FUNCTION public.authorize_message_send(uuid, uuid, timestamptz, text) RENAME TO authorize_message_send_t598`);
        await c.query(`CREATE FUNCTION public.authorize_message_send(p_attempt_id uuid, p_config_id uuid, p_decision_time timestamptz, p_price_class text)
          RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
          DECLARE r jsonb;
          BEGIN
            r := public.authorize_message_send_t598(p_attempt_id, p_config_id, p_decision_time, p_price_class);
            IF p_price_class = 'over_limit' THEN
              INSERT INTO public.messaging_allowances (business_id, type, amount_minor, currency_code, remaining_minor, source_ref)
              VALUES ('${biz}', 'purchased', 1000, 'NGN', 1000, 'm598-t-pg3b-${flow}');
            END IF;
            RETURN r;
          END $f$`);
        await c.query('SET LOCAL ROLE service_role');
        const r = (await c.query(`SELECT public.check_or_authorize_send($1) AS r`, [id])).rows[0].r as Row;
        await c.query('RESET ROLE');
        const st = (await c.query(`SELECT reply_allowance, financial_disposition, estimated_cost_minor FROM message_send_attempts WHERE id = $1`, [id])).rows[0];
        const u = (await c.query(`SELECT included_count, over_limit_count, grace_count FROM business_reply_usage WHERE business_id = $1`, [biz])).rows[0];
        const bal = Number((await c.query(`SELECT COALESCE(SUM(remaining_minor), 0) AS b FROM messaging_allowances WHERE business_id = $1`, [biz])).rows[0].b);
        const money = Number((await c.query(`SELECT count(*) AS n FROM messaging_allowance_events WHERE attempt_id = $1`, [id])).rows[0].n);
        if (flow) {
          // The first answer (no credit) stands; the reply goes on grace at 0 and the new credit is not touched.
          expect(r).toMatchObject({ authorized: true, reply_allowance: 'grace', cost_minor: 0 });
          expect(st).toMatchObject({ reply_allowance: 'grace', financial_disposition: 'reserved', estimated_cost_minor: 0 });
          expect(u).toMatchObject({ included_count: 2, over_limit_count: 0, grace_count: 1 });
        } else {
          expect(r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit', cause: 'insufficient_allowance_balance' });
          expect(st).toMatchObject({ reply_allowance: null, financial_disposition: 'pending_authorization' });
          expect(u).toMatchObject({ included_count: 2, over_limit_count: 0, grace_count: 0 });
        }
        expect(bal).toBe(1000);
        expect(money).toBe(0);
        // The top-up seen before the first call is T-PG2: over_limit at the price, from credit.
      } finally { await c.query('ROLLBACK'); c.release(); }
    }
  });

  it('T-PG4 exempt purposes: never refused for the limit or credit, never charged, at 0 credit and past the limit', async () => {
    const biz = await shop();
    await fill(biz, 2);
    for (const purpose of ['payment_receipt', 'paid_check', 'refund', 'security', 'delivery_update', 'bill_sent']) {
      const { id, r } = await send(biz, { purpose });
      expect(r).toMatchObject({ authorized: true, reply_allowance: 'exempt', cost_minor: 0 });
      expect(await stamp(id)).toMatchObject({ rate_source: null });
    }
    expect(await usage(biz)).toMatchObject({ exempt_count: 6, included_count: 2 });
    // staff_chat is a marker only: counted like any reply (no credit, no flow -> grace, Q14).
    expect((await send(biz, { purpose: 'staff_chat' })).r).toMatchObject({ authorized: true, reply_allowance: 'grace' });
  });

  it('T-PG5 / T-P6 own number (payer merchant): no usage row, no stamp, even with an override', async () => {
    const biz = await shop();
    const ch = randomUUID();
    const pnid = `own-598-${ch.slice(0, 6)}`;
    await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method, meta_access_token)
      VALUES ($1, 'NG', 'dedicated', $2, 'meta_cloud', $3, $4, 'embedded_signup', 'enc:own')`, [ch, biz, `2349${Date.now() % 1e9}`, pnid]);
    const { id, r } = await send(biz, { channel: ch, pnid });
    expect(r).toMatchObject({ enforcement_required: false, reason: 'merchant_account' });
    expect(await stamp(id)).toMatchObject({ payer: 'merchant', reply_allowance: null });
    expect((await q(`SELECT 1 FROM business_reply_usage WHERE business_id = $1`, [biz])).length).toBe(0);
  });

  it('T-PG5 a Waaiio-hosted dedicated number (O5) is counted like the shared number', async () => {
    const biz = await shop();
    const ch = randomUUID();
    const pnid = `hosted-598-${ch.slice(0, 6)}`;
    await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method)
      VALUES ($1, 'NG', 'dedicated', $2, 'meta_cloud', $3, $4, 'waaiio_hosted')`, [ch, biz, `2347${Date.now() % 1e9}`, pnid]);
    expect((await send(biz, { channel: ch, pnid })).r).toMatchObject({ authorized: true, reply_allowance: 'included' });
    expect(await usage(biz)).toMatchObject({ included_count: 1 });
  });

  it('T-PG6 two shops on one shared number: each counted only for itself', async () => {
    const a = await shop();
    const b = await shop();
    await fill(a, 2);
    expect((await send(b)).r).toMatchObject({ reply_allowance: 'included' });
    expect(await usage(a)).toMatchObject({ included_count: 2 });
    expect(await usage(b)).toMatchObject({ included_count: 1 });
  });

  it('T-PG7 two sessions at the last free reply: exactly one included, one over_limit', async () => {
    const biz = await shop({ credit: 1000 });
    await fill(biz, 1);
    const ids = [await attempt(biz), await attempt(biz)];
    const results = await Promise.all(ids.map(check));
    expect(results.map(r => r.reply_allowance).sort()).toEqual(['included', 'over_limit']);
    expect(await usage(biz)).toMatchObject({ included_count: 2, over_limit_count: 1 });
  });

  it('T-PG8 a repeated check on the same attempt: no double count, same stamp', async () => {
    const biz = await shop();
    const { id } = await send(biz);
    expect(await check(id)).toMatchObject({ authorized: true, idempotent: true });
    expect(await usage(biz)).toMatchObject({ included_count: 1 });
    expect(await stamp(id)).toMatchObject({ reply_allowance: 'included' });
  });
});

describe('give back on release (R-C5)', () => {
  it('T-PG9 released gives the reply back once, never below 0; charged changes nothing; a replay does not decrement twice', async () => {
    const biz = await shop({ credit: 1000 });
    const a = await send(biz);
    const b = await send(biz);
    expect(await settle(a.id, 'released')).toMatchObject({ settled: true });
    expect(await settle(a.id, 'released')).toMatchObject({ idempotent: true });
    expect(await settle(b.id, 'charged')).toMatchObject({ settled: true });
    expect(await usage(biz)).toMatchObject({ included_count: 1 });
    // The freed reply is included again.
    expect((await send(biz)).r).toMatchObject({ reply_allowance: 'included' });
    await q(`UPDATE business_reply_usage SET included_count = 0 WHERE business_id = $1`, [biz]);
    const c = await send(biz);
    await q(`UPDATE business_reply_usage SET included_count = 0 WHERE business_id = $1`, [biz]);
    await settle(c.id, 'released');
    expect(await usage(biz)).toMatchObject({ included_count: 0 });
  });

  it('T-PG9 an over_limit release returns the credit and the over-limit count', async () => {
    const biz = await shop({ credit: 1000 });
    await fill(biz, 2);
    const { id } = await send(biz);
    expect(await balance(biz)).toBe(987);
    await settle(id, 'released');
    expect(await balance(biz)).toBe(1000);
    expect(await usage(biz)).toMatchObject({ over_limit_count: 0, included_count: 2 });
  });

  it('T-PG9a the expiry sweeper and the drain also give back; a release next month corrects the month it was counted in', async () => {
    const biz = await shop();
    const past = await pastConfig();
    const swept = { id: await attempt(biz) };
    // Reserved 20 minutes ago with a 15-minute hold: expired now, so the sweeper may release it.
    expect(await authorizeAt(swept.id, past, `clock_timestamp() - interval '20 minutes'`)).toMatchObject({ authorized: true, reply_allowance: 'included' });
    expect(await totalIncluded(biz)).toBe(1);
    expect((await svc<{ r: Row }>(`SELECT public.safe_release_expired_reservation($1) AS r`, [swept.id]))[0].r).toMatchObject({ released: true });
    const drained = await send(biz);
    const wamid = `wamid.598.${drained.id}`;
    await svc(`UPDATE message_send_attempts SET status = 'sending', sent_at = now() WHERE id = $1`, [drained.id]);
    await svc(`UPDATE message_send_attempts SET status = 'accepted', meta_message_id = $2, meta_accepted_at = now() WHERE id = $1`, [drained.id, wamid]);
    await svc(`INSERT INTO unmatched_attempt_delivery_statuses (meta_message_id, status) VALUES ($1, 'failed')`, [wamid]);
    await svc(`SELECT public.drain_unmatched_attempt_statuses($1, $2)`, [drained.id, wamid]);
    expect(await totalIncluded(biz)).toBe(0);

    // Counted in an earlier month: the release corrects that month's row, not this month's.
    const old = await attempt(biz);
    expect(await authorizeAt(old, past, `'2026-01-31T23:59:00Z'`)).toMatchObject({ authorized: true, reply_allowance: 'included' });
    await send(biz);
    await settle(old, 'released');
    expect(await usage(biz, '2026-01-01T00:00:00Z')).toMatchObject({ included_count: 0 });
    expect(await usage(biz)).toMatchObject({ included_count: 1 });
  });

  it('T-PG3e concurrent sends and releases for one shop, many times: no deadlock, counters right', async () => {
    const biz = await shop({ credit: 100000 });
    const sent: string[] = [];
    for (let round = 0; round < 15; round++) {
      const ids = await Promise.all([attempt(biz), attempt(biz), attempt(biz)]);
      const toRelease = sent.splice(0, 2);
      await Promise.all([...ids.map(check), ...toRelease.map(id => settle(id, 'released'))]);
      sent.push(...ids);
    }
    const [counts] = await q<{ inc: string; over: string }>(`SELECT
      count(*) FILTER (WHERE reply_allowance = 'included' AND financial_disposition = 'reserved') AS inc,
      count(*) FILTER (WHERE reply_allowance = 'over_limit' AND financial_disposition = 'reserved') AS over
      FROM message_send_attempts WHERE business_id = $1`, [biz]);
    expect(await usage(biz)).toMatchObject({ included_count: Number(counts.inc), over_limit_count: Number(counts.over) });
  }, 60000);
});

describe('payment step, soft month, plans, months (R-X1a, R-L4a, Q1b, Q16)', () => {
  it('T-PG9b payment-step replies are exempt up to the daily cap, then counted; receipts stay exempt', async () => {
    const biz = await shop({ credit: 1000 });
    const phone = '+2348000000777';
    for (let i = 0; i < 2; i++) expect((await send(biz, { purpose: 'payment_step', phone })).r).toMatchObject({ reply_allowance: 'exempt' });
    // The same customer written without the plus (review B P3): the same daily key, so counted.
    expect((await send(biz, { purpose: 'payment_step', phone: phone.slice(1) })).r).toMatchObject({ reply_allowance: 'included' });
    const [key] = await q<{ n: number; phone: string }>(`SELECT count, recipient_phone AS phone FROM payment_step_reply_usage WHERE business_id = $1`, [biz]);
    expect(key).toEqual({ count: 2, phone: '2348000000777' });
    expect((await send(biz, { purpose: 'payment_step', phone: '+2348000000778' })).r).toMatchObject({ reply_allowance: 'exempt' });
    expect((await send(biz, { purpose: 'payment_receipt', phone })).r).toMatchObject({ reply_allowance: 'exempt' });
    // The cap is per UTC day.
    const next = await attempt(biz, { purpose: 'payment_step', phone });
    const [r] = await q<{ r: Row }>(`SELECT private.reply_fair_use_authorize($1, $2, (SELECT config_snapshot FROM platform_config_versions WHERE id = $2), clock_timestamp() + interval '1 day') AS r`, [next, configId]);
    expect(r.r).toMatchObject({ reply_allowance: 'exempt' });
  });

  it('T-PG9g a payment reply past the cap, with grace used up and no credit: refused; a receipt still goes', async () => {
    const biz = await shop();
    const phone = '+2348000000779';
    await fill(biz, 2);
    for (let i = 0; i < 2; i++) await send(biz, { purpose: 'payment_step', phone });
    for (let i = 0; i < 2; i++) expect((await send(biz, { flow: true })).r).toMatchObject({ reply_allowance: 'grace' });
    expect((await send(biz, { purpose: 'payment_step', phone, flow: true })).r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit' });
    expect((await send(biz, { purpose: 'payment_receipt', phone })).r).toMatchObject({ authorized: true, reply_allowance: 'exempt' });
  });

  it('T-PG9c soft month: over the limit with no credit, nothing charged or refused, counters still move', async () => {
    await setConfig({ fair: { ...SMALL, soft_until: new Date(Date.now() + 86400000).toISOString() } });
    const biz = await shop();
    await fill(biz, 2);
    for (let i = 0; i < 3; i++) {
      const { id, r } = await send(biz);
      expect(r).toMatchObject({ authorized: true, reply_allowance: 'over_limit', cost_minor: 0, fair_use_soft: true, price_class: 'included' });
      expect(await stamp(id)).toMatchObject({ rate_source: null });
    }
    expect(await usage(biz)).toMatchObject({ included_count: 2, over_limit_count: 3, grace_count: 0 });
  });

  it('counting not started yet: the block is skipped and today\'s service price applies', async () => {
    await setConfig({ fair: { ...SMALL, counting_starts_at: new Date(Date.now() + 86400000).toISOString() } });
    const biz = await shop({ credit: 100 });
    const { id, r } = await send(biz);
    expect(r).toMatchObject({ authorized: true, cost_minor: 5 });
    expect(await stamp(id)).toMatchObject({ reply_allowance: null });
  });

  it('T-PG11 / T-P18 the plan is read at send time: free, growth, business; a Free shop in trial gets the trial total; a paid shop in trial its plan', async () => {
    for (const [tier, n] of [['free', 2], ['growth', 3], ['business', 4]] as const) {
      const biz = await shop({ tier, credit: 1000 });
      await fill(biz, n);
      expect((await send(biz)).r).toMatchObject({ reply_allowance: 'over_limit' });
    }
    const trial = await shop({ tier: 'free', trialDays: 7, credit: 1000 });
    for (let i = 0; i < 3; i++) expect((await send(trial)).r).toMatchObject({ reply_allowance: 'included' });
    expect((await send(trial)).r).toMatchObject({ reply_allowance: 'over_limit' });
    const [t] = await q(`SELECT trial_replies_used FROM business_reply_trial_usage WHERE business_id = $1`, [trial]);
    expect(t).toMatchObject({ trial_replies_used: 3 });
    const paid = await shop({ tier: 'business', trialDays: 7 });
    await fill(paid, 4);
  });

  it('review B P1-4: an admin top-up counts for a Free shop in its trial once the trial replies are used; a release gives back the right one', async () => {
    const trial = await shop({ tier: 'free', trialDays: 7 });
    for (let i = 0; i < 3; i++) expect((await send(trial)).r).toMatchObject({ reply_allowance: 'included' });
    expect((await send(trial)).r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit' });
    const reason = 'Trial shop asked for more replies';
    const step = await stepUp('reply_topup', trial, replyTopupCanonical({ replies: 2, reason }));
    await svc(`SELECT public.svc_add_business_reply_topup($1, $2, $3, 2, $4, $5)`, [ADMIN, SESSION, trial, reason, step]);
    const first = await send(trial);
    expect(first.r).toMatchObject({ authorized: true, reply_allowance: 'included' });
    expect(await stamp(first.id)).toMatchObject({ reply_allowance: 'included', reply_trial: false });
    expect((await send(trial)).r).toMatchObject({ reply_allowance: 'included' });
    expect((await send(trial)).r).toMatchObject({ authorized: false, reason: 'reply_limit_no_credit' });
    const [t] = await q(`SELECT trial_replies_used FROM business_reply_trial_usage WHERE business_id = $1`, [trial]);
    expect(t).toMatchObject({ trial_replies_used: 3 });
    const [u] = await q(`SELECT included_count, trial_included_count, topup_count FROM business_reply_usage WHERE business_id = $1`, [trial]);
    expect(u).toMatchObject({ included_count: 5, trial_included_count: 3, topup_count: 2 });
    // A released top-up reply gives back the top-up, not the trial.
    expect(await settle(first.id, 'released')).toMatchObject({ settled: true });
    const [u2] = await q(`SELECT included_count, trial_included_count FROM business_reply_usage WHERE business_id = $1`, [trial]);
    expect(u2).toMatchObject({ included_count: 4, trial_included_count: 3 });
    const again = await send(trial);
    expect(again.r).toMatchObject({ authorized: true, reply_allowance: 'included' });
    expect(await stamp(again.id)).toMatchObject({ reply_trial: false });
  });

  it('T-PG9f / Q16 a plan change mid-month counts from the next reply; a trial ending mid-month is over Free at once; the trial is not given twice across months', async () => {
    const biz = await shop({ tier: 'growth', credit: 1000 });
    await fill(biz, 3);
    await q(`UPDATE businesses SET subscription_tier = 'business' WHERE id = $1`, [biz]);
    expect((await send(biz)).r).toMatchObject({ reply_allowance: 'included' });
    await q(`UPDATE businesses SET subscription_tier = 'free' WHERE id = $1`, [biz]);
    expect((await send(biz)).r).toMatchObject({ reply_allowance: 'over_limit' });

    const trial = await shop({ tier: 'free', trialDays: 7, credit: 1000 });
    await fill(trial, 3);
    await q(`UPDATE businesses SET feature_trial_ends_at = now() - interval '1 minute' WHERE id = $1`, [trial]);
    expect((await send(trial)).r).toMatchObject({ reply_allowance: 'over_limit' });

    const across = await shop({ tier: 'free', trialDays: 30 });
    const early = await attempt(across);
    expect(await authorizeAt(early, await pastConfig(), `(date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 hour'`))
      .toMatchObject({ authorized: true, reply_allowance: 'included' });
    await fill(across, 2);
    expect((await send(across, { flow: true })).r).toMatchObject({ reply_allowance: 'grace' }); // trial total 3 used: 1 last month + 2 now
  });

  it('T-PG10 a new UTC month starts a new row with a fresh allowance', async () => {
    const biz = await shop();
    await fill(biz, 2);
    const next = await attempt(biz);
    const [r] = await q<{ r: Row }>(`SELECT private.reply_fair_use_authorize($1, $2, (SELECT config_snapshot FROM platform_config_versions WHERE id = $2), (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') + interval '32 days') AS r`, [next, configId]);
    expect(r.r).toMatchObject({ authorized: true, reply_allowance: 'included' });
    const [row] = await q(`SELECT included_count FROM business_reply_usage WHERE business_id = $1 AND period_start > clock_timestamp()`, [biz]);
    expect(row).toMatchObject({ included_count: 1 });
  });

  it('T-PG9d own number to shared mid-month: own-number sends never counted, shared ones on the same month row', async () => {
    const biz = await shop();
    const ch = randomUUID();
    const pnid = `left-598-${ch.slice(0, 6)}`;
    await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method, meta_access_token)
      VALUES ($1, 'NG', 'dedicated', $2, 'meta_cloud', $3, $4, 'embedded_signup', 'enc:own')`, [ch, biz, `2346${Date.now() % 1e9}`, pnid]);
    await send(biz, { channel: ch, pnid });
    await send(biz, { channel: ch, pnid });
    await send(biz);
    expect(await usage(biz)).toMatchObject({ included_count: 1 });
  });

  it('T-PG9e a foreign customer is priced at the shop country price (Q11 A); the attempt keeps the customer country', async () => {
    const biz = await shop({ credit: 1000 });
    await fill(biz, 2);
    const [row] = await svc<{ id: string }>(`INSERT INTO message_send_attempts (business_id, attempt_scope, recipient_phone, recipient_country_code, message_category, phone_number_id, channel_id)
      VALUES ($1, 'business', '+447700900123', 'GB', 'service', $2, $3) RETURNING id`, [biz, SHARED_PNID, SHARED]);
    expect(await check(row.id)).toMatchObject({ authorized: true, cost_minor: 13, currency_code: 'NGN' });
    expect((await q(`SELECT recipient_country_code FROM message_send_attempts WHERE id = $1`, [row.id]))[0]).toMatchObject({ recipient_country_code: 'GB' });
  });

  it('T-PG12 gate off or no gate key: the block is not reached, nothing counted', async () => {
    for (const gate of [false, undefined]) {
      const snap: Row = { messaging_pricing: pricing(), reply_fair_use: SMALL };
      if (gate !== undefined) snap.messaging_financial_gate = gate;
      await q(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by) VALUES ($1::jsonb, clock_timestamp(), $2)`, [JSON.stringify(snap), OWNER]);
      const biz = await shop();
      const { id, r } = await send(biz);
      expect(r).toMatchObject({ enforcement_required: false });
      expect(await stamp(id)).toMatchObject({ reply_allowance: null, financial_disposition: 'pending_authorization' });
      expect((await q(`SELECT 1 FROM business_reply_usage WHERE business_id = $1`, [biz])).length).toBe(0);
    }
  });

  it('T-PG13 marketing, utility, authentication attempts are never stamped', async () => {
    const biz = await shop({ credit: 10000 });
    for (const category of ['marketing', 'utility', 'authentication']) {
      const { id } = await send(biz, { category });
      expect(await stamp(id)).toMatchObject({ reply_allowance: null, rate_source: null });
    }
    expect((await q(`SELECT 1 FROM business_reply_usage WHERE business_id = $1`, [biz])).length).toBe(0);
  });

  it('T-PG decided numbers: a Free shop gets exactly 100, then over_limit at the country price', async () => {
    await setConfig({ fair: DECIDED });
    const biz = await shop({ credit: 1000 });
    await q(`INSERT INTO business_reply_usage (business_id, period_start, included_count)
      VALUES ($1, date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 99)`, [biz]);
    expect((await send(biz)).r).toMatchObject({ reply_allowance: 'included' });
    expect((await send(biz)).r).toMatchObject({ reply_allowance: 'over_limit', cost_minor: 13 });
  });
});

describe('guards and catalog (T-PG14, T-PG15, T-P11, T-P17)', () => {
  it('T-PG14 the app role cannot set or change stamps or the purpose; an insert with a stamp is refused', async () => {
    const biz = await shop();
    const { id } = await send(biz, { purpose: 'staff_chat' });
    expect(await svcError(`UPDATE message_send_attempts SET reply_allowance = 'exempt' WHERE id = $1`, [id])).toContain('cannot change once set');
    expect(await svcError(`UPDATE message_send_attempts SET billing_purpose = 'refund' WHERE id = $1`, [id])).toContain('purpose cannot change');
    expect(await svcError(`UPDATE message_send_attempts SET flow_active = true WHERE id = $1`, [id])).toContain('purpose cannot change');
    const fresh = await attempt(biz);
    expect(await svcError(`UPDATE message_send_attempts SET reply_allowance = 'included' WHERE id = $1`, [fresh])).toContain('set by the billing check only');
    expect(await svcError(`UPDATE message_send_attempts SET rate_source = 'country' WHERE id = $1`, [fresh])).toContain('set by the billing check only');
    expect(await svcError(`UPDATE message_send_attempts SET meta_billable = true WHERE id = $1`, [fresh])).toContain('set by the billing check only');
    expect(await svcError(`INSERT INTO message_send_attempts (business_id, attempt_scope, recipient_phone, message_category, reply_allowance)
      VALUES ($1, 'business', '+2348000000001', 'service', 'included')`, [biz])).toContain('set by the billing check only');
    expect(await svcError(`INSERT INTO message_send_attempts (business_id, attempt_scope, recipient_phone, message_category, billing_purpose)
      VALUES ($1, 'business', '+2348000000001', 'service', 'free_please')`, [biz])).toContain('billing_purpose_check');
    // Ordinary status writes still work.
    expect(await svcError(`UPDATE message_send_attempts SET status = 'sending', sent_at = now() WHERE id = $1`, [id])).toBe('');
    expect(await ownerError(`UPDATE message_send_attempts SET payer = 'merchant' WHERE id = $1`, [id])).toContain('payer_check');
  });

  it('T-PG15 / T-P11 catalog: RLS on, no policies, no anon/authenticated grants; functions definer, search_path empty, service_role only; one owner', async () => {
    for (const t of ['business_reply_usage', 'business_reply_trial_usage', 'payment_step_reply_usage', 'business_reply_rate_overrides',
      'business_reply_price_notices', 'reply_limit_notice_claims', 'reply_fair_use_alerts']) {
      const [r] = await q(`SELECT c.relrowsecurity AS rls, (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = $1)::int AS policies,
        has_table_privilege('anon', 'public.' || $1, 'SELECT') AS anon, has_table_privilege('authenticated', 'public.' || $1, 'SELECT') AS auth,
        has_table_privilege('service_role', 'public.' || $1, 'INSERT') OR has_table_privilege('service_role', 'public.' || $1, 'UPDATE')
          OR has_table_privilege('service_role', 'public.' || $1, 'DELETE') AS svc_write
        FROM pg_class c WHERE c.oid = ('public.' || $1)::regclass`, [t]);
      expect(r).toEqual({ rls: true, policies: 0, anon: false, auth: false, svc_write: false });
      expect(await svcError(`SELECT * FROM public.${t} LIMIT 1`)).toBe('');
    }
    const fns = ['public.check_or_authorize_send(uuid)', 'public.authorize_message_send(uuid,uuid,timestamptz)',
      'public.settle_message_cost(uuid,text)',
      'private.add_business_reply_topup(uuid,text,uuid,integer,text,uuid)',
      'private.set_business_reply_rate(uuid,text,uuid,text,integer,text,timestamptz,timestamptz,uuid)',
      'private.remove_business_reply_rate(uuid,text,uuid,text,uuid)', 'private.claim_reply_price_notice(uuid,text,integer)',
      'private.claim_reply_limit_notice(uuid,text)', 'private.record_message_pricing(uuid,text,jsonb)'];
    for (const f of fns) {
      const [r] = await q(`SELECT p.prosecdef AS definer, p.proconfig AS config, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth, has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc,
        p.proowner = (SELECT proowner FROM pg_proc WHERE oid = 'public.check_or_authorize_send(uuid)'::regprocedure) AS same_owner
        FROM pg_proc p WHERE p.oid = $1::regprocedure`, [f]);
      expect(r, f).toEqual({ definer: true, config: ['search_path=""'], anon: false, auth: false, svc: true, same_owner: true });
    }
    // The price-class overload: definer, same owner, and no app role at all, service_role included (review B P1-3).
    const [four] = await q(`SELECT p.prosecdef AS definer, p.proconfig AS config, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth, has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc,
      p.proowner = (SELECT proowner FROM pg_proc WHERE oid = 'public.check_or_authorize_send(uuid)'::regprocedure) AS same_owner
      FROM pg_proc p WHERE p.oid = 'public.authorize_message_send(uuid,uuid,timestamptz,text)'::regprocedure`);
    expect(four).toEqual({ definer: true, config: ['search_path=""'], anon: false, auth: false, svc: false, same_owner: true });
    for (const f of ['private.reply_fair_use_authorize(uuid,uuid,jsonb,timestamptz)', 'private.reply_usage_give_back(uuid,timestamptz,text,boolean)',
      'private.message_attempt_fair_use_guard()', 'private.reply_fair_use_problem(jsonb)', 'private.reply_jsonb_whole(jsonb)',
      'private.reply_fair_use_release_ready()']) {
      const [r] = await q(`SELECT has_function_privilege('service_role', $1::regprocedure, 'EXECUTE') AS svc,
        has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') AS auth`, [f]);
      expect(r, f).toEqual({ svc: false, auth: false });
    }
    // The 1-arg overload is untouched and only check_or_authorize_send calls authorize for service attempts;
    // the 4-arg overload is called only by the 3-arg wrapper (excluded here) and the fair-use block.
    const callers = await q<{ sig: string }>(`SELECT p.oid::regprocedure::text AS sig FROM pg_proc p
      WHERE p.prosrc ~ 'authorize_message_send\\(' AND p.oid <> 'public.authorize_message_send(uuid,uuid,timestamptz)'::regprocedure ORDER BY 1`);
    expect(callers.map(c => c.sig)).toEqual(['check_or_authorize_send(uuid)', 'private.reply_fair_use_authorize(uuid,uuid,jsonb,timestamp with time zone)']);
  });

  it('T-PG14 the rate source columns stay NULL outside over_limit and the FK holds', async () => {
    const [r] = await q<{ n: string }>(`SELECT count(*) AS n FROM message_send_attempts
      WHERE (rate_source IS NOT NULL OR rate_override_id IS NOT NULL) AND reply_allowance IS DISTINCT FROM 'over_limit'`);
    expect(Number(r.n)).toBe(0);
    expect(await ownerError(`UPDATE message_send_attempts SET rate_override_id = $1 WHERE id = (SELECT id FROM message_send_attempts WHERE rate_override_id IS NULL LIMIT 1)`, [randomUUID()]))
      .toContain('foreign key');
  });
});

describe('config save (T-PG16, T-P14)', () => {
  async function asAdmin<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: ADMIN, role: 'authenticated', app_metadata: { role: 'admin' } })]);
      const out = await fn(c);
      await c.query('ROLLBACK');
      return out;
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
  const latest = async (c: pg.PoolClient) => (await c.query(`SELECT id FROM platform_config_versions WHERE effective_from <= clock_timestamp() ORDER BY effective_from DESC LIMIT 1`)).rows[0].id as string;
  const snapshot = async (c: pg.PoolClient) => (await c.query(`SELECT config_snapshot FROM platform_config_versions WHERE effective_from <= clock_timestamp() ORDER BY effective_from DESC LIMIT 1`)).rows[0].config_snapshot as Row;
  const saveFair = (c: pg.PoolClient, value: unknown, version: string) =>
    c.query(`SELECT public.svc_save_commercial_config($1, 'reply_fair_use', $2::jsonb, 'test', $3)`, [ADMIN, JSON.stringify(value), version]);
  const saveBundle = async (c: pg.PoolClient, rates: Row) => {
    const pricingValue = { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: rates } } };
    return c.query(`SELECT public._save_messaging_config_impl($1, $2::jsonb, '{}'::jsonb, '{}'::jsonb, $3, 'test')`, [ADMIN, JSON.stringify(pricingValue), await latest(c)]);
  };
  const error = async (p: Promise<unknown>) => { try { await p; return ''; } catch (e) { return (e as Error).message; } };

  beforeAll(async () => {
    await q(`CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $f$ SELECT NULLIF(current_setting('request.jwt.claims', true), '')::jsonb $f$`);
    await q(`INSERT INTO profiles (id, role) VALUES ($1, 'admin') ON CONFLICT (id) DO UPDATE SET role = 'admin'`, [ADMIN]).catch(() => undefined);
  });

  it('release condition: until the release flag is turned on, a valid reply_fair_use is refused and nothing is saved', async () => {
    await asAdmin(async c => {
      const before = await latest(c);
      expect(await error(saveFair(c, DECIDED, before))).toContain('reply_fair_use: not yet released');
    });
    await asAdmin(async c => {
      // A start date or a soft month is refused too: any save would start counting against the limits.
      const before = await latest(c);
      await c.query('SAVEPOINT a');
      expect(await error(saveFair(c, { ...DECIDED, soft_until: '2027-01-01T00:00:00Z', counting_starts_at: '2027-01-01T00:00:00Z' }, before)))
        .toContain('reply_fair_use: not yet released');
      await c.query('ROLLBACK TO SAVEPOINT a');
      expect(await latest(c)).toBe(before);
    });
    const [flag] = await q<{ ready: boolean }>(`SELECT private.reply_fair_use_release_ready() AS ready`);
    expect(flag.ready).toBe(false);
  });

  it('reply_fair_use is accepted, versioned, and survives an unrelated save through every other save path, including a provider switch', async () => {
    await asAdmin(async c => {
      // The release that ships PR-B turns the flag on; here only inside this rolled-back transaction.
      await c.query(`CREATE OR REPLACE FUNCTION private.reply_fair_use_release_ready() RETURNS boolean
        LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $f$ SELECT true $f$`);
      await c.query(`SAVEPOINT s`);
      await saveFair(c, DECIDED, await latest(c));
      expect((await snapshot(c)).reply_fair_use).toEqual(DECIDED);
      await c.query(`SELECT public.svc_save_commercial_config($1, 'trial_days', '14'::jsonb, 'test', $2)`, [ADMIN, await latest(c)]);
      expect((await snapshot(c)).reply_fair_use).toEqual(DECIDED);
      await saveBundle(c, RATES);
      expect((await snapshot(c)).reply_fair_use).toEqual(DECIDED);
      const sources = (await c.query(`SELECT p.oid::regprocedure::text AS sig FROM pg_proc p WHERE p.prosrc ~ 'INSERT\\s+INTO\\s+(public\\.)?platform_config_versions'`)).rows;
      for (const s of sources) expect((await c.query(`SELECT prosrc LIKE '%''reply_fair_use''%' AS ok FROM pg_proc WHERE oid = $1::regprocedure`, [s.sig])).rows[0].ok, s.sig).toBe(true);
      // The guard allows the key only through the save functions.
      expect(await error(c.query(`SET LOCAL ROLE service_role; UPDATE platform_settings SET value = '{}' WHERE key = 'reply_fair_use'`))).toContain('Direct mutation');
    });
  });

  it('switch_country_provider and save_provider_plan_refs carry reply_fair_use into the snapshot', async () => {
    for (const f of ['public.switch_country_provider(text,text,uuid,uuid)', 'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)']) {
      const [r] = await q<{ src: string }>(`SELECT prosrc AS src FROM pg_proc WHERE oid = $1::regprocedure`, [f]);
      expect(r.src.match(/v_commercial_keys TEXT\[\] := ARRAY\[[^\]]*'reply_fair_use'[^\]]*\]/), f).not.toBeNull();
    }
  });

  it.each([
    [{ ...DECIDED, extra: 1 }, 'unknown key'],
    [{ ...DECIDED, monthly_free_replies_by_tier: { free: 100, growth: 300 } }, 'exactly free, growth and business'],
    [{ ...DECIDED, reply_grace_per_month: -1 }, 'reply_grace_per_month'],
    [{ ...DECIDED, trial_free_replies: 1.5 }, 'trial_free_replies'],
    [{ ...DECIDED, soft_until: 'soon' }, 'soft_until'],
    [{ ...DECIDED, meta_cost_usd_rates: { NG: { service: -1 } } }, 'meta_cost_usd_rates'],
  ])('a bad reply_fair_use is refused (%#)', async (value, message) => {
    await asAdmin(async c => expect(await error(saveFair(c, value, await latest(c)))).toContain(message));
  });

  it('T-P14 the extra-reply price needs its ceiling in the same save and stays under it; 0 allowed; unknown keys and negatives refused', async () => {
    await asAdmin(async c => {
      await c.query('SAVEPOINT a');
      expect(await error(saveBundle(c, { ...RATES, service_over_limit_max: undefined }))).toContain('needs service_over_limit_max');
      await c.query('ROLLBACK TO SAVEPOINT a');
      expect(await error(saveBundle(c, { ...RATES, service_over_limit: 31 }))).toContain('above service_over_limit_max');
      await c.query('ROLLBACK TO SAVEPOINT a');
      expect(await error(saveBundle(c, { ...RATES, service_over_limit_max: 12 }))).toContain('above service_over_limit_max');
      await c.query('ROLLBACK TO SAVEPOINT a');
      expect(await error(saveBundle(c, { ...RATES, service_over_limit: -1 }))).toContain('non-negative');
      await c.query('ROLLBACK TO SAVEPOINT a');
      expect(await error(saveBundle(c, { ...RATES, bad_key: 1 }))).toContain('unknown rate key');
      await c.query('ROLLBACK TO SAVEPOINT a');
      expect(await error(saveBundle(c, { ...RATES, service_over_limit: 0 }))).toBe('');
    });
  });

  it('a non-admin cannot save', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: OWNER, role: 'authenticated' })]);
      const version = (await c.query(`SELECT id FROM platform_config_versions ORDER BY effective_from DESC LIMIT 1`)).rows[0].id;
      expect(await error(c.query(`SELECT public.svc_save_commercial_config($1, 'reply_fair_use', $2::jsonb, 'x', $3)`, [OWNER, JSON.stringify(DECIDED), version])))
        .toContain('requires admin role');
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});

describe('admin top-up (T-PG17)', () => {
  it('only through the RPC with step-up; one audit row; raises only that shop\'s month; over 600 refused', async () => {
    const biz = await shop({ credit: 1000 });
    const other = await shop();
    await fill(biz, 2);
    const reason = 'Pilot shop, extra replies this month';
    const canonical = replyTopupCanonical({ replies: 600, reason });
    const step = await stepUp('reply_topup', biz, canonical);
    expect(await svcError(`SELECT public.svc_add_business_reply_topup($1, $2, $3, 601, $4, $5)`, [ADMIN, SESSION, biz, reason, step])).toContain('replies_1_to_600');
    expect(await svcError(`SELECT public.svc_add_business_reply_topup($1, $2, $3, 600, 'short', $4)`, [ADMIN, SESSION, biz, step])).toContain('reason_required');
    expect(await svcError(`SELECT public.svc_add_business_reply_topup($1, $2, $3, 600, $4, $5)`, [ADMIN, 'other-session', biz, reason, step])).toContain('step_up_invalid');
    const [r] = await svc<{ r: Row }>(`SELECT public.svc_add_business_reply_topup($1, $2, $3, 600, $4, $5) AS r`, [ADMIN, SESSION, biz, reason, step]);
    expect(r.r).toMatchObject({ replies: 600, topup_total: 600 });
    expect(await svcError(`SELECT public.svc_add_business_reply_topup($1, $2, $3, 600, $4, $5)`, [ADMIN, SESSION, biz, reason, step])).toContain('step_up_consumed');
    expect(await usage(biz)).toMatchObject({ topup_count: 600 });
    expect(await usage(other)).toMatchObject({ topup_count: 0 });
    expect((await send(biz)).r).toMatchObject({ reply_allowance: 'included' });
    const audits = await q(`SELECT action, details FROM admin_audit_logs WHERE entity_id = $1 AND action = 'reply_topup'`, [biz]);
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toMatchObject({ replies: 600, reason, step_up_id: step });
    expect(await svcError(`UPDATE business_reply_usage SET topup_count = 5000 WHERE business_id = $1`, [biz])).toContain('permission denied');
  });

  it('review B P3: the reason is trimmed the same way in TypeScript and SQL, so the step-up text matches', async () => {
    for (const raw of ['  Pilot shop, more replies \n', '\tPilot shop, more replies\r\n', '\u00a0Pilot shop, more replies\u00a0', 'Pilot shop\f\v']) {
      const [r] = await q<{ t: string }>(`SELECT btrim($1, E' \\t\\n\\r\\f\\013') AS t`, [raw]);
      expect(trimReason(raw), JSON.stringify(raw)).toBe(r.t);
    }
    const biz = await shop();
    const reason = 'Pilot shop, extra replies\n';
    const step = await stepUp('reply_topup', biz, replyTopupCanonical({ replies: 1, reason }));
    expect(await svcError(`SELECT public.svc_add_business_reply_topup($1, $2, $3, 1, $4, $5)`, [ADMIN, SESSION, biz, reason, step])).toBe('');
  });
});

describe('per-shop extra-reply price (§18)', () => {
  const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const monthEnd = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1)); };
  async function setRate(biz: string, rate: number, opts: { ends?: Date; starts?: Date; reason?: string; currency?: string; stepOver?: Row; canonicalOver?: Partial<{ rate: number }> } = {}) {
    const starts = opts.starts ?? new Date(Math.floor(Date.now() / 1000) * 1000);
    const ends = opts.ends ?? new Date(Math.min(monthEnd().getTime(), starts.getTime() + 20 * 86400000));
    const reason = opts.reason ?? 'Pilot discount agreed with the shop';
    const currency = opts.currency ?? 'NGN';
    const canonical = replyRateCanonical({ currency, rateMinor: opts.canonicalOver?.rate ?? rate, reason, startsAt: iso(starts), endsAt: iso(ends) });
    const step = await stepUp('reply_rate_set', biz, canonical, opts.stepOver);
    return svc<{ r: Row }>(`SELECT public.svc_set_business_reply_rate($1, $2, $3, $4, $5, $6, $7, $8, $9) AS r`,
      [ADMIN, SESSION, biz, currency, rate, reason, iso(starts), iso(ends), step]);
  }
  const setError = async (...args: Parameters<typeof setRate>) => { try { await setRate(...args); return ''; } catch (e) { return (e as Error).message; } };
  async function overLimit(biz: string) { await fill(biz, 2); return send(biz); }

  it('T-P1 / T-P3 the override applies when lower or equal; another shop pays the country price; 0 counts but charges nothing', async () => {
    const a = await shop({ credit: 1000 });
    const b = await shop({ credit: 1000 });
    const [set] = await setRate(a, 7);
    const ra = await overLimit(a);
    expect(ra.r).toMatchObject({ cost_minor: 7, rate_source: 'override' });
    expect(await stamp(ra.id)).toMatchObject({ rate_source: 'override', rate_override_id: set.r.override_id });
    const rb = await overLimit(b);
    expect(rb.r).toMatchObject({ cost_minor: 13, rate_source: 'country' });
    expect(await stamp(rb.id)).toMatchObject({ rate_override_id: null });
    const free = await shop();
    await setRate(free, 0, { ends: monthEnd() });
    expect((await overLimit(free)).r).toMatchObject({ authorized: true, cost_minor: 0, rate_source: 'override', reply_allowance: 'over_limit' });
    // T-P4: the override never touches included, exempt or other categories.
    expect((await send(a, { purpose: 'refund' })).r).toMatchObject({ cost_minor: 0 });
    expect((await send(a, { category: 'marketing' })).r).toMatchObject({ cost_minor: 800 });
  });

  it('T-P2 removed, ended or not yet started overrides fall back to the country price', async () => {
    const biz = await shop({ credit: 1000 });
    const [set] = await setRate(biz, 7, { starts: new Date(Date.now() + 3 * 86400000), ends: new Date(Date.now() + 10 * 86400000) });
    expect((await overLimit(biz)).r).toMatchObject({ cost_minor: 13, rate_source: 'country' });
    const step = await stepUp('reply_rate_remove', String(set.r.override_id), `{"reason":"Pilot ended early by request"}`);
    expect((await svc<{ r: Row }>(`SELECT public.svc_remove_business_reply_rate($1, $2, $3, 'Pilot ended early by request', $4) AS r`,
      [ADMIN, SESSION, set.r.override_id, step]))[0].r).toMatchObject({ country_price_minor: 13 });
    const ended = await shop({ credit: 1000 });
    const [e] = await setRate(ended, 7);
    await q(`ALTER TABLE business_reply_rate_overrides DISABLE TRIGGER trg_reply_rate_override_guard`);
    await q(`UPDATE business_reply_rate_overrides SET starts_at = now() - interval '2 days', ends_at = now() - interval '1 day' WHERE id = $1`, [e.r.override_id]);
    await q(`ALTER TABLE business_reply_rate_overrides ENABLE TRIGGER trg_reply_rate_override_guard`);
    expect((await overLimit(ended)).r).toMatchObject({ cost_minor: 13, rate_source: 'country' });
  });

  it('T-P5 the price is locked at reservation', async () => {
    const biz = await shop({ credit: 1000 });
    const { id } = await overLimit(biz);
    await setRate(biz, 5);
    expect(await settle(id, 'charged')).toMatchObject({ cost_minor: 13 });
    expect(await balance(biz)).toBe(987);
  });

  it('T-P7 / T-P8 / T-P9 refusals: wrong currency, other step-up values, reused step-up, short reason; nothing written', async () => {
    const biz = await shop();
    expect(await setError(biz, 7, { currency: 'USD' })).toContain('currency_mismatch');
    expect(await setError(biz, 7, { canonicalOver: { rate: 6 } })).toContain('step_up_invalid');
    expect(await setError(biz, 7, { stepOver: { session: 'another-session' } })).toContain('step_up_invalid');
    expect(await setError(biz, 7, { reason: 'too short' })).toContain('reason_required');
    expect((await q(`SELECT 1 FROM business_reply_rate_overrides WHERE business_id = $1`, [biz])).length).toBe(0);
    const [set] = await setRate(biz, 7);
    const audits = await q(`SELECT details FROM admin_audit_logs WHERE entity_id = $1 AND action = 'reply_rate_set'`, [biz]);
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toMatchObject({ old_price_minor: 13, old_source: 'country', new_price_minor: 7, currency: 'NGN', override_id: set.r.override_id });
  });

  it('T-P10 / T-P19 one active override: a new one supersedes the old; rows never deleted; removal is write-once; concurrent first sets', async () => {
    const biz = await shop();
    const [first] = await setRate(biz, 9);
    const [second] = await setRate(biz, 8);
    const rows = await q(`SELECT id, removed_at IS NOT NULL AS removed, removed_reason FROM business_reply_rate_overrides WHERE business_id = $1 ORDER BY created_at`, [biz]);
    expect(rows).toEqual([{ id: first.r.override_id, removed: true, removed_reason: 'superseded' }, { id: second.r.override_id, removed: false, removed_reason: null }]);
    expect(await ownerError(`DELETE FROM business_reply_rate_overrides WHERE id = $1`, [first.r.override_id])).toContain('never deleted');
    expect(await ownerError(`UPDATE business_reply_rate_overrides SET removed_reason = 'changed' WHERE id = $1`, [first.r.override_id])).toContain('only be removed, once');
    expect(await ownerError(`UPDATE business_reply_rate_overrides SET rate_minor = 1 WHERE id = $1`, [second.r.override_id])).toContain('only be removed, once');

    const race = await shop();
    const results = await Promise.allSettled([setRate(race, 6), setRate(race, 5)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(2); // the business lock serializes them
    expect((await q(`SELECT 1 FROM business_reply_rate_overrides WHERE business_id = $1 AND removed_at IS NULL`, [race])).length).toBe(1);
  });

  it('T-P14 / T-P15 limits: above the country price refused; no country price refused; 0 past month end, over 3 months, or no end refused; a later country cut wins', async () => {
    const biz = await shop({ credit: 1000 });
    expect(await setError(biz, 14)).toContain('above_country_price');
    const n = new Date();
    expect(await setError(biz, 0, { ends: new Date(monthEnd().getTime() + 3600000) })).toContain('free_ends_by_month_end');
    expect(await setError(biz, 5, { ends: new Date(n.getTime() + 95 * 86400000) })).toContain('ends_within_3_months');
    expect(await svcError(`SELECT public.svc_set_business_reply_rate($1, $2, $3, 'NGN', 5, 'Reason that is long', now(), NULL, $4)`, [ADMIN, SESSION, biz, randomUUID()])).toContain('end_required');
    await setRate(biz, 12);
    await setConfig({ fair: SMALL, pricing: pricing({ ...RATES, service_over_limit: 10 }) });
    expect((await overLimit(biz)).r).toMatchObject({ cost_minor: 10, rate_source: 'country' });
    const { service_over_limit: _x, service_over_limit_max: _y, ...noPrice } = RATES;
    await setConfig({ fair: SMALL, pricing: pricing(noPrice) });
    const none = await shop();
    expect(await setError(none, 1)).toContain('no_country_price');
    // With no country price the reply costs 0 even with an override (O1).
    expect((await send(biz)).r).toMatchObject({ cost_minor: 0, rate_source: 'none' });
  });

  it('T-P13 an override set while sends are authorized: each attempt has one price source; no deadlock', async () => {
    const biz = await shop({ credit: 100000 });
    await fill(biz, 2);
    const ids = await Promise.all(Array.from({ length: 6 }, () => attempt(biz)));
    await Promise.all([...ids.map(check), setRate(biz, 6)]);
    const rows = await q<{ rate_source: string; estimated_cost_minor: number }>(`SELECT rate_source, estimated_cost_minor FROM message_send_attempts WHERE id = ANY($1)`, [ids]);
    for (const r of rows) expect([['country', 13], ['override', 6]]).toContainEqual([r.rate_source, r.estimated_cost_minor]);
  });

  it('O3 price notice: one claim per real change', async () => {
    const biz = await shop();
    const claim = async (p: number) => (await svc<{ r: boolean }>(`SELECT public.svc_claim_reply_price_notice($1, 'NGN', $2) AS r`, [biz, p]))[0].r;
    expect(await claim(13)).toBe(true);
    expect(await claim(13)).toBe(false);
    expect(await claim(7)).toBe(true);
    expect(await claim(7)).toBe(false);
  });
});

describe('notices and Meta pricing (R-D4, R-C9)', () => {
  it('the customer notice is claimed once per day per customer per shop', async () => {
    const biz = await shop();
    const claim = async (phone: string) => (await svc<{ r: boolean }>(`SELECT public.svc_claim_reply_limit_notice($1, $2) AS r`, [biz, phone]))[0].r;
    expect(await claim('+2348000000901')).toBe(true);
    expect(await claim('+2348000000901')).toBe(false);
    expect(await claim('2348000000901')).toBe(false); // the same customer without the plus
    expect(await claim('+2348000000902')).toBe(true);
  });

  it('record_message_pricing stores the first value only, ignores a wrong number and malformed pricing, never touches money', async () => {
    const biz = await shop({ credit: 1000 });
    const { id } = await send(biz);
    const rec = async (pnid: string, pricingValue: unknown) => (await svc<{ r: Row }>(`SELECT public.svc_record_message_pricing($1, $2, $3::jsonb) AS r`,
      [id, pnid, JSON.stringify(pricingValue)]))[0].r;
    expect(await rec('wrong', { billable: true, type: 'regular' })).toMatchObject({ recorded: false, reason: 'phone_mismatch' });
    expect(await rec(SHARED_PNID, 'x')).toMatchObject({ recorded: false, reason: 'malformed' });
    expect(await rec(SHARED_PNID, { type: 'free_customer_service', category: 'service', subtype: 'free_tier' })).toMatchObject({ recorded: true });
    expect(await rec(SHARED_PNID, { billable: true, type: 'regular', category: 'marketing' })).toMatchObject({ recorded: true });
    const [r] = await q(`SELECT meta_billable, meta_pricing_type, meta_pricing_category, meta_pricing_subtype, financial_disposition FROM message_send_attempts WHERE id = $1`, [id]);
    expect(r).toEqual({ meta_billable: true, meta_pricing_type: 'free_customer_service', meta_pricing_category: 'service', meta_pricing_subtype: 'free_tier', financial_disposition: 'reserved' });
    expect(await usage(biz)).toMatchObject({ included_count: 1 });
  });
});
