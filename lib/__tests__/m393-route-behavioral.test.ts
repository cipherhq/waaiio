/**
 * M393 Route behavioral tests (#352 Phase 2B+2C, R33).
 *
 * Tests actual route handler code paths by importing + invoking handlers
 * with fully mocked dependencies.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Pre-declare all shared mock functions ──
const mockRpc = vi.fn();
const mockFromChain: any = {};
const mockResolveByBusinessId = vi.fn();
const mockResolveByChannelIdForBusiness = vi.fn();
const mockSendOrEmail = vi.fn();
const mockFindCustomerEmail = vi.fn();
const mockSendText = vi.fn();
const channelResolverInstances: any[] = [];

// ── Module-level mocks (hoisted by Vitest) ──
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));

vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class MockChannelResolver {
    constructor() { channelResolverInstances.push(this); }
    resolveByBusinessId = mockResolveByBusinessId;
    resolveByChannelIdForBusiness = mockResolveByChannelIdForBusiness;
  },
}));

vi.mock('@/lib/channels/send-or-email', () => ({
  sendOrEmail: (...a: any[]) => mockSendOrEmail(...a),
  findCustomerEmail: (...a: any[]) => mockFindCustomerEmail(...a),
}));
vi.mock('@/lib/email/templates', () => ({
  businessNotificationEmail: () => ({ subject: 'T', html: '<p/>' }),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), withContext: vi.fn(() => ({ error: vi.fn() })) },
}));
vi.mock('@/lib/bot/flows/shared/notifications', () => ({
  createNotification: vi.fn().mockReturnValue(Promise.resolve()),
}));
vi.mock('@/lib/constants', () => ({
  formatCurrency: (amt: number) => `₦${amt}`,
}));

// Create a chainable mock for supabase .from()
function chain(resolveData: any = null) {
  const c: any = {};
  for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'not', 'lt', 'in', 'is', 'or', 'order', 'limit']) {
    c[m] = vi.fn(() => c);
  }
  c.single = vi.fn().mockResolvedValue({ data: resolveData, error: null });
  c.maybeSingle = vi.fn().mockResolvedValue({ data: resolveData, error: null });
  c.then = (resolve: any) => resolve({ data: resolveData ? (Array.isArray(resolveData) ? resolveData : [resolveData]) : [], error: null });
  return c;
}

let mockFromHandler: (table: string) => any;

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: (...a: any[]) => mockRpc(...a),
    from: (table: string) => mockFromHandler(table),
  }),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({
    auth: { getUser: () => Promise.resolve({ data: { user: { id: 'user-1' } }, error: null }) },
    from: () => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: { id: 'biz-1', subscription_tier: 'growth' },
        error: null,
      }),
    }),
  }),
}));

beforeEach(() => {
  channelResolverInstances.length = 0;
  mockRpc.mockReset();
  mockSendOrEmail.mockReset().mockResolvedValue(undefined);
  mockFindCustomerEmail.mockReset().mockResolvedValue(null);
  mockSendText.mockReset().mockResolvedValue(undefined);
  mockResolveByBusinessId.mockReset().mockResolvedValue(null);
  mockResolveByChannelIdForBusiness.mockReset().mockResolvedValue(null);
  mockFromHandler = () => chain();
});

// ═══ 1. expire-transfers POST ═══

describe('R33-1: expire-transfers actual POST', () => {
  it('cancelled=false → expired=0, no notification', async () => {
    const transfer = {
      id: 'xf-1', order_id: 'ord-1', booking_id: null,
      customer_phone: '+234900', business_id: 'biz-1',
      reference_code: 'WA-X1', metadata: { _inbound_channel_id: 'ch-a' },
      businesses: { name: 'TestBiz' },
    };

    mockFromHandler = (table: string) => {
      if (table === 'pending_transfers') {
        const c = chain();
        c.then = (r: any) => r({ data: [transfer], error: null });
        return c;
      }
      return chain();
    };
    mockRpc.mockResolvedValue({ data: { cancelled: false, reason: 'has_successful_payment' }, error: null });

    const { POST } = await import('@/app/api/cron/expire-transfers/route');
    const res = await POST(new Request('http://x', { method: 'POST' }) as any);
    const body = await res.json();

    expect(mockRpc).toHaveBeenCalledWith('cancel_stale_order_atomic', { p_order_id: 'ord-1' });
    expect(mockSendOrEmail).not.toHaveBeenCalled();
    expect(mockResolveByChannelIdForBusiness).not.toHaveBeenCalled();
    expect(body.expired).toBe(0);
  });

  it('cancelled=true → expired=1, notification with channel A', async () => {
    vi.resetModules();
    const transfer = {
      id: 'xf-2', order_id: 'ord-2', booking_id: null,
      customer_phone: '+234900', business_id: 'biz-1',
      reference_code: 'WA-X2', metadata: { _inbound_channel_id: 'ch-a' },
      businesses: { name: 'TestBiz' },
    };

    mockFromHandler = (table: string) => {
      if (table === 'pending_transfers') {
        const c = chain();
        c.then = (r: any) => r({ data: [transfer], error: null });
        return c;
      }
      return chain();
    };
    mockRpc.mockResolvedValue({ data: { cancelled: true, stock_restored: true }, error: null });
    mockResolveByChannelIdForBusiness.mockResolvedValue({ sender: { sendText: mockSendText } });

    const { POST } = await import('@/app/api/cron/expire-transfers/route');
    const res = await POST(new Request('http://x', { method: 'POST' }) as any);
    const body = await res.json();

    expect(body.expired).toBe(1);
    // S6a: a bank-transfer notice may use the shop's left own number inside its receipt window.
    expect(mockResolveByChannelIdForBusiness).toHaveBeenCalledWith('ch-a', 'biz-1', { allowRetired: true });
    expect(mockResolveByBusinessId).not.toHaveBeenCalled();
  });
});

// ═══ 2+3. pending-transfers PATCH ═══

describe('R33-2: pending-transfers PATCH — exact channel A', () => {
  it('order-linked confirm: delegates to Payment Authority Stage 2→3 (Phase 2D)', async () => {
    vi.resetModules();
    const transfer = {
      id: 'xf-c1', order_id: 'ord-c1', booking_id: null, invoice_id: null,
      business_id: 'biz-1', customer_phone: '+234900', status: 'pending',
      metadata: { _inbound_channel_id: 'ch-a' }, reference_code: 'WA-C1',
      expected_amount: 500000, currency: 'NGN',
    };

    mockFromHandler = (table: string) => {
      if (table === 'pending_transfers') return chain(transfer);
      if (table === 'businesses') {
        const c = chain({ name: 'Biz', country_code: 'NG' });
        c.single = vi.fn().mockResolvedValue({ data: { name: 'Biz', country_code: 'NG' }, error: null });
        return c;
      }
      return chain();
    };
    mockRpc.mockResolvedValue({
      data: { confirmed: true, order_total: 5000, payment_id: 'pay-d1', inbound_channel_id: 'ch-a' },
      error: null,
    });

    // Phase 2D: Route delegates to resumeSuccessfulPaymentFinalization
    // Mock the authority module
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn().mockResolvedValue({ status: 'completed', retryable: false, stages: { providerPaid: true, businessFinalized: true, customerConfirmed: true } }),
    }));
    vi.doMock('@/lib/payments/process-success', () => ({
      processSuccessfulPayment: vi.fn().mockResolvedValue({ criticalSuccess: true }),
    }));
    vi.doMock('@/lib/payments/send-confirmation', () => ({
      sendProactiveConfirmation: vi.fn().mockResolvedValue({ status: 'completed' }),
    }));

    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-c1' }) });
    const body = await res.json();

    expect(body.status).toBe('confirmed');
    // Phase 2D: route no longer does direct channel resolution — delegated to Stage 3
    expect(mockResolveByBusinessId).not.toHaveBeenCalled();
  });

  it('order-linked reject: uses channel A from transfer.metadata', async () => {
    vi.resetModules();
    const transfer = {
      id: 'xf-r1', order_id: 'ord-r1', booking_id: null, invoice_id: null,
      business_id: 'biz-1', customer_phone: '+234900', status: 'pending',
      metadata: { _inbound_channel_id: 'ch-a' }, reference_code: 'WA-R1',
      expected_amount: 500000, currency: 'NGN',
    };

    mockFromHandler = (table: string) => {
      if (table === 'pending_transfers') return chain(transfer);
      if (table === 'businesses') {
        const c = chain({ name: 'Biz' });
        c.single = vi.fn().mockResolvedValue({ data: { name: 'Biz' }, error: null });
        return c;
      }
      return chain();
    };
    mockRpc.mockResolvedValue({ data: { rejected: true, reason: 'merchant_rejected' }, error: null });
    mockResolveByChannelIdForBusiness.mockResolvedValue({ sender: { sendText: mockSendText } });

    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'reject', reason: 'test', business_id: 'biz-1' }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-r1' }) });
    const body = await res.json();

    expect(body.status).toBe('rejected');
    // S6a: a bank-transfer notice may use the shop's left own number inside its receipt window.
    expect(mockResolveByChannelIdForBusiness).toHaveBeenCalledWith('ch-a', 'biz-1', { allowRetired: true });
    expect(mockResolveByBusinessId).not.toHaveBeenCalled();
  });

  it('non-order confirm: uses atomic RPC and resolveByBusinessId for notification', async () => {
    vi.resetModules();
    // #1813: a linked booking now gets its card confirmation through Stage 3; the plain notice
    // (and this channel choice) remains for a transfer linked to nothing.
    const transfer = {
      id: 'xf-no', order_id: null, booking_id: null, invoice_id: null,
      business_id: 'biz-1', customer_phone: '+234900', customer_name: 'Test',
      status: 'pending', metadata: {}, reference_code: 'WA-NO',
      expected_amount: 100000, currency: 'NGN', proof_type: null,
    };

    mockFromHandler = (table: string) => {
      if (table === 'pending_transfers') return chain(transfer);
      if (table === 'businesses') {
        const c = chain({ name: 'Biz', country_code: 'NG' });
        c.single = vi.fn().mockResolvedValue({ data: { name: 'Biz', country_code: 'NG' }, error: null });
        return c;
      }
      return chain();
    };
    // M475: non-order confirm now uses confirm_nonorder_transfer_atomic RPC
    mockRpc.mockResolvedValue({
      data: { confirmed: true, payment_id: 'pay-no1', entity_type: 'standalone', approved: true, amount_major: 1000 },
      error: null,
    });
    mockResolveByBusinessId.mockResolvedValue({ sender: { sendText: mockSendText } });

    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-no' }) });
    const body = await res.json();

    expect(body.status).toBe('confirmed');
    expect(body.approved).toBe(true);
    expect(mockResolveByBusinessId).toHaveBeenCalled();
    expect(mockResolveByChannelIdForBusiness).not.toHaveBeenCalled();
  });
});

// ═══ 3. Retry guard regression tests ═══

describe('R33-3: confirmed-transfer retry order-status guard', () => {
  const confirmedTransfer = {
    id: 'xf-retry', order_id: 'ord-retry', booking_id: null, invoice_id: null,
    business_id: 'biz-1', customer_phone: '+234900', status: 'confirmed',
    metadata: {}, reference_code: 'WA-RT', expected_amount: 500000, currency: 'NGN',
  };
  const directPayment = {
    id: 'pay-retry', metadata: { _direct_transfer: true, pending_transfer_id: 'xf-retry' },
    payment_authority_version: 1,
  };

  function setupRetryMocks(
    orderStatus: string | null,
    opts: { orderError?: boolean; orderMissing?: boolean } = {},
  ) {
    vi.resetModules();
    mockFromHandler = (table: string) => {
      if (table === 'pending_transfers') return chain(confirmedTransfer);
      if (table === 'businesses') {
        const c = chain({ name: 'Biz', country_code: 'NG', subscription_tier: 'growth' });
        c.single = vi.fn().mockResolvedValue({ data: { name: 'Biz', country_code: 'NG', subscription_tier: 'growth' }, error: null });
        return c;
      }
      if (table === 'payments') {
        const c = chain();
        c.not = vi.fn(() => c);
        c.then = (resolve: any) => resolve({ data: [directPayment], error: null });
        return c;
      }
      if (table === 'orders') {
        const c = chain();
        c.single = vi.fn().mockResolvedValue(
          opts.orderError
            ? { data: null, error: { message: 'db error', code: '42P01' } }
            : opts.orderMissing
              // Supabase .single() returns PGRST116 error when no rows match
              ? { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' } }
              : { data: orderStatus ? { status: orderStatus, business_id: 'biz-1' } : null, error: null }
        );
        return c;
      }
      return chain();
    };
  }

  it('paid_pending_approval → deferred, no finalization', async () => {
    setupRetryMocks('paid_pending_approval');
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn(),
    }));
    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-retry' }) });
    const body = await res.json();
    expect(body.finalization_status).toBe('deferred');
    const authority = await import('@/lib/payments/authority');
    expect(authority.resumeSuccessfulPaymentFinalization).not.toHaveBeenCalled();
  });

  it('cancelled order → 409, no finalization', async () => {
    setupRetryMocks('cancelled');
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn(),
    }));
    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-retry' }) });
    expect(res.status).toBe(409);
    const authority = await import('@/lib/payments/authority');
    expect(authority.resumeSuccessfulPaymentFinalization).not.toHaveBeenCalled();
  });

  it('order lookup error → 500, no finalization', async () => {
    setupRetryMocks(null, { orderError: true });
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn(),
    }));
    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-retry' }) });
    expect(res.status).toBe(500);
    const authority = await import('@/lib/payments/authority');
    expect(authority.resumeSuccessfulPaymentFinalization).not.toHaveBeenCalled();
  });

  it('confirmed order → allows retry finalization', async () => {
    setupRetryMocks('confirmed');
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn().mockResolvedValue({ status: 'completed' }),
    }));
    vi.doMock('@/lib/payments/process-success', () => ({
      processSuccessfulPayment: vi.fn().mockResolvedValue({ criticalSuccess: true }),
    }));
    vi.doMock('@/lib/payments/send-confirmation', () => ({
      sendProactiveConfirmation: vi.fn().mockResolvedValue({ status: 'completed' }),
    }));
    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-retry' }) });
    const body = await res.json();
    expect(body.finalization_status).toBe('completed');
    const authority = await import('@/lib/payments/authority');
    expect(authority.resumeSuccessfulPaymentFinalization).toHaveBeenCalled();
  });

  it('missing order (null data, no error) → 500, no finalization', async () => {
    setupRetryMocks(null, { orderMissing: true });
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn(),
    }));
    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-retry' }) });
    expect(res.status).toBe(500);
    const authority = await import('@/lib/payments/authority');
    expect(authority.resumeSuccessfulPaymentFinalization).not.toHaveBeenCalled();
  });

  it('processing order → allows retry (post-approval state)', async () => {
    setupRetryMocks('processing');
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn().mockResolvedValue({ status: 'completed' }),
    }));
    vi.doMock('@/lib/payments/process-success', () => ({
      processSuccessfulPayment: vi.fn().mockResolvedValue({ criticalSuccess: true }),
    }));
    vi.doMock('@/lib/payments/send-confirmation', () => ({
      sendProactiveConfirmation: vi.fn().mockResolvedValue({ status: 'completed' }),
    }));
    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-retry' }) });
    const body = await res.json();
    expect(body.finalization_status).toBe('completed');
    const authority = await import('@/lib/payments/authority');
    expect(authority.resumeSuccessfulPaymentFinalization).toHaveBeenCalled();
  });

  it('pending order → 409, no finalization (pre-payment state)', async () => {
    setupRetryMocks('pending');
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn(),
    }));
    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-retry' }) });
    expect(res.status).toBe(409);
    const authority = await import('@/lib/payments/authority');
    expect(authority.resumeSuccessfulPaymentFinalization).not.toHaveBeenCalled();
  });

  it('cross-business order (missing due to business_id filter) → 500, no finalization', async () => {
    // .single() with business_id mismatch returns PGRST116 (no rows) — same as missing
    setupRetryMocks(null, { orderMissing: true });
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn(),
    }));
    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-retry' }) });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain('Order not found');
    const authority = await import('@/lib/payments/authority');
    expect(authority.resumeSuccessfulPaymentFinalization).not.toHaveBeenCalled();
  });

  it('unknown/future status → 409, fail closed (allowlist enforced)', async () => {
    setupRetryMocks('some_unknown_future_status');
    vi.doMock('@/lib/payments/authority', () => ({
      resumeSuccessfulPaymentFinalization: vi.fn(),
    }));
    const { PATCH } = await import('@/app/api/dashboard/pending-transfers/[id]/route');
    const req = new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: 'biz-1', approve_fulfillment: true }),
      headers: { 'Content-Type': 'application/json' },
    });
    const res = await PATCH(req as any, { params: Promise.resolve({ id: 'xf-retry' }) });
    expect(res.status).toBe(409);
    const authority = await import('@/lib/payments/authority');
    expect(authority.resumeSuccessfulPaymentFinalization).not.toHaveBeenCalled();
  });
});
