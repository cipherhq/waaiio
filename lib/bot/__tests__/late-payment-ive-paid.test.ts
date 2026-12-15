/**
 * Late payment part 4 (L4), F18: "I've Paid" for an order payment held by a late or
 * payment-review record answers LW5 / LW18 — never "Payment Confirmed", "Get New Link"
 * or "Type *order*". A resolved case (refunded / closed by hand) gets LW3d's words, so
 * the customer is not looped back to "Tap I've Paid". Internal review gives today's
 * answer; a read error gives "try again". A payment linked only by metadata.order_id
 * is an order payment, as in Stage 1. Runs the real lookups and the real stale-button recovery
 * (by payment reference and by order reference) against a mocked database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logger', () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...l, withContext: () => l } };
});
const reconcilePayment = vi.fn();
vi.mock('@/lib/payments/reconcile', () => ({ reconcilePayment: (...a: unknown[]) => reconcilePayment(...a) }));

import { lateIvePaidForOrder, lateIvePaidForPayment, lateIvePaidMessage, LATE_IVE_PAID_RETRY } from '@/lib/payments/late-payment-ive-paid';
import { recoverByOrderReference, recoverByPaymentReference } from '@/lib/payments/stale-payment-recovery';

type Tables = Record<string, { data: unknown; error?: { message: string } | null }>;

function db(tables: Tables) {
  const reads: Array<{ table: string; m: string; args: unknown[] }> = [];
  return {
    reads,
    client: {
      from(table: string) {
        const b: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'in', 'order', 'limit', 'or', 'is', 'not', 'neq']) {
          b[m] = (...args: unknown[]) => { reads.push({ table, m, args }); return b; };
        }
        const t = tables[table] ?? { data: null };
        const one = Array.isArray(t.data) ? t.data[0] ?? null : t.data;
        b.maybeSingle = async () => ({ data: one, error: t.error ?? null });
        b.single = b.maybeSingle;
        b.then = (r: (v: unknown) => void) => r({ data: Array.isArray(t.data) ? t.data : t.data ? [t.data] : [], error: t.error ?? null });
        return b;
      },
    } as never,
  };
}

const lateRow = {
  kind: 'late', state: 'open', reason: 'order_closed', custody: 'waaiio_held',
  created_at: '2026-12-14T10:00:00Z', business_id: 'biz-1', order_id: 'ord-1',
};
const base: Tables = {
  businesses: { data: { name: 'Jollof Palace' } },
  orders: { data: { id: 'ord-1', reference_code: 'ORD-77', status: 'cancelled', user_id: 'u-1', delivery_phone: '+2348012345678', business_id: 'biz-1' } },
};

beforeEach(() => reconcilePayment.mockReset());

describe('late-payment-ive-paid lookups', () => {
  it('late (closed, Waaiio-held): LW5 with the custody sentence and a date', async () => {
    const { client } = db({ ...base, late_payments: { data: lateRow } });
    const a = await lateIvePaidForPayment(client, 'pay-1');
    expect(a && 'text' in a && a.text).toContain('We found your payment for order *ORD-77*, but the order is closed. Please don\'t pay again.');
    expect(a && 'text' in a && a.text).toContain('Waaiio received the money for *Jollof Palace* and has been asked to refund you.');
    expect(a && 'text' in a && a.text).toMatch(/If you don't hear by .+, contact \*Jollof Palace\*\./);
  });

  it('second payment (paid online): the "already paid" variant', async () => {
    const { client } = db({ ...base, late_payments: { data: { ...lateRow, reason: 'paid_online', custody: 'merchant_own' } } });
    const a = await lateIvePaidForPayment(client, 'pay-1');
    expect(a && 'text' in a && a.text).toContain('was already paid and is not affected. We also found a second payment.');
  });

  it('payment review: LW18', async () => {
    const { client } = db({ ...base, late_payments: { data: { ...lateRow, kind: 'payment_review' } } });
    const a = await lateIvePaidForPayment(client, 'pay-1');
    expect(a && 'text' in a && a.text).not.toContain('order is closed');
  });

  it('internal review: today\'s answer (null)', async () => {
    const { client } = db({ ...base, late_payments: { data: { ...lateRow, kind: 'internal_review', reason: 'two_orders' } } });
    expect(await lateIvePaidForPayment(client, 'pay-1')).toBeNull();
  });

  it.each([
    ['late refunded', { state: 'refunded' }],
    ['late closed by hand', { state: 'closed_by_hand' }],
    ['payment review closed by hand', { kind: 'payment_review', state: 'closed_by_hand' }],
  ])('%s: "settled" (LW3d words), no refund promise, no "Tap I\'ve Paid"', async (_n, patch) => {
    const { client } = db({ ...base, late_payments: { data: { ...lateRow, ...patch } } });
    expect(await lateIvePaidForPayment(client, 'pay-1')).toEqual({
      text: 'This payment has been settled. If you have a question, contact *Jollof Palace*.',
    });
  });

  it('internal review stays null even once closed by hand', async () => {
    const { client } = db({ ...base, late_payments: { data: { ...lateRow, kind: 'internal_review', state: 'closed_by_hand' } } });
    expect(await lateIvePaidForPayment(client, 'pay-1')).toBeNull();
  });

  it('no record: null', async () => {
    const { client } = db({ ...base, late_payments: { data: null } });
    expect(await lateIvePaidForPayment(client, 'pay-1')).toBeNull();
  });

  it('a read error: try again (never a new link)', async () => {
    const { client } = db({ ...base, late_payments: { data: null, error: { message: 'down' } } });
    const a = await lateIvePaidForPayment(client, 'pay-1');
    expect(a).toEqual({ error: true });
    expect(lateIvePaidMessage(a!)).toBe(LATE_IVE_PAID_RETRY);
  });

  it('by order: only unresolved late / payment-review cases', async () => {
    const { client, reads } = db({ ...base, late_payments: { data: [lateRow] } });
    const a = await lateIvePaidForOrder(client, 'ord-1');
    expect(a && 'text' in a).toBe(true);
    expect(reads).toContainEqual({ table: 'late_payments', m: 'in', args: ['kind', ['late', 'payment_review']] });
    expect(reads).toContainEqual({ table: 'late_payments', m: 'in', args: ['state', ['open', 'refund_started']] });
  });
});

const ctx = (client: never) => ({ supabase: client, businessId: 'biz-1', userId: 'u-1', phone: '+2348012345678', countryCode: 'NG' }) as never;

describe('stale "I\'ve Paid" recovery', () => {
  it('by payment reference, recorded late payment: LW5, no reconcile, no confirmation', async () => {
    const { client } = db({
      ...base,
      payments: { data: { id: 'pay-1', status: 'failed', user_id: 'u-1', amount: 10000, business_id: 'biz-1', order_id: 'ord-1' } },
      late_payments: { data: lateRow },
    });
    const out = await recoverByPaymentReference(ctx(client), 'ref-1');
    expect(out.type).toBe('not_found');
    expect(out.message).toContain('but the order is closed');
    expect(out.message).not.toMatch(/Payment Confirmed|Get New Link|Type \*order\*/);
    expect(reconcilePayment).not.toHaveBeenCalled();
  });

  it('by payment reference, a failed order payment the provider says was paid: recorded late, then LW5', async () => {
    let recorded = false;
    reconcilePayment.mockImplementation(async () => { recorded = true; return { providerOutcome: 'verified', lifecycle: { status: 'late_payment' } }; });
    const tables: Tables = {
      ...base,
      payments: { data: { id: 'pay-1', status: 'failed', user_id: 'u-1', amount: 10000, business_id: 'biz-1', order_id: 'ord-1' } },
    };
    const { client } = db(tables);
    const real = client as unknown as { from: (t: string) => unknown };
    const wrapped = {
      from: (t: string) => (t === 'late_payments' ? db({ late_payments: { data: recorded ? lateRow : null } }).client : real).from(t),
    } as never;
    const out = await recoverByPaymentReference(ctx(wrapped), 'ref-1');
    expect(reconcilePayment).toHaveBeenCalledWith(wrapped, 'pay-1', 'ive_paid');
    expect(out.message).toContain('but the order is closed');
  });

  it('by payment reference, a closed-by-hand case: "settled", no reconcile', async () => {
    const { client } = db({
      ...base,
      payments: { data: { id: 'pay-1', status: 'failed', user_id: 'u-1', amount: 10000, business_id: 'biz-1', order_id: 'ord-1' } },
      late_payments: { data: { ...lateRow, state: 'closed_by_hand' } },
    });
    const out = await recoverByPaymentReference(ctx(client), 'ref-1');
    expect(out).toEqual({ type: 'not_found', message: 'This payment has been settled. If you have a question, contact *Jollof Palace*.' });
    expect(reconcilePayment).not.toHaveBeenCalled();
  });

  it('by payment reference, linked only by metadata.order_id: LW5 like a column-linked payment (B P3-2)', async () => {
    const { client } = db({
      ...base,
      payments: { data: { id: 'pay-1', status: 'failed', user_id: 'u-1', amount: 10000, business_id: 'biz-1', order_id: null, metadata: { order_id: 'ord-1' } } },
      late_payments: { data: lateRow },
    });
    const out = await recoverByPaymentReference(ctx(client), 'ref-1');
    expect(out.type).toBe('not_found');
    expect(out.message).toContain('but the order is closed');
    expect(out.message).not.toMatch(/Payment Confirmed|Get New Link|Type \*order\*/);
  });

  it('by payment reference, metadata-only failed payment the provider says was paid: checked, recorded, then LW5', async () => {
    let recorded = false;
    reconcilePayment.mockImplementation(async () => { recorded = true; return { providerOutcome: 'verified', lifecycle: { status: 'late_payment' } }; });
    const { client } = db({
      ...base,
      payments: { data: { id: 'pay-1', status: 'failed', user_id: 'u-1', amount: 10000, business_id: 'biz-1', order_id: null, metadata: { order_id: 'ord-1' } } },
    });
    const real = client as unknown as { from: (t: string) => unknown };
    const wrapped = {
      from: (t: string) => (t === 'late_payments' ? db({ late_payments: { data: recorded ? lateRow : null } }).client : real).from(t),
    } as never;
    const out = await recoverByPaymentReference(ctx(wrapped), 'ref-1');
    expect(reconcilePayment).toHaveBeenCalledWith(wrapped, 'pay-1', 'ive_paid');
    expect(out.message).toContain('but the order is closed');
  });

  it('a failed payment that is not an order payment (no column, no metadata link): no provider check, today\'s answer', async () => {
    const { client, reads } = db({
      ...base,
      payments: { data: { id: 'pay-1', status: 'failed', user_id: 'u-1', amount: 10000, business_id: 'biz-1', order_id: null, metadata: {} } },
    });
    const out = await recoverByPaymentReference(ctx(client), 'ref-1');
    expect(reconcilePayment).not.toHaveBeenCalled();
    expect(reads.some(r => r.table === 'late_payments')).toBe(false);
    expect(out.message).toContain('could not be confirmed');
  });

  it('by payment reference, a late-record read error: try again', async () => {
    const { client } = db({
      ...base,
      payments: { data: { id: 'pay-1', status: 'failed', user_id: 'u-1', amount: 10000, business_id: 'biz-1', order_id: 'ord-1' } },
      late_payments: { data: null, error: { message: 'down' } },
    });
    const out = await recoverByPaymentReference(ctx(client), 'ref-1');
    expect(out).toEqual({ type: 'error', message: LATE_IVE_PAID_RETRY });
  });

  it('by order reference: the order\'s open case answers first (never "Type *order*")', async () => {
    const { client } = db({ ...base, late_payments: { data: [lateRow] }, payments: { data: [] } });
    const out = await recoverByOrderReference(ctx(client), 'ORD-77');
    expect(out.type).toBe('not_found');
    expect(out.message).toContain('but the order is closed');
  });
});
