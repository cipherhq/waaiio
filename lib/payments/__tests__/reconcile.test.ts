/**
 * Shared reconciliation orchestrator tests.
 * Proves provider outcome mapping and authority convergence.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) },
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/errors', () => ({ safeLogErrorContext: () => ({}) }));

const mockVerify = vi.fn();
const mockAuthorize = vi.fn();
const mockProcess = vi.fn();
const mockConfirm = vi.fn();

vi.mock('../provider-adapters', () => ({
  verifyWithProvider: (...args: unknown[]) => mockVerify(...args),
}));
vi.mock('../authority', () => ({
  authorizeAndFinalize: (...args: unknown[]) => mockAuthorize(...args),
}));
vi.mock('../process-success', () => ({
  processSuccessfulPayment: (...args: unknown[]) => mockProcess(...args),
}));
vi.mock('../send-confirmation', () => ({
  sendProactiveConfirmation: (...args: unknown[]) => mockConfirm(...args),
}));

const PAYMENT = {
  id: 'pay-1', amount: 5000, currency: 'NGN', gateway: 'paystack',
  gateway_reference: 'REF-1', status: 'pending', business_id: 'biz-1',
  booking_id: 'bk-1', invoice_id: null, campaign_id: null,
  reservation_id: null, order_id: null, metadata: { payment_origin: 'platform' },
  gateway_fee: 0, payment_authority_version: 1, finalization_completed_at: null,
};

// eslint-disable-next-line
function buildSupabase(paymentRow = PAYMENT, lateRecord: Record<string, unknown> | null = null): any {
  // eslint-disable-next-line
  const c: Record<string, any> = {};
  ['select', 'eq', 'neq', 'not', 'is', 'order', 'limit', 'like', 'in', 'update'].forEach(
    m => c[m] = vi.fn().mockReturnValue(c),
  );
  c.single = vi.fn().mockResolvedValue({ data: paymentRow, error: null });
  c.maybeSingle = vi.fn().mockResolvedValue({ data: paymentRow, error: null });
  // Late payment part 2 (S15d): the late record lookup; none unless a test gives one.
  const late: Record<string, any> = {};
  ['select', 'eq'].forEach(m => late[m] = vi.fn().mockReturnValue(late));
  late.maybeSingle = vi.fn().mockResolvedValue({ data: lateRecord, error: null });
  return { from: vi.fn((table: string) => (table === 'late_payments' ? late : c)), rpc: vi.fn().mockResolvedValue({ data: null, error: null }) };
}

describe('reconcilePayment', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('does not verify or finalize DVA-created payments through ordinary reconciliation', async () => {
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase({ ...PAYMENT, metadata: { payment_origin: 'platform', dva: true } } as typeof PAYMENT), 'pay-1', 'cron');
    expect(r).toEqual({ providerOutcome: 'skipped', lifecycle: null, acknowledgeSuccess: false, providerReason: 'dva_managed' });
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockAuthorize).not.toHaveBeenCalled();
  });

  it('S15d: a payment with a late record is never reprocessed (no provider read, no authority)', async () => {
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(PAYMENT, { id: 'rec-1', kind: 'late', reason: 'order_closed' }), 'pay-1', 'cron');
    expect(r).toEqual({
      providerOutcome: 'skipped', acknowledgeSuccess: true,
      lifecycle: { status: 'late_payment', retryable: false, reason: 'late_payment: late',
        latePayment: { kind: 'late', recordId: 'rec-1', reason: 'order_closed' },
        stages: { providerPaid: false, businessFinalized: false, customerConfirmed: false } },
    });
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockAuthorize).not.toHaveBeenCalled();
  });

  it('S10: a retryable failure before the payment is recorded paid is not acknowledged; after, it is', async () => {
    const { reconcilePayment } = await import('../reconcile');
    const verified = { status: 'verified', result: { provider: 'paystack', waaiioReference: 'REF-1', amount: 5000, currency: 'NGN', verifiedAt: '', providerStatus: 'success' } } as const;
    mockAuthorize.mockResolvedValueOnce({ status: 'retryable_failed', retryable: true, reason: 'late_payment_stage1_error', stages: { providerPaid: false, businessFinalized: false, customerConfirmed: false } });
    expect((await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', verified)).acknowledgeSuccess).toBe(false);
    mockAuthorize.mockResolvedValueOnce({ status: 'retryable_failed', retryable: true, reason: 'late_payment_recording_failed', stages: { providerPaid: true, businessFinalized: false, customerConfirmed: false } });
    expect((await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', verified)).acknowledgeSuccess).toBe(false);
    mockAuthorize.mockResolvedValueOnce({ status: 'retryable_failed', retryable: true, reason: 'critical_effects_failed', stages: { providerPaid: true, businessFinalized: false, customerConfirmed: false } });
    expect((await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', verified)).acknowledgeSuccess).toBe(true);
    expect(mockAuthorize.mock.calls.map(c => c[4])).toEqual([{ detectedVia: 'webhook' }, { detectedVia: 'webhook' }, { detectedVia: 'webhook' }]);
  });

  it('1. verified → calls authority once', async () => {
    mockAuthorize.mockResolvedValue({ status: 'completed', retryable: false, stages: { providerPaid: true, businessFinalized: true, customerConfirmed: true } });
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'verified', result: { provider: 'paystack', waaiioReference: 'REF-1', amount: 5000, currency: 'NGN', verifiedAt: '', providerStatus: 'success' } });
    expect(r.providerOutcome).toBe('verified');
    expect(r.lifecycle?.status).toBe('completed');
    expect(mockAuthorize).toHaveBeenCalledTimes(1);
  });

  it('2. not_paid → authority NOT called', async () => {
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'not_paid', reason: 'provider_failed' });
    expect(r.providerOutcome).toBe('not_paid');
    expect(r.lifecycle).toBeNull();
    expect(mockAuthorize).not.toHaveBeenCalled();
  });

  it('3. retryable_error → authority NOT called', async () => {
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'retryable_error', reason: 'timeout' });
    expect(r.providerOutcome).toBe('retryable_error');
    expect(r.lifecycle).toBeNull();
    expect(mockAuthorize).not.toHaveBeenCalled();
    expect(r.acknowledgeSuccess).toBe(false); // retryable — do NOT ack
  });

  it('4. config_error → authority NOT called', async () => {
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'config_error', reason: 'missing_key' });
    expect(r.providerOutcome).toBe('config_error');
    expect(r.lifecycle).toBeNull();
    expect(mockAuthorize).not.toHaveBeenCalled();
  });

  it('5. payment load error → config_error', async () => {
    const { reconcilePayment } = await import('../reconcile');
    const supabase = buildSupabase();
    supabase.from = vi.fn(() => {
      // eslint-disable-next-line
      const c: Record<string, any> = {};
      ['select', 'eq'].forEach(m => c[m] = vi.fn().mockReturnValue(c));
      c.single = vi.fn().mockResolvedValue({ data: null, error: { message: 'db' } });
      return c;
    });
    const r = await reconcilePayment(supabase, 'pay-missing', 'webhook');
    expect(r.providerOutcome).toBe('config_error');
    expect(r.lifecycle).toBeNull();
  });

  it('6. verified + authority already_completed → lifecycle preserved', async () => {
    mockAuthorize.mockResolvedValue({ status: 'already_completed', retryable: false, stages: { providerPaid: true, businessFinalized: true, customerConfirmed: true } });
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'verified', result: { provider: 'paystack', waaiioReference: 'REF-1', amount: 5000, currency: 'NGN', verifiedAt: '', providerStatus: 'success' } });
    expect(r.lifecycle?.status).toBe('already_completed');
  });

  it('7. verified + authority processing → lifecycle preserved, not collapsed', async () => {
    mockAuthorize.mockResolvedValue({ status: 'processing', retryable: true, stages: { providerPaid: true, businessFinalized: false, customerConfirmed: false } });
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'verified', result: { provider: 'paystack', waaiioReference: 'REF-1', amount: 5000, currency: 'NGN', verifiedAt: '', providerStatus: 'success' } });
    expect(r.lifecycle?.status).toBe('processing');
    expect(r.lifecycle?.status).not.toBe('completed');
  });

  it('8. verified + authority retryable_failed → lifecycle preserved', async () => {
    mockAuthorize.mockResolvedValue({ status: 'retryable_failed', retryable: true, reason: 'critical_effects_failed', stages: { providerPaid: true, businessFinalized: false, customerConfirmed: false } });
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'verified', result: { provider: 'paystack', waaiioReference: 'REF-1', amount: 5000, currency: 'NGN', verifiedAt: '', providerStatus: 'success' } });
    expect(r.lifecycle?.status).toBe('retryable_failed');
    expect(r.lifecycle?.status).not.toBe('completed');
  });

  it('9. verified + authority rejected → lifecycle preserved', async () => {
    mockAuthorize.mockResolvedValue({ status: 'rejected', retryable: false, reason: 'amount_mismatch', stages: { providerPaid: false, businessFinalized: false, customerConfirmed: false } });
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'verified', result: { provider: 'paystack', waaiioReference: 'REF-1', amount: 5000, currency: 'NGN', verifiedAt: '', providerStatus: 'success' } });
    expect(r.lifecycle?.status).toBe('rejected');
  });

  it('10. verified + authority not_deliverable → lifecycle preserved', async () => {
    mockAuthorize.mockResolvedValue({ status: 'not_deliverable', retryable: false, reason: 'no_phone_or_email', stages: { providerPaid: true, businessFinalized: true, customerConfirmed: false } });
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'verified', result: { provider: 'paystack', waaiioReference: 'REF-1', amount: 5000, currency: 'NGN', verifiedAt: '', providerStatus: 'success' } });
    expect(r.lifecycle?.status).toBe('not_deliverable');
    expect(r.lifecycle?.stages.customerConfirmed).toBe(false);
  });

  it('11. retryable_error → acknowledgeSuccess is false (provider should retry)', async () => {
    const { reconcilePayment } = await import('../reconcile');
    const r = await reconcilePayment(buildSupabase(), 'pay-1', 'webhook', { status: 'retryable_error', reason: 'timeout' });
    expect(r.acknowledgeSuccess).toBe(false);
  });

  it('persists verified Paystack authorization before authority finalization', async () => {
    mockAuthorize.mockResolvedValue({ status: 'completed', retryable: false, stages: { providerPaid: true, businessFinalized: true, customerConfirmed: true } });
    const supabase = buildSupabase();
    const { reconcilePayment } = await import('../reconcile');
    await reconcilePayment(supabase, 'pay-1', 'webhook', {
      status: 'verified',
      result: {
        provider: 'paystack', waaiioReference: 'REF-1', amount: 5000, currency: 'NGN',
        verifiedAt: '', providerStatus: 'success',
        cardAuthorization: {
          authorization_code: 'AUTH-1', customer_code: 'CUS-1', email: 'payer@example.test',
          last4: '1234', brand: 'visa', exp_month: 12, exp_year: 2030,
          card_type: 'debit', bank: 'Bank', reusable: true,
        },
      },
    });
    expect(supabase.rpc).toHaveBeenCalledWith('persist_verified_paystack_card_authorization', expect.any(Object));
    expect(supabase.rpc.mock.invocationCallOrder[0]).toBeLessThan(mockAuthorize.mock.invocationCallOrder[0]);
  });
});
