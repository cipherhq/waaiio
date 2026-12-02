import { beforeEach as beforeChannelAdmissionFixture, vi as channelAdmissionFixture } from 'vitest';
// Existing enabled-operation behavior remains covered explicitly.
beforeChannelAdmissionFixture(() => channelAdmissionFixture.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true'));
/**
 * Route Handler Redaction Tests
 *
 * These tests import and invoke the actual route handlers with mocked
 * dependencies, asserting that:
 * - Response bodies and status codes are preserved exactly
 * - Continuation and non-fatal behavior remains unchanged
 * - Captured logs contain no sensitive values
 * - No raw error objects are emitted to the logger
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Shared log capture ──

let capturedErrors: string[] = [];
let capturedLogs: string[] = [];

function captureAll(...args: unknown[]): void {
  capturedLogs.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' '));
}

function captureErrors(...args: unknown[]): void {
  const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
  capturedErrors.push(line);
  capturedLogs.push(line);
}

// ── Helpers ──

function assertNoSensitiveData(lines: string[], sensitiveValues: string[]) {
  for (const line of lines) {
    for (const val of sensitiveValues) {
      expect(line).not.toContain(val);
    }
  }
}

// ═══════════════════════════════════════════════════════════
// Square Callback Route Handler Tests
// ═══════════════════════════════════════════════════════════

describe('Square-callback route handler', () => {
  beforeEach(() => {
    capturedErrors = [];
    capturedLogs = [];
    vi.restoreAllMocks();
    vi.resetModules();

    process.env.SQUARE_OAUTH_APP_ID = 'sq-app-id';
    process.env.SQUARE_OAUTH_APP_SECRET = 'sq-secret';
    process.env.SQUARE_ENVIRONMENT = 'sandbox';
    process.env.NEXT_PUBLIC_APP_URL = 'https://test.waaiio.com';
    process.env.ENABLE_SQUARE_CONNECT = 'true';

    vi.spyOn(console, 'error').mockImplementation(captureErrors);
    vi.spyOn(console, 'log').mockImplementation(captureAll);
    vi.spyOn(console, 'warn').mockImplementation(captureAll);
  });

  afterEach(() => {
    delete process.env.SQUARE_OAUTH_APP_ID;
    delete process.env.SQUARE_OAUTH_APP_SECRET;
    delete process.env.SQUARE_ENVIRONMENT;
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.ENABLE_SQUARE_CONNECT;
    vi.unstubAllGlobals();
  });

  function mockCallbackRequest(params: Record<string, string>): Request {
    const url = new URL('https://test.waaiio.com/api/payouts/square-callback');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return new Request(url.toString(), { method: 'GET' });
  }

  function setupSquareCallbackMocks() {
    const mockChain = () => {
      const chain: any = {};
      for (const m of ['select', 'eq', 'is', 'gt', 'update', 'insert', 'single', 'maybeSingle']) {
        chain[m] = vi.fn().mockReturnValue(chain);
      }
      chain.single = vi.fn().mockResolvedValue({ data: { id: 'biz-456', name: 'Test', owner_id: 'u1' }, error: null });
      return chain;
    };
    vi.doMock('@/lib/supabase/server', () => ({
      createClient: vi.fn().mockResolvedValue({
        auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'u1' } } }) },
        from: vi.fn().mockReturnValue(mockChain()),
      }),
    }));
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(mockChain()),
        rpc: vi.fn().mockResolvedValue({ data: 'new-id', error: null }),
      }),
    }));
    vi.doMock('@/lib/oauth-connect-state', () => ({
      consumeState: vi.fn().mockResolvedValue({ ok: true, businessId: 'biz-456' }),
    }));
    vi.doMock('@/lib/encryption', () => ({
      encryptToken: vi.fn().mockReturnValue('encrypted_token'),
    }));
    vi.doMock('@/lib/email/client', () => ({
      sendEmail: vi.fn().mockResolvedValue(undefined),
    }));
  }

  it('token-exchange failure: redirects correctly, logs no provider data', async () => {
    setupSquareCallbackMocks();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      json: () => Promise.resolve({
        error: 'unauthorized_client',
        error_description: 'Client sq0idp-xyzABC for merchant MCH-secret-123 is not authorized',
        access_token: null,
      }),
    }));

    const { GET } = await import('@/app/api/payouts/square-callback/route');
    const res = await GET(mockCallbackRequest({ code: 'auth-code-xyz', state: 'biz-456:random' }) as any);

    // Exact redirect URL preserved
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('https://test.waaiio.com/dashboard/payouts?error=token_exchange_failed');

    // Logs contain no sensitive provider data
    assertNoSensitiveData(capturedErrors, [
      'sq0idp',
      'MCH-secret-123',
      'is not authorized',
      'auth-code-xyz',
    ]);
  });

  it('merchant-verification failure with sensitive payload: redirects, logs safe', async () => {
    setupSquareCallbackMocks();

    let fetchCall = 0;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => {
      fetchCall++;
      if (fetchCall === 1) {
        // Token exchange succeeds
        return Promise.resolve({
          json: () => Promise.resolve({
            access_token: 'fake-square-access-token-value',
            merchant_id: 'MCHID123',
          }),
        });
      }
      // Merchant verification returns sensitive data without merchant
      return Promise.resolve({
        json: () => Promise.resolve({
          errors: [{
            category: 'AUTHENTICATION_ERROR',
            code: 'UNAUTHORIZED',
            detail: 'OAuth access token for merchant MCHID123 with email admin@business.com is expired',
          }],
          // No .merchant key
        }),
      });
    }));

    const { GET } = await import('@/app/api/payouts/square-callback/route');
    const res = await GET(mockCallbackRequest({ code: 'auth-code', state: 'biz-456:random' }) as any);

    // Exact redirect preserved
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('https://test.waaiio.com/dashboard/payouts?error=not_verified');

    // Logs must not contain sensitive payload fields
    assertNoSensitiveData(capturedErrors, [
      'admin@business.com',
      'fake-square-access-token-value',
      'is expired',
      'MCHID123',
    ]);

    // Should have logged the merchant verification failure message
    const hasMerchantFail = capturedErrors.some(l => l.includes('Merchant verification failed'));
    expect(hasMerchantFail).toBe(true);
  });

  it('outer thrown failure: redirects, logs no error message', async () => {
    setupSquareCallbackMocks();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      new Error('ECONNREFUSED to square-internal.squareup.com:443 for merchant admin@corp.com')
    ));

    const { GET } = await import('@/app/api/payouts/square-callback/route');
    const res = await GET(mockCallbackRequest({ code: 'auth-code', state: 'biz-456:random' }) as any);

    // Exact redirect preserved
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('https://test.waaiio.com/dashboard/payouts?error=callback_failed');

    // Logs must not contain the sensitive error message
    assertNoSensitiveData(capturedErrors, [
      'square-internal.squareup.com',
      'admin@corp.com',
      'ECONNREFUSED',
    ]);

    const hasCallbackFailed = capturedErrors.some(l => l.includes('Callback failed'));
    expect(hasCallbackFailed).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════
// Refund Route Handler Tests
// ═══════════════════════════════════════════════════════════

describe('Refund route handler', () => {
  beforeEach(() => {
    capturedErrors = [];
    capturedLogs = [];
    vi.restoreAllMocks();
    vi.resetModules();

    vi.spyOn(console, 'error').mockImplementation(captureErrors);
    vi.spyOn(console, 'log').mockImplementation(captureAll);
    vi.spyOn(console, 'warn').mockImplementation(captureAll);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mockRefundRequest(body: Record<string, unknown>): Request {
    return new Request('https://test.waaiio.com/api/payments/refund', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('thrown error with sensitive content: returns 500 with exact body, logs omit message/name/code', async () => {
    const sensitiveMsg = 'Refund failed for customer@email.com card 4242424242424242 account 0123456789';
    const sensitiveError = Object.assign(new Error(sensitiveMsg), {
      name: 'secret_key_PaymentError',
      code: 'authorization_code_expired',
    });

    // Mock supabase to authenticate, find business and payment, then throw on processRefund
    vi.doMock('@/lib/supabase/server', () => ({
      createClient: vi.fn().mockResolvedValue({
        auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-123' } } }) },
        from: vi.fn().mockImplementation((table: string) => {
          if (table === 'businesses') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    single: vi.fn().mockResolvedValue({ data: { id: 'biz-456' } }),
                  }),
                }),
              }),
            };
          }
          if (table === 'payments') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    single: vi.fn().mockResolvedValue({ data: { id: 'pay-789', business_id: 'biz-456' } }),
                  }),
                }),
              }),
            };
          }
          return { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), single: vi.fn().mockResolvedValue({ data: null }) };
        }),
      }),
    }));

    vi.doMock('@/lib/payments/refund-handler', () => ({
      processRefund: vi.fn().mockRejectedValue(sensitiveError),
    }));

    const { POST } = await import('@/app/api/payments/refund/route');
    const res = await POST(mockRefundRequest({
      paymentId: 'pay-789',
      businessId: 'biz-456',
      amount: 50,
      reason: 'test',
    }) as any);
    const body = await res.json();

    // Exact response body and status
    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'Internal server error' });

    // Logs must omit sensitive content
    assertNoSensitiveData(capturedErrors, [
      'customer@email.com',
      '4242424242424242',
      '0123456789',
      'secret_key_PaymentError',
      'authorization_code_expired',
      sensitiveMsg,
    ]);

    // Should have logged something about refund error
    const hasRefundError = capturedErrors.some(l => l.includes('Refund API error'));
    expect(hasRefundError).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════
// Observability Helpers Tests
// ═══════════════════════════════════════════════════════════

describe('Observability helpers — no sensitive messages', () => {
  beforeEach(() => {
    capturedErrors = [];
    capturedLogs = [];
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(captureErrors);
    vi.spyOn(console, 'log').mockImplementation(captureAll);
  });

  const sensitiveMsg = 'ECONNREFUSED to secret-host.internal:5432 user=admin@db.com';

  it('observe() does not log sensitive thrown message', async () => {
    const { observe } = await import('@/lib/observability');
    await expect(observe('test.op', { gateway: 'stripe' }, async () => {
      throw new Error(sensitiveMsg);
    })).rejects.toThrow();

    const failedLog = capturedErrors.find(l => l.includes('test.op failed'));
    expect(failedLog).toBeDefined();
    assertNoSensitiveData(capturedErrors, ['secret-host.internal', 'admin@db.com', sensitiveMsg]);
    // Event name and retryable should be present
    expect(failedLog).toContain('test.op failed');
  });

  it('observeProvider() does not log sensitive thrown message', async () => {
    const { observeProvider } = await import('@/lib/observability');
    await expect(observeProvider({ gateway: 'paystack' }, async () => {
      throw new Error(sensitiveMsg);
    })).rejects.toThrow();

    assertNoSensitiveData(capturedErrors, ['secret-host.internal', 'admin@db.com']);
    const failedLog = capturedErrors.find(l => l.includes('provider.request failed'));
    expect(failedLog).toBeDefined();
  });

  it('observeWithTiming() does not log sensitive thrown message', async () => {
    const { observeWithTiming } = await import('@/lib/observability');
    await expect(observeWithTiming('timed.op', {}, async () => {
      throw new Error(sensitiveMsg);
    })).rejects.toThrow();

    assertNoSensitiveData(capturedErrors, ['secret-host.internal', 'admin@db.com']);
    const failedLog = capturedErrors.find(l => l.includes('timed.op failed'));
    expect(failedLog).toBeDefined();
  });

  it('observe() preserves event name, retryable, and duration context', async () => {
    const { observe } = await import('@/lib/observability');
    const timeoutErr = new Error('Request timeout');
    timeoutErr.name = 'AbortError';
    await expect(observe('payment.init', { gateway: 'stripe', requestId: 'req-abc' }, async () => {
      throw timeoutErr;
    })).rejects.toThrow();

    const failedLog = capturedErrors.find(l => l.includes('payment.init failed'));
    expect(failedLog).toBeDefined();
    // Should contain safe metadata
    expect(failedLog).toContain('AbortError');
    // Should NOT contain the message text
    expect(failedLog).not.toContain('Request timeout');
  });
});

describe('Webhook observability — no sensitive messages', () => {
  beforeEach(() => {
    capturedErrors = [];
    capturedLogs = [];
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(captureErrors);
    vi.spyOn(console, 'log').mockImplementation(captureAll);
  });

  it('webhook.failed does not log a sensitive message', async () => {
    const { createWebhookLogger } = await import('@/lib/observability/webhooks');
    const wh = createWebhookLogger('paystack', 'req-123');
    const sensitiveErr = new Error('Webhook verify failed for merchant admin@business.com credential=secretval_xxx');
    wh.failed(sensitiveErr, { durationMs: 42 });

    assertNoSensitiveData(capturedErrors, ['admin@business.com', 'secretval_xxx', 'Webhook verify failed']);
    const failedLog = capturedErrors.find(l => l.includes('webhook.failed'));
    expect(failedLog).toBeDefined();
  });
});

describe('Cron observability — no sensitive messages', () => {
  beforeEach(() => {
    capturedErrors = [];
    capturedLogs = [];
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(captureErrors);
    vi.spyOn(console, 'log').mockImplementation(captureAll);
  });

  it('cron.failed does not log a sensitive message', async () => {
    const { createCronLogger } = await import('@/lib/observability/cron');
    const cron = createCronLogger('retry-charges');
    const sensitiveErr = new Error('DB connection to secret-db.internal failed for user admin@corp.com');
    cron.failed(sensitiveErr, { processedCount: 5, failureCount: 1 });

    assertNoSensitiveData(capturedErrors, ['secret-db.internal', 'admin@corp.com', 'DB connection']);
    const failedLog = capturedErrors.find(l => l.includes('cron.failed'));
    expect(failedLog).toBeDefined();
  });

  it('cron.item.failed does not log a sensitive message', async () => {
    const { createCronLogger } = await import('@/lib/observability/cron');
    const cron = createCronLogger('process-subscriptions');
    const sensitiveErr = new Error('Charge failed for customer +2348012345678 card 4242424242424242');
    cron.itemFailed(sensitiveErr, { subscriptionId: 'sub-001', gateway: 'paystack' });

    assertNoSensitiveData(capturedErrors, ['+2348012345678', '4242424242424242', 'Charge failed']);
    const failedLog = capturedErrors.find(l => l.includes('cron.item.failed'));
    expect(failedLog).toBeDefined();
  });

  it('cron preserves runId and job name in all events', async () => {
    const { createCronLogger } = await import('@/lib/observability/cron');
    const cron = createCronLogger('test-job');
    expect(cron.runId).toMatch(/^run-/);

    cron.started();
    const startLog = capturedLogs.find(l => l.includes('cron.started'));
    expect(startLog).toBeDefined();
    expect(startLog).toContain('test-job');
  });
});
