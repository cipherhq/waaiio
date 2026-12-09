/**
 * Stripe's fee on payments held in Waaiio's own Stripe account, end to end:
 * the real webhook route and reconcile -> authority -> processSuccessfulPayment ->
 * recordPlatformFee, on the real claim functions and fee guard in PostgreSQL.
 * Stripe HTTP is synthetic; nothing live is called.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, types } from 'pg';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

process.env.STRIPE_WEBHOOK_SECRET = 'whsec_held_fee';
const h = vi.hoisted(() => ({ client: null as unknown, confirm: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.client }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) } }));
vi.mock('@/lib/payments/send-confirmation', () => ({ sendProactiveConfirmation: h.confirm }));
vi.mock('@/lib/payments/session-terminalization', () => ({ terminalizeOriginatingSession: async () => ({ status: 'no_origin' }) }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn() }));
vi.mock('@/lib/waitlist/auto-notify', () => ({ markWaitlistConverted: vi.fn() }));

const url = process.env.TEST_DATABASE_URL;
if (!url && process.env.REQUIRE_PG_TESTS === 'true') throw new Error('TEST_DATABASE_URL required for the held Stripe fee suite');
const migration = (name: string) => readFileSync(resolve('supabase/migrations', name), 'utf8');

type Row = Record<string, any>;
// PostgREST returns numeric as a JSON number.
const jsonNumbers = { getTypeParser: (oid: number, format?: any) => (oid === 1700 ? Number : types.getTypeParser(oid, format)) };
const open = async () => { const c = new Client({ connectionString: url, types: jsonNumbers as never, query_timeout: 15000 } as never); await c.connect(); return c; };

/** Just enough of the Supabase client, as service_role, over real SQL. */
function supabaseOver(pg: Client, fail: { feeWrite?: boolean } = {}): SupabaseClient {
  const id = (s: string) => { if (!/^[a-z_][a-z_0-9]*$/.test(s)) throw new Error(`identifier ${s}`); return `"${s}"`; };
  const from = (table: string) => {
    const where: string[] = []; const args: unknown[] = [];
    let op = 'select', values: Row = {}, one = false;
    const run = async () => {
      try {
        const cond = where.length ? ` WHERE ${where.join(' AND ')}` : '';
        if (op === 'update' && fail.feeWrite && 'gateway_fee' in values) throw new Error('fee write failed');
        const cols = Object.keys(values), vals = Object.values(values).map(v => (v && typeof v === 'object' ? JSON.stringify(v) : v));
        const sql = op === 'select' ? `SELECT * FROM public.${id(table)}${cond}`
          : op === 'update' ? `UPDATE public.${id(table)} SET ${cols.map((c, i) => `${id(c)}=$${args.length + i + 1}`).join(',')}${cond} RETURNING *`
          : `INSERT INTO public.${id(table)} (${cols.map(id).join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})${op === 'upsert' ? ' ON CONFLICT DO NOTHING' : ''} RETURNING *`;
        const { rows } = await pg.query(sql, op === 'select' ? args : op === 'update' ? [...args, ...vals] : vals);
        return { data: one ? rows[0] ?? null : rows, error: null };
      } catch (error) { return { data: null, error: { message: String(error), code: (error as Row).code } }; }
    };
    const chain: any = {
      select: () => chain, limit: () => chain, order: () => chain,
      eq: (c: string, v: unknown) => { args.push(v); where.push(`${id(c)}=$${args.length}`); return chain; },
      in: (c: string, v: unknown[]) => { args.push(v); where.push(`${id(c)}=ANY($${args.length})`); return chain; },
      is: (c: string) => { where.push(`${id(c)} IS NULL`); return chain; },
      update: (v: Row) => { op = 'update'; values = v; return chain; },
      insert: (v: Row) => { op = 'insert'; values = v; return chain; },
      upsert: (v: Row) => { op = 'upsert'; values = v; return chain; },
      single: () => { one = true; return run(); }, maybeSingle: () => { one = true; return run(); },
      then: (a: never, b: never) => run().then(a, b),
    };
    return chain;
  };
  const rpc = async (name: string, args: Row) => {
    if (!/^(claim|complete|release)_payment_finalization/.test(name)) return { data: { applied: true }, error: null };
    const keys = Object.keys(args);
    const { rows } = await pg.query(`SELECT public.${id(name)}(${keys.map((k, i) => `${id(k)} => $${i + 1}`).join(',')}) AS r`, Object.values(args));
    return { data: rows[0].r, error: null };
  };
  return { from, rpc } as unknown as SupabaseClient;
}

describe.skipIf(!url)('Stripe fee on payments Waaiio holds', () => {
  let admin: Client, first: Client, second: Client;
  const business = randomUUID(), config = randomUUID();
  const fetchMock = vi.fn();
  /** What Stripe answers for the payment under test. */
  let stripe: { balance: Row | null | 'http_error' | 'network'; transfer?: Row; currency: string };

  beforeAll(async () => {
    admin = await open();
    await admin.query(`
      DO $$ BEGIN
        IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
      END $$;
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE TABLE public.payments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid, amount numeric(20,2) NOT NULL, currency text NOT NULL,
        gateway text NOT NULL, gateway_reference text UNIQUE, status text NOT NULL DEFAULT 'pending', gateway_status text,
        paid_at timestamptz, payment_method text, booking_id uuid, invoice_id uuid, campaign_id uuid, reservation_id uuid, order_id uuid,
        gateway_fee integer NOT NULL DEFAULT 0, metadata jsonb NOT NULL DEFAULT '{}', payment_authority_version integer DEFAULT 1,
        provider_init_state text, fee_policy_version integer DEFAULT 1, config_version_id uuid, transaction_category text, fee_basis jsonb,
        tax_allocation jsonb, tax_fee_basis jsonb, confirmation_terminal_reason text, created_at timestamptz DEFAULT now());
      CREATE TABLE IF NOT EXISTS public.businesses (id uuid PRIMARY KEY, name text);
      ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS payout_mode text, ADD COLUMN IF NOT EXISTS reseller_id uuid, ADD COLUMN IF NOT EXISTS subscription_tier text;
      CREATE TABLE public.bookings (id uuid PRIMARY KEY, business_id uuid, status text, deposit_status text, payment_id uuid, flow_type text,
        guest_phone text, confirmed_at timestamptz, metadata jsonb);
      CREATE TABLE public.platform_config_versions (id uuid PRIMARY KEY, config_snapshot jsonb);
      CREATE TABLE public.platform_fees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid, payment_id uuid UNIQUE, booking_id uuid,
        invoice_id uuid, campaign_id uuid, reservation_id uuid, order_id uuid, transaction_amount numeric(20,2), fee_percentage numeric, fee_flat numeric(20,2),
        fee_total numeric(20,2), gateway_fee integer NOT NULL DEFAULT 0, tier text, reseller_id uuid, reseller_commission numeric, is_direct_transfer boolean, waived boolean DEFAULT false);
      -- M601's table, which reconcile reads to skip a payment already recorded as late (late payment part 2, S15d).
      CREATE TABLE public.late_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payment_id uuid UNIQUE NOT NULL, kind text NOT NULL, reason text NOT NULL);
      CREATE TABLE public.processed_webhook_events (id uuid DEFAULT gen_random_uuid(), event_id text UNIQUE, gateway text, event_type text,
        processed_at timestamptz, status text, last_error text, last_attempted_at timestamptz);`);
    await admin.query(migration('314_payment_finalization_lifecycle.sql'));
    await admin.query('ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS confirmation_sent_at timestamptz');
    await admin.query(migration('485_verified_gateway_fee_claim.sql'));
    // M529's own statements for the fee columns (the rest needs the full schema).
    const m529 = migration('529_merchant_tax_money_precision.sql');
    const widen = [...m529.matchAll(/ALTER COLUMN (verified_gateway_fee|gateway_fee_claim_snapshot|gateway_fee) TYPE numeric\(20,2\) USING \1::numeric\(20,2\)/g)].map(m => m[0]);
    if (widen.length !== 4) throw new Error('M529 fee columns changed');
    await admin.query(`ALTER TABLE public.payments ${widen.slice(0, 3).join(',')}; ALTER TABLE public.platform_fees ${widen[3]};
      GRANT USAGE ON SCHEMA public TO service_role; GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public TO service_role;`);
    await admin.query(`INSERT INTO public.businesses(id,name,payout_mode,subscription_tier) VALUES($1,'Held fee','platform_managed','free')`, [business]);
    await admin.query('INSERT INTO public.platform_config_versions VALUES($1,$2)', [config, { pricing_tiers: { free: { feePercentage: 3, feeFlat: 0 } }, category_fee_rates: {} }]);
    first = await open(); second = await open();
    for (const c of [first, second]) await c.query('SET ROLE service_role');
  }, 60000);
  afterAll(async () => { for (const c of [first, second, admin]) await c?.end(); });

  beforeEach(() => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'not-a-real-key');
    h.client = supabaseOver(first);
    h.confirm.mockReset().mockResolvedValue({ status: 'completed' });
    stripe = { balance: { fee: 320, amount: 10000, currency: 'usd', exchange_rate: null }, currency: 'usd' };
    fetchMock.mockReset().mockImplementation(async (input: string) => {
      const target = new URL(String(input));
      const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
      if (target.pathname.startsWith('/v1/checkout/sessions/'))
        return ok({ payment_status: 'paid', status: 'complete', amount_total: 10000, currency: stripe.currency, payment_intent: 'pi_held' });
      const expanded = target.searchParams.get('expand[]') === 'latest_charge.balance_transaction';
      if (expanded && stripe.balance === 'network') throw new Error('socket closed');
      if (expanded && stripe.balance === 'http_error') return { ok: false, status: 500, json: async () => ({}) };
      return ok({ id: target.pathname.split('/').pop(), status: 'succeeded', amount: 10000, currency: stripe.currency, transfer_data: stripe.transfer ?? null,
        latest_charge: expanded ? { id: 'ch_1', amount: 10000, currency: stripe.currency, balance_transaction: stripe.balance } : 'ch_1' });
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  async function payment(over: Row = {}): Promise<Row> {
    const id = randomUUID(), booking = randomUUID();
    await admin.query("INSERT INTO public.bookings(id,business_id,status,deposit_status,flow_type) VALUES($1,$2,'pending','pending','appointment')", [booking, business]);
    const routing = over.routing ?? 'platform';
    const row: Row = { id, business_id: business, booking_id: booking, amount: 100, currency: 'USD', gateway: 'stripe', gateway_reference: `cs_test_${id}`,
      config_version_id: config, transaction_category: 'appointment', metadata: { payment_origin: routing, provider_connection_id: routing === 'platform' ? undefined : 'conn_1', ...over.metadata },
      fee_basis: { payment_routing: routing, tier: 'free', is_in_trial: false, custom_fee_percentage: null, custom_fee_flat: null }, ...over.row };
    const cols = Object.keys(row);
    await admin.query(`INSERT INTO public.payments(${cols.join(',')}) VALUES(${cols.map((_, i) => `$${i + 1}`).join(',')})`,
      Object.values(row).map(v => (v && typeof v === 'object' ? JSON.stringify(v) : v)));
    return row;
  }
  const stored = async (p: Row) => (await admin.query('SELECT gateway_fee,verified_gateway_fee,gateway_fee_claim_snapshot,status,finalization_completed_at IS NOT NULL AS done FROM public.payments WHERE id=$1', [p.id])).rows[0];
  const fees = async (p: Row) => (await admin.query('SELECT * FROM public.platform_fees WHERE payment_id=$1', [p.id])).rows;
  const reconcile = async (p: Row, source: any = 'ive_paid', client = h.client) =>
    (await import('@/lib/payments/reconcile')).reconcilePayment(client as SupabaseClient, p.id, source);
  const webhook = async (p: Row, eventId: string = randomUUID()) => {
      const raw = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: { id: p.gateway_reference, payment_status: 'paid',
        amount_total: 10000, currency: stripe.currency, payment_intent: 'pi_held', metadata: {} } } });
      const t = Math.floor(Date.now() / 1000);
      const sig = createHmac('sha256', 'whsec_held_fee').update(`${t}.${raw}`).digest('hex');
      const { POST } = await import('@/app/api/payments/stripe-webhook/route');
      return POST(new NextRequest('http://localhost/api/payments/stripe-webhook', { method: 'POST', body: raw, headers: { 'stripe-signature': `t=${t},v1=${sig}` } }));
  };
  /** Exactly what the code before this change does: claim with no fee stored. */
  const oldClaim = async (p: Row) => {
    await first.query("UPDATE public.payments SET status='success' WHERE id=$1", [p.id]);
    return (await first.query('SELECT public.claim_payment_finalization($1) AS r', [p.id])).rows[0].r;
  };
  const release = (p: Row, token: string) => first.query('SELECT public.release_payment_finalization($1,$2)', [p.id, token]);
  const expectFee = async (p: Row, fee: number, direct = false) => {
    expect(await stored(p)).toMatchObject({ status: 'success', done: true, gateway_fee: fee, gateway_fee_claim_snapshot: fee, verified_gateway_fee: null });
    const rows = await fees(p);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ transaction_amount: 100, fee_total: 3, gateway_fee: fee, is_direct_transfer: direct });
  };

  it('records the fee from the webhook, and the payout balance takes it off', async () => {
    const p = await payment();
    expect((await webhook(p)).status).toBe(200);
    await expectFee(p, 3.2);
    const { computePlatformHeldTotals } = await import('@/lib/payments/payable-fees');
    const rows = (await fees(p)).map((f: Row) => ({ ...f, currency: 'USD' }));
    expect(computePlatformHeldTotals(rows as never, 'USD')).toMatchObject({ gross: 100, totalFees: 3, gatewayFees: 3.2, netAvailable: 93.8 });
  });
  it.each(['ive_paid', 'payment_success', 'cron'])('records the fee when %s finishes the payment first', async source => {
    const p = await payment();
    expect((await reconcile(p, source)).lifecycle?.status).toBe('completed');
    await expectFee(p, 3.2);
    await webhook(p);
    await expectFee(p, 3.2);
  });
  it('records the fee on a saved-card payment', async () => {
    const p = await payment({ row: { gateway_reference: `pi_${randomUUID()}`, payment_method: 'saved_card' }, metadata: { saved_method: true } });
    expect((await reconcile(p, 'saved_card')).lifecycle?.status).toBe('completed');
    await expectFee(p, 3.2);
  });
  it('keeps one fee row for repeated and different webhook events', async () => {
    const p = await payment(), event = randomUUID();
    await webhook(p, event); await webhook(p, event); await webhook(p);
    await expectFee(p, 3.2);
  });
  it('records the fee once when the webhook and "I\'ve paid" run together', async () => {
    const p = await payment();
    const results = await Promise.all([webhook(p), reconcile(p, 'ive_paid', supabaseOver(second))]);
    expect(results).toHaveLength(2);
    await expectFee(p, 3.2);
  });

  it.each([
    ['own Stripe keys', { routing: 'byo', metadata: { byo: true } }, true],
    ['Connect', { routing: 'connect' }, true],
    ['destination charge', {}, false],
  ] as const)('leaves %s unchanged: no Stripe fee recorded', async (name, over, direct) => {
    if (name === 'destination charge') stripe.transfer = { destination: 'acct_merchant' };
    const p = await payment(over as Row);
    await webhook(p);
    await expectFee(p, 0, direct);
  });

  it.each([['null balance transaction', null], ['HTTP error', 'http_error'], ['network error', 'network']] as const)(
    'finishes the payment once, with no fee, on a %s', async (_name, balance) => {
      stripe.balance = balance;
      const p = await payment();
      expect((await webhook(p)).status).toBe(200);
      await expectFee(p, 0);
    });
  it('a fee that appears only after the payment finished never rewrites it', async () => {
    stripe.balance = null;
    const p = await payment();
    await webhook(p);
    stripe.balance = { fee: 320, amount: 10000, currency: 'usd', exchange_rate: null };
    await webhook(p); await reconcile(p);
    await expectFee(p, 0);
  });

  it('converts a fee charged in another currency with Stripe\'s own rate', async () => {
    // GBP 100.00 settled as USD 127.00 at 1.27; Stripe's USD 4.11 is GBP 3.24.
    stripe = { currency: 'gbp', balance: { fee: 411, amount: 12700, currency: 'usd', exchange_rate: 1.27 } };
    const p = await payment({ row: { currency: 'GBP' } });
    await webhook(p);
    await expectFee(p, 3.24);
  });

  it('overlap: old code that claims first keeps the sealed 0; nothing conflicts', async () => {
    const p = await payment();
    const claim = await oldClaim(p);
    expect(claim).toMatchObject({ claimed: true, gateway_fee: 0 });
    expect((await reconcile(p)).lifecycle?.status).toBe('processing');
    await release(p, claim.claim_token);
    expect((await reconcile(p)).lifecycle?.status).toBe('completed');
    await expectFee(p, 0);
  });
  it('overlap and rollback: old code finishes a payment whose fee the new code stored', async () => {
    const p = await payment();
    await first.query("UPDATE public.payments SET gateway_fee=3.2 WHERE id=$1 AND gateway_fee_claim_sealed_at IS NULL", [p.id]);
    const claim = await oldClaim(p);
    expect(claim).toMatchObject({ claimed: true, gateway_fee: 3.2 });
    await release(p, claim.claim_token);
    expect(await oldClaim(p)).toMatchObject({ claimed: true, gateway_fee: 3.2 });
  });
  it('a failed attempt keeps the sealed fee, and the retry records it once', async () => {
    const p = await payment();
    await admin.query("UPDATE public.bookings SET status='cancelled' WHERE id=$1", [p.booking_id]);
    expect((await reconcile(p)).lifecycle?.reason).toBe('critical_effects_failed');
    expect(await stored(p)).toMatchObject({ done: false, gateway_fee: 3.2, gateway_fee_claim_snapshot: 3.2 });
    expect(await fees(p)).toHaveLength(0);
    await admin.query("UPDATE public.bookings SET status='pending' WHERE id=$1", [p.booking_id]);
    stripe.balance = { fee: 999, amount: 10000, currency: 'usd', exchange_rate: null };
    expect((await reconcile(p)).lifecycle?.status).toBe('completed');
    await expectFee(p, 3.2);
  });
  it('a failed fee write leaves the payment unclaimed and retryable', async () => {
    const p = await payment();
    const result = await reconcile(p, 'ive_paid', supabaseOver(first, { feeWrite: true }));
    expect(result.lifecycle).toMatchObject({ status: 'retryable_failed', reason: 'gateway_fee_store_error' });
    expect(await stored(p)).toMatchObject({ done: false, gateway_fee: 0, gateway_fee_claim_snapshot: null });
    expect((await reconcile(p)).lifecycle?.status).toBe('completed');
    await expectFee(p, 3.2);
  });
  it('a payment from before fee tracking keeps its stored fee', async () => {
    const p = await payment();
    await admin.query('ALTER TABLE public.payments DISABLE TRIGGER guard_payment_gateway_fee_claim');
    await admin.query('UPDATE public.payments SET gateway_fee_contract_version=NULL WHERE id=$1', [p.id]);
    await admin.query('ALTER TABLE public.payments ENABLE TRIGGER guard_payment_gateway_fee_claim');
    await reconcile(p);
    await expectFee(p, 0);
  });

  it('payout totals count only held rows, to the cent', async () => {
    const { computePlatformHeldTotals } = await import('@/lib/payments/payable-fees');
    const held = await payment(), none = await payment(), own = await payment({ routing: 'byo', metadata: { byo: true } });
    await webhook(held); await webhook(own);
    stripe.balance = null; await webhook(none);
    const rows = (await Promise.all([held, none, own].map(fees))).flat().map((f: Row) => ({ ...f, currency: 'USD' }));
    expect(computePlatformHeldTotals(rows as never, 'USD')).toMatchObject({ gross: 200, totalFees: 6, gatewayFees: 3.2, netAvailable: 190.8 });
  });
});
