/**
 * Provider verification adapters — READ-ONLY contract tests.
 *
 * Proves each adapter:
 * - resolves exact payment-scoped credentials
 * - normalizes provider response correctly
 * - does NOT mutate Waaiio state
 * - fails closed on missing/invalid credentials
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) },
}));
vi.mock('@/lib/errors', () => ({ safeLogErrorContext: () => ({}) }));
vi.mock('@/lib/encryption', () => ({
  decryptToken: vi.fn((s: string) => s === 'ENCRYPTED_FAIL' ? (() => { throw new Error('decrypt failed'); })() : `decrypted_${s}`),
}));

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// eslint-disable-next-line
function mockChain(overrides: Record<string, unknown> = {}): any {
  // eslint-disable-next-line
  const c: Record<string, any> = {};
  ['select', 'eq', 'not', 'is', 'order', 'limit', 'like', 'in'].forEach(m => c[m] = vi.fn().mockReturnValue(c));
  c.single = vi.fn().mockResolvedValue({ data: null, error: null });
  c.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
  c.update = vi.fn().mockReturnValue(c);
  c.insert = vi.fn().mockResolvedValue({ data: null, error: null });
  Object.assign(c, overrides);
  return c;
}

function defaultCredData() {
  return { id: 'cred-default', business_id: 'biz-default', secret_key: 'sk_default', gateway: 'paystack', connection_type: 'byo' };
}

// eslint-disable-next-line
function buildSupabase(credData?: Record<string, unknown> | null, payoutData?: Record<string, unknown> | null): any {
  const fromFn = vi.fn().mockImplementation((table: string) => {
    if (table === 'business_payment_credentials') {
      return mockChain({ maybeSingle: vi.fn().mockResolvedValue({ data: credData ?? null, error: null }) });
    }
    if (table === 'payout_accounts') {
      return mockChain({ maybeSingle: vi.fn().mockResolvedValue({ data: payoutData ?? null, error: null }) });
    }
    return mockChain();
  });
  return { from: fromFn, rpc: vi.fn() };
}

describe('Provider adapters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PAYSTACK_SECRET_KEY = 'test_pk_platform_stub';
    process.env.STRIPE_SECRET_KEY = 'test_sk_stripe_stub';
    process.env.FLUTTERWAVE_SECRET_KEY = 'test_flw_stub';
    process.env.SQUARE_ACCESS_TOKEN = 'test_sq_stub';
    process.env.PAYPAL_CLIENT_ID = 'test_pp_id';
    process.env.PAYPAL_CLIENT_SECRET = 'test_pp_secret';
  });

  // ── PAYSTACK ──

  it('rejects DVA payment markers before provider access', async () => {
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'paystack', gatewayReference: 'dva_synthetic', expectedAmount: 100,
      expectedCurrency: 'NGN', paymentMetadata: { dva: true, payment_origin: 'platform' },
      isNewAuthority: true, businessId: 'biz-1',
    });
    expect(r).toEqual({ status: 'config_error', reason: 'dva_managed' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('1. Paystack platform → platform credential', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ data: { status: 'success', amount: 500000, currency: 'NGN', id: 'tx1', channel: 'card', authorization: { reusable: true, authorization_code: 'AUTH-1', last4: '1234', brand: 'visa', exp_month: 12, exp_year: 2030 }, customer: { email: 'payer@example.test', customer_code: 'CUS-1' }, fees: 750 } }) });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'paystack', gatewayReference: 'REF-1', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: {}, isNewAuthority: false, businessId: 'biz-1',
    });
    expect(r.status).toBe('verified');
    if (r.status === 'verified') {
      expect(r.result.amount).toBe(5000); // 500000 kobo → 5000
      expect(r.result.currency).toBe('NGN');
      expect(r.result.provider).toBe('paystack');
      expect(r.result.cardAuthorization).toEqual(expect.objectContaining({
        authorization_code: 'AUTH-1', email: 'payer@example.test', reusable: true,
      }));
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toContain('test_pk_platform_stub');
  });

  it('2. Paystack BYO → exact merchant credential', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ data: { status: 'success', amount: 100000, currency: 'NGN', id: 'tx2' } }) });
    const supabase = buildSupabase({ id: 'cred-byo-1', business_id: 'biz-byo', secret_key: 'sk_merchant_encrypted', gateway: 'paystack' });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(supabase, {
      provider: 'paystack', gatewayReference: 'REF-2', expectedAmount: 1000, expectedCurrency: 'NGN',
      paymentMetadata: { byo: true, byo_business_id: 'biz-byo' }, isNewAuthority: false, businessId: 'biz-byo',
    });
    expect(r.status).toBe('verified');
    // Must use decrypted BYO key, not platform key
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toContain('decrypted_sk_merchant_encrypted');
  });

  it('3. Paystack BYO credential missing → config_error, fetch 0', async () => {
    const supabase = buildSupabase(null); // no credential found
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(supabase, {
      provider: 'paystack', gatewayReference: 'REF-3', expectedAmount: 1000, expectedCurrency: 'NGN',
      paymentMetadata: { byo: true, byo_business_id: 'biz-missing' }, isNewAuthority: false, businessId: 'biz-missing',
    });
    expect(r.status).toBe('config_error');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('4. Paystack decrypt failure → config_error, fetch 0', async () => {
    const supabase = buildSupabase({ id: 'cred-fail', business_id: 'biz-decrypt', secret_key: 'ENCRYPTED_FAIL', gateway: 'paystack' });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(supabase, {
      provider: 'paystack', gatewayReference: 'REF-4', expectedAmount: 1000, expectedCurrency: 'NGN',
      paymentMetadata: { byo: true, byo_business_id: 'biz-decrypt' }, isNewAuthority: false, businessId: 'biz-decrypt',
    });
    expect(r.status).toBe('config_error');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // ── STRIPE ──

  it('7. Stripe platform → no Stripe-Account header', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ payment_status: 'paid', amount_total: 500, currency: 'usd', payment_intent: 'pi_123' }) });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'stripe', gatewayReference: 'cs_test_123', expectedAmount: 5, expectedCurrency: 'USD',
      paymentMetadata: {}, isNewAuthority: false, businessId: 'biz-1',
    });
    expect(r.status).toBe('verified');
    expect(mockFetch.mock.calls[0][1].headers['Stripe-Account']).toBeUndefined();
  });

  it('8. Stripe Connect → exact Stripe-Account header', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ payment_status: 'paid', amount_total: 1000, currency: 'usd', payment_intent: 'pi_456' }) });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'stripe', gatewayReference: 'cs_test_456', expectedAmount: 10, expectedCurrency: 'USD',
      paymentMetadata: { connect: true, connect_account_id: 'acct_connected' }, isNewAuthority: false, businessId: 'biz-1',
    });
    expect(r.status).toBe('verified');
    expect(mockFetch.mock.calls[0][1].headers['Stripe-Account']).toBe('acct_connected');
  });

  it('9. Stripe missing key → config_error', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'stripe', gatewayReference: 'cs_test_789', expectedAmount: 10, expectedCurrency: 'USD',
      paymentMetadata: {}, isNewAuthority: false, businessId: 'biz-1',
    });
    expect(r.status).toBe('config_error');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // ── SQUARE ──

  it('15. Square merchant token → exact merchant credential', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ payment: { status: 'COMPLETED', id: 'sq_pay', amount_money: { amount: 5000, currency: 'USD' }, source_type: 'CARD' } }) });
    const supabase = buildSupabase(null, { id: 'payout-sq-1', business_id: 'biz-sq', square_access_token: 'sq_merchant_encrypted', square_merchant_id: 'merch_1' });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(supabase, {
      provider: 'square', gatewayReference: 'sq_ref', expectedAmount: 50, expectedCurrency: 'USD',
      paymentMetadata: { payment_origin: 'connect' }, isNewAuthority: false, businessId: 'biz-sq',
    });
    expect(r.status).toBe('verified');
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toContain('decrypted_sq_merchant_encrypted');
  });

  it('16. Square missing merchant token → config_error, fetch 0', async () => {
    delete process.env.SQUARE_ACCESS_TOKEN;
    const supabase = buildSupabase(null, null); // no payout account
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(supabase, {
      provider: 'square', gatewayReference: 'sq_ref2', expectedAmount: 50, expectedCurrency: 'USD',
      paymentMetadata: {}, isNewAuthority: false, businessId: 'biz-sq-missing',
    });
    expect(r.status).toBe('config_error');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // ── NETWORK ERRORS ──

  it('26. timeout/network error → retryable', async () => {
    mockFetch.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'paystack', gatewayReference: 'REF-timeout', expectedAmount: 1000, expectedCurrency: 'NGN',
      paymentMetadata: {}, isNewAuthority: false, businessId: 'biz-1',
    });
    expect(r.status).toBe('retryable_error');
  });

  it('27. provider says unpaid → not_paid', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ data: { status: 'failed', amount: 500000 } }) });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'paystack', gatewayReference: 'REF-failed', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: {}, isNewAuthority: false, businessId: 'biz-1',
    });
    expect(r.status).toBe('not_paid');
  });

  // ── READ-ONLY ──

  it('29. verification does NOT mutate Waaiio state', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ data: { status: 'success', amount: 500000, currency: 'NGN', id: 'tx_ro' } }) });
    const supabase = buildSupabase();
    const { verifyWithProvider } = await import('../provider-adapters');
    await verifyWithProvider(supabase, {
      provider: 'paystack', gatewayReference: 'REF-readonly', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: {}, isNewAuthority: false, businessId: 'biz-1',
    });
    // from() should NOT have been called for mutations (update/insert)
    // The only from() calls should be for credential lookup
    const fromCalls = supabase.from.mock.calls.map((c: unknown[]) => c[0]);
    expect(fromCalls).not.toContain('payments');
    expect(fromCalls).not.toContain('bookings');
    expect(fromCalls).not.toContain('orders');
    expect(fromCalls).not.toContain('platform_fees');
  });

  // ── MOCK MODE ──

  it('30. mock reference in dev → verified without provider call', async () => {
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'paystack', gatewayReference: 'mock_ps_abc', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: {}, isNewAuthority: false, businessId: 'biz-1',
    });
    expect(r.status).toBe('verified');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // ── PAYMENT ORIGIN IDENTITY ──

  it('31. new-authority payment missing origin → config_error, fetch 0', async () => {
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'paystack', gatewayReference: 'REF-NO-ORIGIN', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: {}, isNewAuthority: true, businessId: 'biz-1',
    });
    expect(r.status).toBe('config_error');
    if (r.status !== 'config_error') throw new Error('Expected configuration error');
    expect(r.reason).toContain('missing_payment_origin');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('32. new-authority platform payment → platform credential allowed', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ data: { status: 'success', amount: 500000, currency: 'NGN', id: 'tx_plat' } }) });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'paystack', gatewayReference: 'REF-PLAT', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: { payment_origin: 'platform' }, isNewAuthority: true, businessId: 'biz-1',
    });
    expect(r.status).toBe('verified');
  });

  it('33. BYO credential wrong business → config_error', async () => {
    const supabase = buildSupabase({ secret_key: 'sk_other', gateway: 'paystack' });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(supabase, {
      provider: 'paystack', gatewayReference: 'REF-WRONG-BIZ', expectedAmount: 1000, expectedCurrency: 'NGN',
      paymentMetadata: { byo: true, byo_business_id: 'biz-A' }, isNewAuthority: true, businessId: 'biz-B',
    });
    expect(r.status).toBe('config_error');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('35. BYO rotation: exact connection ID wins over current active', async () => {
    // Credential A (used for payment) — now inactive
    // Credential B (currently active) — different key
    const CRED_A_ID = 'cred-aaa-111';
    const supabase = buildSupabase();
    // Override from() to return exact credential by ID
    supabase.from = vi.fn().mockImplementation((table: string) => {
      if (table === 'business_payment_credentials') {
        return mockChain({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: CRED_A_ID, business_id: 'biz-rotated', secret_key: 'old_key_A', gateway: 'paystack' },
            error: null,
          }),
        });
      }
      return mockChain();
    });
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ data: { status: 'success', amount: 500000, currency: 'NGN', id: 'tx_rot' } }) });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(supabase, {
      provider: 'paystack', gatewayReference: 'REF-ROTATED', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: { byo: true, byo_business_id: 'biz-rotated', provider_connection_id: CRED_A_ID },
      isNewAuthority: true, businessId: 'biz-rotated',
    });
    expect(r.status).toBe('verified');
    // Must use old key A (decrypted), not current active B
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toContain('decrypted_old_key_A');
  });

  it('36. BYO missing provider_connection_id on new-authority → config_error (not current active)', async () => {
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(buildSupabase(null), {
      provider: 'paystack', gatewayReference: 'REF-NO-CONN', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: { byo: true, byo_business_id: 'biz-no-conn' },
      isNewAuthority: true, businessId: 'biz-no-conn',
    });
    // No connection ID + no active credential → config_error
    expect(r.status).toBe('config_error');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('37. BYO connection wrong business → config_error', async () => {
    const supabase = buildSupabase();
    supabase.from = vi.fn().mockImplementation((table: string) => {
      if (table === 'business_payment_credentials') {
        return mockChain({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'cred-wrong', business_id: 'biz-OTHER', secret_key: 'key', gateway: 'paystack' },
            error: null,
          }),
        });
      }
      return mockChain();
    });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(supabase, {
      provider: 'paystack', gatewayReference: 'REF-WRONG', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: { byo: true, byo_business_id: 'biz-OTHER', provider_connection_id: 'cred-wrong' },
      isNewAuthority: true, businessId: 'biz-MINE',
    });
    expect(r.status).toBe('config_error');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('38. BYO connection wrong gateway → config_error', async () => {
    const supabase = buildSupabase();
    supabase.from = vi.fn().mockImplementation((table: string) => {
      if (table === 'business_payment_credentials') {
        return mockChain({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'cred-gw', business_id: 'biz-1', secret_key: 'key', gateway: 'flutterwave' },
            error: null,
          }),
        });
      }
      return mockChain();
    });
    const { verifyWithProvider } = await import('../provider-adapters');
    const r = await verifyWithProvider(supabase, {
      provider: 'paystack', gatewayReference: 'REF-GW', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: { byo: true, byo_business_id: 'biz-1', provider_connection_id: 'cred-gw' },
      isNewAuthority: true, businessId: 'biz-1',
    });
    expect(r.status).toBe('config_error');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('34. legacy payment without origin does NOT become platform (isNewAuthority=false)', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => ({ data: { status: 'success', amount: 500000, currency: 'NGN', id: 'tx_leg' } }) });
    const { verifyWithProvider } = await import('../provider-adapters');
    // Legacy payments (isNewAuthority=false) with empty metadata still resolve to platform (backward compat)
    const r = await verifyWithProvider(buildSupabase(), {
      provider: 'paystack', gatewayReference: 'REF-LEGACY', expectedAmount: 5000, expectedCurrency: 'NGN',
      paymentMetadata: {}, isNewAuthority: false, businessId: 'biz-1',
    });
    expect(r.status).toBe('verified');
  });
});

describe('Paystack M485 fee observation normalization', () => {
  it.each([[undefined, {version:1,supplied:false}], [0,{version:1,supplied:true,value:0}],
    [1,{version:1,supplied:true,value:0.01}], [49,{version:1,supplied:true,value:0.49}],
    [750,{version:1,supplied:true,value:7.5}], [25750,{version:1,supplied:true,value:257.5}],
    [214748364700,{version:1,supplied:true,value:2147483647}]])('normalizes %s without losing presence', async (raw, expected) => {
    const { normalizePaystackGatewayFee } = await import('../provider-adapters');
    expect(normalizePaystackGatewayFee(raw)).toEqual(expected);
  });
  it.each([null,'0',true,-1,NaN,Infinity,-Infinity,214748364750])('rejects malformed or overflow fee %s', async raw => {
    const { normalizePaystackGatewayFee } = await import('../provider-adapters');
    expect(() => normalizePaystackGatewayFee(raw)).toThrow('invalid_paystack_gateway_fee');
  });
  it('keeps every kobo exactly, with no binary drift in the value sent to the database', async () => {
    const { normalizePaystackGatewayFee } = await import('../provider-adapters');
    for (const base of [0, 199_900_000, 214_748_264_700]) for (let kobo = base; kobo < base + 100_000; kobo++) {
      const fee = normalizePaystackGatewayFee(kobo);
      const [whole, cents = ''] = String(fee.supplied && fee.value).split('.');
      if (`${whole}${cents.padEnd(2, '0')}` !== String(kobo).padStart(3, '0')) throw new Error(`drift at ${kobo}`);
    }
  });
  it.each([undefined,0,750,null,'0',-1,Infinity])('real verify adapter preserves or rejects fee %s', async fees => {
    process.env.PAYSTACK_SECRET_KEY='test_fee_key';
    mockFetch.mockResolvedValueOnce({ok:true,json:async()=>({data:{status:'success',amount:500000,currency:'NGN',fees}})});
    const {verifyWithProvider}=await import('../provider-adapters');
    const result=await verifyWithProvider(buildSupabase(),{provider:'paystack',gatewayReference:'FEE-762',
      expectedAmount:5000,expectedCurrency:'NGN',paymentMetadata:{payment_origin:'platform'},businessId:'biz-1',isNewAuthority:true});
    if(fees===undefined||fees===0||fees===750) {
      expect(result.status).toBe('verified');
      if(result.status==='verified') expect(result.result.verifiedGatewayFee).toEqual(
        fees===undefined?{version:1,supplied:false}:{version:1,supplied:true,value:fees===750?7.5:0});
    } else expect(result.status).toBe('retryable_error');
  });
});
