/**
 * A customer pays an online link that Waaiio had already closed, for a booking or invoice with a tax record:
 * the shop gets one dashboard alert and Waaiio's admin one email, and nothing else changes.
 *
 * Real PostgreSQL with every repo migration applied. The link is closed by the real close step, Paystack's
 * "paid" message goes through the real webhook handler, and the real email client runs on a stand-in for Resend.
 *
 * Runs in CI in "Payment on a closed link notice (full replay, real PostgreSQL 17)".
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPgSupabase } from './helpers/pg-supabase';
import { pool, q as rows, user } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

type Row = Record<string, any>;
const { background, resend, reportFailure } = vi.hoisted(() => {
  process.env.RESEND_API_KEY = ['not', 'a', 'real', 'key'].join('-');
  return { background: [] as unknown[], resend: { requests: [] as Record<string, any>[], down: false }, reportFailure: vi.fn() };
});
vi.mock('next/server', async original => ({ ...await original<object>(), after: (work: unknown) => { background.push(work); } }));
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: async (email: object, options?: { idempotencyKey?: string }) => {
      resend.requests.push({ ...email, key: options?.idempotencyKey });
      return resend.down ? { data: null, error: { name: 'application_error', statusCode: 500 } } : { data: { id: 'email' }, error: null };
    } };
  },
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure }));
vi.mock('@/lib/fraud/detect', () => ({ checkPaymentFraud: async () => undefined }));
vi.mock('@/lib/payments/send-confirmation', () => ({ sendProactiveConfirmation: async () => ({ status: 'completed' }) }));

import { closedLinkWords } from '@/lib/payments/closed-link-notice';
import { processPaystackChargeSuccess } from '@/lib/payments/webhook-handler';
import { confirmTaxPaymentFailure, reserveTaxPayment } from '@/lib/payments/tax-authority';

const q = (sql: string, values: unknown[] = []) => rows(sql, values) as Promise<Row[]>;
const real = createPgSupabase(pool) as unknown as SupabaseClient;
let alertsDown = false;
/** The app's database client; `alertsDown` makes saving a dashboard alert fail. */
const db = { rpc: real.rpc.bind(real), from: (table: string) => alertsDown && table === 'alerts'
  ? { insert: async () => ({ error: { code: '57014', message: 'timeout' } }) } : real.from(table) } as unknown as SupabaseClient;
let owner = '';

beforeAll(async () => {
  // As taxed-transfer-confirm-db: the rights service_role has on Supabase and not in the replay database.
  await q(`DO $$ DECLARE t text; BEGIN
    FOREACH t IN ARRAY ARRAY['orders','order_items','order_stock_applications','pending_transfers','invoices','payments','products'] LOOP
      IF t = 'invoices' OR EXISTS (SELECT 1 FROM pg_class WHERE oid = ('public.' || t)::regclass AND relacl IS NULL) THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
      END IF;
    END LOOP; END $$`);
  owner = await user();
});
beforeEach(() => { background.length = 0; resend.requests.length = 0; resend.down = false; alertsDown = false; reportFailure.mockClear(); });
afterAll(async () => { await pool.end(); });

type Kind = 'booking' | 'invoice' | 'order';
type Link = { biz: string; kind: Kind; saleId: string; sale: string; id: string; reference: string; own: boolean; expires: string };
const WAAIIO = { payment_origin: 'platform' };

/** ₦5,000 plus 7.5% tax, with the payment link the bot sent. `metadata` says whose Paystack account it is on. */
async function link(kind: Kind, { metadata = WAAIIO as Row, own = false } = {}): Promise<Link> {
  const [biz, saleId, connection, expires] = [randomUUID(), randomUUID(), randomUUID(), new Date(Date.now() + 86_400_000).toISOString()];
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code)
    VALUES ($1::uuid, $2, 'Ada''s Kitchen', 'closed-' || $1::text, '1 St', 'Lagos', '+2348000000702', 'active', 'growth', 'NG')`, [biz, owner]);
  if (own) await q(`INSERT INTO public.business_payment_credentials (id, business_id, gateway, is_active, verified_at, secret_key, public_key) VALUES ($1, $2, 'paystack', true, now(), 'not-a-key', 'not-a-key')`, [connection, biz]);
  const [{ record }] = await q(`SELECT public.calculate_merchant_tax_quote_980('{"enabled":true,"label":"VAT","rateBps":750,"priceMode":"exclusive"}', 'NGN',
    '[{"id":"l1","description":"Hair","quantity":1,"unitAmount":500000,"lineDiscountAmount":0,"tax":{"treatment":"inherit"}}]', 0) AS record`);
  const code = saleId.replace(/-/g, '').slice(0, 10).toUpperCase();
  if (kind === 'booking') {
    await q(`INSERT INTO public.bookings (id, business_id, user_id, guest_name, guest_phone, status, deposit_status, total_amount, reference_code, flow_type, date, time, party_size, tax_snapshot)
      VALUES ($1, $2, $3, 'Chidi', '+2348012345678', 'pending', 'none', 5375, $4, 'scheduling', CURRENT_DATE, '10:00', 1, $5)`, [saleId, biz, owner, code, record]);
  } else if (kind === 'invoice') {
    await q(`INSERT INTO public.invoices (id, business_id, customer_name, customer_phone, status, subtotal, tax_rate, tax_amount, discount_value, discount_amount, total_amount, currency, issue_date, due_date, reference_code, tax_snapshot)
      VALUES ($1, $2, 'Chidi', '+2348012345678', 'sent', 5000, 7.5, 375, 0, 0, 5375, 'NGN', now(), now() + interval '30 days', $3, $4)`, [saleId, biz, code, record]);
  } else {
    await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, total_amount, tax_snapshot) VALUES ($1, $2, $3, 'pending', $4, 5375, $5)`, [saleId, biz, owner, code, record]);
    await q(`INSERT INTO public.order_stock_applications (order_id, payment_id, item_count, reservation_class, expires_at) VALUES ($1, NULL, 0, 'bank_transfer', $2)`, [saleId, expires]);
  }
  const reference = `LINK-${randomUUID()}`;
  const reserved = await reserveTaxPayment(real, { business_id: biz, user_id: owner, [`${kind}_id`]: saleId, amount: 5375, currency: 'NGN', gateway: 'paystack',
    gateway_reference: reference, metadata: own ? { payment_origin: 'byo', provider_connection_id: connection } : metadata });
  const id = String(reserved!.payment.id);
  for (const state of ['dispatched', 'provider_confirmed']) await q('UPDATE public.payments SET provider_init_state = $2 WHERE id = $1', [id, state]);
  return { biz, kind, saleId, sale: `${kind} ${code}`, id, reference, own, expires };
}
/** The step every close goes through, once Paystack has said the link was not paid. */
const close = async (x: Link) => expect(await confirmTaxPaymentFailure(real, x.id, 'paystack', x.reference, 'abandoned')).toBe(true);
async function confirmTransfer(x: Link): Promise<void> {
  const id = randomUUID();
  await q(`INSERT INTO public.pending_transfers (id, business_id, ${x.kind}_id, customer_phone, customer_name, expected_amount, currency, reference_code, status, expires_at)
    VALUES ($1::uuid, $2, $3, '+2348012345678', 'Chidi', 537500, 'NGN', 'T-' || left($1::text, 8), 'pending', $4)`, [id, x.biz, x.saleId, x.expires]);
  const [{ r }] = await (x.kind === 'order' ? q('SELECT public.confirm_order_transfer_atomic($1, $2, $3, $4, true) AS r', [id, x.saleId, x.biz, owner])
    : q('SELECT public.confirm_nonorder_transfer_atomic($1, $2, $3, true) AS r', [id, x.biz, owner]));
  expect(r).toMatchObject({ confirmed: true });
}
/** Paystack's "paid" message, on Waaiio's account or on the shop's own. Answers what the webhook is told. */
const paid = (x: Link) => processPaystackChargeSuccess(
  { id: 1, status: 'success', reference: x.reference, amount: 537_500, currency: 'NGN', channel: 'card', fees: 100, customer: { phone: '+2348012345678' } },
  x.reference, db, x.own ? { paymentId: x.id, businessId: x.biz } : undefined);
const settled = async () => { await Promise.all(background); };
const alerts = (x: Link) => q('SELECT id, type, severity, title, message, is_read FROM public.alerts WHERE business_id = $1', [x.biz]);
/** Everything recorded about the money of this sale. */
const money = async (x: Link) => ({
  sale: (await q(`SELECT * FROM public.${x.kind}s WHERE id = $1`, [x.saleId]))[0],
  payments: await q('SELECT gateway, status, gateway_status, amount, paid_at FROM public.payments WHERE business_id = $1 ORDER BY created_at, id', [x.biz]),
  fees: await q('SELECT payment_id, fee_total FROM public.platform_fees WHERE business_id = $1', [x.biz]),
});

const shopText = (x: Link, holder: string) => `₦5,375 was paid online for ${x.sale} after its payment link was closed, so it was not added to the sale. If you also confirmed a bank transfer for it, the customer has paid twice. ${holder}`;
const adminText = (x: Link, holder: string) => `Ada's Kitchen: a payment of ₦5,375 for ${x.sale} arrived after its link was closed. It is not counted on the sale. ${holder} Please arrange the refund.`;
const WAAIIO_HOLDS = ['Waaiio holds this payment and will arrange the refund.', 'Waaiio holds the money.'] as const;
const alertFor = (x: Link, holder: string = WAAIIO_HOLDS[0]) => ({ id: x.id, type: 'late_payment', severity: 'critical', title: 'Payment on a closed link', message: shopText(x, holder), is_read: false });
function expectOneEmail(x: Link, holder: string = WAAIIO_HOLDS[1]) {
  expect(resend.requests).toHaveLength(1);
  const [email] = resend.requests;
  expect(email).toMatchObject({ to: ['hello@waaiio.com'], subject: "Payment on a closed link: Ada's Kitchen", key: `closed-link-admin/${x.id}` });
  expect(email.text).toContain(adminText(x, holder));
  expect(JSON.stringify(email)).not.toMatch(/Chidi|\+?2348012345678/);
}

it('the approved words, exactly', () => {
  const n = { shop: "Ada's Kitchen", sale: 'invoice INV-1024', amount: '₦5,375' };
  expect(closedLinkWords({ ...n, custody: 'waaiio_held' })).toEqual({
    alertTitle: 'Payment on a closed link',
    alertText: '₦5,375 was paid online for invoice INV-1024 after its payment link was closed, so it was not added to the sale. If you also confirmed a bank transfer for it, the customer has paid twice. Waaiio holds this payment and will arrange the refund.',
    emailSubject: "Payment on a closed link: Ada's Kitchen",
    emailText: "Ada's Kitchen: a payment of ₦5,375 for invoice INV-1024 arrived after its link was closed. It is not counted on the sale. Waaiio holds the money. Please arrange the refund.",
  });
});

describe('a closed link is paid', () => {
  for (const kind of ['booking', 'invoice'] as const) for (const transfer of [true, false]) {
    it(`${kind}, bank transfer ${transfer ? 'recorded' : 'not recorded'}: one alert, one email, and the money stays as it was`, async () => {
      const x = await link(kind);
      await close(x);
      if (transfer) await confirmTransfer(x);
      const before = await money(x);
      expect(before.payments.map(p => `${p.gateway} ${p.status}`)).toEqual(['paystack failed', ...transfer ? ['direct success'] : []]);
      expect(await paid(x)).toBe('incomplete');
      await settled();
      expect(await alerts(x)).toEqual([alertFor(x)]);
      expectOneEmail(x);
      expect(await money(x)).toEqual(before);
      expect(reportFailure).not.toHaveBeenCalled();
    });
  }

  it("says who holds the money: the shop's own Paystack account", async () => {
    const x = await link('invoice', { own: true });
    await close(x);
    expect(await paid(x)).toBe('incomplete');
    await settled();
    expect(await alerts(x)).toEqual([alertFor(x, 'It is in your Paystack account. Please refund it in your Paystack dashboard, then tell Waaiio support.')]);
    expectOneEmail(x, "The money is in the shop's own Paystack account.");
  });

  it('says who holds the money: not known, because Paystack split it', async () => {
    const x = await link('invoice', { metadata: { ...WAAIIO, provider_account_id: 'ACCT_split' } });
    await close(x);
    expect(await paid(x)).toBe('incomplete');
    await settled();
    expect(await alerts(x)).toEqual([alertFor(x, 'Waaiio will contact you to arrange the refund.')]);
    expectOneEmail(x, 'Check in Paystack who holds the money.');
  });

  it('the same message twice at once and a third later: still one alert and one email', async () => {
    const x = await link('invoice');
    await close(x);
    expect(await Promise.all([paid(x), paid(x)])).toEqual(['incomplete', 'incomplete']);
    await settled();
    expect(await paid(x)).toBe('incomplete');
    await settled();
    expect(background).toHaveLength(3);
    expect(await alerts(x)).toEqual([alertFor(x)]);
    expectOneEmail(x);
  });
});

describe('when a notice cannot be delivered, the answer to Paystack stays the same', () => {
  it('the alert cannot be saved: reported, the email still goes, and the next message adds the alert', async () => {
    const x = await link('invoice');
    await close(x);
    alertsDown = true;
    expect(await paid(x)).toBe('incomplete');
    await settled();
    expect(await alerts(x)).toEqual([]);
    expectOneEmail(x);
    expect(reportFailure.mock.calls.map(([, about]) => about)).toEqual([{ area: 'payment_success', op: 'closed_link_alert', paymentId: x.id }]);
    alertsDown = false;
    expect(await paid(x)).toBe('incomplete');
    await settled();
    expect(await alerts(x)).toEqual([alertFor(x)]);
    // The second request is the same email under the same key, which Resend delivers once.
    expect(resend.requests).toHaveLength(2);
    expect(resend.requests[1]).toEqual(resend.requests[0]);
  });

  it('the email fails: tried three times, reported, and the alert stays', async () => {
    const x = await link('booking');
    await close(x);
    resend.down = true;
    expect(await paid(x)).toBe('incomplete');
    await settled();
    expect(resend.requests.map(r => r.key)).toEqual(Array(3).fill(`closed-link-admin/${x.id}`));
    expect(await alerts(x)).toEqual([alertFor(x)]);
    expect(reportFailure.mock.calls.map(([, about]) => about)).toEqual([{ area: 'payment_success', op: 'closed_link_email', paymentId: x.id }]);
  });
});

describe('no notice', () => {
  const quiet = async (x: Link) => { await settled(); expect(await alerts(x)).toEqual([]); expect(resend.requests).toEqual([]); expect(reportFailure).not.toHaveBeenCalled(); };

  it('for a link that was still open: the payment is recorded as before', async () => {
    const x = await link('invoice');
    expect(await paid(x)).toBe('finalized');
    expect(background).toEqual([]);
    await quiet(x);
  });

  it('for a payment closed for another reason, or one without a tax record', async () => {
    const other = await link('invoice');
    await q(`UPDATE public.payments SET status = 'failed', gateway_status = 'stale_order_cancelled' WHERE id = $1`, [other.id]);
    expect(await paid(other)).toBe('incomplete');
    await quiet(other);
    const untaxed = { ...other, saleId: randomUUID(), id: randomUUID(), reference: `LINK-${randomUUID()}` };
    await q(`INSERT INTO public.invoices (id, business_id, customer_name, status, subtotal, total_amount, currency, issue_date, due_date)
      VALUES ($1, $2, 'Chidi', 'sent', 5375, 5375, 'NGN', now(), now())`, [untaxed.saleId, untaxed.biz]);
    await q(`INSERT INTO public.payments (id, business_id, invoice_id, amount, currency, gateway, gateway_reference, status, gateway_status, payment_authority_version, metadata)
      VALUES ($1, $2, $3, 5375, 'NGN', 'paystack', $4, 'failed', 'provider_terminal_abandoned', 1, $5)`, [untaxed.id, untaxed.biz, untaxed.saleId, untaxed.reference, WAAIIO]);
    expect(await paid(untaxed)).toBe('incomplete');
    await quiet(untaxed);
  });

  it('for an order: it keeps its own late payment record and notices', async () => {
    const x = await link('order');
    await close(x);
    await confirmTransfer(x);
    expect(await paid(x)).toBe('late_recorded');
    await settled();
    expect(await q('SELECT reason, kind FROM public.late_payments WHERE payment_id = $1', [x.id])).toEqual([{ reason: 'paid_by_transfer', kind: 'late' }]);
    // Its own two emails go (shop owner, admin); the new alert and email do not.
    expect(resend.requests.map(r => r.key.split('/')[0])).toEqual(['late-payment-shop', 'late-payment-admin']);
    expect(await q('SELECT id FROM public.alerts WHERE id = $1', [x.id])).toEqual([]);
  });
});
