/**
 * M701: a shop can confirm a bank transfer for a sale that has a tax record.
 *
 * Real PostgreSQL with every repo migration applied. The shop presses Confirm through the real dashboard route,
 * PATCH /api/dashboard/pending-transfers/[id]; online payments are recorded by the real reconcilePayment with
 * Paystack's answer played back. Messages are not sent. The last block checks the migration itself.
 *
 * Runs in CI in "Taxed bank transfer confirm M701 (full replay, real PostgreSQL 17)".
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PoolClient } from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPgSupabase } from './helpers/pg-supabase';
import { as, pool, q as rows, user } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

type Row = Record<string, any>;
const { signedIn, service } = vi.hoisted(() => ({ signedIn: { id: '' }, service: { client: null as unknown } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => service.client }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => (service.client as SupabaseClient).from(table),
    auth: { getUser: async () => ({ data: { user: { id: signedIn.id } } }) },
  }),
}));
// Messages to the customer and the shop are not under test.
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByBusinessId = async () => null; } }));
vi.mock('@/lib/payments/send-confirmation', () => ({ sendProactiveConfirmation: async () => ({ status: 'completed' }) }));

import { PATCH } from '@/app/api/dashboard/pending-transfers/[id]/route';
import { reconcilePayment } from '@/lib/payments/reconcile';
import { reserveTaxPayment } from '@/lib/payments/tax-authority';

const q = (sql: string, values: unknown[] = []) => rows(sql, values) as Promise<Row[]>;
const db = createPgSupabase(pool) as unknown as SupabaseClient;
service.client = db;
let paidOnline = 0; // the amount Paystack says was paid, in kobo
let owner = '';

beforeAll(async () => {
  vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_played_back');
  // The replay database has no Supabase default privileges: give service_role the rights it has on Supabase, on the
  // tables used here that have no grant at all (as own-number-s6b-hold-routes-db does) and on invoices, whose only
  // grant is M415's to authenticated. Without it the online payment's fee row is silently left out.
  await q(`DO $$ DECLARE t text; BEGIN
    FOREACH t IN ARRAY ARRAY['orders','order_items','order_stock_applications','pending_transfers','invoices','payments','products'] LOOP
      IF t = 'invoices' OR EXISTS (SELECT 1 FROM pg_class WHERE oid = ('public.' || t)::regclass AND relacl IS NULL) THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
      END IF;
    END LOOP; END $$`);
  owner = await user();
});
beforeEach(() => {
  signedIn.id = owner;
  vi.stubGlobal('fetch', async (url: string) => {
    if (!String(url).startsWith('https://api.paystack.co/transaction/verify/')) throw new Error(`unexpected request: ${url}`);
    return Response.json({ status: true, data: { id: 1, status: 'success', amount: paidOnline, currency: 'NGN', channel: 'card', fees: 100 } });
  });
});
afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await pool.end(); });

type Kind = 'booking' | 'invoice' | 'order';
type Sale = { biz: string; kind: Kind; id: string; transferId: string; total: number; tax: number };
const KINDS: Kind[] = ['booking', 'invoice', 'order'];
/** A 0% record is what a Nigerian shop gets on every saved invoice when it charges no tax. */
const RATES = [['7.5% tax', 750], ['0% tax', 0]] as const;

async function shop(shopOwner = owner): Promise<string> {
  const biz = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code)
    VALUES ($1::uuid, $2, 'Tax shop', 'm701-' || $1::text, '1 St', 'Lagos', '+2348000000701', 'active', 'growth', 'NG')`, [biz, shopOwner]);
  return biz;
}
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();
async function transferFor(x: Omit<Sale, 'transferId'>, amount = x.total, expires = tomorrow()): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.pending_transfers (id, business_id, ${x.kind}_id, customer_phone, customer_name, expected_amount, currency, reference_code, status, expires_at)
    VALUES ($1::uuid, $2, $3, '+2348012345678', 'Ada', $4, 'NGN', 'T-' || left($1::text, 8), 'pending', $5)`, [id, x.biz, x.id, amount * 100, expires]);
  return id;
}
/** One sale waiting for a bank transfer. `rate` null: no tax record. The record is made by the database's own quote. */
async function sale(kind: Kind, rate: number | null, net = 5000): Promise<Sale> {
  const [biz, id, expires] = [await shop(), randomUUID(), tomorrow()];
  const [{ record }] = rate === null ? [{ record: null }] : await q(`SELECT public.calculate_merchant_tax_quote_980($1::jsonb, 'NGN',
    jsonb_build_array(jsonb_build_object('id', 'l1', 'description', 'Hair', 'quantity', 1, 'unitAmount', $2::int, 'lineDiscountAmount', 0,
      'tax', jsonb_build_object('treatment', 'inherit'))), 0) AS record`,
  [JSON.stringify({ enabled: rate > 0, label: 'VAT', rateBps: rate, priceMode: 'exclusive' }), net * 100]);
  const tax = record ? record.taxAmount / 100 : 0;
  const total = net + tax;
  const reference = id.replace(/-/g, '').slice(0, 10).toUpperCase();
  if (kind === 'booking') {
    await q(`INSERT INTO public.bookings (id, business_id, user_id, guest_phone, status, deposit_status, total_amount, reference_code, flow_type, date, time, party_size, tax_snapshot)
      VALUES ($1, $2, $3, '+2348012345678', 'pending', 'none', $4, $5, 'scheduling', CURRENT_DATE, '10:00', 1, $6)`, [id, biz, owner, total, reference, record]);
  } else if (kind === 'invoice') {
    await q(`INSERT INTO public.invoices (id, business_id, customer_name, status, subtotal, tax_rate, tax_amount, discount_value, discount_amount, total_amount, currency, issue_date, due_date, tax_snapshot)
      VALUES ($1, $2, 'Ada', 'sent', $3, $4, $5, 0, 0, $6, 'NGN', now(), now() + interval '30 days', $7)`, [id, biz, net, (rate ?? 0) / 100, tax, total, record]);
  } else {
    await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, total_amount, tax_snapshot)
      VALUES ($1, $2, $3, 'pending', $4, $5, $6)`, [id, biz, owner, reference, total, record]);
    await q(`INSERT INTO public.order_stock_applications (order_id, payment_id, item_count, reservation_class, expires_at)
      VALUES ($1, NULL, 0, 'bank_transfer', $2)`, [id, expires]);
  }
  const x = { biz, kind, id, total, tax };
  return { ...x, transferId: await transferFor(x, total, expires) };
}
/** The payment link the bot sends beside the bank details. `sent` false: Waaiio made it but never reached Paystack. */
async function paymentLink(x: Sale, amount = x.total, sent = true): Promise<string> {
  const reserved = await reserveTaxPayment(db, {
    business_id: x.biz, user_id: owner, [`${x.kind}_id`]: x.id, amount, currency: 'NGN', gateway: 'paystack',
    gateway_reference: `LINK-${randomUUID()}`, metadata: { payment_origin: 'platform', checkout_url: 'https://checkout.paystack.com/x' },
  });
  if (!reserved) throw new Error('expected a sale with a tax record');
  const id = String(reserved.payment.id);
  for (const state of sent ? ['dispatched', 'provider_confirmed'] : []) await q('UPDATE public.payments SET provider_init_state = $2 WHERE id = $1', [id, state]);
  return id;
}
async function payOnline(x: Sale, amount: number): Promise<void> {
  const id = await paymentLink(x, amount);
  paidOnline = amount * 100;
  expect((await reconcilePayment(db, id, 'webhook')).lifecycle?.status).toBe('completed');
}
/** The shop owner presses "Confirm & Approve" or "Confirm Payment Only". */
async function press(x: Sale, { approve = true, biz = x.biz } = {}) {
  const res = await PATCH(new Request(`http://x/api/dashboard/pending-transfers/${x.transferId}`, {
    method: 'PATCH', body: JSON.stringify({ action: 'confirm', business_id: biz, approve_fulfillment: approve }),
  }) as never, { params: Promise.resolve({ id: x.transferId }) });
  return { status: res.status, body: await res.json() as Row };
}
/** The database function the route calls for this kind of sale. */
const confirmCall = (x: Sale): [string, unknown[]] => x.kind === 'order'
  ? ['SELECT public.confirm_order_transfer_atomic($1, $2, $3, $4, true) AS r', [x.transferId, x.id, x.biz, owner]]
  : ['SELECT public.confirm_nonorder_transfer_atomic($1, $2, $3, true) AS r', [x.transferId, x.biz, owner]];

/** Everything recorded for this sale. Tax is each payment's own share, in naira. */
async function recorded(x: Sale) {
  const [transfer] = await q('SELECT status FROM public.pending_transfers WHERE id = $1', [x.transferId]);
  const [entity] = await q(`SELECT status, ${{ booking: 'deposit_status', invoice: 'amount_paid::float', order: 'NULL' }[x.kind]} AS paid FROM public.${x.kind}s WHERE id = $1`, [x.id]);
  const payments = await q(`SELECT gateway, status, provider_init_state AS state, amount::float AS amount,
    ((tax_allocation->>'netAmount')::numeric / 100)::float AS net, ((tax_allocation->>'taxAmount')::numeric / 100)::float AS tax
    FROM public.payments WHERE business_id = $1 ORDER BY created_at, id`, [x.biz]);
  const fees = await q(`SELECT f.transaction_amount::float AS amount, f.fee_total::float AS fee, f.is_direct_transfer AS direct
    FROM public.platform_fees f JOIN public.payments p ON p.id = f.payment_id WHERE f.business_id = $1 ORDER BY p.created_at, p.id`, [x.biz]);
  return { transfer: transfer.status, sale: entity.status, paid: entity.paid, payments, fees };
}
const byTransfer = (amount: number, tax: number) => ({ gateway: 'direct', status: 'success', state: 'provider_confirmed', amount, net: (amount * 100 - tax * 100) / 100, tax });
const transferFee = (amount: number) => ({ amount, fee: 0, direct: true });
const DONE = { booking: { sale: 'confirmed', paid: 'paid' }, invoice: { sale: 'paid' }, order: { sale: 'confirmed', paid: null } };
const confirmed = (x: Sale) => ({
  transfer: 'confirmed', ...DONE[x.kind], ...(x.kind === 'invoice' && { paid: x.total }),
  payments: [byTransfer(x.total, x.tax)], fees: [transferFee(x.total)],
});

describe('a sale with a tax record and no payment link', () => {
  for (const [label, rate] of RATES) for (const kind of KINDS) {
    it(`${kind}, ${label}: Confirm & Approve records the transfer, its tax and Waaiio's 0% fee`, async () => {
      const x = await sale(kind, rate);
      expect(x.tax).toBe(rate ? 375 : 0);
      expect(await press(x)).toMatchObject({ status: 200, body: { success: true, status: 'confirmed' } });
      expect(await recorded(x)).toEqual(confirmed(x));
    });
  }

  for (const kind of KINDS) {
    it(`${kind}: Confirm Payment Only records the money and leaves the approval for later`, async () => {
      const x = await sale(kind, 750);
      expect(await press(x, { approve: false })).toMatchObject({ status: 200, body: { success: true, status: 'confirmed' } });
      const later = { booking: { sale: 'pending' }, invoice: {}, order: { sale: 'paid_pending_approval', fees: [] } }[kind]; // an order's fee row is written on approval
      expect(await recorded(x)).toEqual({ ...confirmed(x), ...later });
    });
  }

  for (const [label, rate] of RATES) {
    it(`an invoice saved from the dashboard, ${label}`, async () => {
      const biz = await shop();
      if (rate) await q(`INSERT INTO public.merchant_tax_settings (business_id, enabled, label, rate_bps, price_mode) VALUES ($1, true, 'VAT', $2, 'exclusive')`, [biz, rate]);
      const saved = await as('authenticated', 'SELECT public.save_invoice_tax_980($1, NULL, $2::jsonb) AS invoice',
        [biz, JSON.stringify({ tax_version: '1', customer_name: 'Ada', customer_phone: '+2348012345678', items: [{ description: 'Hair', quantity: 1, unit_price: 5000, tax: { treatment: 'inherit' } }] })],
        { sub: owner, role: 'authenticated' });
      if (!saved.ok) throw new Error(saved.message);
      const invoice = saved.rows[0].invoice as Row;
      expect(invoice.tax_snapshot).not.toBeNull();
      await q('SELECT public.freeze_invoice_tax_terms_980($1, $2, $3::jsonb)', [biz, invoice.id, JSON.stringify(invoice.tax_snapshot)]);
      await q(`UPDATE public.invoices SET status = 'sent' WHERE id = $1`, [invoice.id]);
      const x = { biz, kind: 'invoice' as const, id: invoice.id as string, total: Number(invoice.total_amount), tax: rate ? 375 : 0 };
      expect(x.total).toBe(rate ? 5375 : 5000);
      const waiting = { ...x, transferId: await transferFor(x) };
      expect(await press(waiting)).toMatchObject({ status: 200 });
      expect(await recorded(waiting)).toEqual(confirmed(waiting));
    });
  }

  for (const kind of KINDS) {
    it(`${kind} without a tax record: as before`, async () => {
      const x = await sale(kind, null);
      expect(await press(x)).toMatchObject({ status: 200 });
      const { payments, ...rest } = confirmed(x);
      expect(await recorded(x)).toEqual({ ...rest, payments: [{ ...payments[0], state: null, net: null, tax: null }] });
    });
  }
});

describe('an invoice part paid online, the exact rest by bank transfer', () => {
  // ₦10,000 before tax. Each payment carries its own share of the tax, to the kobo.
  for (const [rate, first, taxes, onlineFee] of [
    [750, 3333, [232.53, 517.47], 96.51], [750, 1, [0.07, 749.93], 0.01],
    [0, 3333, [0, 0], 100], [0, 1, [0, 0], 0.02],
  ] as const) {
    it(`${rate / 100}% tax, ₦${first} online first: both payments add up to the invoice and to its tax`, async () => {
      const invoice = await sale('invoice', rate, 10_000);
      await payOnline(invoice, first);
      expect((await recorded(invoice)).transfer).toBe('cancelled'); // paying online ends a transfer nobody has sent proof for
      const rest = invoice.total - first;
      const x = { ...invoice, transferId: await transferFor(invoice, rest) };
      expect(await press(x)).toMatchObject({ status: 200 });
      expect(await recorded(x)).toEqual({
        transfer: 'confirmed', sale: 'paid', paid: x.total,
        payments: [{ ...byTransfer(first, taxes[0]), gateway: 'paystack' }, byTransfer(rest, taxes[1])],
        fees: [{ amount: first, fee: onlineFee, direct: false }, transferFee(rest)],
      });
      expect(Math.round((taxes[0] + taxes[1]) * 100) / 100).toBe(x.tax);
    });
  }
});

describe('the money is counted once, for the right shop', () => {
  for (const kind of KINDS) {
    it(`${kind}: two presses at the same moment and a third later record one payment`, async () => {
      const x = await sale(kind, 750);
      const answers = await Promise.all([press(x), press(x)]);
      expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
      await press(x);
      expect(await recorded(x)).toEqual(confirmed(x));
    });

    it(`${kind}: an unfinished payment link still stops the transfer, also at 0% tax, and nothing changes`, async () => {
      for (const [, rate] of RATES) {
        const x = await sale(kind, rate);
        await paymentLink(x);
        const before = await recorded(x);
        await expect(q(...confirmCall(x))).rejects.toThrow('tax_payment_dispatch_uncertain');
        expect(await recorded(x)).toEqual(before);
        expect(before).toMatchObject({ transfer: 'pending', payments: [{ gateway: 'paystack', status: 'pending' }], fees: [] });
      }
    });
  }

  it('a link that never reached Paystack is replaced by the transfer', async () => {
    const x = await sale('invoice', 750);
    await paymentLink(x, x.total, false);
    expect(await press(x)).toMatchObject({ status: 200 });
    const unsent = { gateway: 'paystack', status: 'failed', state: 'pre_dispatch', amount: x.total, net: 5000, tax: x.tax };
    expect(await recorded(x)).toEqual({ ...confirmed(x), payments: [unsent, ...confirmed(x).payments] });
  });

  for (const [label, rate] of RATES) {
    it(`after the transfer, no online payment can be started for the same sale, ${label}`, async () => {
      const x = await sale('invoice', rate);
      await press(x);
      const again = { business_id: x.biz, invoice_id: x.id, amount: 1, currency: 'NGN', gateway: 'paystack', gateway_reference: `AGAIN-${x.id}` };
      await expect(q('SELECT public.reserve_merchant_tax_payment_980($1::jsonb)', [JSON.stringify(again)])).rejects.toThrow('tax_payment_exceeds_sale');
      expect(await recorded(x)).toEqual(confirmed(x));
    });
  }

  it("another shop's owner cannot confirm it", async () => {
    const stranger = await user();
    const [x, theirs] = [await sale('invoice', 750), await shop(stranger)];
    const before = await recorded(x);
    signedIn.id = stranger;
    expect((await press(x)).status).toBe(403);
    expect((await press(x, { biz: theirs })).status).toBe(404);
    expect(await recorded(x)).toEqual(before);
  });

  for (const [part, amount, net, tax, lines] of [['full', 5375, 5000, 375, null],
    ['part', 1075, 1000, 75, { mode: 'lines', lines: [{ id: 'l1', grossAmount: 107_500 }] }]] as const) {
    it(`a ${part} refund of the transfer takes back the right share of the tax`, async () => {
      const x = await sale('invoice', 750);
      const paymentId = (await press(x)).body.payment_id;
      const [{ r }] = await q(`SELECT public.reserve_merchant_tax_refund_980($1, $2, $3, $4::jsonb, $5, 'test', $6, 'business') AS r`,
        [paymentId, x.biz, amount, lines && JSON.stringify(lines), lines && randomUUID(), owner]);
      const [refund] = await q(`SELECT (tax_allocation->>'netAmount')::float / 100 AS net, (tax_allocation->>'taxAmount')::float / 100 AS tax FROM public.refunds WHERE id = $1`, [r.refund_id]);
      expect(refund).toEqual({ net, tax });
    });
  }
});

const SIG = 'private.record_direct_tax_payment_980(jsonb)';
const IDENTITY = 'function:private.record_direct_tax_payment_980(p jsonb)';
const m701 = readFileSync('supabase/migrations/701_taxed_bank_transfer_confirm.sql', 'utf8');
const rollback = readFileSync('docs/ops/701-taxed-bank-transfer-confirm-rollback.sql', 'utf8');
const rollbackInTransaction = rollback.replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
const catalogSql = readFileSync('scripts/release-v3/catalog-v3.sql', 'utf8');
/** The digest the catalog oracle recorded for this function when migration 532, its only other declaration, created it. */
const M532_DIGEST = (JSON.parse(readFileSync('supabase/catalog-deltas/532_merchant_tax_payment_refund_authority.json', 'utf8')).changes as Row[])
  .find(change => change.identity === IDENTITY)!.after_sha256;
const definition = async (c: PoolClient) => (await c.query(`SELECT pg_get_functiondef('${SIG}'::regprocedure) AS d`)).rows[0].d as string;
/** Every app-owned database object, by name: tables, columns, functions with their grants, and so on. */
const catalog = async (c: PoolClient) => new Map<string, string>((await c.query(catalogSql)).rows.map((row: Row) => [row.identity, row.digest]));
/** Everything `work` does is undone, whatever happens. */
async function undone<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query('BEGIN'); return await work(c); } finally { await c.query('ROLLBACK'); c.release(); }
}

describe('migration 701', () => {
  it('adds one line to the M532 function, right after the fee is bound', async () => {
    const [after, before] = await undone(async c => {
      const live = await definition(c);
      await c.query(rollbackInTransaction);
      return [live.split('\n'), (await definition(c)).split('\n')];
    });
    const at = after.findIndex((line, i) => line !== before[i]);
    expect(after.toSpliced(at, 1)).toEqual(before);
    expect(after.slice(at - 1, at + 1).map(line => line.trim())).toEqual([
      'PERFORM public.bind_merchant_tax_fee_980(payment_id);',
      "UPDATE public.payments SET provider_init_state='dispatched' WHERE id=payment_id; -- M701",
    ]);
  });

  it('is what makes the difference: without it each kind of sale is refused by the payment state rule', async () => {
    for (const kind of KINDS) {
      const x = await sale(kind, 750);
      await expect(undone(async c => {
        await c.query(rollbackInTransaction);
        await c.query(...confirmCall(x));
      })).rejects.toThrow('Invalid provider_init_state transition: pre_dispatch → provider_confirmed');
    }
  });

  it('keeps the function closed to the app: only its owner can run it', async () => {
    const [f] = await q(`SELECT prosecdef AS definer, proconfig AS config, pg_get_userbyid(proowner) AS owner, proacl::text AS acl FROM pg_proc WHERE oid = '${SIG}'::regprocedure`);
    expect(f).toEqual({ definer: true, config: ['search_path=""'], owner: 'postgres', acl: '{postgres=X/postgres}' });
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect(await as(role, `SELECT private.record_direct_tax_payment_980('{}'::jsonb)`)).toMatchObject({ ok: false, code: '42501' });
    }
  });

  it('refuses to replace any other definition, itself included', async () => {
    await expect(undone(c => c.query(m701))).rejects.toThrow('M701 record_direct_tax_payment_980 source drift');
    await expect(undone(async c => {
      await c.query(rollbackInTransaction);
      await c.query((await definition(c)).replace('-- An actually undispatched', '-- An undispatched'));
      await c.query(m701);
    })).rejects.toThrow('M701 record_direct_tax_payment_980 source drift');
  });

  it('the rollback file restores the exact catalog from before, refuses a second run, and the migration reapplies', async () => {
    const c = await pool.connect();
    try {
      const live = await catalog(c);
      await c.query(rollback); // as shipped, with its own BEGIN and COMMIT
      expect(await catalog(c)).toEqual(new Map(live).set(IDENTITY, M532_DIGEST));
      expect(live.get(IDENTITY)).not.toBe(M532_DIGEST);
      await expect(c.query(rollback)).rejects.toThrow('M701 rollback: record_direct_tax_payment_980 is not the M701 definition');
      await c.query('ROLLBACK');
      await c.query(m701);
      expect(await catalog(c)).toEqual(live);
    } finally { c.release(); }
  });
});
