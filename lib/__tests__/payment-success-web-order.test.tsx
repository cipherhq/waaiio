/**
 * #1201 step 2, WS-R1/R2/F17: /payment-success for a web-shop order shows the order summary and
 * moves on to /order/<id>, with no WhatsApp words or button, including in a late state. Bot and
 * booking returns are unchanged (Return to WhatsApp and the "Check WhatsApp" words still show).
 * Renders the real server page with mocked data.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createOrderDb, type Read } from './helpers/web-shop-order-db';

const H = vi.hoisted(() => ({
  db: null as unknown,
  payment: null as Record<string, unknown> | null,
  result: { confirmed: true } as { confirmed: boolean; late?: unknown },
  order: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/components/ReturnToWhatsApp', () => ({ ReturnToWhatsApp: function ReturnToWhatsApp() { return null; } }));
vi.mock('@/app/payment-success/web-order-return', () => ({ WebOrderReturn: function WebOrderReturn() { return null; } }));
vi.mock('@/lib/payments/reconcile', () => ({ reconcilePayment: vi.fn() }));
vi.mock('@/lib/payments/payment-success-resolver', () => ({
  resolvePaymentFromRef: async () => ({ path: 'gateway_reference', payment: H.payment }),
}));
vi.mock('@/lib/payments/payment-success-helpers', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/payment-success-helpers')>()),
  reconcileAndConfirm: async () => H.result,
}));

const BIZ = '11111111-1111-4111-8111-111111111111';
const ORDER = '7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

function payment(over: Record<string, unknown> = {}) {
  return {
    id: 'pay1', business_id: BIZ, booking_id: null, order_id: ORDER, metadata: { _confirmation_origin: 'web' },
    businesses: { phone: '2348099999999', name: 'Mama Put', country_code: 'NG', subscription_tier: 'free' },
    ...over,
  };
}

function setup(orderChannel: string) {
  H.order = {
    id: ORDER, channel: orderChannel, business_id: BIZ, reference_code: 'WA-OR-AB12', total_amount: 5500, delivery_zone_id: null,
    order_items: [{ quantity: 2, products: { name: 'Jollof rice' } }],
  };
  const db = createOrderDb((read: Read) => {
    if (read.table === 'orders') return { data: H.order };
    if (read.table === 'countries') return { data: { currency_code: 'NGN' } };
    if (read.table === 'businesses') return { data: { assigned_channel_id: null, whatsapp_channel_id: null } };
    return { data: null };
  });
  H.db = db.client;
}

type El = { type?: unknown; props?: Record<string, unknown> };
function walk(node: unknown, visit: (el: El) => void) {
  if (node === null || node === undefined || typeof node === 'boolean') return;
  if (Array.isArray(node)) { node.forEach(n => walk(n, visit)); return; }
  if (typeof node !== 'object') return;
  const el = node as El;
  visit(el);
  walk(el.props?.children, visit);
}
function text(node: unknown): string {
  const out: string[] = [];
  const go = (n: unknown) => {
    if (typeof n === 'string' || typeof n === 'number') { out.push(String(n)); return; }
    if (Array.isArray(n)) { n.forEach(go); return; }
    if (n && typeof n === 'object') go((n as El).props?.children);
  };
  go(node);
  return out.join(' ');
}
function find(node: unknown, name: string): El[] {
  const found: El[] = [];
  walk(node, el => {
    const t = el.type as { name?: string } | undefined;
    if (typeof el.type === 'function' && t?.name === name) found.push(el);
  });
  return found;
}

async function render() {
  const { default: Page } = await import('@/app/payment-success/page');
  return Page({ searchParams: Promise.resolve({ ref: 'REF-1' }) });
}

beforeEach(() => { H.result = { confirmed: true }; });

describe('/payment-success for a web-shop order', () => {
  it('confirmed: summary + WS-R1 words + move to the order page; no WhatsApp text or button', async () => {
    setup('web');
    H.payment = payment();
    const tree = await render();
    const t = text(tree);
    expect(t).toContain('Payment confirmed, taking you to your order…');
    const card = find(tree, 'WebOrderSummaryCard');
    expect(card).toHaveLength(1);
    expect(card[0].props?.summary).toEqual({
      referenceCode: 'WA-OR-AB12', total: 5500, currency: 'NGN', zone: null, items: [{ name: 'Jollof rice', quantity: 2 }],
    });
    expect(t).not.toMatch(/WhatsApp/);
    expect(find(tree, 'ReturnToWhatsApp')).toHaveLength(0);
    const ret = find(tree, 'WebOrderReturn');
    expect(ret).toHaveLength(1);
    expect(ret[0].props).toMatchObject({ orderId: ORDER, confirmed: true });
  });

  it('not confirmed yet: summary and the order link only, no redirect promise, no WhatsApp', async () => {
    setup('web');
    H.payment = payment();
    H.result = { confirmed: false };
    const tree = await render();
    expect(text(tree)).not.toContain('taking you to your order');
    expect(text(tree)).not.toMatch(/WhatsApp/);
    expect(find(tree, 'WebOrderReturn')[0].props).toMatchObject({ confirmed: false });
    expect(find(tree, 'ReturnToWhatsApp')).toHaveLength(0);
  });

  it('late payment on a web order: the LW3 words, the order link, never Return to WhatsApp', async () => {
    setup('web');
    H.payment = payment();
    H.result = { confirmed: false, late: { kind: 'late', reason: 'order_closed', createdAt: '2026-12-16T11:00:00Z', resolved: false } };
    const tree = await render();
    expect(text(tree)).toContain('We got your payment, but this order is closed');
    expect(find(tree, 'ReturnToWhatsApp')).toHaveLength(0);
    expect(find(tree, 'WebOrderReturn')).toHaveLength(1);
  });

  it('an order from another business is not treated as this payment\'s web order', async () => {
    setup('web');
    H.order = { ...H.order!, business_id: '22222222-2222-4222-8222-222222222222' };
    H.payment = payment();
    const tree = await render();
    expect(find(tree, 'WebOrderReturn')).toHaveLength(0);
  });
});

describe('/payment-success for bot and booking payments (unchanged)', () => {
  it('a WhatsApp order: "Check WhatsApp" words and Return to WhatsApp, no order-page move', async () => {
    setup('whatsapp');
    H.payment = payment({ metadata: {} });
    const tree = await render();
    expect(text(tree)).toContain('Your payment is confirmed. Check WhatsApp for your confirmation details.');
    expect(find(tree, 'ReturnToWhatsApp')).toHaveLength(1);
    expect(find(tree, 'WebOrderReturn')).toHaveLength(0);
  });

  it('a late payment on a WhatsApp order still shows Return to WhatsApp', async () => {
    setup('whatsapp');
    H.payment = payment({ metadata: {} });
    H.result = { confirmed: false, late: { kind: 'late', reason: 'order_closed', createdAt: '2026-12-16T11:00:00Z', resolved: false } };
    const tree = await render();
    expect(find(tree, 'ReturnToWhatsApp')).toHaveLength(1);
    expect(find(tree, 'WebOrderReturn')).toHaveLength(0);
  });

  it('a booking payment (no order) keeps the existing page', async () => {
    setup('web');
    H.payment = payment({ order_id: null, metadata: {} });
    const tree = await render();
    expect(find(tree, 'WebOrderReturn')).toHaveLength(0);
    expect(find(tree, 'ReturnToWhatsApp')).toHaveLength(1);
  });
});
