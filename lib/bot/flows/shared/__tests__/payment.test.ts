import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock all external dependencies
vi.mock('@/lib/payments/factory', () => ({
  getPaymentGateway: vi.fn(),
  getPaymentGatewayByName: vi.fn(),
}));

vi.mock('@/lib/countries', () => ({
  getCountry: vi.fn().mockReturnValue({ currency_code: 'NGN' }),
}));

vi.mock('@/lib/constants', () => ({
  calculatePlatformFee: vi.fn().mockReturnValue({ feePercentage: 2.0, feeFlat: 0, feeTotal: 200 }),
  getPaymentGatewayForCountry: vi.fn().mockReturnValue('paystack'),
}));

vi.mock('@/lib/payments/gateway-resolver', () => ({
  resolveBusinessGateway: vi.fn().mockResolvedValue({ gateway: 'paystack', currency: 'NGN', source: 'country_default' }),
  resolveCountryGateway: vi.fn().mockResolvedValue({ gateway: 'paystack', currency: 'NGN', source: 'country_default' }),
  reconcileNullGateways: vi.fn().mockResolvedValue({ updated: 0, errors: [] }),
}));

import { initializePayment } from '../payment';
import { getPaymentGateway, getPaymentGatewayByName } from '@/lib/payments/factory';

const mockGetGateway = getPaymentGateway as ReturnType<typeof vi.fn>;
const mockGetGatewayByName = getPaymentGatewayByName as ReturnType<typeof vi.fn>;

function createMockGateway(result: { url: string; reference: string } | null = { url: 'https://checkout.paystack.com/abc123', reference: 'REF-20260509-ABC12345' }) {
  return {
    name: 'paystack',
    initializePayment: vi.fn().mockResolvedValue(result),
    verifyPayment: vi.fn().mockResolvedValue(true),
    refundPayment: vi.fn(),
  };
}

/**
 * Query-intent-aware Supabase mock for initializePayment tests.
 * Each from() call creates a query that tracks predicates.
 * maybeSingle() returns data based on query intent, not call position.
 */
function createMockSupabase(overrides: Record<string, unknown> = {}) {
  function createQuery(table: string) {
    const predicates = new Map<string, string>();
    const q: Record<string, unknown> = {};
    // Chainable methods that record predicates
    for (const m of ['select', 'not', 'order', 'limit', 'in', 'neq', 'is']) {
      q[m] = vi.fn().mockReturnValue(q);
    }
    q.eq = vi.fn().mockImplementation((col: string, val: unknown) => {
      predicates.set(`eq:${col}`, String(val));
      return q;
    });
    q.like = vi.fn().mockImplementation((col: string, val: unknown) => {
      predicates.set(`like:${col}`, String(val));
      return q;
    });
    q.single = vi.fn().mockResolvedValue({ data: null, error: null });
    q.maybeSingle = vi.fn().mockImplementation(() => {
      if (table === 'payments') {
        // A. Quarantine query: has like:gateway_status → no quarantined payments
        if (predicates.has('like:gateway_status')) {
          return Promise.resolve({ data: null, error: null });
        }
        // B. Pending reuse: has eq:status=pending → no matching pending payment
        if (predicates.get('eq:status') === 'pending') {
          return Promise.resolve({ data: null, error: null });
        }
        // C. Identity lookup: has eq:gateway_reference → return mock payment record
        if (predicates.has('eq:gateway_reference')) {
          return Promise.resolve({ data: { id: '11111111-1111-4111-8111-111111111111', metadata: {} }, error: null });
        }
      }
      return Promise.resolve({ data: null, error: null });
    });
    q.update = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        is: vi.fn().mockResolvedValue({ data: null, error: null }),
        neq: vi.fn().mockResolvedValue({ data: null, error: null }),
      }),
    });
    q.insert = vi.fn().mockResolvedValue({ data: null, error: null });
    return q;
  }

  return {
    from: vi.fn((table: string) => {
      // Per-request country payment config resolution — return NG defaults
      if (table === 'countries') {
        const cq: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'not', 'order', 'limit', 'in', 'neq', 'is', 'like']) {
          cq[m] = vi.fn().mockReturnValue(cq);
        }
        cq.single = vi.fn().mockResolvedValue({ data: { payment_gateway: 'paystack', currency_code: 'NGN' }, error: null });
        cq.maybeSingle = vi.fn().mockResolvedValue({ data: { payment_gateway: 'paystack', currency_code: 'NGN' }, error: null });
        return cq;
      }
      const q = createQuery(table);
      // Apply any test-specific overrides
      Object.assign(q, overrides);
      return q;
    }),
  };
}

describe('initializePayment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'https://www.waaiio.com';
  });

  it('initializes payment with correct parameters via Paystack', async () => {
    const gateway = createMockGateway();
    mockGetGateway.mockReturnValue(gateway);
    mockGetGatewayByName.mockReturnValue(gateway);

    const supabase = createMockSupabase();

    const result = await initializePayment(supabase as any, {
      bookingId: 'book-1',
      userId: 'user-1',
      amount: 5000,
      referenceCode: 'REF-001',
      businessName: 'Test Biz',
      phone: '+2341234567890',
      countryCode: 'NG',
    });

    expect(result).not.toBeNull();
    expect(result!.reference).toBe('REF-20260509-ABC12345');
    // URL should be shortened
    expect(result!.url).toContain('waaiio.com/api/pay?ref=');
    expect(gateway.initializePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 5000,
        currency: 'NGN',
        referenceCode: 'REF-001',
        bookingId: 'book-1',
      }),
    );
  });

  it('uses canonical gateway resolver (not gatewayOverride)', async () => {
    // #493: initializePayment now uses the canonical resolver.
    // The resolver mock returns 'paystack' by default.
    const gateway = createMockGateway();
    mockGetGatewayByName.mockReturnValue(gateway);

    const supabase = createMockSupabase();

    const result = await initializePayment(supabase as any, {
      userId: 'user-1',
      amount: 3000,
      referenceCode: 'REF-002',
      businessName: 'Test Biz',
      phone: '+2341234567890',
      countryCode: 'NG',
    });

    expect(result).not.toBeNull();
    // Resolver returns 'paystack', so getPaymentGatewayByName is called with 'paystack'
    expect(mockGetGatewayByName).toHaveBeenCalledWith('paystack');
  });

  it('returns null when gateway throws', async () => {
    const throwingGw = {
      name: 'paystack',
      initializePayment: vi.fn().mockRejectedValue(new Error('Gateway down')),
    };
    mockGetGateway.mockReturnValue(throwingGw);
    mockGetGatewayByName.mockReturnValue(throwingGw);

    const supabase = createMockSupabase();

    const result = await initializePayment(supabase as any, {
      userId: 'user-1',
      amount: 5000,
      referenceCode: 'REF-003',
      businessName: 'Test Biz',
      phone: '+2341234567890',
    });

    expect(result).toBeNull();
  });

  it('returns null when gateway returns null', async () => {
    const gateway = createMockGateway(null);
    mockGetGateway.mockReturnValue(gateway);
    mockGetGatewayByName.mockReturnValue(gateway);

    const supabase = createMockSupabase();

    const result = await initializePayment(supabase as any, {
      userId: 'user-1',
      amount: 5000,
      referenceCode: 'REF-004',
      businessName: 'Test Biz',
      phone: '+2341234567890',
    });

    expect(result).toBeNull();
  });

  it('shortens the checkout URL using the payment id', async () => {
    const gateway = createMockGateway({
      url: 'https://checkout.paystack.com/very-long-checkout-id',
      reference: 'REF-20260509-ABCDEFGH',
    });
    mockGetGateway.mockReturnValue(gateway);
    mockGetGatewayByName.mockReturnValue(gateway);

    const supabase = createMockSupabase();

    const result = await initializePayment(supabase as any, {
      userId: 'user-1',
      amount: 5000,
      referenceCode: 'REF-005',
      businessName: 'Test Biz',
      phone: '+2341234567890',
    });

    expect(result).not.toBeNull();
    expect(result!.url).toBe('https://www.waaiio.com/api/pay?ref=0WCfTognyye34UJm92NqYz');
  });

  it('links payment to campaign for donations', async () => {
    const gateway = createMockGateway();
    mockGetGateway.mockReturnValue(gateway);
    mockGetGatewayByName.mockReturnValue(gateway);

    const updateFn = vi.fn().mockReturnValue({
      eq: vi.fn().mockResolvedValue({ data: null }),
    });
    const insertFn = vi.fn().mockResolvedValue({ data: null });
    // Deep proxy mock that handles any Supabase chain and returns { data: null, error: null }
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'countries') {
          const cq: Record<string, unknown> = {};
          for (const m of ['select', 'eq', 'not', 'order', 'limit', 'in', 'neq', 'is', 'like']) {
            cq[m] = vi.fn().mockReturnValue(cq);
          }
          cq.single = vi.fn().mockResolvedValue({ data: { payment_gateway: 'paystack', currency_code: 'NGN' }, error: null });
          cq.maybeSingle = vi.fn().mockResolvedValue({ data: { payment_gateway: 'paystack', currency_code: 'NGN' }, error: null });
          return cq;
        }
        if (table === 'campaign_donations') {
          return { insert: insertFn };
        }
        const chainProxy: Record<string, unknown> = {};
        const makeProxy = (): Record<string, unknown> => new Proxy(chainProxy, {
          get(_, prop: string) {
            if (prop === 'single' || prop === 'maybeSingle') {
              return vi.fn().mockResolvedValue({ data: null, error: null });
            }
            if (prop === 'then') {
              return (resolve: (v: unknown) => void) => resolve({ data: null, error: null });
            }
            if (prop === 'update') return updateFn;
            if (prop === 'insert') return insertFn;
            return vi.fn((..._args: unknown[]) => makeProxy());
          },
        });
        return makeProxy();
      }),
    };

    await initializePayment(supabase as any, {
      userId: 'user-1',
      amount: 2000,
      referenceCode: 'REF-006',
      businessName: 'Test Biz',
      phone: '+2341234567890',
      campaignId: 'campaign-1',
      businessId: 'biz-1',
      donorName: 'John',
    });

    // Should have queried business_payment_credentials (part of the flow)
    expect(supabase.from).toHaveBeenCalledWith('business_payment_credentials');
  });

  it('defaults to NG country code when none provided', async () => {
    const gateway = createMockGateway();
    mockGetGateway.mockReturnValue(gateway);
    mockGetGatewayByName.mockReturnValue(gateway);

    const supabase = createMockSupabase();

    await initializePayment(supabase as any, {
      userId: 'user-1',
      amount: 5000,
      referenceCode: 'REF-007',
      businessName: 'Test Biz',
      phone: '+2341234567890',
      // No countryCode provided
    });

    expect(gateway.initializePayment).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'NGN' }),
    );
  });
});
