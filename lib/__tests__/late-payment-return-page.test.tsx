/**
 * Late payment part 3 (L3), F17 — the payment return page for a payment that
 * landed on a closed / under-review order.
 *
 * Renders the real server page with the real reference resolver on an in-memory
 * database; only provider reconciliation is mocked. Proves LW3 (closed /
 * transfer / online) and LW18 (payment review) render, the browser tab matches,
 * internal_review and a normal paid return are unchanged, and the page never
 * shows "Payment Received!" for a late/review payment.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';

const H = vi.hoisted(() => ({ db: null as unknown, reconcile: vi.fn() }));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/payments/reconcile', () => ({ reconcilePayment: H.reconcile }));

const BIZ = '11111111-1111-4111-8111-111111111111';
const REF = 'WA-OR-7777';

/** Seed a payment on an order with a late record of the given kind/reason. */
function seed(kind: string, reason: string): MemoryDb {
  const db = createMemoryDb({
    payments: [{
      id: 'p1', gateway: 'paystack', gateway_reference: REF, status: 'failed', amount: 5000,
      order_id: 'o1', booking_id: null, business_id: BIZ, metadata: {}, created_at: '2026-12-10T00:00:00Z',
      businesses: { phone: '2348099999999', name: 'Mama Put', country_code: 'NG', subscription_tier: 'free' },
    }],
    orders: [{ id: 'o1', reference_code: REF }],
    late_payments: [{ payment_id: 'p1', order_id: 'o1', kind, reason, created_at: '2026-12-10T00:00:00Z' }],
    businesses: [{ id: BIZ, assigned_channel_id: null, whatsapp_channel_id: null }],
    whatsapp_channels: [{ id: 'c1', phone_number: '2348000000000', channel_type: 'shared', country_code: 'NG', is_active: true, business_id: null }],
  });
  H.db = db;
  return db;
}

async function render(ref: string): Promise<string> {
  const { default: Page } = await import('@/app/payment-success/page');
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ ref }) }));
}
async function title(ref: string): Promise<string> {
  const { generateMetadata } = await import('@/app/payment-success/page');
  return (await generateMetadata({ searchParams: Promise.resolve({ ref }) })).title as string;
}

beforeEach(() => {
  // Default: reconcile reports the payment is late (the page then reads the record's kind).
  H.reconcile.mockReset();
});

function late(kind: string) {
  H.reconcile.mockResolvedValue({ lifecycle: { status: 'late_payment', latePayment: { kind } } });
}

describe('F17 return page — late (LW3)', () => {
  it('closed order: warning, not "Payment Received!"', async () => {
    seed('late', 'order_closed');
    late('late');
    const html = await render(REF);
    expect(html).toContain('We got your payment, but this order is closed');
    expect(html).toContain(`Order ${REF} was not confirmed.`);
    expect(html).toContain('Thursday 17 December'); // B13 due date from 2026-12-10
    expect(html).toContain('⚠');
    expect(html).not.toContain('Payment Received!');
    expect(html).not.toContain('✅');
  });

  it('already paid by transfer', async () => {
    seed('late', 'paid_by_transfer');
    late('late');
    const html = await render(REF);
    expect(html).toContain('This order was already paid');
    expect(html).toContain('already paid by bank transfer');
    expect(html).not.toContain('Payment Received!');
  });

  it('already paid online', async () => {
    seed('late', 'paid_online');
    late('late');
    expect(await render(REF)).toContain('already paid online');
  });

  it('tab title matches the closed-order page', async () => {
    seed('late', 'order_closed');
    expect(await title(REF)).toBe('Payment received — order closed');
  });
});

describe('F17 return page — payment review (LW18)', () => {
  it('neutral heading, being checked, no warning mark', async () => {
    seed('payment_review', 'two_orders');
    late('payment_review');
    const html = await render(REF);
    expect(html).toContain('Payment received');
    expect(html).toContain('being checked by a person');
    expect(html).not.toContain('⚠');
    expect(html).not.toContain('Payment Received!');
  });

  it('tab title says being checked', async () => {
    seed('payment_review', 'two_orders');
    expect(await title(REF)).toBe('Payment received — being checked');
  });
});

describe('F17 return page — unchanged cases', () => {
  it('internal_review leaves the page unchanged (not surfaced)', async () => {
    seed('internal_review', 'business_mismatch');
    late('internal_review');
    const html = await render(REF);
    // reconcileAndConfirm does not set `late` for internal_review → normal (unconfirmed) render
    expect(html).toContain('Payment Received!');
    expect(html).not.toContain('order is closed');
  });

  it('a normal completed payment is unchanged', async () => {
    seed('late', 'order_closed'); // record present but reconcile says completed
    H.reconcile.mockResolvedValue({ lifecycle: { status: 'completed' } });
    const html = await render(REF);
    expect(html).toContain('Payment Received!');
    expect(html).not.toContain('order is closed');
  });

  it('a normal unconfirmed return (no late record read) is unchanged', async () => {
    const db = createMemoryDb({
      payments: [{ id: 'p1', gateway: 'paystack', gateway_reference: REF, status: 'pending', amount: 5000, order_id: 'o1', booking_id: null, business_id: BIZ, metadata: {}, created_at: '2026-12-10T00:00:00Z', businesses: { phone: '2348099999999', name: 'Mama Put', country_code: 'NG', subscription_tier: 'free' } }],
      orders: [{ id: 'o1', reference_code: REF }],
      businesses: [{ id: BIZ, assigned_channel_id: null, whatsapp_channel_id: null }],
      whatsapp_channels: [{ id: 'c1', phone_number: '2348000000000', channel_type: 'shared', country_code: 'NG', is_active: true, business_id: null }],
    });
    H.db = db;
    H.reconcile.mockResolvedValue({ lifecycle: { status: 'processing' } });
    expect(await render(REF)).toContain('Payment Received!');
  });
});
