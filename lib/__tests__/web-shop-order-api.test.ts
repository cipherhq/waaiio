/**
 * #1201 step 2: GET /api/web-shop/order/[id] (WS-OP2/OP4/OP6, WS-R3) and
 * GET /api/web-shop/order/[id]/receipt (WS-OP5/WS-X2).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createOrderDb, hasEq, type Read } from './helpers/web-shop-order-db';

const H = vi.hoisted(() => ({ db: null as unknown, pdf: vi.fn() }));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/rate-limit', () => ({ getRateLimitKey: () => 'k', rateLimitResponseAsync: async () => null }));
vi.mock('@/lib/pdf/receipt-generator', () => ({ generateReceiptPdf: (...a: unknown[]) => H.pdf(...a) }));

const ORDER = '7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const BIZ = '11111111-1111-4111-8111-111111111111';

interface World {
  order: Record<string, unknown> | null;
  payments: Array<Record<string, unknown>>;
  late?: Array<Record<string, unknown>>;
  refunds?: Array<Record<string, unknown>>;
}

function baseOrder(over: Record<string, unknown> = {}) {
  return {
    id: ORDER, reference_code: 'WA-OR-AB12', status: 'confirmed', total_amount: 5500, discount_amount: 0, shipping_cost: 500,
    delivery_phone: '+2348012345678', delivery_address: '12 Allen Ave, Ikeja, Lagos', channel: 'web', created_at: '2026-12-16T10:00:00Z',
    business_id: BIZ, delivery_zone_id: null, tax_snapshot: null,
    businesses: { id: BIZ, name: 'Mama Put', slug: 'mama-put', bot_code: 'MAMAPUT', country_code: 'NG', subscription_tier: 'free', logo_url: null },
    order_items: [{ quantity: 2, unit_price: 2500, variant_label: null, addons: null, products: { name: 'Jollof rice', image_url: null } }],
    ...over,
  };
}

function setup(w: World) {
  const db = createOrderDb((read: Read) => {
    switch (read.table) {
      case 'orders': return { data: hasEq(read, 'channel', 'web') ? w.order : null };
      case 'countries': return { data: { currency_code: 'NGN' } };
      case 'payments': {
        const rows = w.payments.filter(p => !read.filters.some(f => f[0] === 'eq' && f[1] === 'status' && p.status !== f[2]));
        return { data: read.single ? rows[0] ?? null : rows };
      }
      case 'late_payments': return { data: w.late || [] };
      case 'refunds': return { data: w.refunds || [] };
      case 'web_checkout_tokens': return { data: { name_first: 'Ada', name_last: 'Obi' } };
      default: return { data: null };
    }
  });
  H.db = db.client;
  return db;
}

async function getOrder(id = ORDER) {
  const { GET } = await import('@/app/api/web-shop/order/[id]/route');
  const res = await GET(new NextRequest(`http://localhost/api/web-shop/order/${id}`), { params: Promise.resolve({ id }) });
  return { status: res.status, body: await res.json() };
}

async function getReceipt(id = ORDER) {
  const { GET } = await import('@/app/api/web-shop/order/[id]/receipt/route');
  return GET(new NextRequest(`http://localhost/api/web-shop/order/${id}/receipt`), { params: Promise.resolve({ id }) });
}

beforeEach(() => { H.pdf.mockReset(); H.pdf.mockResolvedValue(Buffer.from('%PDF-1.4')); });

describe('order page API', () => {
  it('masks the phone (last 4) and the address (first part), never returning the full values', async () => {
    setup({ order: baseOrder(), payments: [{ id: 'p1', status: 'success', paid_at: '2026-12-16T10:05:00Z', metadata: {} }] });
    const { status, body } = await getOrder();
    expect(status).toBe(200);
    expect(body.phoneLast4).toBe('5678');
    expect(body.deliveryAddress).toBe('12 Allen Ave');
    expect(JSON.stringify(body)).not.toContain('2348012345678');
    expect(JSON.stringify(body)).not.toContain('Ikeja');
  });

  it('returns the shop slug for /s/<slug> and the waaiio.com/m/<BOTCODE> chat link (never wa.me)', async () => {
    setup({ order: baseOrder(), payments: [] });
    const { body } = await getOrder();
    expect(body.businessSlug).toBe('mama-put');
    expect(body.chatUrl).toMatch(/\/m\/MAMAPUT$/);
    expect(JSON.stringify(body)).not.toContain('wa.me');
    expect(body).not.toHaveProperty('businessPhone');
  });

  it('paid: receipt available, paidAt set, no cancel', async () => {
    setup({ order: baseOrder(), payments: [{ id: 'p1', status: 'success', paid_at: '2026-12-16T10:05:00Z', metadata: {} }] });
    const { body } = await getOrder();
    expect(body).toMatchObject({ receiptAvailable: true, canCancel: false, refunded: false, paidAt: '2026-12-16T10:05:00Z' });
  });

  it('full refund: Refunded, and no receipt', async () => {
    setup({
      order: baseOrder(), payments: [{ id: 'p1', status: 'success', paid_at: 'x', metadata: {} }],
      refunds: [{ refund_type: 'full' }],
    });
    const { body } = await getOrder();
    expect(body).toMatchObject({ refunded: true, partlyRefunded: false, receiptAvailable: false });
  });

  it('part refund: Partly refunded (Owner 2026-12-17), receipt still offered', async () => {
    setup({
      order: baseOrder(), payments: [{ id: 'p1', status: 'success', paid_at: 'x', metadata: {} }],
      refunds: [{ refund_type: 'partial' }],
    });
    const { body } = await getOrder();
    expect(body).toMatchObject({ refunded: false, partlyRefunded: true, receiptAvailable: true });
  });

  it('a full refund after a part one shows Refunded only', async () => {
    setup({
      order: baseOrder(), payments: [{ id: 'p1', status: 'success', paid_at: 'x', metadata: {} }],
      refunds: [{ refund_type: 'partial' }, { refund_type: 'full' }],
    });
    const { body } = await getOrder();
    expect(body).toMatchObject({ refunded: true, partlyRefunded: false });
  });

  it('waiting order: cancel offered, and Pay now only for a provider checkout link', async () => {
    setup({ order: baseOrder({ status: 'pending' }), payments: [{ id: 'p1', status: 'pending', metadata: { checkout_url: 'https://checkout.paystack.com/abc' } }] });
    expect((await getOrder()).body).toMatchObject({ canCancel: true, payUrl: 'https://checkout.paystack.com/abc', receiptAvailable: false });
    setup({ order: baseOrder({ status: 'pending' }), payments: [{ id: 'p1', status: 'pending', metadata: { checkout_url: 'https://evil.example/pay' } }] });
    expect((await getOrder()).body.payUrl).toBeUndefined();
  });

  it('late payment: the approved LW3 words, no cancel, no receipt', async () => {
    setup({
      order: baseOrder({ status: 'cancelled' }), payments: [{ id: 'p1', status: 'success', paid_at: 'x', metadata: {} }],
      late: [{ kind: 'late', reason: 'order_closed', state: 'open', created_at: '2026-12-16T11:00:00Z' }],
    });
    const { body } = await getOrder();
    expect(body.late.state).toBe('late');
    expect(body.late.heading).toBe('We got your payment, but this order is closed');
    expect(body.late.body).toContain('Order WA-OR-AB12 was not confirmed.');
    expect(body).toMatchObject({ canCancel: false, receiptAvailable: false });
  });

  it('settled late payment: the LW3d words', async () => {
    setup({
      order: baseOrder({ status: 'cancelled' }), payments: [],
      late: [{ kind: 'late', reason: 'order_closed', state: 'refunded', created_at: '2026-12-16T11:00:00Z' }],
    });
    const { body } = await getOrder();
    expect(body.late).toEqual({ state: 'settled', heading: 'This payment has been settled.', body: 'If you have a question, contact Mama Put.' });
  });

  it('a non-web order or a malformed id is not found', async () => {
    setup({ order: null, payments: [] });
    expect((await getOrder()).status).toBe(404);
    const db = setup({ order: baseOrder(), payments: [] });
    expect((await getOrder('abc')).status).toBe(404);
    expect(db.reads).toHaveLength(0);
  });
});

describe('receipt', () => {
  it('unpaid order: 409, no PDF made', async () => {
    setup({ order: baseOrder({ status: 'pending' }), payments: [{ id: 'p1', status: 'pending' }] });
    const res = await getReceipt();
    expect(res.status).toBe(409);
    expect(H.pdf).not.toHaveBeenCalled();
  });

  it('a success payment on a cancelled (late-paid) order: 409', async () => {
    setup({ order: baseOrder({ status: 'cancelled' }), payments: [{ id: 'p1', status: 'success', currency: 'NGN', paid_at: 'x' }] });
    expect((await getReceipt()).status).toBe(409);
    expect(H.pdf).not.toHaveBeenCalled();
  });

  it('paid order: a PDF from generateReceiptPdf, with the buyer name and a masked phone', async () => {
    setup({ order: baseOrder(), payments: [{ id: 'p1', status: 'success', currency: 'NGN', paid_at: '2026-12-16T10:05:00Z' }] });
    const res = await getReceipt();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(H.pdf).toHaveBeenCalledWith(expect.objectContaining({
      businessName: 'Mama Put', referenceCode: 'WA-OR-AB12', customerName: 'Ada Obi', customerPhone: '****5678',
      items: [expect.objectContaining({ name: 'Jollof rice', quantity: 2, unitPrice: 2500 })],
    }));
  });

  it('a non-web order: 404', async () => {
    setup({ order: null, payments: [] });
    expect((await getReceipt()).status).toBe(404);
  });
});
