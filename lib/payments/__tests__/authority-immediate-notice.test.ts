/**
 * S11 wiring (Owner 2026-12-14): authorizeAndFinalize fires the immediate shop/admin
 * notices on both late-recording paths — Stage 1 (order step records the late case) and
 * Stage 2 (finalization returns a late result) — and the payment result is never changed
 * by the notice dispatch, even when it throws. The reconciliation cron stays the
 * guaranteed delivery path; this immediate pass is off the hot path.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) },
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/errors', () => ({ safeLogErrorContext: () => ({}) }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
// Custody is read from the DB on the order path; stub it so we exercise the wiring, not custody.
vi.mock('../late-payment-custody', () => ({
  decideLateCustody: vi.fn(async () => ({ custody: 'waaiio_held', evidence: {} })),
}));
// The unit under observation: the immediate-notice dispatcher.
const noticesNow = vi.fn();
vi.mock('../late-payment-notices', () => ({
  sendLatePaymentNoticesNow: (...args: unknown[]) => noticesNow(...args),
}));

import { authorizeAndFinalize } from '../authority';

const VERIFIED = {
  provider: 'paystack' as const, waaiioReference: 'REF-001', amount: 5000, currency: 'NGN',
  verifiedAt: new Date().toISOString(), providerStatus: 'success', providerTransactionId: 'txn-1',
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mockChain(over: Record<string, unknown> = {}): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const c: Record<string, any> = {};
  ['select', 'eq', 'neq', 'not', 'is', 'order', 'limit', 'like', 'update', 'in'].forEach(m => c[m] = vi.fn(() => c));
  c.single = vi.fn().mockResolvedValue({ data: null, error: null });
  c.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
  Object.assign(c, over);
  return c;
}

/** A pending order payment and an rpc map; `rpcMap` overrides specific RPC responses. */
function buildSupabase(paymentRow: Record<string, unknown>, rpcMap: Record<string, unknown> = {}) {
  const rpc = vi.fn((name: string) =>
    Promise.resolve(name in rpcMap ? rpcMap[name] : { data: null, error: null }));
  const from = vi.fn(() => mockChain({
    maybeSingle: vi.fn().mockResolvedValue({ data: paymentRow, error: null }),
    update: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({ select: vi.fn().mockResolvedValue({ data: [{ id: 'pay-1' }], error: null }) }),
      }),
    }),
  }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { rpc, from } as any;
}

const BASE_PAYMENT = {
  id: 'pay-1', amount: 5000, currency: 'NGN', gateway: 'paystack', status: 'pending',
  booking_id: null, invoice_id: null, campaign_id: null, reservation_id: null,
  metadata: {}, gateway_fee: 0, finalization_completed_at: null, payment_authority_version: 1,
};
const process = vi.fn().mockResolvedValue({ criticalSuccess: true });
const confirm = vi.fn().mockResolvedValue({ status: 'completed' });

beforeEach(() => { vi.clearAllMocks(); });

describe('authorizeAndFinalize fires the immediate late notices (S11)', () => {
  // Stage 1: the locked order step records the late case and returns `outcome: 'late'`.
  const stage1Supabase = () => buildSupabase(
    { ...BASE_PAYMENT, order_id: 'ord-1' },
    { svc_record_order_payment_stage1: { data: { outcome: 'late', record_id: 'lp-1', kind: 'late', reason: 'order_closed' }, error: null } },
  );

  it('Stage 1 late path: dispatches the notices for the recorded case and does not finalize it', async () => {
    const r = await authorizeAndFinalize(stage1Supabase(), VERIFIED, process, confirm, { detectedVia: 'webhook' });
    expect(r.status).toBe('late_payment');
    expect(noticesNow).toHaveBeenCalledTimes(1);
    expect(noticesNow.mock.calls[0][1]).toMatchObject({ kind: 'late', recordId: 'lp-1' });
    expect(process).not.toHaveBeenCalled();
  });

  it('Stage 1 late path: returns the late result unchanged when the notice dispatch throws', async () => {
    noticesNow.mockImplementationOnce(() => { throw new Error('dispatch boom'); });
    const r = await authorizeAndFinalize(stage1Supabase(), VERIFIED, process, confirm, { detectedVia: 'webhook' });
    expect(r.status).toBe('late_payment');
    expect(r.latePayment).toMatchObject({ recordId: 'lp-1' });
  });

  // Stage 2: no order link, so Stage 1 is skipped; finalization returns a late result.
  const stage2Process = vi.fn().mockResolvedValue({
    criticalSuccess: true, latePayment: { kind: 'internal_review', recordId: 'lp-2' },
  });
  const stage2Supabase = () => buildSupabase(
    { ...BASE_PAYMENT, order_id: null },
    {
      claim_payment_finalization: { data: { claimed: true, claim_token: 'tok', payment_id: 'pay-1', amount: 5000, booking_id: null, invoice_id: null, campaign_id: null, reservation_id: null, order_id: null, gateway_fee: 0 }, error: null },
      complete_payment_finalization: { data: { completed: true, already_completed: false }, error: null },
    },
  );

  it('Stage 2 late path: dispatches the notices for the finalization-recorded case', async () => {
    const r = await authorizeAndFinalize(stage2Supabase(), VERIFIED, stage2Process, confirm, { detectedVia: 'webhook' });
    expect(r.status).toBe('late_payment');
    expect(noticesNow).toHaveBeenCalledTimes(1);
    expect(noticesNow.mock.calls[0][1]).toMatchObject({ kind: 'internal_review', recordId: 'lp-2' });
  });
});
