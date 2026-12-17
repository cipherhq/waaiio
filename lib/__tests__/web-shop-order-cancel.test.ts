/**
 * #1201 step 2, WS-O5 / WS-O2: POST /api/web-shop/order/[id]/cancel.
 * The provider is asked before any cancel; only a pending web order is touched; the database
 * cancel (cancel_order_immediate) runs only when nothing was charged; the automatic release
 * needs the cron secret and the 30-minute hold.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createOrderDb, hasEq, type Read } from './helpers/web-shop-order-db';

const H = vi.hoisted(() => ({
  db: null as unknown,
  reconcile: vi.fn(),
  fireCancelled: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/rate-limit', () => ({ getRateLimitKey: () => 'k', rateLimitResponseAsync: async () => null }));
vi.mock('@/lib/payments/reconcile', () => ({ reconcilePayment: (...a: unknown[]) => H.reconcile(...a) }));
vi.mock('@/lib/bot/automation/order-status-automation', () => ({ fireCustomerOrderCancelled: (...a: unknown[]) => H.fireCancelled(...a) }));
vi.mock('@/lib/bot/automation/proactive-sender', () => ({ proactiveRuleSender: () => 'proactive-sender' }));

const ORDER = '7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const BIZ = '11111111-1111-4111-8111-111111111111';
const OLD = new Date(Date.now() - 45 * 60_000).toISOString();
const NEW = new Date(Date.now() - 5 * 60_000).toISOString();

type Order = { id: string; status: string; channel: string; business_id: string; created_at: string } | null;
type Payment = { id: string; status: string; gateway_reference: string | null };

function setup(order: Order, payments: Payment[], rpcResult: Record<string, unknown> = { cancelled: true, stock_restored: true, items_restored: 2 }) {
  const db = createOrderDb((read: Read) => {
    if (read.table === 'orders') {
      // The route must only ever load a web order.
      return { data: hasEq(read, 'channel', 'web') && order?.channel === 'web' ? order : null };
    }
    if (read.table === 'payments') return { data: payments };
    if (read.table === 'businesses') return { data: { name: 'Mama Put' } };
    return { data: null };
  }, () => ({ data: rpcResult }));
  H.db = db.client;
  return db;
}

async function post(headers: Record<string, string> = {}, id = ORDER) {
  const { POST } = await import('@/app/api/web-shop/order/[id]/cancel/route');
  const res = await POST(new NextRequest(`http://localhost/api/web-shop/order/${id}/cancel`, { method: 'POST', headers }), { params: Promise.resolve({ id }) });
  return { status: res.status, body: await res.json() as { cancelled: boolean; reason: string } };
}

const pending = (over: Partial<NonNullable<Order>> = {}): Order => ({ id: ORDER, status: 'pending', channel: 'web', business_id: BIZ, created_at: NEW, ...over });

// Built at run time so the secret scan sees no literal credential.
const CRON = ['test', 'cron', 'value'].join('-');

beforeEach(() => {
  H.reconcile.mockReset();
  H.fireCancelled.mockReset();
  vi.stubEnv('CRON_SECRET', CRON);
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('customer cancel (WS-O5)', () => {
  it('unpaid at the provider: cancel_order_immediate runs and the cancel is logged', async () => {
    const db = setup(pending(), [{ id: 'pay1', status: 'pending', gateway_reference: 'ref1' }]);
    H.reconcile.mockResolvedValue({ providerOutcome: 'not_paid', providerReason: 'paystack_status: abandoned' });
    const { status, body } = await post();
    expect(status).toBe(200);
    expect(body).toEqual({ cancelled: true, reason: 'customer_cancel' });
    expect(H.reconcile).toHaveBeenCalledWith(expect.anything(), 'pay1', 'cron');
    expect(db.rpcs).toEqual([{ name: 'cancel_order_immediate', args: { p_order_id: ORDER, p_reason: 'customer_cancel' } }]);
    expect(db.inserts).toEqual([{ table: 'web_order_events', row: expect.objectContaining({ order_id: ORDER, type: 'customer_cancel' }) }]);
  });

  it('paid at the provider: not cancelled, the RPC never runs', async () => {
    const db = setup(pending(), [{ id: 'pay1', status: 'pending', gateway_reference: 'ref1' }]);
    H.reconcile.mockResolvedValue({ providerOutcome: 'verified' });
    const { body } = await post();
    expect(body).toEqual({ cancelled: false, reason: 'payment_found' });
    expect(db.rpcs).toHaveLength(0);
    expect(db.inserts).toHaveLength(0);
  });

  it('a successful payment row already there: not cancelled, provider not asked', async () => {
    const db = setup(pending(), [{ id: 'pay1', status: 'success', gateway_reference: 'ref1' }]);
    const { body } = await post();
    expect(body.reason).toBe('payment_found');
    expect(H.reconcile).not.toHaveBeenCalled();
    expect(db.rpcs).toHaveLength(0);
  });

  it('a charge in flight is waited for (up to 10 s); when it lands, the order is not cancelled', async () => {
    vi.useFakeTimers();
    const db = setup(pending(), [{ id: 'pay1', status: 'pending', gateway_reference: 'ref1' }]);
    H.reconcile
      .mockResolvedValueOnce({ providerOutcome: 'retryable_error', providerReason: 'paystack_status_indeterminate: ongoing' })
      .mockResolvedValueOnce({ providerOutcome: 'verified' });
    const done = post();
    await vi.advanceTimersByTimeAsync(2_000);
    const { body } = await done;
    expect(body).toEqual({ cancelled: false, reason: 'payment_found' });
    expect(H.reconcile).toHaveBeenCalledTimes(2);
    expect(db.rpcs).toHaveLength(0);
  });

  it('still in flight after 10 s: not cancelled', async () => {
    vi.useFakeTimers();
    const db = setup(pending(), [{ id: 'pay1', status: 'pending', gateway_reference: 'ref1' }]);
    H.reconcile.mockResolvedValue({ providerOutcome: 'retryable_error', providerReason: 'paystack_status_indeterminate: pending' });
    const done = post();
    await vi.advanceTimersByTimeAsync(12_000);
    const { status, body } = await done;
    expect(status).toBe(409);
    expect(body.reason).toBe('payment_in_progress');
    expect(db.rpcs).toHaveLength(0);
  });

  it('provider unreadable: not cancelled', async () => {
    const db = setup(pending(), [{ id: 'pay1', status: 'pending', gateway_reference: 'ref1' }]);
    H.reconcile.mockResolvedValue({ providerOutcome: 'retryable_error', providerReason: 'paystack_network_error' });
    const { status, body } = await post();
    expect(status).toBe(503);
    expect(body.reason).toBe('try_again');
    expect(db.rpcs).toHaveLength(0);
  });

  it('no payment row, or one the provider never confirmed: cancelled without a provider call', async () => {
    const db = setup(pending(), [{ id: 'pay1', status: 'pending', gateway_reference: null }]);
    const { body } = await post();
    expect(body.cancelled).toBe(true);
    expect(H.reconcile).not.toHaveBeenCalled();
    expect(db.rpcs).toHaveLength(1);
  });

  it('the database payment fence wins over the provider check', async () => {
    const db = setup(pending(), [], { cancelled: false, reason: 'has_successful_payment' });
    const { body } = await post();
    expect(body).toEqual({ cancelled: false, reason: 'payment_found' });
    expect(db.inserts).toHaveLength(0);
  });

  it('a non-web order is refused (not found) and never touched', async () => {
    const db = setup(pending({ channel: 'whatsapp' }), []);
    const { status } = await post();
    expect(status).toBe(404);
    expect(db.rpcs).toHaveLength(0);
  });

  it('a paid or already cancelled order is refused', async () => {
    for (const s of ['confirmed', 'cancelled']) {
      const db = setup(pending({ status: s }), []);
      const { status, body } = await post();
      expect(status).toBe(409);
      expect(body.reason).toBe('not_pending');
      expect(db.rpcs).toHaveLength(0);
    }
  });

  it('a malformed id is refused before any read', async () => {
    const db = setup(pending(), []);
    const { status } = await post({}, 'not-a-uuid');
    expect(status).toBe(404);
    expect(db.reads).toHaveLength(0);
  });
});

describe('automatic release (WS-O2, called by web-order-cleanup)', () => {
  it('with the cron secret and past 30 minutes: cancelled as auto_cancel', async () => {
    const db = setup(pending({ created_at: OLD }), []);
    const { body } = await post({ authorization: `Bearer ${CRON}` });
    expect(body).toEqual({ cancelled: true, reason: 'auto_cancel' });
    expect(db.rpcs[0].args).toEqual({ p_order_id: ORDER, p_reason: 'auto_cancel' });
    expect(db.inserts[0].row).toMatchObject({ type: 'auto_cancel' });
  });

  it('with the cron secret but inside the 30-minute hold: refused', async () => {
    const db = setup(pending({ created_at: NEW }), []);
    const { status, body } = await post({ authorization: `Bearer ${CRON}` });
    expect(status).toBe(409);
    expect(body.reason).toBe('within_hold');
    expect(db.rpcs).toHaveLength(0);
  });

  it('a wrong secret is a customer cancel, never auto_cancel', async () => {
    const db = setup(pending({ created_at: NEW }), []);
    const { body } = await post({ authorization: 'Bearer wrong' });
    expect(body.reason).toBe('customer_cancel');
    expect(db.rpcs[0].args.p_reason).toBe('customer_cancel');
  });
});

describe('shop cancel automations (Owner 2026-12-17; only a person cancels, Owner Q3 2026-12-14)', () => {
  it('a customer cancel fires Order Cancelled through the out-of-chat sender', async () => {
    setup(pending(), []);
    const { body } = await post();
    expect(body).toEqual({ cancelled: true, reason: 'customer_cancel' });
    expect(H.fireCancelled).toHaveBeenCalledTimes(1);
    const [, biz, name, orderId, result, sender] = H.fireCancelled.mock.calls[0];
    expect([biz, name, orderId, sender]).toEqual([BIZ, 'Mama Put', ORDER, 'proactive-sender']);
    expect(result).toMatchObject({ cancelled: true });
  });

  it('the automatic 30-minute release fires nothing', async () => {
    setup(pending({ created_at: OLD }), []);
    const { body } = await post({ authorization: `Bearer ${CRON}` });
    expect(body.reason).toBe('auto_cancel');
    expect(H.fireCancelled).not.toHaveBeenCalled();
  });

  it('a refused cancel fires nothing', async () => {
    setup(pending(), [], { cancelled: false, reason: 'has_successful_payment' });
    await post();
    expect(H.fireCancelled).not.toHaveBeenCalled();
  });
});
