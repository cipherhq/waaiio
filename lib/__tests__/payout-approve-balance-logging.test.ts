/**
 * #601/#664 Defect 1: Balance-check DB errors during payout approval
 * must emit structured logger.error (observability) and return HTTP 500
 * (fail-closed). Previously these paths returned 500 silently.
 *
 * Tests use the REAL safeLogErrorContext sanitizer (lib/errors.ts) to
 * verify that sensitive DB error messages are stripped from log output.
 *
 * Refund fix PR 4: the in-app balance sum (platform_fees, prior payouts and
 * adjustments read separately) was replaced by one database function,
 * svc_payout_figures. Its three read paths collapse into one; the tests keep
 * the same guarantees (log + fail closed, sanitized logs, no step-up spent on a
 * payout that would be refused):
 * 1. figures RPC error            → 500 + logger.error (replaces balanceError)
 * 2. figures refused by the DB    → 409 figures_refused, before step-up (replaces priorError: reconciliation refusals now come from the DB)
 * 3. payout over owed now         → 409 over_owed_now, before step-up (replaces balAdjError: the balance formula is now the DB's)
 * 4. Sensitive DB error message is stripped by real sanitizer
 * 5. Happy path (manual_bank) → 200 + { success: true, status: 'approved' }
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// Mock verification limit — always allow
vi.mock('@/lib/payouts/verification-limit', () => ({
  checkVerificationLimit: vi.fn().mockResolvedValue({ allowed: true, limit: 999_999_999, used: 0, remaining: 999_999_999 }),
}));

// ── Shared state ──

let loggedErrors: { message: string; context: Record<string, unknown> }[] = [];

function mockLogger() {
  return {
    error: (msg: string, ctx?: Record<string, unknown>) => {
      loggedErrors.push({ message: msg, context: ctx || {} });
    },
    info: () => {},
    debug: () => {},
    warn: () => {},
    withContext: () => ({
      error: (msg: string, ctx?: Record<string, unknown>) => {
        loggedErrors.push({ message: msg, context: ctx || {} });
      },
      info: () => {},
      debug: () => {},
      warn: () => {},
    }),
  };
}

// ── Mock setup ──

// How svc_payout_figures answers. Set before each test.
let figuresMode: 'ok' | 'error' | 'refused' | 'over' | 'empty' = 'ok';
// RPCs called, and whether step-up was consumed
let rpcNames: string[] = [];
let stepUpConsumed = 0;

// Default DB error — safe code, benign message
const DB_ERROR = { message: 'connection reset', code: 'XX000' };

// Sensitive DB error — contains hostnames, credentials, PII that must NOT appear in logs
const SENSITIVE_DB_ERROR = {
  message: 'password authentication failed for user "service_role" at host db.internal.example.com:5432 (customer email: merchant@example.com)',
  code: 'FATAL',
};

// Choose which error object to inject
let activeError: Record<string, string> = DB_ERROR;

function makeRequest(transferMethod = 'paystack_transfer') {
  return new NextRequest(new URL('http://localhost:3000/api/admin/payouts/p1/approve'), {
    method: 'POST',
    body: JSON.stringify({ transfer_method: transferMethod, stepUpId: 'step-1', reference: 'REF-001' }),
    headers: { 'Content-Type': 'application/json' },
  });
}

function setupMocks() {
  const mockFrom = vi.fn().mockImplementation((table: string) => {
    const chain: Record<string, unknown> = {};
    ['select', 'eq', 'neq', 'in', 'is', 'single', 'maybeSingle', 'update', 'insert'].forEach(m => {
      chain[m] = vi.fn().mockReturnValue(chain);
    });

    if (table === 'business_payouts') {
      chain.single = vi.fn().mockResolvedValue({
        data: {
          id: 'p1', business_id: 'b1', status: 'pending',
          net_amount: 100, currency: 'NGN', payout_account_id: 'pa1', flags: [],
          transfer_method: 'paystack_transfer',
        },
      });
      // For the manual_bank update chain
      const updateChain: Record<string, unknown> = {};
      ['eq', 'in', 'select'].forEach(m => { updateChain[m] = vi.fn().mockReturnValue(updateChain); });
      updateChain.select = vi.fn().mockResolvedValue({ data: [{ id: 'p1' }] });
      chain.update = vi.fn().mockReturnValue(updateChain);

    } else if (table === 'businesses') {
      chain.single = vi.fn().mockResolvedValue({
        data: { verification_level: 'verified', country_code: 'NG', name: 'Test Biz', owner_id: 'u1' },
      });
    } else if (table === 'payout_accounts') {
      chain.maybeSingle = vi.fn().mockResolvedValue({
        data: { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: 'paystack' },
      });
      chain.single = vi.fn().mockResolvedValue({
        data: { bank_code: '058', account_number: '0123456789', account_name: 'Test', gateway: 'paystack' },
      });
    } else if (table === 'admin_audit_logs') {
      chain.insert = vi.fn().mockResolvedValue({});
    } else if (table === 'profiles') {
      chain.single = vi.fn().mockResolvedValue({ data: { email: 'admin@test.com' } });
    } else {
      chain.single = vi.fn().mockResolvedValue({ data: null });
    }
    return chain;
  });

  vi.doMock('@/lib/supabase/service', () => ({
    createServiceClient: vi.fn().mockReturnValue({
      from: mockFrom,
      rpc: vi.fn().mockImplementation((name: string) => {
        rpcNames.push(name);
        if (name === 'svc_payout_figures') {
          if (figuresMode === 'error') return Promise.resolve({ data: null, error: activeError });
          if (figuresMode === 'refused') return Promise.resolve({ data: { refused: 'currency_review' }, error: null });
          if (figuresMode === 'empty') return Promise.resolve({ data: {}, error: null });
          const owed = figuresMode === 'over' ? 60 : 950;
          return Promise.resolve({ data: { owed_now: owed, owed_now_without_payout: owed }, error: null });
        }
        if (name === 'svc_approve_manual_payout_exact') {
          return Promise.resolve({ data: { status: 'approved' }, error: null });
        }
        if (name === 'claim_payout_for_transfer') {
          return Promise.resolve({
            data: [{ claimed_id: 'p1', claimed_token: 'tok', idempotency_key: 'payout_p1' }],
            error: null,
          });
        }
        if (name === 'mark_payout_provider_submitted') {
          return Promise.resolve({ data: [{ submitted_id: 'p1' }], error: null });
        }
        if (name === 'check_session_exists') {
          return { maybeSingle: vi.fn().mockResolvedValue({ data: { exists: true }, error: null }) };
        }
        return Promise.resolve({ data: null, error: null });
      }),
    }),
  }));

  vi.doMock('@/lib/admin-auth', () => ({
    requirePlatformAdmin: vi.fn().mockResolvedValue({ id: 'admin-1', role: 'admin', aal: 'aal2', bearerToken: 'test-bearer' }),
    getSessionIdFromToken: vi.fn().mockReturnValue('test-session-id'),
  }));
  vi.doMock('@/lib/admin-step-up', () => ({
    consumeStepUp: vi.fn().mockImplementation(async () => { stepUpConsumed++; return true; }),
    StepUpError: class extends Error { constructor(m: string) { super(m); this.name = 'StepUpError'; } },
  }));
  vi.doMock('@/lib/admin-audit', () => ({
    logAdminAudit: vi.fn().mockResolvedValue(undefined),
  }));
  vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
  vi.doMock('@/lib/email/templates', () => ({
    payoutApprovedEmail: vi.fn(), payoutPaidEmail: vi.fn(),
  }));
  vi.doMock('@/lib/logger', () => ({ logger: mockLogger() }));
  // Real safeLogErrorContext — NOT mocked. Uses actual sanitizer from lib/errors.ts.
  // lib/errors and lib/redact are NOT in vi.doMock — they load as real modules.
}

// ═══════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════

describe('#601/#664: Balance-check DB errors log and fail closed', () => {
  beforeEach(() => {
    loggedErrors = [];
    figuresMode = 'ok';
    rpcNames = [];
    stepUpConsumed = 0;
    activeError = DB_ERROR;
    vi.restoreAllMocks();
    vi.resetModules();
    process.env.ENABLE_PAYOUTS = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'test_key';
  });
  afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); });

  it('figures RPC error → HTTP 500 + logger.error with payout_id and business_id, no step-up, no claim', async () => {
    figuresMode = 'error';
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'p1' }) });

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('Failed to load payout figures');

    const figuresLog = loggedErrors.find(e => e.message.includes('Figures check failed'));
    expect(figuresLog).toBeDefined();
    expect(figuresLog!.context.payout_id).toBe('p1');
    expect(figuresLog!.context.business_id).toBe('b1');
    expect(figuresLog!.context.errorName).toBe('Error');
    expect(stepUpConsumed).toBe(0);
    expect(rpcNames).toEqual(['svc_payout_figures']);
  });

  it('figures refused by the database → HTTP 409 figures_refused, no step-up, no claim', async () => {
    figuresMode = 'refused';
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'p1' }) });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('figures_refused');
    expect(body.reason).toBe('currency_review');
    expect(stepUpConsumed).toBe(0);
    expect(rpcNames).toEqual(['svc_payout_figures']);
  });

  it('figures without a readable amount fail closed → HTTP 409 figures_refused, no step-up, no claim', async () => {
    figuresMode = 'empty';
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'figures_refused', reason: 'figures_unavailable' });
    expect(stepUpConsumed).toBe(0);
    expect(rpcNames).toEqual(['svc_payout_figures']);
  });

  it('payout over what the shop is owed now → HTTP 409 over_owed_now, no step-up, no claim', async () => {
    figuresMode = 'over';
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'p1' }) });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('over_owed_now');
    expect(stepUpConsumed).toBe(0);
    expect(rpcNames).toEqual(['svc_payout_figures']);
  });

  it('sensitive DB error message is stripped — only approved sanitized fields in log context', async () => {
    figuresMode = 'error';
    activeError = SENSITIVE_DB_ERROR;
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'p1' }) });

    expect(res.status).toBe(500);

    const figuresLog = loggedErrors.find(e => e.message.includes('Figures check failed'));
    expect(figuresLog).toBeDefined();

    // Real safeLogErrorContext strips message text. Only errorName, errorCode, retryable are allowed.
    const ctx = figuresLog!.context;
    expect(ctx.payout_id).toBe('p1');
    expect(ctx.business_id).toBe('b1');

    // The sensitive message must NOT appear anywhere in the context
    const contextJson = JSON.stringify(ctx);
    expect(contextJson).not.toContain('password authentication failed');
    expect(contextJson).not.toContain('service_role');
    expect(contextJson).not.toContain('db.internal.example.com');
    expect(contextJson).not.toContain('merchant@example.com');
    expect(contextJson).not.toContain('5432');

    // Only approved keys from safeLogErrorContext: errorName, errorCode, retryable
    // Plus our route-added keys: payout_id, business_id
    const allowedKeys = new Set(['payout_id', 'business_id', 'errorName', 'errorCode', 'retryable']);
    for (const key of Object.keys(ctx)) {
      expect(allowedKeys.has(key)).toBe(true);
    }
    // Nor in any other logged line
    expect(JSON.stringify(loggedErrors)).not.toContain('password authentication failed');
  });

  it('happy path (manual_bank) → HTTP 200 + { success: true, status: approved }, no figures error logs', async () => {
    figuresMode = 'ok';
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    // manual_bank bypasses provider calls — simplest complete success path
    const res = await POST(makeRequest('manual_bank'), { params: Promise.resolve({ id: 'p1' }) });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.status).toBe('approved');
    expect(rpcNames).toEqual(['svc_payout_figures', 'svc_approve_manual_payout_exact']);

    // No figures/approve error logs on the happy path
    const errors = loggedErrors.filter(e =>
      e.message.includes('Figures check failed') || e.message.includes('Manual approve failed'),
    );
    expect(errors).toHaveLength(0);
  });
});
