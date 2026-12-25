/**
 * A confirmed bank transfer must record the sale in the same unit as every
 * other sale: platform_fees.transaction_amount is MAJOR units (naira), because
 * get_business_revenue adds the column up and the shop home page shows it as is.
 *
 * Real PostgreSQL with every repo migration applied (scripts/ci-bootstrap-test-db.sh).
 * The transfer is created by the bot's own createPendingTransfer (which stores
 * kobo), confirmed by the real database function the dashboard route calls, and
 * read back through get_business_revenue as the signed-in owner. Order transfers
 * go through the real processSuccessfulPayment, which writes their fee row.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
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

type Kind = 'booking' | 'reservation' | 'invoice' | 'campaign' | 'standalone';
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
  if (kind === 'campaign') {
    await q(`INSERT INTO public.campaigns (id, business_id, title) VALUES ($1, $2, 'Roof fund')`, [id, biz]);
    return { campaign_id: id };
  }
  return {};
}

async function botTransfer(biz: string, entityId: Record<string, string>): Promise<{ id: string; expected_amount: number; expires_at: Date }> {
  const ref = await createPendingTransfer(db, {
    businessId: biz, entityId, customerPhone: '2348012345678', customerName: 'Ada',
    amount: NAIRA, countryCode: 'NG', transferExpiryHours: 24,
  });
  const [row] = await q(`SELECT id, expected_amount, expires_at FROM public.pending_transfers WHERE business_id = $1 AND reference_code = $2`, [biz, ref]);
  return row as never;
}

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
    it(`${kind}: the recorded sale and the home page revenue are 5,000`, async () => {
      const biz = await shop();
      const transfer = await botTransfer(biz, await entity(kind, biz));
      expect(Number(transfer.expected_amount)).toBe(NAIRA * 100); // kobo, as the bot stores it

      const { data } = await db.rpc('confirm_nonorder_transfer_atomic', {
        p_transfer_id: transfer.id, p_business_id: biz, p_confirmed_by: owner, p_approve_fulfillment: true,
      });
      expect(data).toMatchObject({ confirmed: true, entity_type: kind === 'standalone' ? 'none' : kind });

      const { payment, fee } = await rows(data.payment_id);
      const revenue = await homePageRevenue(biz);
      const report = recordedPaymentAmounts(payment as never, fee as never);
      console.log(`[units] ${kind}: transfer=${transfer.expected_amount} payment.amount=${payment.amount} fee.transaction_amount=${fee.transaction_amount} fee_total=${fee.fee_total} direct=${fee.is_direct_transfer} reseller_id=${fee.reseller_id} get_business_revenue=${revenue} report.route=${report.route} report.merchantGross=${report.merchantGross} report.platformFee=${report.platformFee}`);

      expect(payment.amount).toBe(NAIRA);
      expect.soft(fee.transaction_amount).toBe(NAIRA);
      expect.soft(revenue).toBe(NAIRA);
      // The money report compares the fee row with the payment and drops the sale when they differ.
      expect.soft(report.merchantGross).toBe(NAIRA * 100); // this helper works in kobo
      expect.soft(report.platformFee).toBe(0);
    });
  }
});

describe('what the shop reads after one confirmed 5,000 naira booking transfer', () => {
  it('Financials, Payouts and the payment detail can all read the sale', async () => {
    const biz = await shop();
    const transfer = await botTransfer(biz, await entity('booking', biz));
    const { data } = await db.rpc('confirm_nonorder_transfer_atomic', {
      p_transfer_id: transfer.id, p_business_id: biz, p_confirmed_by: owner, p_approve_fulfillment: true,
    });
    const { payment, fee } = await rows(data.payment_id);
    const all = (table: string) => q(`SELECT * FROM public.${table} WHERE business_id = $1`, [biz]);
    const report = summarizeRecordedFees({
      currency: 'NGN', directMode: false, payments: await all('payments') as never, fees: await all('platform_fees') as never,
      bookings: await all('bookings') as never, orders: [], invoices: [], refunds: [], deliveries: [],
    });
    const panel = buildPaymentPanel({ role: 'support', payment: payment as never, fee: fee as never, refunds: [], lastPayout: null });
    console.log(`[units] report: matchedRevenue=${report.matchedRevenue} platformFees=${report.platformFees} allFeesComplete=${report.allFeesComplete} matchedComplete=${report.matchedComplete} connected.gross=${report.connected.gross} connected.net=${report.connected.net} connected.complete=${report.connected.complete} | panel: waaiio_fee=${JSON.stringify(panel.waaiio_fee)} shop_gets=${JSON.stringify(panel.shop_gets)}`);

    // Financials page: net earnings needs matchedComplete.
    expect.soft(report).toMatchObject({ matchedRevenue: NAIRA, platformFees: 0, allFeesComplete: true, matchedComplete: true });
    // Payouts page, "Direct-to-account earnings".
    expect.soft(report.connected).toMatchObject({ gross: NAIRA, platformFees: 0, providerFees: 0, net: NAIRA, complete: true });
    // Payment detail panel (shop and admin).
    expect.soft(panel.waaiio_fee.amount).toBe(0);
    expect.soft(panel.shop_gets.amount).toBe(NAIRA);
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
    const revenue = await homePageRevenue(biz);
    console.log(`[units] order: transfer=${transfer.expected_amount} payment.amount=${payment.amount} fee.transaction_amount=${fee.transaction_amount} direct=${fee.is_direct_transfer} reseller_id=${fee.reseller_id} get_business_revenue=${revenue}`);
    expect(payment.amount).toBe(NAIRA);
    expect(fee.transaction_amount).toBe(NAIRA);
    expect(revenue).toBe(NAIRA);
  });
});
