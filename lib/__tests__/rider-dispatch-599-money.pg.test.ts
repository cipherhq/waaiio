/**
 * M599 S17 money regression (PR #1305 review round 1, A P2-4 = B P2-4): the rider dispatch orders trigger
 * (private.orders_dispatch_watch) must never change what a payment function does to money.
 *
 * Each scenario runs three times on a real PostgreSQL 17 with every migration applied, each run in its own
 * transaction that is rolled back, with the same fixture ids:
 *   off  - the trigger is disabled (the behaviour before M599),
 *   fail - dispatch is switched on for the shop and every outbox insert is forced to fail (CHECK (false)),
 *   on   - dispatch is switched on and the outbox insert works.
 * The function's result and the money state (orders, order items, payments, platform fees, pending transfers,
 * stock markers, refunds, product stock) must be identical in all three runs. "fail" must log the trigger's
 * warning and write no outbox row; "on" must write the outbox row whenever the order reaches confirmed.
 *
 * Routes: platform_managed (Waaiio-held) and direct_split (merchant-connected) payout modes; card payments on
 * paystack and stripe; bank transfer (gateway direct). FAILS, never skips, without its database.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const URL_DB = process.env.TEST_DATABASE_URL || '';
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the M599 money regression tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

type Row = Record<string, any>;
type Mode = 'off' | 'fail' | 'on';
const MODES: Mode[] = ['off', 'fail', 'on'];
const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
afterAll(async () => { await pool.end(); });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
// Values a function makes up fresh on every call (random reference codes); they are compared by shape only.
const RANDOM_KEYS = new Set(['reference_code', 'gateway_reference', 'short_code', 'order_number', 'idempotency_key']);

/** Replace values that differ between runs by construction (new ids, clock times, random codes). */
function norm(v: unknown, fixed: Set<string>, key = ''): unknown {
  if (Array.isArray(v)) return v.map(x => norm(x, fixed)).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (v && typeof v === 'object') {
    const out: Row = {};
    for (const k of Object.keys(v as Row).sort()) out[k] = norm((v as Row)[k], fixed, k);
    return out;
  }
  if (typeof v === 'string') {
    if (UUID.test(v)) return fixed.has(v) ? v : '<new-id>';
    if (ISO.test(v)) return '<time>';
    if (RANDOM_KEYS.has(key)) return '<code>';
  }
  return v;
}

type Ctx = { c: pg.PoolClient; q: <T = Row>(sql: string, args?: unknown[]) => Promise<T[]>; ids: Row; fixed: Set<string> };

async function snapshot(x: Ctx, businessId: string) {
  const one = async (sql: string) => (await x.q<{ j: unknown }>(sql, [businessId]))[0].j ?? [];
  return {
    orders: await one(`SELECT jsonb_agg(to_jsonb(o) - 'updated_at' - 'created_at') AS j FROM public.orders o WHERE o.business_id = $1`),
    items: await one(`SELECT jsonb_agg(to_jsonb(i) - 'created_at') AS j FROM public.order_items i JOIN public.orders o ON o.id = i.order_id WHERE o.business_id = $1`),
    markers: await one(`SELECT jsonb_agg(to_jsonb(m)) AS j FROM public.order_stock_applications m JOIN public.orders o ON o.id = m.order_id WHERE o.business_id = $1`),
    payments: await one(`SELECT jsonb_agg(to_jsonb(p)) AS j FROM public.payments p WHERE p.business_id = $1`),
    fees: await one(`SELECT jsonb_agg(to_jsonb(f)) AS j FROM public.platform_fees f WHERE f.business_id = $1`),
    transfers: await one(`SELECT jsonb_agg(to_jsonb(t)) AS j FROM public.pending_transfers t WHERE t.business_id = $1`),
    refunds: await one(`SELECT jsonb_agg(to_jsonb(r)) AS j FROM public.refunds r WHERE r.business_id = $1`),
    stock: await one(`SELECT jsonb_agg(jsonb_build_object('id', p.id, 'stock', p.stock_quantity)) AS j FROM public.products p WHERE p.business_id = $1`),
  };
}

type Scenario = {
  name: string;
  payout: 'platform_managed' | 'direct_split';
  /** Builds the fixture inside the run's transaction, with the ids in x.ids (identical in every run). */
  setup: (x: Ctx) => Promise<void>;
  /** Calls the money function(s); the returned value is compared across runs. */
  act: (x: Ctx) => Promise<unknown>;
  /** Whether the order reaches confirmed/processing/ready in this scenario (so "on" must enqueue). */
  enqueues: boolean;
  /** What the function must have done (so a fixture that silently did nothing cannot pass). */
  expected: Row;
};

async function runOnce(s: Scenario, mode: Mode, ids: Row) {
  const c = await pool.connect();
  const warnings: string[] = [];
  const onNotice = (n: { message?: string }) => { if (n.message) warnings.push(n.message); };
  c.on('notice', onNotice);
  const x: Ctx = { c, q: async (sql, args = []) => (await c.query(sql, args)).rows, ids, fixed: new Set(Object.values(ids)) };
  try {
    await c.query('BEGIN');
    if (mode === 'off') await c.query('ALTER TABLE public.orders DISABLE TRIGGER orders_dispatch_watch');
    if (mode === 'fail') await c.query('ALTER TABLE public.delivery_outbox ADD CONSTRAINT s17_forced_outbox_failure CHECK (false) NOT VALID');
    await shop(x, s.payout);
    if (mode !== 'off') {
      await x.q(`INSERT INTO public.delivery_settings (business_id, dispatch_enabled, prep_minutes, lead_minutes) VALUES ($1, true, 0, 10)`, [ids.biz]);
    }
    await s.setup(x);
    const result = await s.act(x);
    const money = await snapshot(x, ids.biz);
    const outbox = (await x.q<{ n: number }>(`SELECT count(*)::int AS n FROM public.delivery_outbox WHERE business_id = $1 AND kind = 'reconcile'`, [ids.biz]))[0].n;
    return { result: norm(result, x.fixed), money: norm(money, x.fixed), outbox, warnings };
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.off('notice', onNotice);
    c.release();
  }
}

async function shop(x: Ctx, payout: Scenario['payout']) {
  const { biz, owner } = x.ids;
  await x.q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@s17.test`]);
  await x.q(`INSERT INTO public.profiles (id, first_name, last_name, email, phone) VALUES ($1, 'S17', 'Test', $2, '+2348000000017') ON CONFLICT (id) DO NOTHING`,
    [owner, `${owner}@s17.test`]);
  await x.q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, subscription_tier, timezone)
    VALUES ($1, 'S17 shop', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', 'active', 'transfer', 'business', 'Africa/Lagos')`, [biz, `s17-${biz}`, owner]);
  await x.q('UPDATE public.businesses SET payout_mode = $2 WHERE id = $1', [biz, payout]);
  await x.q(`INSERT INTO public.products (id, business_id, name, price, track_inventory, stock_quantity, is_active) VALUES ($1, $2, 'P', 1000, true, 5, true)`,
    [x.ids.product, biz]);
}

/** A pending order of one product, as the ordering flow leaves it before payment. */
async function pendingOrder(x: Ctx) {
  await x.q(`INSERT INTO public.orders (id, business_id, user_id, reference_code, status, total_amount) VALUES ($1, $2, $3, $4, 'pending', 1000)`,
    [x.ids.order, x.ids.biz, x.ids.owner, `OR-${x.ids.order.slice(0, 8)}`]);
  await x.q(`INSERT INTO public.order_items (order_id, product_id, unit_price, quantity) VALUES ($1, $2, 1000, 1)`, [x.ids.order, x.ids.product]);
}

/** An M394 bank-transfer order: marker and transfer share a deadline in the future. */
async function bankOrder(x: Ctx) {
  await pendingOrder(x);
  await x.q(`INSERT INTO public.order_stock_applications (order_id, reservation_class, expires_at) VALUES ($1, 'bank_transfer', now() + interval '2 hours')`, [x.ids.order]);
  await x.q(`INSERT INTO public.pending_transfers (id, business_id, order_id, customer_phone, expected_amount, currency, reference_code, status, expires_at)
    VALUES ($1, $2, $3, '+2348000000000', 100000, 'NGN', $4, 'pending', now() + interval '2 hours')`,
    [x.ids.transfer, x.ids.biz, x.ids.order, `WA-${x.ids.transfer.slice(0, 6)}`]);
}

const confirmTransfer = (x: Ctx, approve: boolean) =>
  x.q(`SELECT public.confirm_order_transfer_atomic(p_transfer_id => $1, p_order_id => $2, p_business_id => $3, p_confirmed_by => $4, p_approve_fulfillment => $5) AS r`,
    [x.ids.transfer, x.ids.order, x.ids.biz, x.ids.owner, approve]).then(r => r[0].r);

function scenarios(): Scenario[] {
  const out: Scenario[] = [];
  for (const payout of ['platform_managed', 'direct_split'] as const) {
    for (const gateway of ['paystack', 'stripe']) {
      out.push({
        name: `card (${gateway}) payment success: apply_order_stock_once confirms the order [${payout}]`,
        payout, enqueues: true,
        expected: { first: { applied: true, already_applied: false, order_confirmed: true }, replay: { applied: true, already_applied: true } },
        setup: async x => {
          await pendingOrder(x);
          await x.q(`INSERT INTO public.payments (id, business_id, order_id, amount, currency, gateway, gateway_reference, status)
            VALUES ($1, $2, $3, 1000, 'NGN', $4, $5, 'success')`, [x.ids.payment, x.ids.biz, x.ids.order, gateway, `ref-${x.ids.payment}`]);
        },
        act: async x => {
          const first = (await x.q(`SELECT public.apply_order_stock_once($1, $2) AS r`, [x.ids.order, x.ids.payment]))[0].r;
          const replay = (await x.q(`SELECT public.apply_order_stock_once($1, $2) AS r`, [x.ids.order, x.ids.payment]))[0].r;
          return { first, replay };
        },
      });
    }
    out.push({
      name: `bank transfer confirmed with fulfilment: confirm_order_transfer_atomic(true) [${payout}]`,
      payout, enqueues: true,
      expected: { confirm: { confirmed: true, approved: true }, again: { confirmed: false, reason: 'already_confirmed' } },
      setup: bankOrder,
      act: async x => ({ confirm: await confirmTransfer(x, true), again: await confirmTransfer(x, true) }),
    });
    out.push({
      name: `bank transfer paid, awaiting approval, then approve_paid_order [${payout}]`,
      payout, enqueues: true,
      expected: { confirm: { confirmed: true, approved: false }, status: 'paid_pending_approval', approve: { approved: true },
        again: { approved: false, reason: 'status_confirmed' } },
      setup: bankOrder,
      act: async x => {
        const confirm = await confirmTransfer(x, false);
        const status = (await x.q(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [x.ids.order]))[0].s;
        const approve = (await x.q(`SELECT public.approve_paid_order($1, $2, $3) AS r`, [x.ids.order, x.ids.biz, x.ids.owner]))[0].r;
        const again = (await x.q(`SELECT public.approve_paid_order($1, $2, $3) AS r`, [x.ids.order, x.ids.biz, x.ids.owner]))[0].r;
        return { confirm, status, approve, again };
      },
    });
    out.push({
      name: `bank transfer paid, awaiting approval, then reject_paid_order (refund row, stock back) [${payout}]`,
      payout, enqueues: false,
      expected: { confirm: { confirmed: true, approved: false }, reject: { rejected: true, refund_obligation: true, stock_restored: 1 } },
      setup: bankOrder,
      act: async x => {
        const confirm = await confirmTransfer(x, false);
        const reject = (await x.q(`SELECT public.reject_paid_order($1, $2, $3, 'S17 test') AS r`, [x.ids.order, x.ids.biz, x.ids.owner]))[0].r;
        return { confirm, reject };
      },
    });
    out.push({
      name: `free order created as confirmed: create_order_atomic(p_status confirmed) [${payout}]`,
      payout, enqueues: true,
      expected: { created: true },
      setup: async () => {},
      act: async x => (await x.q(`SELECT public.create_order_atomic(p_bot_session_id => $1, p_business_id => $2, p_user_id => $3, p_status => 'confirmed',
          p_delivery_phone => '+2348000000017', p_total_amount => 0, p_items => $4::jsonb) AS r`,
        [x.ids.session, x.ids.biz, x.ids.owner, JSON.stringify([{ product_id: x.ids.product, quantity: 1, unit_price: 0 }])]))[0].r,
    });
    out.push({
      name: `paid order created pending: create_order_atomic(p_status pending) [${payout}]`,
      payout, enqueues: false,
      expected: { created: true },
      setup: async () => {},
      act: async x => (await x.q(`SELECT public.create_order_atomic(p_bot_session_id => $1, p_business_id => $2, p_user_id => $3, p_status => 'pending',
          p_delivery_phone => '+2348000000017', p_total_amount => 1000, p_items => $4::jsonb) AS r`,
        [x.ids.session, x.ids.biz, x.ids.owner, JSON.stringify([{ product_id: x.ids.product, quantity: 1, unit_price: 1000 }])]))[0].r,
    });
    out.push({
      name: `checkout preview writes nothing: create_order_atomic(p_preview true) [${payout}]`,
      payout, enqueues: false,
      expected: { created: false, is_preview: true, server_total: 1000 },
      setup: async () => {},
      act: async x => (await x.q(`SELECT public.create_order_atomic(p_bot_session_id => $1, p_business_id => $2, p_user_id => $3, p_status => 'pending',
          p_total_amount => 1000, p_items => $4::jsonb, p_validate_products => true, p_expected_total => 1000, p_preview => true) AS r`,
        [x.ids.session, x.ids.biz, x.ids.owner, JSON.stringify([{ product_id: x.ids.product, quantity: 1, unit_price: 1000 }])]))[0].r,
    });
    out.push({
      name: `WhatsApp catalog order: create_catalog_order_atomic [${payout}]`,
      payout, enqueues: false,
      expected: { success: true, total_amount: 1000 },
      setup: async () => {},
      act: async x => (await x.q(`SELECT public.create_catalog_order_atomic($1, $2, '+2348000000017', $3, NULL, $4::jsonb) AS r`,
        [x.ids.biz, x.ids.owner, `wamid.${x.ids.session}`, JSON.stringify([{ product_id: x.ids.product, quantity: 1 }])]))[0].r,
    });
    out.push({
      name: `quote accepted into an order: accept_order_quote_atomic [${payout}]`,
      payout, enqueues: false,
      expected: { accepted: true, already_accepted: false, total: 1000 },
      setup: async x => {
        await x.q(`INSERT INTO public.quote_requests (id, business_id, user_id, customer_phone, customer_name, status, cart_snapshot,
            estimated_subtotal, quoted_amount, expires_at, snapshot_version, quoted_at)
          VALUES ($1, $2, $3, '+2348000000017', 'S17', 'quoted', $4::jsonb, 1000, 1000, now() + interval '24 hours', 2, now())`,
          [x.ids.quote, x.ids.biz, x.ids.owner, JSON.stringify([{ product_id: x.ids.product, quantity: 1, price: 1000, name: 'P' }])]);
      },
      act: async x => (await x.q(`SELECT public.accept_order_quote_atomic($1, '+2348000000017') AS r`, [x.ids.quote]))[0].r,
    });
  }
  return out;
}

describe('M599 S17: the dispatch trigger never changes a payment function (off / outbox failing / on)', () => {
  for (const s of scenarios()) {
    it(s.name, async () => {
      const ids = { biz: randomUUID(), owner: randomUUID(), product: randomUUID(), order: randomUUID(), payment: randomUUID(),
        transfer: randomUUID(), session: randomUUID(), quote: randomUUID() };
      const runs: Record<Mode, Awaited<ReturnType<typeof runOnce>>> = {} as never;
      for (const mode of MODES) runs[mode] = await runOnce(s, mode, ids);

      // The scenario really moved money (guards against a fixture that silently did nothing).
      expect(runs.off.result).toMatchObject(s.expected);
      // Identical result and money state with the trigger off, failing, and on.
      expect(runs.fail.result).toEqual(runs.off.result);
      expect(runs.on.result).toEqual(runs.off.result);
      expect(runs.fail.money).toEqual(runs.off.money);
      expect(runs.on.money).toEqual(runs.off.money);
      // off: nothing enqueued. fail: nothing enqueued, and the trigger swallowed the error with its warning.
      expect(runs.off.outbox).toBe(0);
      expect(runs.fail.outbox).toBe(0);
      if (s.enqueues) {
        expect(runs.fail.warnings.some(w => w.startsWith('rider dispatch watch skipped for order'))).toBe(true);
        expect(runs.on.outbox).toBeGreaterThanOrEqual(1);
      } else {
        expect(runs.on.outbox).toBe(0);
      }
    }, 120_000);
  }
});
