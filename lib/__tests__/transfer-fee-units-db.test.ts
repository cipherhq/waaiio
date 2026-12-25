/**
 * M694: a confirmed bank transfer must record the sale in the same unit as every
 * other sale: platform_fees.transaction_amount is MAJOR units (naira), because
 * get_business_revenue adds the column up and the shop home page shows it as is.
 *
 * Real PostgreSQL with every repo migration applied.
 * The transfer is created by the bot's own createPendingTransfer (which stores
 * kobo), confirmed by the real database function the dashboard route calls, and
 * read back through get_business_revenue as the signed-in owner. Order transfers
 * go through the real processSuccessfulPayment, which writes their fee row.
 * The last block checks the migration itself: its drift guard, that only two
 * lines of the function differ, its attributes and grants, and its rollback.
 *
 * Runs in CI in "Bank-transfer sale units M694 (full replay, real PostgreSQL 17)".
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PoolClient } from 'pg';
import { supabaseOverPg } from './helpers/supabase-over-pg';
import { as, pool, q, user } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
vi.mock('@/lib/payments/stale-transfers', () => ({ supersedeUnusedTransfers: vi.fn() }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn() }));
// The country table (currency codes) is read from the same database.
vi.mock('@/lib/supabase/client', async () => {
  const { supabaseOverPg: over } = await import('./helpers/supabase-over-pg');
  const { pool: p } = await import('./fixtures/late-payment-world');
  return { createClient: () => over(p) };
});

import { loadCountries } from '@/lib/countries';
import { createPendingTransfer } from '@/lib/bot/flows/shared/bank-transfer';
import { processSuccessfulPayment } from '@/lib/payments/process-success';
import { recordedPaymentAmounts } from '@/lib/payments/recorded-merchant-money';
import { summarizeRecordedFees } from '@/lib/payments/merchant-recorded-report';
import { buildPaymentPanel } from '@/lib/admin-payment-panel';

const NAIRA = 5000;
const db = supabaseOverPg(pool);
let owner = '';
beforeAll(async () => { owner = await user(); await loadCountries(); });
afterAll(async () => { await pool.end(); });

async function shop(): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code)
    VALUES ($1::uuid, $2, 'Units shop', 'units-' || $1::text, '1 St', 'Lagos', '+2348000000589', 'active', 'growth', 'NG')`, [id, owner]);
  return id;
}

type Kind = 'booking' | 'reservation' | 'invoice' | 'campaign';
async function entity(kind: Kind, biz: string): Promise<Record<string, string>> {
  const id = randomUUID();
  const ref = id.replace(/-/g, '').slice(0, 10).toUpperCase();
  if (kind === 'booking') {
    await q(`INSERT INTO public.bookings (id, business_id, user_id, guest_phone, status, deposit_status, total_amount, reference_code, flow_type, date, time, party_size)
      VALUES ($1, $2, $3, '+2348012345678', 'pending', 'none', $4, $5, 'scheduling', CURRENT_DATE, '10:00', 1)`, [id, biz, owner, NAIRA, ref]);
    return { booking_id: id };
  }
  if (kind === 'reservation') {
    const property = randomUUID();
    await q(`INSERT INTO public.properties (id, business_id, name) VALUES ($1, $2, 'Room 1')`, [property, biz]);
    await q(`INSERT INTO public.reservations (id, business_id, user_id, property_id, check_in, check_out, guests, nightly_rate, total_amount, status, reference_code)
      VALUES ($1, $2, $3, $4, CURRENT_DATE + 1, CURRENT_DATE + 2, 1, $5, $5, 'pending', $6)`, [id, biz, owner, property, NAIRA, ref]);
    return { reservation_id: id };
  }
  if (kind === 'invoice') {
    await q(`INSERT INTO public.invoices (id, business_id, customer_name, status, subtotal, tax_rate, tax_amount, discount_value, discount_amount, total_amount, amount_paid, currency, issue_date, due_date)
      VALUES ($1, $2, 'Ada', 'sent', $3, 0, 0, 0, 0, $3, 0, 'NGN', now(), now() + interval '30 days')`, [id, biz, NAIRA]);
    return { invoice_id: id };
  }
  await q(`INSERT INTO public.campaigns (id, business_id, title) VALUES ($1, $2, 'Roof fund')`, [id, biz]);
  return { campaign_id: id };
}

type Transfer = { id: string; expected_amount: number };
async function botTransfer(biz: string, entityId: Record<string, string>): Promise<Transfer> {
  const ref = await createPendingTransfer(db, {
    businessId: biz, entityId, customerPhone: '2348012345678', customerName: 'Ada',
    amount: NAIRA, countryCode: 'NG', transferExpiryHours: 24,
  });
  const [row] = await q(`SELECT id, expected_amount FROM public.pending_transfers WHERE business_id = $1 AND reference_code = $2`, [biz, ref]);
  return row as never;
}
/** Linked to nothing: the function accepts it, but no bot flow creates one, so the row is written directly. */
async function standaloneTransfer(biz: string): Promise<Transfer> {
  const [row] = await q(`INSERT INTO public.pending_transfers (business_id, customer_phone, customer_name, expected_amount, currency, reference_code, status, expires_at)
    VALUES ($1, '2348012345678', 'Ada', $2, 'NGN', 'TRF-' || left(gen_random_uuid()::text, 8), 'pending', now() + interval '1 day') RETURNING id, expected_amount`, [biz, NAIRA * 100]);
  return row as never;
}
const confirm = async (transferId: string, biz: string) => (await db.rpc('confirm_nonorder_transfer_atomic', {
  p_transfer_id: transferId, p_business_id: biz, p_confirmed_by: owner, p_approve_fulfillment: true,
})).data;

/** What the shop home page asks for: the RPC, as the signed-in owner. */
async function homePageRevenue(biz: string): Promise<number> {
  const out = await as('authenticated', `SELECT public.get_business_revenue($1) AS r`, [biz], { sub: owner, role: 'authenticated' });
  if (!out.ok) throw new Error(out.message);
  return Number(out.rows[0].r);
}
const rows = async (paymentId: string) => {
  const [payment] = await q(`SELECT * FROM public.payments WHERE id = $1`, [paymentId]);
  const fees = await q(`SELECT * FROM public.platform_fees WHERE payment_id = $1`, [paymentId]);
  expect(fees).toHaveLength(1);
  return { payment, fee: fees[0] } as { payment: Record<string, any>; fee: Record<string, any> };
};

describe('untaxed non-order bank transfer of 5,000 naira', () => {
  for (const kind of ['booking', 'reservation', 'invoice', 'campaign', 'standalone'] as const) {
    it(`${kind}: the recorded sale and the home page revenue are 5,000, once, even when Confirm is pressed twice`, async () => {
      const biz = await shop();
      const transfer = kind === 'standalone' ? await standaloneTransfer(biz) : await botTransfer(biz, await entity(kind, biz));
      expect(Number(transfer.expected_amount)).toBe(NAIRA * 100); // kobo, as the bot stores it

      const answers = await Promise.all([confirm(transfer.id, biz), confirm(transfer.id, biz)]);
      const data = answers.find(answer => answer.confirmed);
      expect(data).toMatchObject({ confirmed: true, entity_type: kind === 'standalone' ? 'none' : kind, amount_major: NAIRA });
      expect(answers.find(answer => !answer.confirmed)).toEqual({ confirmed: false, reason: 'status_confirmed' });
      expect(await q(`SELECT id FROM public.payments WHERE business_id = $1`, [biz])).toEqual([{ id: data.payment_id }]);

      const { payment, fee } = await rows(data.payment_id);
      const report = recordedPaymentAmounts(payment as never, fee as never);
      expect(payment.amount).toBe(NAIRA);
      expect(fee).toMatchObject({ transaction_amount: NAIRA, fee_total: 0, fee_percentage: 0, fee_flat: 0, gateway_fee: 0, tier: 'growth', is_direct_transfer: true });
      expect(await homePageRevenue(biz)).toBe(NAIRA);
      // The money report compares the fee row with the payment and drops the sale when they differ.
      expect(report.merchantGross).toBe(NAIRA * 100); // this helper works in kobo
      expect(report.platformFee).toBe(0);
    });
  }
});

describe('what the shop reads after one confirmed 5,000 naira booking transfer', () => {
  it('Financials, Payouts and the payment detail can all read the sale', async () => {
    const biz = await shop();
    const transfer = await botTransfer(biz, await entity('booking', biz));
    const data = await confirm(transfer.id, biz);
    const { payment, fee } = await rows(data.payment_id);
    const all = (table: string) => q(`SELECT * FROM public.${table} WHERE business_id = $1`, [biz]);
    const report = summarizeRecordedFees({
      currency: 'NGN', directMode: false, payments: await all('payments') as never, fees: await all('platform_fees') as never,
      bookings: await all('bookings') as never, orders: [], invoices: [], refunds: [], deliveries: [],
    });
    const panel = buildPaymentPanel({ role: 'support', payment: payment as never, fee: fee as never, refunds: [], lastPayout: null });

    // Financials page: net earnings needs matchedComplete.
    expect(report).toMatchObject({ matchedRevenue: NAIRA, platformFees: 0, allFeesComplete: true, matchedComplete: true });
    // Payouts page, "Direct-to-account earnings".
    expect(report.connected).toMatchObject({ gross: NAIRA, platformFees: 0, providerFees: 0, net: NAIRA, complete: true });
    // Payment detail panel (shop and admin).
    expect(panel.waaiio_fee.amount).toBe(0);
    expect(panel.shop_gets.amount).toBe(NAIRA);
  });
});

describe('order bank transfer of 5,000 naira', () => {
  it('the recorded sale and the home page revenue are 5,000', async () => {
    const biz = await shop();
    const order = randomUUID();
    await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, total_amount) VALUES ($1, $2, $3, 'pending', $4, $5)`,
      [order, biz, owner, 'U' + order.replace(/-/g, '').slice(0, 9), NAIRA]);
    const transfer = await botTransfer(biz, { order_id: order });
    await q(`INSERT INTO public.order_stock_applications (order_id, payment_id, item_count, reservation_class, expires_at)
      SELECT $1, NULL, 0, 'bank_transfer', expires_at FROM public.pending_transfers WHERE id = $2`, [order, transfer.id]);

    const { data } = await db.rpc('confirm_order_transfer_atomic', {
      p_transfer_id: transfer.id, p_order_id: order, p_business_id: biz, p_confirmed_by: owner, p_approve_fulfillment: true,
    });
    expect(data).toMatchObject({ confirmed: true });
    const [paid] = await q(`SELECT * FROM public.payments WHERE id = $1`, [data.payment_id]);
    await processSuccessfulPayment(db, paid as never);

    const { payment, fee } = await rows(data.payment_id);
    expect(payment.amount).toBe(NAIRA);
    expect(fee.transaction_amount).toBe(NAIRA);
    expect(await homePageRevenue(biz)).toBe(NAIRA);
  });
});

const SIG = 'public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean)';
const M589_MD5 = 'abab2d74175e6cae9a2be449731d1c56';
const inTransaction = (file: string) => readFileSync(file, 'utf8').replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
// M700 re-declares the same function after M694, so each check below rolls M700 back first and reapplies it last.
const m700 = readFileSync('supabase/migrations/700_invoice_transfer_amount_received.sql', 'utf8');
const rollbackM700 = inTransaction('docs/ops/700-invoice-transfer-amount-received-rollback.sql');
const m694 = readFileSync('supabase/migrations/694_bank_transfer_sale_major_units.sql', 'utf8');
const rollback = readFileSync('docs/ops/694-bank-transfer-sale-major-units-rollback.sql', 'utf8');
const rollbackInTransaction = inTransaction('docs/ops/694-bank-transfer-sale-major-units-rollback.sql');

/** `work` starts from M694's own function. Everything it does is undone, whatever happens. */
async function undone<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query('BEGIN'); await c.query(rollbackM700); return await work(c); } finally { await c.query('ROLLBACK'); c.release(); }
}
const definition = async (c: Pick<PoolClient, 'query'>): Promise<string> =>
  (await c.query(`SELECT pg_get_functiondef('${SIG}'::regprocedure) AS d`)).rows[0].d;
/** Definition fingerprint, SECURITY DEFINER, search_path, owner and exact grants. */
const attributes = async (c: Pick<PoolClient, 'query'>) => (await c.query(`SELECT md5(pg_get_functiondef(oid)) AS md5, prosecdef AS definer,
  proconfig::text AS config, pg_get_userbyid(proowner) AS owner, proacl::text AS acl FROM pg_proc WHERE oid = '${SIG}'::regprocedure`)).rows[0];
const KEPT = { definer: true, config: '{search_path=public}', owner: 'postgres', acl: '{postgres=X/postgres,service_role=X/postgres}' };

describe('migration 694', () => {
  it('changes two lines of the M589 function, the value and its comment, and keeps its attributes and grants', async () => {
    const after = await undone(definition);
    const before = await undone(async c => { await c.query(rollbackInTransaction); return definition(c); });
    const [was, is] = [before.split('\n'), after.split('\n')];
    expect(is).toHaveLength(was.length);
    expect(was.flatMap((line, i) => (line === is[i] ? [] : [[line.trim(), is[i].trim()]]))).toEqual([
      ['-- 7. Zero-fee platform record (minor units for transaction_amount)', '-- 7. Zero-fee platform record (major units for transaction_amount)'],
      ['CASE WHEN v_tax_source IS NOT NULL THEN v_payment_amount ELSE v_transfer.expected_amount END, 0, 0, 0, 0,', 'v_payment_amount, 0, 0, 0, 0,'],
    ]);
    expect(await undone(attributes)).toMatchObject(KEPT);
  });

  it('refuses to replace any other definition, itself included', async () => {
    await expect(undone(c => c.query(m694))).rejects.toThrow('M694 confirm_nonorder_transfer_atomic source drift');
    await expect(undone(async c => {
      await c.query(rollbackInTransaction);
      await c.query((await definition(c)).replace('-- 1. Lock + validate transfer', '-- 1. Lock and validate transfer'));
      await c.query(m694);
    })).rejects.toThrow('M694 confirm_nonorder_transfer_atomic source drift');
  });

  it('writes the same value as before for a taxed transfer; only the untaxed value changes', async () => {
    // trg_guard_fee_policy_immutability is switched off inside each rolled-back transaction, because it
    // stops a taxed confirmation before the fee row. So this compares the value the two versions of the
    // function write. It is not evidence that a taxed transfer can be confirmed end to end.
    const biz = await shop();
    const recorded = (version: 'M589' | 'M694', taxed: boolean) => undone(async c => {
      if (version === 'M589') await c.query(rollbackInTransaction);
      await c.query('ALTER TABLE public.payments DISABLE TRIGGER trg_guard_fee_policy_immutability');
      const [booking, transfer] = [randomUUID(), randomUUID()];
      const total = taxed ? 5375 : NAIRA; // 7.5% VAT
      const [{ snapshot }] = (await c.query(`SELECT CASE WHEN $1 THEN public.calculate_merchant_tax_quote_980(
        '{"enabled":true,"label":"VAT","rateBps":750,"priceMode":"exclusive"}'::jsonb, 'NGN',
        '[{"id":"l1","description":"Haircut","quantity":1,"unitAmount":500000,"lineDiscountAmount":0,"tax":{"treatment":"inherit"}}]'::jsonb, 0) END AS snapshot`, [taxed])).rows;
      await c.query(`INSERT INTO public.bookings (id, business_id, user_id, guest_phone, status, deposit_status, total_amount, reference_code, flow_type, date, time, party_size, tax_snapshot)
        VALUES ($1, $2, $3, '+2348012345678', 'pending', 'none', $4, $5, 'scheduling', CURRENT_DATE, '10:00', 1, $6)`, [booking, biz, owner, total, booking.slice(0, 8), snapshot]);
      await c.query(`INSERT INTO public.pending_transfers (id, business_id, booking_id, customer_phone, expected_amount, currency, reference_code, status, expires_at)
        VALUES ($1, $2, $3, '2348012345678', $4, 'NGN', $5, 'pending', now() + interval '1 day')`, [transfer, biz, booking, total * 100, `TX-${transfer.slice(0, 8)}`]);
      const { confirmed } = (await c.query('SELECT public.confirm_nonorder_transfer_atomic($1, $2, $3, true) AS r', [transfer, biz, owner])).rows[0].r;
      const [row] = (await c.query(`SELECT p.amount AS paid, f.transaction_amount AS sale, f.fee_total AS fee
        FROM public.payments p JOIN public.platform_fees f ON f.payment_id = p.id WHERE p.business_id = $1`, [biz])).rows;
      return { confirmed, ...row };
    });
    expect(await recorded('M589', true)).toEqual({ confirmed: true, paid: 5375, sale: 5375, fee: 0 });
    expect(await recorded('M694', true)).toEqual({ confirmed: true, paid: 5375, sale: 5375, fee: 0 });
    expect(await recorded('M589', false)).toEqual({ confirmed: true, paid: NAIRA, sale: NAIRA * 100, fee: 0 }); // the defect
    expect(await recorded('M694', false)).toEqual({ confirmed: true, paid: NAIRA, sale: NAIRA, fee: 0 });
  });

  it('the rollback file restores the exact M589 function, refuses a second run, and the migration reapplies', async () => {
    const live = await attributes(pool);
    const c = await pool.connect();
    try {
      await c.query(rollbackM700);
      const own = await attributes(c);
      await c.query(rollback); // as shipped, with its own BEGIN and COMMIT
      expect(await attributes(c)).toEqual({ md5: M589_MD5, ...KEPT });
      await expect(c.query(rollback)).rejects.toThrow('M694 rollback: confirm_nonorder_transfer_atomic is not the M694 definition');
      await c.query('ROLLBACK');
      await c.query(m694);
      expect(await attributes(c)).toEqual(own);
      await c.query(m700);
      expect(await attributes(c)).toEqual(live);
    } finally { c.release(); }
  });
});
