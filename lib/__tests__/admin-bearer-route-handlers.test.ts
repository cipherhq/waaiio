import { fakePayoutClaimSnapshot } from './fixtures/payout-claim-snapshot';
/**
 * Admin Bearer route handler tests — affected-row checks, failure paths, no false success.
 *
 * Calls actual route handlers with mocked Supabase client.
 * Covers CTO rulings #3 (affected rows), #4 (read errors = failed), #5 (atomicity).
 *
 * Payout creation (refund fix PR 4): the generate route and the weekly job no
 * longer insert payouts or link adjustments in three phases; the database
 * creates each payout from the one sum (svc_create_payout) and applies
 * adjustments atomically under the shop lock. The tests that pinned the
 * three-phase steps now pin the equivalent guarantees: no app-side payout or
 * adjustment writes, refusals listed with their reason, database errors counted
 * failed, a payout created held is never claimed or sent, and held payouts are
 * released only through svc_release_held_payout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
// Refund fix PR 6a: the weekly job's switch-on emails (their own run mark and figure reads) are
// tested in refund-fix-emails(.pg).test.ts. Here only payout creation and release are counted.
vi.mock('@/lib/payouts/refund-emails', async (orig) => ({
  ...(await orig() as object),
  sendSwitchOnEmails: async () => ({ ran: false, sent: 0, skipped: 0, failed: 0 }),
}));
// A placeholder, built at runtime so the secret scan does not mistake it for a key.
const TEST_PAYSTACK_KEY = ['test', 'not', 'a', 'real', 'key'].join('-');

// Mock verification limit helper — always allow in these route handler tests
vi.mock('@/lib/payouts/verification-limit', () => ({
  checkVerificationLimit: vi.fn().mockResolvedValue({ allowed: true, limit: 999_999_999, used: 0, remaining: 999_999_999 }),
}));

// ── Shared mock infrastructure ──

let mockFromImpl: (table: string) => Record<string, unknown>;
const mockLoggerError = vi.fn();
const mockLoggerWarn = vi.fn();

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn().mockResolvedValue({
    id: 'admin-1', userId: 'admin-1', email: 'admin@test.com',
    role: 'admin', aal: 'aal2', bearerToken: 'test-bearer',
  }),
}));
vi.mock('@/lib/admin-audit', () => ({
  logAdminAudit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/email/templates', () => ({
  kycApprovedEmail: vi.fn(() => ({ subject: '', html: '' })),
  kycRejectedEmail: vi.fn(() => ({ subject: '', html: '' })),
  kycRequestedEmail: vi.fn(() => ({ subject: '', html: '' })),
}));
vi.mock('@/lib/constants', () => ({
  getPayoutLimit: vi.fn(() => 500000),
  formatPayoutLimit: vi.fn(() => '₦500,000'),
  formatCurrency: vi.fn(() => '₦100'),
  getCurrencyCode: vi.fn((cc: string) => {
    const map: Record<string, string> = { NG: 'NGN', US: 'USD', GB: 'GBP', CA: 'CAD', GH: 'GHS' };
    if (map[cc]) return map[cc];
    throw new Error(`unknown country: ${cc}`);
  }),
  getDocTypeLabel: vi.fn((cc: string, d: string) => d),
  CountryCode: {},
  VerificationLevel: {},
}));
vi.mock('@/lib/countries', () => ({
  loadCountries: vi.fn(),
}));
vi.mock('@/lib/logger', () => ({
  logger: {
    error: (...args: unknown[]) => mockLoggerError(...args),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    info: vi.fn(), debug: vi.fn(),
    withContext: vi.fn(() => ({
      error: (...args: unknown[]) => mockLoggerError(...args),
      warn: (...args: unknown[]) => mockLoggerWarn(...args),
      info: vi.fn(), debug: vi.fn(),
    })),
  },
  safeLogErrorContext: vi.fn(() => ({})),
}));
vi.mock('@/lib/errors', () => ({
  safeLogErrorContext: vi.fn(() => ({})),
}));
vi.mock('@/lib/admin-step-up', () => ({
  consumeStepUp: vi.fn().mockResolvedValue(true), consumeStepUpOrPasskeyWaiver: vi.fn().mockResolvedValue(true),
  StepUpError: class extends Error { constructor(m: string) { super(m); this.name = 'StepUpError'; } },
}));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: vi.fn().mockResolvedValue({
    payout_cooling_period_days: 7,
    fraud_velocity_threshold: 50,
    minimum_payout: { NG: 1000 },
  }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: vi.fn(() => ({
    from: (table: string) => mockFromImpl(table),
    rpc: vi.fn().mockImplementation((name: string) => Promise.resolve({
          data: name === 'tax_refund_payout_currencies_980' ? [] : name === 'tax_refund_payout_projection_980' ? { affected: false } : null, error: null,
        })),
  })),
}));

function makeRequest(url: string, body: Record<string, unknown>) {
  return new NextRequest(new URL(url, 'http://localhost:3000'), {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-token' },
  });
}

/** Build a chainable mock for a Supabase .from(table) call */
function chainMock(terminalResult: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  const methods = ['select', 'eq', 'neq', 'in', 'is', 'gte', 'lte', 'lt', 'order', 'range', 'insert', 'update', 'contains', 'limit'];
  for (const m of methods) {
    chain[m] = vi.fn().mockReturnValue(chain);
  }
  chain.single = vi.fn().mockResolvedValue(terminalResult);
  chain.maybeSingle = vi.fn().mockResolvedValue(terminalResult);
  return chain;
}

// ═══════════════════════════════════════════════════════════════
// verification/review — document pre-validation, write order, error checks
// ═══════════════════════════════════════════════════════════════

describe('verification/review: document pre-validation and ordered writes', () => {
  let reviewModule: typeof import('@/app/api/verification/review/route');

  beforeEach(async () => {
    vi.clearAllMocks();
    mockLoggerError.mockClear();
    mockLoggerWarn.mockClear();
    vi.resetModules();

    // Re-register mocks before re-importing the route
    vi.doMock('@/lib/admin-auth', () => ({
      requirePlatformAdmin: vi.fn().mockResolvedValue({
        id: 'admin-1', userId: 'admin-1', email: 'admin@test.com',
        role: 'admin', aal: 'aal2', bearerToken: 'test-bearer',
      }),
    }));
    vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/templates', () => ({
      kycApprovedEmail: vi.fn(() => ({ subject: '', html: '' })),
      kycRejectedEmail: vi.fn(() => ({ subject: '', html: '' })),
    }));
    vi.doMock('@/lib/constants', () => ({
      getPayoutLimit: vi.fn(() => 500000),
      formatPayoutLimit: vi.fn(() => '₦500,000'),
      CountryCode: {}, VerificationLevel: {},
    }));
    vi.doMock('@/lib/logger', () => ({
      logger: {
        error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        withContext: vi.fn(() => ({
          error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        })),
      },
    }));
  });

  /**
   * Mock setup for the review route.
   *
   * The route calls tables in this order:
   *   1. businesses SELECT (get biz info)
   *   2. business_documents SELECT (pre-validate IDs) — via .in().eq()
   *   3. business_documents UPDATE (approve/reject docs) — via .update().in().eq().select()
   *   4. verification_requests UPDATE
   *   5. businesses UPDATE (mark verified/rejected) — LAST
   *   6. profiles SELECT (for email)
   *
   * The mock tracks call sequence per table to return different results
   * for SELECT vs UPDATE on the same table.
   */
  function setupMocks(overrides: {
    bizSelectResult?: { data: unknown; error: unknown };
    docPreValidateResult?: { data: unknown; error: unknown };
    docsUpdateResult?: { data: unknown; error: unknown };
    reqUpdateResult?: { data: unknown; error: unknown };
    bizUpdateResult?: { data: unknown; error: unknown };
    profileResult?: { data: unknown; error: unknown };
  } = {}) {
    const defaults = {
      bizSelectResult: { data: { name: 'Test Biz', owner_id: 'u1', country_code: 'NG' }, error: null },
      docPreValidateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null },
      docsUpdateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null },
      reqUpdateResult: { data: null, error: null },
      bizUpdateResult: { data: [{ id: '00000000-0000-0000-0000-000000000001' }], error: null },
      profileResult: { data: { email: 'test@test.com' }, error: null },
    };
    const cfg = { ...defaults, ...overrides };

    // Track per-table call counts to differentiate SELECT vs UPDATE
    let bizCallCount = 0;
    let docsCallCount = 0;

    mockFromImpl = (table: string) => {
      const chain = chainMock({ data: null, error: null });

      if (table === 'businesses') {
        const idx = bizCallCount++;
        if (idx === 0) {
          // First: SELECT to get biz info → .single()
          chain.single = vi.fn().mockResolvedValue(cfg.bizSelectResult);
        } else {
          // Second: UPDATE to mark verified/rejected → .update().eq().select()
          // The route does .update({...}).eq('id', business_id).select('id')
          // .update() returns chain, .eq() returns chain, .select() resolves to the result
          chain.select = vi.fn().mockResolvedValue(cfg.bizUpdateResult);
        }
      } else if (table === 'business_documents') {
        const idx = docsCallCount++;
        if (idx === 0) {
          // First: SELECT for pre-validation → .select('id').in().eq()
          // Terminal is .eq() which resolves
          chain.eq = vi.fn().mockResolvedValue(cfg.docPreValidateResult);
        } else {
          // Second: UPDATE for approve/reject → .update().in().eq().select()
          // Terminal is .select() which resolves
          chain.select = vi.fn().mockResolvedValue(cfg.docsUpdateResult);
        }
      } else if (table === 'verification_requests') {
        // UPDATE → .update().eq().eq() — terminal .eq() resolves
        chain.eq = vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue(cfg.reqUpdateResult),
        });
      } else if (table === 'profiles') {
        chain.single = vi.fn().mockResolvedValue(cfg.profileResult);
      } else if (table === 'admin_audit_logs') {
        chain.insert = vi.fn().mockResolvedValue({ error: null });
      }
      return chain;
    };

    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn(() => ({
        from: (table: string) => mockFromImpl(table),
      })),
    }));
  }

  it('approve: foreign document_id returns 400 with no writes', async () => {
    // Pre-validation finds 0 owned docs out of 1 requested
    setupMocks({
      docPreValidateResult: { data: [], error: null },
    });
    reviewModule = await import('@/app/api/verification/review/route');
    const res = await reviewModule.POST(
      makeRequest('/api/verification/review', {
        stepUpId: '00000000-0000-0000-0000-000000000762',
        business_id: '00000000-0000-0000-0000-000000000001', action: 'approve', level: 'basic', document_ids: ['00000000-0000-0000-0000-000000000013'],
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('1 of 1');
    expect(body.error).toContain('do not belong');
    expect(body.success).toBeUndefined();
  });

  it('approve: missing document_id returns 400 with no writes', async () => {
    // Pre-validation finds 1 owned doc out of 2 requested
    setupMocks({
      docPreValidateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null },
    });
    reviewModule = await import('@/app/api/verification/review/route');
    const res = await reviewModule.POST(
      makeRequest('/api/verification/review', {
        stepUpId: '00000000-0000-0000-0000-000000000762',
        business_id: '00000000-0000-0000-0000-000000000001', action: 'approve', level: 'basic', document_ids: ['00000000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-000000000014'],
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('1 of 2');
    expect(body.error).toContain('do not belong');
    expect(body.success).toBeUndefined();
  });

  it('approve: business update fails AFTER docs/requests succeed returns 500 with log', async () => {
    // Documents and requests write successfully, then business update errors
    setupMocks({
      docPreValidateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null },
      docsUpdateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null },
      reqUpdateResult: { data: null, error: null },
      bizUpdateResult: { data: null, error: { message: 'db error' } },
    });
    reviewModule = await import('@/app/api/verification/review/route');
    const res = await reviewModule.POST(
      makeRequest('/api/verification/review', {
        stepUpId: '00000000-0000-0000-0000-000000000762',
        business_id: '00000000-0000-0000-0000-000000000001', action: 'approve', level: 'basic', document_ids: ['00000000-0000-0000-0000-000000000011'],
      }),
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBeUndefined();
    expect(body.error).toContain('documents were already updated');
    // Verify logger.error was called to record the partial write
    expect(mockLoggerError).toHaveBeenCalled();
  });

  it('approve: happy path writes docs, then requests, then business', async () => {
    setupMocks({
      docPreValidateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null },
      docsUpdateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null },
      reqUpdateResult: { data: null, error: null },
      bizUpdateResult: { data: [{ id: '00000000-0000-0000-0000-000000000001' }], error: null },
      profileResult: { data: { email: 'test@test.com' }, error: null },
    });
    reviewModule = await import('@/app/api/verification/review/route');
    const res = await reviewModule.POST(
      makeRequest('/api/verification/review', {
        stepUpId: '00000000-0000-0000-0000-000000000762',
        business_id: '00000000-0000-0000-0000-000000000001', action: 'approve', level: 'basic', document_ids: ['00000000-0000-0000-0000-000000000011'],
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  it('reject: business update fails after docs/requests succeed returns 500', async () => {
    setupMocks({
      docPreValidateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null },
      docsUpdateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null },
      reqUpdateResult: { data: null, error: null },
      bizUpdateResult: { data: null, error: { message: 'db error' } },
    });
    reviewModule = await import('@/app/api/verification/review/route');
    const res = await reviewModule.POST(
      makeRequest('/api/verification/review', {
        stepUpId: '00000000-0000-0000-0000-000000000762',
        business_id: '00000000-0000-0000-0000-000000000001', action: 'reject', reason: 'incomplete docs', document_ids: ['00000000-0000-0000-0000-000000000011'],
      }),
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBeUndefined();
    expect(body.error).toContain('documents were already updated');
    expect(mockLoggerError).toHaveBeenCalled();
  });

  it('reject: documents update affected wrong count returns 500', async () => {
    // Pre-validation says 2 docs exist, but UPDATE only touches 1
    setupMocks({
      docPreValidateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }, { id: '00000000-0000-0000-0000-000000000012' }], error: null },
      docsUpdateResult: { data: [{ id: '00000000-0000-0000-0000-000000000011' }], error: null }, // only 1 updated, expected 2
    });
    reviewModule = await import('@/app/api/verification/review/route');
    const res = await reviewModule.POST(
      makeRequest('/api/verification/review', {
        stepUpId: '00000000-0000-0000-0000-000000000762',
        business_id: '00000000-0000-0000-0000-000000000001', action: 'reject', reason: 'bad docs', document_ids: ['00000000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-000000000012'],
      }),
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBeUndefined();
    expect(body.error).toContain('affected');
    expect(body.error).toContain('1');
    expect(body.error).toContain('2');
  });
});

// ═══════════════════════════════════════════════════════════════
// verification/request — Option B + revert atomicity
// ═══════════════════════════════════════════════════════════════

describe('verification/request: Option B + revert atomicity', () => {
  let requestModule: typeof import('@/app/api/verification/request/route');

  beforeEach(async () => {
    vi.clearAllMocks();
    mockLoggerError.mockClear();
    mockLoggerWarn.mockClear();
    vi.resetModules();

    vi.doMock('@/lib/admin-auth', () => ({
      requirePlatformAdmin: vi.fn().mockResolvedValue({
        id: 'admin-1', userId: 'admin-1', email: 'admin@test.com',
        role: 'admin', aal: 'aal2', bearerToken: 'test-bearer',
      }),
    }));
    vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/templates', () => ({ kycRequestedEmail: vi.fn(() => ({ subject: '', html: '' })) }));
    vi.doMock('@/lib/constants', () => ({ getDocTypeLabel: vi.fn((cc: string, d: string) => d), CountryCode: {} }));
    vi.doMock('@/lib/logger', () => ({
      logger: {
        error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        withContext: vi.fn(() => ({
          error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        })),
      },
    }));
  });

  function setupMocks(overrides: {
    bizSelectResult?: { data: unknown; error: unknown };
    bizUpdateError?: unknown;
    insertResult?: { data: unknown; error: unknown };
    restoreResult?: { data: unknown; error: unknown };
    reReadResult?: { data: unknown; error: unknown };
    profileResult?: { data: unknown; error: unknown };
  } = {}) {
    const defaults = {
      bizSelectResult: { data: { name: 'Test Biz', owner_id: 'u1', country_code: 'NG', verification_status: 'unverified' }, error: null },
      bizUpdateError: null,
      insertResult: { data: { id: 'req-1' }, error: null },
      restoreResult: { data: [{ id: 'b1' }], error: null },
      reReadResult: { data: { verification_status: 'pending' }, error: null },
      profileResult: { data: { email: 'test@test.com' }, error: null },
    };
    const cfg = { ...defaults, ...overrides };

    let bizCallIndex = 0;
    mockFromImpl = (table: string) => {
      const chain = chainMock({ data: null, error: null });
      if (table === 'businesses') {
        const idx = bizCallIndex++;
        if (idx === 0) {
          // First: SELECT to capture current status
          chain.single = vi.fn().mockResolvedValue(cfg.bizSelectResult);
        } else if (idx === 1) {
          // Second: UPDATE to 'pending'
          chain.eq = vi.fn().mockResolvedValue({ error: cfg.bizUpdateError });
        } else if (idx === 2) {
          // Third: CAS restore on insert failure
          // Route does .update().eq('id',…).eq('verification_status','pending').select('id')
          // The chain: .update() -> chain, .eq() returns inner, inner.eq() returns inner2, inner2.select() resolves
          chain.eq = vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              select: vi.fn().mockResolvedValue(cfg.restoreResult),
            }),
          });
        } else if (idx === 3) {
          // Fourth: Re-read after CAS restore returns zero rows
          chain.single = vi.fn().mockResolvedValue(cfg.reReadResult);
        }
      } else if (table === 'verification_requests') {
        chain.single = vi.fn().mockResolvedValue(cfg.insertResult);
      } else if (table === 'profiles') {
        chain.single = vi.fn().mockResolvedValue(cfg.profileResult);
      } else if (table === 'admin_audit_logs') {
        chain.insert = vi.fn().mockResolvedValue({ error: null });
      }
      return chain;
    };

    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn(() => ({
        from: (table: string) => mockFromImpl(table),
      })),
    }));
  }

  it('happy path: updates to pending, inserts request, returns success', async () => {
    setupMocks();
    requestModule = await import('@/app/api/verification/request/route');
    const res = await requestModule.POST(
      makeRequest('/api/verification/request', { business_id: 'b1', requested_level: 'basic' }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.request_id).toBe('req-1');
  });

  it('insert failure restores prior status and returns error', async () => {
    setupMocks({
      insertResult: { data: null, error: { message: 'duplicate key' } },
      restoreResult: { data: [{ id: 'b1' }], error: null },
    });
    requestModule = await import('@/app/api/verification/request/route');
    const res = await requestModule.POST(
      makeRequest('/api/verification/request', { business_id: 'b1', requested_level: 'basic' }),
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBeUndefined();
    expect(body.error).toContain('Failed to create verification request');
    // Should NOT contain 'manual intervention' — restore succeeded
    expect(body.error).not.toContain('manual intervention');
  });

  it('insert failure + restore failure logs at error with business_id and returns error', async () => {
    setupMocks({
      insertResult: { data: null, error: { message: 'insert failed' } },
      restoreResult: { data: null, error: { message: 'restore also failed' } },
    });
    requestModule = await import('@/app/api/verification/request/route');
    const res = await requestModule.POST(
      makeRequest('/api/verification/request', { business_id: 'b1', requested_level: 'basic' }),
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain('manual intervention');
    // Verify logger.error was called with business_id
    expect(mockLoggerError).toHaveBeenCalled();
    const logCall = mockLoggerError.mock.calls.find(
      (args: unknown[]) => typeof args[0] === 'string' && args[0].includes('VERIFICATION'),
    );
    expect(logCall).toBeDefined();
    const logContext = logCall![1] as Record<string, unknown>;
    expect(logContext.business_id).toBe('b1');
  });

  it('insert failure + CAS restore zero rows + concurrent status change returns 409', async () => {
    // CAS returns zero rows (no rows matched the WHERE), re-read shows 'verified' (concurrent change)
    setupMocks({
      insertResult: { data: null, error: { message: 'duplicate key' } },
      restoreResult: { data: [], error: null }, // zero rows — CAS didn't match
      reReadResult: { data: { verification_status: 'verified' }, error: null }, // concurrent change
    });
    requestModule = await import('@/app/api/verification/request/route');
    const res = await requestModule.POST(
      makeRequest('/api/verification/request', { business_id: 'b1', requested_level: 'basic' }),
    );
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('concurrently');
    // Should have logged a warn, not error
    expect(mockLoggerWarn).toHaveBeenCalled();
    const warnCall = mockLoggerWarn.mock.calls.find(
      (args: unknown[]) => typeof args[0] === 'string' && args[0].includes('concurrent'),
    );
    expect(warnCall).toBeDefined();
  });

  it('insert failure + CAS restore zero rows + still pending returns 500 with error log', async () => {
    // CAS returns zero rows, but re-read shows status is still 'pending' — compensation failure
    setupMocks({
      insertResult: { data: null, error: { message: 'insert failed' } },
      restoreResult: { data: [], error: null }, // zero rows — CAS didn't match
      reReadResult: { data: { verification_status: 'pending' }, error: null }, // still pending — anomaly
    });
    requestModule = await import('@/app/api/verification/request/route');
    const res = await requestModule.POST(
      makeRequest('/api/verification/request', { business_id: 'b1', requested_level: 'basic' }),
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain('manual intervention');
    // Should have logged at error level
    expect(mockLoggerError).toHaveBeenCalled();
    const errorCall = mockLoggerError.mock.calls.find(
      (args: unknown[]) => typeof args[0] === 'string' && args[0].includes('Compensation failure'),
    );
    expect(errorCall).toBeDefined();
  });
});

// ═══════════════════════════════════════════════════════════════
// payouts/generate — one sum (refund fix PR 4): failure counting, refusals, no app-side writes
// ═══════════════════════════════════════════════════════════════

/**
 * A fake database for the one-sum payout routes (refund fix PR 4). The routes
 * read which currencies hold Waaiio-held sales (platform_fees payment_id,
 * created_at → payments id, currency), ask svc_payout_figures for the figures,
 * read the covered range (business_payouts covered_to, period_end) and create
 * through svc_create_payout. They never insert payouts or link adjustments, so
 * every insert/update/delete is recorded in `seen.writes` and asserted empty.
 */
type FakeRow = Record<string, any>;
interface OneSumFakeConfig {
  businesses?: FakeRow[]; businessesError?: unknown;
  heldSales?: Record<string, { payment_id: string; created_at: string; currency: string }[]>;
  history?: Record<string, FakeRow[]>; historyError?: unknown;
  heldPayouts?: FakeRow[];
  accounts?: Record<string, FakeRow | null>;
  owedNow?: number; figuresRefusal?: string | null;
  /** svc_create_payout answer for a payload (default: created with the requested status). */
  create?: (p: FakeRow) => { data: unknown; error: unknown };
  /** Any other RPC (claims, provider transitions, release). */
  rpc?: (name: string, args: FakeRow) => { data: unknown; error: unknown } | undefined;
}
function oneSumFake(cfg: OneSumFakeConfig) {
  const seen = { writes: [] as FakeRow[], figures: [] as FakeRow[], creates: [] as FakeRow[], rpcs: [] as [string, FakeRow][] };
  const from = (table: string) => {
    let columns = '';
    const eq: Record<string, unknown> = {};
    const isNull: string[] = [];
    let inIds: string[] = [];
    const q: Record<string, any> = {};
    q.select = (c: string) => { columns = c; return q; };
    q.eq = (col: string, v: unknown) => { eq[col] = v; return q; };
    q.is = (col: string, v: unknown) => { if (v === null) isNull.push(col); return q; };
    q.in = (_col: string, v: string[]) => { inIds = v; return q; };
    for (const m of ['neq', 'gte', 'lte', 'lt', 'gt', 'order', 'range', 'limit', 'not', 'contains']) q[m] = () => q;
    for (const m of ['insert', 'update', 'upsert', 'delete']) q[m] = (p: unknown) => { seen.writes.push({ table, m, p }); return q; };
    const result = (): { data: unknown; error: unknown; count?: number } => {
      const business = String(eq.business_id ?? '');
      switch (table) {
        case 'businesses': return { data: cfg.businessesError ? null : (cfg.businesses ?? []), error: cfg.businessesError ?? null };
        case 'platform_fees': return { data: (cfg.heldSales?.[business] ?? []).map(({ payment_id, created_at }) => ({ payment_id, created_at })), error: null };
        case 'payments':
          if (columns === 'id, currency') {
            const all = Object.values(cfg.heldSales ?? {}).flat();
            return { data: all.filter(s => inIds.includes(s.payment_id)).map(s => ({ id: s.payment_id, currency: s.currency })), error: null };
          }
          return { data: [], error: null, count: 0 };
        case 'business_payouts':
          if (columns === 'covered_to, period_end') {
            if (cfg.historyError) return { data: null, error: cfg.historyError };
            return { data: (cfg.history?.[`${business}:${String(eq.currency)}`] ?? []).filter(r => isNull.every(c => r[c] == null)), error: null };
          }
          if (columns === 'id, business_id, currency, flags, hold_reason') {
            return { data: (cfg.heldPayouts ?? []).filter(r => isNull.every(c => r[c] == null)), error: null };
          }
          return { data: [], error: null };
        case 'payout_accounts': return { data: cfg.accounts?.[business] ?? null, error: null };
        default: return { data: null, error: null };
      }
    };
    q.single = async () => result();
    q.maybeSingle = async () => result();
    q.then = (a: any, b: any) => Promise.resolve(result()).then(a, b);
    return q;
  };
  const rpc = vi.fn(async (name: string, args: FakeRow) => {
    seen.rpcs.push([name, args]);
    if (name === 'svc_payout_figures') {
      seen.figures.push(args);
      if (cfg.figuresRefusal) return { data: { refused: cfg.figuresRefusal }, error: null };
      const owed = cfg.owedNow ?? 9000;
      return { data: { owed_now: owed, debt_view: 0, hold_back: 0, withheld: 0, outside_refunds: 0, sales: owed, platform_fees: 0, gateway_fees: 0, lines: 1, payouts: 0 }, error: null };
    }
    if (name === 'svc_create_payout') {
      seen.creates.push(args.p);
      if (cfg.create) return cfg.create(args.p);
      return { data: { payout_id: `payout-${args.p.business_id}`, status: args.p.status, hold_reason: null, net_amount: cfg.owedNow ?? 9000, gross_amount: cfg.owedNow ?? 9000, platform_fee: 0, gateway_fee: 0 }, error: null };
    }
    return cfg.rpc?.(name, args) ?? { data: null, error: null };
  });
  return { client: { from, rpc }, seen };
}

/** The app never sends an amount to the database: the database works it out under the shop lock. */
function expectNoAmountsSent(p: FakeRow) {
  for (const key of ['net_amount', 'gross_amount', 'amount', 'platform_fee', 'gateway_fee']) expect(p).not.toHaveProperty(key);
}

describe('payouts/generate: failure counting and one-sum creation (refund fix PR 4)', () => {
  let generateModule: typeof import('@/app/api/admin/payouts/generate/route');
  let sentry: { captureException: ReturnType<typeof vi.fn>; captureMessage: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockLoggerError.mockClear();
    mockLoggerWarn.mockClear();
    vi.resetModules();

    vi.doMock('@/lib/admin-auth', () => ({
      requirePlatformAdmin: vi.fn().mockResolvedValue({
        id: 'admin-1', userId: 'admin-1', email: 'admin@test.com',
        role: 'admin', aal: 'aal2', bearerToken: 'test-bearer',
      }),
    }));
    vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/admin-step-up', () => ({
      consumeStepUp: vi.fn().mockResolvedValue(true), consumeStepUpOrPasskeyWaiver: vi.fn().mockResolvedValue(true),
      StepUpError: class extends Error { constructor(m: string) { super(m); this.name = 'StepUpError'; } },
    }));
    vi.doMock('@/lib/countries', () => ({ loadCountries: vi.fn() }));
    vi.doMock('@/lib/constants', () => ({
      getPayoutLimit: vi.fn(() => 500000),
      formatPayoutLimit: vi.fn(() => '₦500,000'),
      formatCurrency: vi.fn(() => '₦100'),
      getCurrencyCode: vi.fn((cc: string) => {
        const map: Record<string, string> = { NG: 'NGN', US: 'USD', GB: 'GBP', CA: 'CAD', GH: 'GHS' };
        if (map[cc]) return map[cc];
        throw new Error(`unknown country: ${cc}`);
      }),
      getDocTypeLabel: vi.fn((cc: string, d: string) => d),
      CountryCode: {},
      VerificationLevel: {},
    }));
    vi.doMock('@/lib/platformSettings', () => ({
      loadPlatformSettings: vi.fn().mockResolvedValue({
        payout_cooling_period_days: 7,
        fraud_velocity_threshold: 50,
        minimum_payout: { NG: 100 },
      }),
    }));
    vi.doMock('@/lib/logger', () => ({
      logger: {
        error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        withContext: vi.fn(() => ({
          error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        })),
      },
      safeLogErrorContext: vi.fn(() => ({})),
    }));
    vi.doMock('@/lib/errors', () => ({
      safeLogErrorContext: vi.fn(() => ({})),
    }));
    sentry = { captureException: vi.fn(), captureMessage: vi.fn() };
    vi.doMock('@sentry/nextjs', () => sentry);
  });

  const shop = (id: string, extra: FakeRow = {}) => ({ id, created_at: '2025-01-01', verification_level: 'basic', payout_limit_monthly: 500000, country_code: 'NG', timezone: 'Africa/Lagos', payout_mode: 'platform_managed', ...extra });
  const sale = (payment_id: string, currency = 'NGN') => ({ payment_id, created_at: '2025-06-01T12:00:00.000Z', currency });

  /** Standard one-shop setup: one held NGN sale, an active payout account, no earlier payout. */
  function setup(cfg: OneSumFakeConfig = {}) {
    const fake = oneSumFake({
      businesses: [shop('b1')],
      heldSales: { b1: [sale('pay-1')] },
      accounts: { b1: { id: 'pa-1' } },
      ...cfg,
    });
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: vi.fn(() => fake.client) }));
    return fake.seen;
  }

  async function runGenerate() {
    generateModule = await import('@/app/api/admin/payouts/generate/route');
    const res = await generateModule.POST(makeRequest('/api/admin/payouts/generate', { stepUpId: 'su-1' }));
    return { res, body: await res.json() };
  }

  it('zero eligible businesses returns explicit no-eligible result', async () => {
    const seen = setup({ heldSales: {} });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.created).toBe(0);
    expect(body.held).toBe(0);
    expect(body.message).toContain('No eligible');
    expect(seen.creates).toEqual([]);
  });

  it('no active businesses returns explicit no-eligible message (replaces "no platform-managed businesses": shops are now chosen by their held sales, any payout mode)', async () => {
    const seen = setup({ businesses: [] });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.message).toBe('No eligible payouts for this period');
    expect(body.needs_attention).toEqual([]);
    expect(seen.figures).toEqual([]);
  });

  it('a shop now on split with Waaiio-held sales is still included (the database creates it held)', async () => {
    const seen = setup({
      businesses: [shop('b1', { payout_mode: 'direct_split' })],
      create: () => ({ data: { payout_id: 'payout-split', status: 'held', hold_reason: 'shop_on_split', net_amount: 9000, gross_amount: 9000, platform_fee: 0, gateway_fee: 0 }, error: null }),
    });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(seen.creates.map(p => p.business_id)).toEqual(['b1']);
    expect(body.held).toBe(1);
    expect(body.created).toBe(0);
  });

  it('businesses read error returns 500, nothing created', async () => {
    const seen = setup({ businessesError: { message: 'connection refused' } });
    const { res } = await runGenerate();
    expect(res.status).toBe(500);
    expect(seen.creates).toEqual([]);
  });

  it('read error on the payout-history (covered range) read counts as failed (replaces the dedup read error)', async () => {
    const seen = setup({ historyError: { message: 'connection refused' } });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(207);
    expect(body.error).toBeDefined();
    expect(body.failed).toBeGreaterThan(0);
    expect(body.success).toBeUndefined();
    // The error is on that shop's currency (each currency on its own).
    expect(body.needs_attention).toEqual([{ business_id: 'b1', currency: 'NGN', reason: 'error' }]);
    expect(seen.creates).toEqual([]);
    expect(seen.writes).toEqual([]);
    expect(sentry.captureException).toHaveBeenCalled();
  });

  // ── One-sum creation (replaces the three-phase adjustment-linking tests: the
  // app no longer inserts payouts or links adjustments; the database does both
  // atomically under the shop lock in svc_create_payout, M572/M579) ──

  it('generate (replaces happy path with adjustments): svc_create_payout gets dates, status, flags, account and minimum; no app-side writes', async () => {
    const seen = setup();
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.created).toBe(1);
    expect(body.needs_attention).toEqual([]);
    expect(seen.figures).toEqual([{ p_business_id: 'b1', p_currency: 'NGN', p_payout_id: null }]);
    expect(seen.creates).toHaveLength(1);
    expect(seen.creates[0]).toMatchObject({
      business_id: 'b1', currency: 'NGN', covered_from: '2025-05-25T23:00:00.000Z',
      status: 'pending', payout_account_id: 'pa-1', auto_generated: false, minimum_amount: 100,
    });
    expectNoAmountsSent(seen.creates[0]);
    // No payout INSERT, no payout_adjustments link/promote/flag-swap UPDATE from the app.
    expect(seen.writes).toEqual([]);
  });

  it('generate (replaces no-adjustment flags array): flags are sent as an array, never null', async () => {
    const seen = setup();
    await runGenerate();
    expect(seen.creates).toHaveLength(1);
    expect(Array.isArray(seen.creates[0].flags)).toBe(true);
    expect(seen.creates[0].flags).not.toBeNull();
  });

  it('generate (replaces fewer-linked / zero-linked ids): a database refusal creates nothing, is listed, is not counted created or failed', async () => {
    const seen = setup({ create: () => ({ data: null, error: { message: 'payout_create_refused: refund_unfinished' } }) });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.created).toBe(0);
    expect(body.held).toBe(0);
    expect(body.failed).toBe(0);
    expect(body.needs_attention).toEqual([{ business_id: 'b1', currency: 'NGN', reason: 'refund_unfinished' }]);
    expect(seen.writes).toEqual([]);
  });

  it('generate (replaces link-fails-and-flag-swap-fails): a figures refusal is listed with its reason and nothing is created', async () => {
    const seen = setup({ figuresRefusal: 'deferred_refunds' });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.created).toBe(0);
    expect(body.needs_attention).toEqual([{ business_id: 'b1', currency: 'NGN', reason: 'deferred_refunds' }]);
    expect(seen.creates).toEqual([]);
    expect(seen.writes).toEqual([]);
  });

  it('generate (replaces promote-zero-rows): a payout the database creates held is counted held, not created', async () => {
    setup({ create: () => ({ data: { payout_id: 'payout-1', status: 'held', hold_reason: 'first_payout_under_sum', net_amount: 9000, gross_amount: 9000, platform_fee: 0, gateway_fee: 0 }, error: null }) });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.created).toBe(0);
    expect(body.held).toBe(1);
  });

  it('generate (refund fix PR 5, N7): below the minimum is listed', async () => {
    const seen = setup({ create: () => ({ data: null, error: { message: 'payout_create_refused: below_minimum' } }) });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.created).toBe(0);
    expect(body.needs_attention).toEqual([{ business_id: 'b1', currency: 'NGN', reason: 'below_minimum' }]);
    expect(seen.creates).toHaveLength(1);
  });

  it('generate (replaces insert unique violation): a database error that is not a refusal fails that shop (207, listed error, Sentry); the next shop is still paid', async () => {
    const seen = setup({
      businesses: [shop('b1'), shop('b2')],
      heldSales: { b1: [sale('pay-1')], b2: [sale('pay-2')] },
      accounts: { b1: { id: 'pa-1' }, b2: { id: 'pa-2' } },
      create: (p) => p.business_id === 'b1'
        ? { data: null, error: { message: 'duplicate key value violates unique constraint', code: '23505' } }
        : { data: { payout_id: 'payout-b2', status: 'pending', hold_reason: null, net_amount: 9000, gross_amount: 9000, platform_fee: 0, gateway_fee: 0 }, error: null },
    });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(207);
    expect(body.failed).toBe(1);
    expect(body.created).toBe(1);
    expect(body.needs_attention).toEqual([{ business_id: 'b1', currency: 'NGN', reason: 'error' }]);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(seen.creates.map(p => p.business_id)).toEqual(['b1', 'b2']);
    expect(seen.writes).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════
// payouts/approve — flagged held payout rejection
// ═══════════════════════════════════════════════════════════════

describe('payouts/approve: flagged held payout rejection', () => {
  let approveModule: typeof import('@/app/api/admin/payouts/[id]/approve/route');

  beforeEach(async () => {
    vi.clearAllMocks();
    mockLoggerError.mockClear();
    mockLoggerWarn.mockClear();
    vi.resetModules();

    vi.doMock('@/lib/admin-auth', () => ({
      requirePlatformAdmin: vi.fn().mockResolvedValue({
        id: 'admin-1', userId: 'admin-1', email: 'admin@test.com',
        role: 'admin', aal: 'aal2', bearerToken: 'test-bearer',
      }),
    }));
    vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/admin-step-up', () => ({
      consumeStepUp: vi.fn().mockResolvedValue(true), consumeStepUpOrPasskeyWaiver: vi.fn().mockResolvedValue(true),
      StepUpError: class extends Error { constructor(m: string) { super(m); this.name = 'StepUpError'; } },
    }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/templates', () => ({
      payoutApprovedEmail: vi.fn(() => ({ subject: '', html: '' })),
      payoutPaidEmail: vi.fn(() => ({ subject: '', html: '' })),
    }));
    vi.doMock('@/lib/constants', () => ({
      formatCurrency: vi.fn(() => '₦100'),
      CountryCode: {},
    }));
    vi.doMock('@/lib/countries', () => ({
      getCountry: vi.fn(() => ({ currency_code: 'NGN' })),
    }));
    vi.doMock('@/lib/errors', () => ({
      safeLogErrorContext: vi.fn(() => ({})),
    }));
    vi.doMock('@/lib/payments/payout-classification', () => ({
      classifyPaystackError: vi.fn(),
      classifyStripeError: vi.fn(),
    }));
    vi.doMock('@/lib/logger', () => ({
      logger: {
        error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        withContext: vi.fn(() => ({
          error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        })),
      },
    }));
  });

  it('flagged held payout (adjustment_link_failed) returns 409, consumeStepUp NOT called, no writes', async () => {
    process.env.ENABLE_PAYOUTS = 'true';

    mockFromImpl = (table: string) => {
      const chain = chainMock({ data: null, error: null });
      if (table === 'business_payouts') {
        chain.single = vi.fn().mockResolvedValue({
          data: {
            id: 'payout-flagged',
            business_id: 'b1',
            net_amount: 5000,
            status: 'held',
            payout_account_id: 'pa-1',
            period_start: '2025-01-01',
            period_end: '2025-01-07',
            flags: [{ type: 'adjustment_link_failed', message: 'test', severity: 'critical' }],
          },
          error: null,
        });
      }
      return chain;
    };

    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn(() => ({
        from: (table: string) => mockFromImpl(table),
        rpc: vi.fn().mockImplementation((name: string) => Promise.resolve({
          data: name === 'tax_refund_payout_currencies_980' ? [] : name === 'tax_refund_payout_projection_980' ? { affected: false } : null, error: null,
        })),
      })),
    }));

    approveModule = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makeRequest('/api/admin/payouts/payout-flagged/approve', {
      transfer_method: 'manual_bank',
      stepUpId: 'su-1',
    });
    const res = await approveModule.POST(req, { params: Promise.resolve({ id: 'payout-flagged' }) });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('adjustment');

    // Verify consumeStepUp was NOT called (the flag check is before step-up)
    const { consumeStepUp: mockConsumeStepUp } = await import('@/lib/admin-step-up');
    expect((mockConsumeStepUp as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);

    delete process.env.ENABLE_PAYOUTS;
  });

  it('approve: 409 on pending flag, step-up not consumed', async () => {
    process.env.ENABLE_PAYOUTS = 'true';

    mockFromImpl = (table: string) => {
      const chain = chainMock({ data: null, error: null });
      if (table === 'business_payouts') {
        chain.single = vi.fn().mockResolvedValue({
          data: {
            id: 'payout-pending-flag',
            business_id: 'b1',
            net_amount: 5000,
            status: 'held',
            payout_account_id: 'pa-1',
            period_start: '2025-01-01',
            period_end: '2025-01-07',
            flags: [{ type: 'adjustment_link_pending', message: 'Linking 2 adjustment(s)', severity: 'critical', adjustment_ids: ['adj-1', 'adj-2'] }],
          },
          error: null,
        });
      }
      return chain;
    };

    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn(() => ({
        from: (table: string) => mockFromImpl(table),
        rpc: vi.fn().mockImplementation((name: string) => Promise.resolve({
          data: name === 'tax_refund_payout_currencies_980' ? [] : name === 'tax_refund_payout_projection_980' ? { affected: false } : null, error: null,
        })),
      })),
    }));

    approveModule = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makeRequest('/api/admin/payouts/payout-pending-flag/approve', {
      transfer_method: 'manual_bank',
      stepUpId: 'su-1',
    });
    const res = await approveModule.POST(req, { params: Promise.resolve({ id: 'payout-pending-flag' }) });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('adjustment');

    // Verify consumeStepUp was NOT called
    const { consumeStepUp: mockConsumeStepUp } = await import('@/lib/admin-step-up');
    expect((mockConsumeStepUp as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);

    delete process.env.ENABLE_PAYOUTS;
  });
});

// ═══════════════════════════════════════════════════════════════
let cronPaystackEligible = false;
// cron auto-payout — one-sum creation (refund fix PR 4), transfer gating, held payout release
// ═══════════════════════════════════════════════════════════════

describe('cron auto-payout: one-sum creation, transfer gating and held payout release', () => {
  let cronModule: typeof import('@/app/api/cron/auto-payout/route');

  beforeEach(async () => {
    vi.clearAllMocks();
    mockLoggerError.mockClear();
    mockLoggerWarn.mockClear();
    vi.resetModules();

    // Cron uses verifyCronAuth, not requirePlatformAdmin
    vi.doMock('@/lib/cron-auth', () => ({
      verifyCronAuth: vi.fn().mockReturnValue(null), // null = authorized
    }));
    vi.doMock('@/lib/observability/cron', () => ({
      createCronLogger: vi.fn(() => ({
        started: vi.fn(),
        completed: vi.fn(),
        failed: vi.fn(),
      })),
    }));
    vi.doMock('@/lib/countries', () => ({
      loadCountries: vi.fn().mockResolvedValue(undefined),
      getCountry: vi.fn(() => ({ currency_code: 'NGN' })),
    }));
    vi.doMock('@/lib/constants', () => ({
      getCurrencyCode: vi.fn(() => 'NGN'),
      getPaymentGatewayForCountry: vi.fn(() => 'paystack'),
      CountryCode: {},
    }));
    vi.doMock('@/lib/platformSettings', () => ({
      loadPlatformSettings: vi.fn().mockResolvedValue({
        payout_cooling_period_days: 7,
        fraud_velocity_threshold: 50,
        minimum_payout: { NG: 100 },
      }),
    }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/templates', () => ({
    }));
    vi.doMock('@/lib/errors', () => ({
      safeLogErrorContext: vi.fn(() => ({})),
    }));
    cronPaystackEligible = false;
    vi.doMock('@/lib/payments/payout-classification', () => ({
      classifyPaystackError: vi.fn(),
      isEligiblePaystackAccount: vi.fn(() => cronPaystackEligible),
    }));
    vi.doMock('@/lib/logger', () => ({
      logger: {
        error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        withContext: vi.fn(() => ({
          error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(),
        })),
      },
    }));
    vi.doMock('@sentry/nextjs', () => ({
      captureException: vi.fn(),
      captureMessage: vi.fn(),
    }));
  });

  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS;
    process.env.PAYSTACK_SECRET_KEY = '';
    vi.restoreAllMocks();
  });

  function makeCronRequest() {
    return new NextRequest(new URL('/api/cron/auto-payout', 'http://localhost:3000'), {
      method: 'GET',
      headers: { 'Authorization': 'Bearer test-cron-secret' },
    });
  }

  const ACCOUNT = { id: 'pa-ok', business_id: 'biz-ok', is_active: true, verified_at: '2024-01-01', gateway: 'paystack', bank_code: '058', account_number: '1234567890', account_name: 'Test' };
  const cronShop = (id: string, extra: FakeRow = {}) => ({ id, name: id, created_at: '2024-01-01', country_code: 'NG', verification_level: 'basic', payout_limit_monthly: 999999, timezone: 'Africa/Lagos', payout_mode: 'platform_managed', ...extra });

  /** Paystack fake: a fresh Response per call (a body can be read once), requests recorded. */
  function stubPaystack() {
    const calls: { url: string; body: FakeRow }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({ status: true, data: { recipient_code: 'rc', transfer_code: 'tc' } }), { status: 200 });
    });
    return calls;
  }

  /** Claim / provider-submitted RPC answers for an approved transfer. */
  const transferRpc = (name: string, args: FakeRow) => {
    if (name === 'svc_claim_payout_for_transfer_exact') return { data: fakePayoutClaimSnapshot(args, 'biz-ok'), error: null };
    if (name === 'svc_verify_payout_claim_snapshot') return { data: true, error: null };
    if (name === 'mark_payout_provider_submitted') return { data: [{ submitted_id: args.p_payout_id }], error: null };
    if (name === 'svc_release_held_payout') return { data: { status: 'released' }, error: null };
    return undefined;
  };

  async function runCron(cfg: OneSumFakeConfig) {
    const fake = oneSumFake({ rpc: transferRpc, ...cfg });
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: vi.fn(() => fake.client) }));
    process.env.ENABLE_PAYOUTS = 'true';
    cronModule = await import('@/app/api/cron/auto-payout/route');
    const res = await cronModule.GET(makeCronRequest());
    const rpcNames = fake.seen.rpcs.map(([name]) => name);
    return { res, body: await res.json(), seen: fake.seen, rpcNames };
  }

  /** An approvable shop: old, verified, eligible Paystack account, one held NGN sale. */
  function approvable(extra: OneSumFakeConfig = {}): OneSumFakeConfig {
    return {
      businesses: [cronShop('biz-ok')],
      heldSales: { 'biz-ok': [{ payment_id: 'pay-1', created_at: '2025-06-01T12:00:00.000Z', currency: 'NGN' }] },
      accounts: { 'biz-ok': ACCOUNT },
      ...extra,
    };
  }

  // ── Held payout release tests ──

  /** Held payouts of one eligible shop; only `held-ok` is eligible for release. */
  function releaseFixture(other: FakeRow): OneSumFakeConfig {
    return {
      businesses: [cronShop('biz-ok')],
      accounts: { 'biz-ok': { id: 'pa-ok' } },
      heldPayouts: [
        { id: 'held-ok', business_id: 'biz-ok', currency: 'NGN', flags: [], hold_reason: null },
        { business_id: 'biz-ok', currency: 'NGN', hold_reason: null, ...other },
      ],
    };
  }

  it('flagged held payout is NOT released (adjustment_link_failed); paired control is', async () => {
    const { res, body, seen } = await runCron(releaseFixture({ id: 'held-flagged', flags: [{ type: 'adjustment_link_failed', message: 'test', severity: 'critical' }] }));
    expect(res.status).toBe(200);
    expect(seen.rpcs.filter(([n]) => n === 'svc_release_held_payout').map(([, a]) => a.p_payout_id)).toEqual(['held-ok']);
    expect(body.released).toBe(1);
    expect(seen.writes).toEqual([]);
  });

  it('held release skips pending flag (adjustment_link_pending); paired control is released', async () => {
    const { res, body, seen } = await runCron(releaseFixture({ id: 'held-pending-flag', flags: [{ type: 'adjustment_link_pending', message: 'Linking', severity: 'critical', adjustment_ids: ['adj-1'] }] }));
    expect(res.status).toBe(200);
    expect(seen.rpcs.filter(([n]) => n === 'svc_release_held_payout').map(([, a]) => a.p_payout_id)).toEqual(['held-ok']);
    expect(body.released).toBe(1);
    expect(seen.writes).toEqual([]);
  });

  it('held payout with a database hold reason is NOT released (waits for an admin); paired control is', async () => {
    const { res, body, seen } = await runCron(releaseFixture({ id: 'held-first', flags: [], hold_reason: 'first_payout_under_sum' }));
    expect(res.status).toBe(200);
    expect(seen.rpcs.filter(([n]) => n === 'svc_release_held_payout').map(([, a]) => a.p_payout_id)).toEqual(['held-ok']);
    expect(body.released).toBe(1);
  });

  it('unflagged eligible held payout IS released, through svc_release_held_payout (held → pending), never a direct UPDATE to approved', async () => {
    const { res, body, seen, rpcNames } = await runCron({
      businesses: [cronShop('biz-ok')],
      accounts: { 'biz-ok': { id: 'pa-ok' } },
      heldPayouts: [{ id: 'held-ok', business_id: 'biz-ok', currency: 'NGN', flags: [], hold_reason: null }],
    });
    expect(res.status).toBe(200);
    expect(body.released).toBe(1);
    expect(rpcNames).toEqual(['svc_release_held_payout']);
    expect(seen.rpcs[0][1]).toEqual({ p_payout_id: 'held-ok' });
    expect(seen.writes).toEqual([]);
    // Release never sends money.
    expect(rpcNames).not.toContain('svc_claim_payout_for_transfer_exact');
  });

  // ── One-sum creation and transfer gating (replaces the three-phase
  // adjustment-linking tests: the database creates the payout and applies
  // adjustments atomically; the job only decides whether to send it) ──

  it('cron (replaces happy path with adjustments): approved decision creates pending via svc_create_payout, then claims and sends the amount the database decided', async () => {
    cronPaystackEligible = true;
    process.env.PAYSTACK_SECRET_KEY = TEST_PAYSTACK_KEY;
    const paystack = stubPaystack();
    const { res, body, seen, rpcNames } = await runCron(approvable({
      owedNow: 9000,
      // The database decides the payout amount (e.g. after adjustments), not the app.
      create: (p) => ({ data: { payout_id: 'payout-ok-1', status: p.status, hold_reason: null, net_amount: 8500, gross_amount: 9000, platform_fee: 400, gateway_fee: 100 }, error: null }),
    }));
    expect(res.status).toBe(200);
    expect(seen.creates).toHaveLength(1);
    expect(seen.creates[0]).toMatchObject({ business_id: 'biz-ok', currency: 'NGN', status: 'pending', payout_account_id: 'pa-ok', auto_generated: true, minimum_amount: 100 });
    expectNoAmountsSent(seen.creates[0]);
    expect(seen.rpcs.find(([n]) => n === 'svc_claim_payout_for_transfer_exact')?.[1]).toEqual({ p_payout_id: 'payout-ok-1', p_transfer_method: 'paystack_transfer', p_approved_by: null, p_expected_account_id: 'pa-ok', p_expected_amount: 8500, p_expected_currency: 'NGN', p_expected_country: 'NG', p_expected_gateway: 'paystack' });
    expect(rpcNames.indexOf('svc_create_payout')).toBeLessThan(rpcNames.indexOf('svc_claim_payout_for_transfer_exact'));
    const transfer = paystack.find(c => c.url.endsWith('/transfer'));
    expect(transfer?.body.amount).toBe(850000);
    expect(body).toMatchObject({ generated: 1, autoApproved: 1, transferred: 1 });
    expect(seen.writes).toEqual([]);
  });

  it('M678 cron rechecks current exact claim after recipient creation and does not transfer on stale proof', async () => {
    cronPaystackEligible = true;
    process.env.PAYSTACK_SECRET_KEY = TEST_PAYSTACK_KEY;
    const paystack = stubPaystack();
    let proofs = 0;
    const { res, seen } = await runCron(approvable({ rpc: (name, args) => {
      if (name === 'svc_verify_payout_claim_snapshot') return { data: ++proofs === 1, error: null };
      if (name === 'mark_payout_review_required') return { data: [{ review_id: args.p_payout_id }], error: null };
      return transferRpc(name, args);
    } }));
    expect(res.status).toBe(200);
    expect(proofs).toBe(2);
    expect(paystack.map(c => c.url)).toEqual(['https://api.paystack.co/transferrecipient']);
    expect(seen.rpcs.some(([name]) => name === 'mark_payout_review_required')).toBe(true);
    expect(seen.rpcs.some(([name]) => name === 'mark_payout_provider_submitted')).toBe(false);
  });

  it.each([true,false])('M678 cron malformed destination handles exact token=%s without any provider request',async recognizable=>{
    cronPaystackEligible=true;process.env.PAYSTACK_SECRET_KEY=TEST_PAYSTACK_KEY;
    const paystack=stubPaystack();
    const {res,seen}=await runCron(approvable({rpc:(name,args)=>{
      if(name==='svc_claim_payout_for_transfer_exact')return {data:{...fakePayoutClaimSnapshot(args,'biz-ok'),account_name:null,...(!recognizable?{claim_token:'wrong-token'}:{})},error:null};
      if(name==='mark_payout_review_required')return {data:[{review_id:args.p_payout_id}],error:null};
      return transferRpc(name,args);
    }}));
    expect(res.status).toBe(200);expect(paystack).toEqual([]);
    expect(seen.rpcs.some(([name])=>name==='mark_payout_review_required')).toBe(recognizable);
    expect(seen.rpcs.some(([name])=>name==='mark_payout_provider_submitted')).toBe(false);
  });

  it('cron (replaces link failure): a payout the database creates held is never claimed or sent', async () => {
    cronPaystackEligible = true;
    process.env.PAYSTACK_SECRET_KEY = TEST_PAYSTACK_KEY;
    const paystack = stubPaystack();
    const { res, body, rpcNames } = await runCron(approvable({
      create: () => ({ data: { payout_id: 'payout-held-1', status: 'held', hold_reason: 'first_payout_under_sum', net_amount: 9000, gross_amount: 9000, platform_fee: 0, gateway_fee: 0 }, error: null }),
    }));
    expect(res.status).toBe(200);
    expect(rpcNames).toContain('svc_create_payout');
    expect(rpcNames).not.toContain('svc_claim_payout_for_transfer_exact');
    expect(paystack).toEqual([]);
    expect(body).toMatchObject({ generated: 1, autoApproved: 0, transferred: 0, held: 1 });
  });

  it('cron (replaces promote fails): a database refusal creates nothing, no claim, no Paystack, listed', async () => {
    cronPaystackEligible = true;
    process.env.PAYSTACK_SECRET_KEY = TEST_PAYSTACK_KEY;
    const paystack = stubPaystack();
    const { res, body, rpcNames, seen } = await runCron(approvable({
      create: () => ({ data: null, error: { message: 'payout_create_refused: figure_changed' } }),
    }));
    expect(res.status).toBe(200);
    expect(rpcNames).not.toContain('svc_claim_payout_for_transfer_exact');
    expect(paystack).toEqual([]);
    expect(body.generated).toBe(0);
    expect(body.listed).toEqual([{ business_id: 'biz-ok', currency: 'NGN', reason: 'figure_changed' }]);
    expect(seen.writes).toEqual([]);
  });

  it('cron (replaces link updates 0 rows): a shop that cannot be auto-approved is created pending with its hold reasons; claim NOT called', async () => {
    cronPaystackEligible = true;
    process.env.PAYSTACK_SECRET_KEY = TEST_PAYSTACK_KEY;
    const paystack = stubPaystack();
    const { res, body, seen, rpcNames } = await runCron(approvable({ businesses: [cronShop('biz-ok', { verification_level: 'unverified' })] }));
    expect(res.status).toBe(200);
    expect(seen.creates).toHaveLength(1);
    expect(seen.creates[0].status).toBe('pending');
    expect(seen.creates[0].flags).toEqual(expect.arrayContaining([expect.objectContaining({ message: 'Business not verified' })]));
    expect(rpcNames).not.toContain('svc_claim_payout_for_transfer_exact');
    expect(paystack).toEqual([]);
    expect(body).toMatchObject({ generated: 1, autoApproved: 0, transferred: 0 });
  });

  it('cron: no-adjustment create has flags as array, not null', async () => {
    const { res, seen } = await runCron(approvable());
    expect(res.status).toBe(200);
    // The create payload must have flags as an array, never null or undefined
    expect(seen.creates).toHaveLength(1);
    expect(Array.isArray(seen.creates[0].flags)).toBe(true);
    expect(seen.creates[0].flags).not.toBeNull();
  });
});
