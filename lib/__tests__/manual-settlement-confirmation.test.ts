/**
 * Manual payout settlement confirmation tests.
 *
 * Validates:
 * - manual_bank approve sets status='approved' (not 'paid')
 * - manual_cash is rejected (removed from allowlist)
 * - confirm-settlement requires non-empty transfer_reference
 * - confirm-settlement only works on approved + manual_bank payouts
 * - confirm-settlement rejects wrong business_id (via payout lookup)
 * - confirm-settlement is idempotent (CAS prevents double confirmation)
 * - automated transfers are rejected by confirm-settlement
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// Mock verification limit — always allow
vi.mock('@/lib/payouts/verification-limit', () => ({
  checkVerificationLimit: vi.fn().mockResolvedValue({ allowed: true, limit: 999_999_999, used: 0, remaining: 999_999_999 }),
}));

let capturedLogs: string[] = [];

function captureAll(...args: unknown[]): void {
  capturedLogs.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' '));
}

function mockLogger() {
  return {
    error: captureAll, info: captureAll, debug: captureAll, warn: captureAll,
    withContext: () => ({ error: captureAll, info: captureAll, debug: captureAll, warn: captureAll }),
  };
}

function makePostRequest(url: string, body: Record<string, unknown>) {
  return new NextRequest(new URL(url, 'http://localhost:3000'), {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

// ═══════════════════════════════════════════════════════════
// Approve route: manual_bank → approved (not paid)
// ═══════════════════════════════════════════════════════════

describe('Manual payout: approve sets approved status', () => {
  beforeEach(() => {
    capturedLogs = [];
    vi.restoreAllMocks();
    vi.resetModules();
    process.env.ENABLE_PAYOUTS = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'test_paystack_key';
    process.env.STRIPE_SECRET_KEY = 'test_stripe_key';
  });

  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS;
    delete process.env.PAYSTACK_SECRET_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    vi.restoreAllMocks();
  });

  it('manual_bank approval sets status to approved, not paid', async () => {
    let capturedUpdatePayload: Record<string, unknown> | null = null;

    vi.doMock('@/lib/admin-auth', () => ({ requirePlatformAdmin: vi.fn().mockResolvedValue({ id: 'admin-1' }) }));
    vi.doMock('@/lib/admin-step-up', () => ({
      consumeStepUp: vi.fn().mockResolvedValue(undefined),
      StepUpError: class extends Error {},
    }));
    vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn().mockResolvedValue({}) }));
    vi.doMock('@/lib/logger', () => ({ logger: mockLogger() }));
    vi.doMock('@/lib/errors', () => ({ safeLogErrorContext: (e: unknown) => ({ error: String(e) }) }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/templates', () => ({
      payoutApprovedEmail: vi.fn().mockReturnValue({ subject: 's', html: 'h' }),
      payoutPaidEmail: vi.fn().mockReturnValue({ subject: 's', html: 'h' }),
    }));
    vi.doMock('@/lib/constants', () => ({
      formatCurrency: (a: number) => `NGN ${a}`,
    }));
    vi.doMock('@/lib/countries', () => ({ getCountry: () => ({ currency_code: 'NGN' }) }));
    vi.doMock('@/lib/platformSettings', () => ({ loadPlatformSettings: vi.fn().mockResolvedValue({}) }));
    const payoutData = {
      id: 'p1', business_id: 'b1', status: 'pending',
      net_amount: 100, currency: 'USD', payout_account_id: 'pa1',
      period_start: '2024-01-01', period_end: '2024-01-07',
      flags: [],
    };

    const mockFrom = vi.fn().mockImplementation((table: string) => {
      const chain: Record<string, unknown> = {};
      ['select', 'eq', 'neq', 'in', 'is', 'not', 'single', 'maybeSingle', 'gte', 'insert'].forEach(m => {
        chain[m] = vi.fn().mockReturnValue(chain);
      });
      if (table === 'business_payouts') {
        chain.single = vi.fn().mockResolvedValue({ data: payoutData });
        const updateChain: Record<string, unknown> = {};
        ['eq', 'in', 'select', 'is', 'contains'].forEach(m => { updateChain[m] = vi.fn().mockReturnValue(updateChain); });
        updateChain.select = vi.fn().mockResolvedValue({ data: [{ id: 'p1' }] });
        chain.update = vi.fn().mockImplementation((payload: Record<string, unknown>) => {
          capturedUpdatePayload = payload;
          return updateChain;
        });
      } else if (table === 'businesses') {
        chain.single = vi.fn().mockResolvedValue({ data: { id: 'b1', verification_level: 'basic', country_code: 'NG', name: 'Test Biz', owner_id: 'u1' } });
      } else if (table === 'payout_accounts') {
        chain.single = vi.fn().mockResolvedValue({ data: { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: 'paystack' } });
        chain.maybeSingle = vi.fn().mockResolvedValue({ data: { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: 'paystack' } });
      } else if (table === 'platform_fees') {
        chain.select = vi.fn().mockReturnValue(chain);
        (chain as Record<string, unknown>).eq = vi.fn().mockReturnValue(chain);
        (chain as Record<string, unknown>).is = vi.fn().mockResolvedValue({ data: [] });
      } else if (table === 'payout_adjustments') {
        // Chained query: .select('amount').eq('business_id', ...) or .select('id, amount').eq(...)...
        const adjChain: Record<string, unknown> = {};
        ['select', 'eq', 'in', 'is'].forEach(m => { adjChain[m] = vi.fn().mockReturnValue(adjChain); });
        // Terminal — resolves the query
        Object.assign(adjChain, { then: (fn: (v: { data: unknown[] }) => void) => Promise.resolve({ data: [] }).then(fn) });
        // Make it thenable for await
        chain.select = vi.fn().mockReturnValue(adjChain);
        return chain;
      } else if (table === 'profiles') {
        chain.single = vi.fn().mockResolvedValue({ data: { email: 'test@test.com' } });
      } else if (table === 'notifications') {
        chain.insert = vi.fn().mockResolvedValue({ data: null });
      }
      return chain;
    });

    // Refund fix PR 4: the amount check reads the one-sum figures, and the
    // manual approval is the svc_approve_manual_payout_exact DB function (no direct UPDATE).
    const rpcCalls: Array<[string, Record<string, unknown>]> = [];
    const rpc = vi.fn().mockImplementation((name: string, args: Record<string, unknown>) => {
      rpcCalls.push([name, args]);
      if (name === 'svc_payout_figures') return Promise.resolve({ data: { owed_now: 99999, owed_now_without_payout: 99999 }, error: null });
      if (name === 'svc_approve_manual_payout_exact') return Promise.resolve({ data: { status: 'approved' }, error: null });
      return Promise.resolve({ data: [], error: null });
    });
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn(() => ({ from: mockFrom, rpc })),
    }));

    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'manual_bank', reference: 'REF-1', notes: 'n' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });

    expect(res.status).toBe(200);
    const responseBody = await res.json();
    expect(responseBody.status).toBe('approved');
    expect((await import('@/lib/email/templates')).payoutApprovedEmail).toHaveBeenCalledWith('Test Biz', expect.stringMatching(/^USD\s/), 'manual_bank');

    // Approval goes through the approve DB function only — never a direct
    // UPDATE and never a settlement/paid transition.
    expect(rpcCalls.map(c => c[0])).toEqual(['svc_payout_figures', 'svc_approve_manual_payout_exact']);
    expect(rpcCalls[0][1]).toEqual({ p_business_id: 'b1', p_currency: 'USD', p_payout_id: 'p1' });
    expect(rpcCalls[1][1]).toEqual({ p_payout_id: 'p1', p_admin_id: 'admin-1', p_expected_account_id: 'pa1', p_reference: 'REF-1', p_notes: 'n' });
    expect(capturedUpdatePayload).toBeNull();
  });

  it.each([
    [{ status: 'stopped' }, 'payout_stopped'],
    [{ status: 'refused', reason: 'payout_exceeds_owed_now' }, 'approve_refused'],
  ])('manual_bank approval result %j → 409 %s, no email', async (result, code) => {
    vi.doMock('@/lib/admin-auth', () => ({ requirePlatformAdmin: vi.fn().mockResolvedValue({ id: 'admin-1' }) }));
    vi.doMock('@/lib/admin-step-up', () => ({ consumeStepUp: vi.fn().mockResolvedValue(undefined), StepUpError: class extends Error {} }));
    vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn().mockResolvedValue({}) }));
    vi.doMock('@/lib/logger', () => ({ logger: mockLogger() }));
    vi.doMock('@/lib/errors', () => ({ safeLogErrorContext: (e: unknown) => ({ error: String(e) }) }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
    const payoutData = { id: 'p1', business_id: 'b1', status: 'pending', net_amount: 100, currency: 'USD', payout_account_id: 'pa1', flags: [] };
    const from = vi.fn().mockImplementation((table: string) => {
      const chain: Record<string, unknown> = {};
      ['select', 'eq', 'neq', 'in', 'is', 'not', 'gte', 'insert', 'update'].forEach(m => { chain[m] = vi.fn().mockReturnValue(chain); });
      chain.single = vi.fn().mockResolvedValue({ data: table === 'business_payouts' ? payoutData : { id: 'b1', verification_level: 'basic', country_code: 'NG', name: 'Test Biz', owner_id: 'u1' } });
      chain.maybeSingle = vi.fn().mockResolvedValue({ data: table === 'payout_accounts' ? { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: 'paystack' } : null });
      return chain;
    });
    const rpc = vi.fn().mockImplementation((name: string) => {
      if (name === 'svc_payout_figures') return Promise.resolve({ data: { owed_now: 99999, owed_now_without_payout: 99999 }, error: null });
      if (name === 'svc_approve_manual_payout_exact') return Promise.resolve({ data: result, error: null });
      return Promise.resolve({ data: null, error: null });
    });
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: vi.fn(() => ({ from, rpc })) }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'manual_bank' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(code);
    expect((await import('@/lib/email/client')).sendEmail).not.toHaveBeenCalled();
  });

  it('manual_cash is rejected with 400', async () => {
    vi.doMock('@/lib/admin-auth', () => ({ requirePlatformAdmin: vi.fn().mockResolvedValue({ id: 'admin-1' }) }));
    vi.doMock('@/lib/admin-step-up', () => ({
      consumeStepUp: vi.fn().mockResolvedValue(undefined),
      StepUpError: class extends Error {},
    }));
    vi.doMock('@/lib/logger', () => ({ logger: mockLogger() }));
    vi.doMock('@/lib/errors', () => ({ safeLogErrorContext: (e: unknown) => ({}) }));
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: vi.fn(() => ({ from: vi.fn(), rpc: vi.fn() })) }));

    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'manual_cash' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('transfer_method must be one of');
    expect(body.error).not.toContain('manual_cash');
  });
});

// ═══════════════════════════════════════════════════════════
// Confirm-settlement endpoint
// ═══════════════════════════════════════════════════════════

describe('Manual payout: confirm-settlement', () => {
  beforeEach(() => {
    capturedLogs = [];
    vi.restoreAllMocks();
    vi.resetModules();
    process.env.ENABLE_PAYOUTS = 'true';
  });

  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS;
    vi.restoreAllMocks();
  });

  function setupConfirmMocks(opts: {
    payoutStatus?: string;
    payoutCurrency?: string;
    payoutMethod?: string;
    payoutBusinessId?: string;
    confirmResult?: unknown[] | null;
    bizVerification?: string;
    confirmErrorMessage?: string;
  } = {}) {
    const {
      payoutStatus = 'approved',
      payoutCurrency = 'NGN',
      payoutMethod = 'manual_bank',
      payoutBusinessId = 'b1',
      confirmResult = [{ id: 'p1' }],
      bizVerification = 'basic',
      confirmErrorMessage,
    } = opts;

    vi.doMock('@/lib/admin-auth', () => ({ requirePlatformAdmin: vi.fn().mockResolvedValue({ id: 'admin-1' }) }));
    vi.doMock('@/lib/admin-step-up', () => ({
      consumeStepUp: vi.fn().mockResolvedValue(undefined),
      StepUpError: class extends Error {},
    }));
    vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn().mockResolvedValue({}) }));
    vi.doMock('@/lib/logger', () => ({ logger: mockLogger() }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/templates', () => ({
      payoutPaidEmail: vi.fn().mockReturnValue({ subject: 's', html: 'h' }),
    }));
    vi.doMock('@/lib/constants', () => ({
      formatCurrency: (a: number) => `NGN ${a}`,
    }));
    vi.doMock('@/lib/countries', () => ({ getCountry: () => ({ currency_code: 'NGN' }) }));

    const mockFrom = vi.fn().mockImplementation((table: string) => {
      const chain: Record<string, unknown> = {};
      ['select', 'eq', 'neq', 'in', 'is', 'single', 'maybeSingle', 'insert'].forEach(m => {
        chain[m] = vi.fn().mockReturnValue(chain);
      });
      if (table === 'business_payouts') {
        chain.single = vi.fn().mockResolvedValue({
          data: {
            id: 'p1', business_id: payoutBusinessId, net_amount: 100, currency: payoutCurrency, status: payoutStatus, transfer_method: payoutMethod, payout_account_id: 'pa1', notes: null,
          },
        });
      } else if (table === 'businesses') {
        chain.single = vi.fn().mockResolvedValue({
          data: { id: payoutBusinessId, verification_level: bizVerification, name: 'Test Biz', owner_id: 'u1', country_code: 'NG' },
        });
      } else if (table === 'profiles') {
        chain.single = vi.fn().mockResolvedValue({ data: { email: 'test@test.com' } });
      } else if (table === 'notifications') {
        chain.insert = vi.fn().mockResolvedValue({ data: null });
      }
      return chain;
    });

    // Settlement uses atomic RPC: confirm_manual_settlement
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn(() => ({
        from: mockFrom,
        rpc: vi.fn().mockImplementation((_name: string, _params: unknown) => {
          if (confirmErrorMessage) return Promise.resolve({ data: null, error: { message: confirmErrorMessage, code: 'P0001' } });
          if (confirmResult === null || (Array.isArray(confirmResult) && confirmResult.length === 0)) {
            return Promise.resolve({ data: [], error: { message: 'cas_conflict', code: 'P0001' } });
          }
          return Promise.resolve({ data: confirmResult, error: null });
        }),
      })),
    }));
  }

  it('confirm-settlement blocked when ENABLE_PAYOUTS is not true', async () => {
    delete process.env.ENABLE_PAYOUTS;
    setupConfirmMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {
      transfer_reference: 'REF-123', attestation: true,
    });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(503);
  });

  it('missing attestation → 400', async () => {
    setupConfirmMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {
      transfer_reference: 'REF-123',
      // attestation: true is missing
    });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('attestation');
  });

  it('valid confirmation: approved manual_bank with reference → paid', async () => {
    setupConfirmMocks({ payoutCurrency: 'USD' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {
      transfer_reference: 'NIP-20261019-123456', attestation: true,
    });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('paid');
    expect((await import('@/lib/email/templates')).payoutPaidEmail).toHaveBeenCalledWith('Test Biz', expect.stringMatching(/^USD\s/), 'NIP-20261019-123456');
  });

  it('missing transfer_reference → 400', async () => {
    setupConfirmMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {});
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('transfer_reference is required');
  });

  it('empty string transfer_reference → 400', async () => {
    setupConfirmMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {
      transfer_reference: '   ',
    });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
  });

  it('payout not in approved status → 400', async () => {
    setupConfirmMocks({ payoutStatus: 'pending' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {
      transfer_reference: 'REF-123', attestation: true,
    });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("'pending'");
  });

  it('already paid payout → 400 (not double-paid)', async () => {
    setupConfirmMocks({ payoutStatus: 'paid' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {
      transfer_reference: 'REF-123', attestation: true,
    });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("'paid'");
  });

  it('automated transfer method → 400 (must use webhooks)', async () => {
    setupConfirmMocks({ payoutMethod: 'paystack_transfer' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {
      transfer_reference: 'REF-123', attestation: true,
    });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('provider webhooks');
  });

  it('concurrent duplicate confirmation → 409 (CAS prevents double)', async () => {
    setupConfirmMocks({ confirmResult: [] }); // CAS returns 0 rows
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {
      transfer_reference: 'REF-123', attestation: true,
    });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409);
  });

  // Refund fix PR 4: when a refund changed what the shop is owed (or its
  // figures cannot be worked out), the DB refuses and the route says so with
  // a code the admin UI uses to ask whether the transfer was already sent.
  it.each(['insufficient_balance', 'payout_exceeds_owed_now', 'payout_figures_refused'])(
    'DB refusal %s → 409 confirm_refused_owed_now', async (reason) => {
      setupConfirmMocks({ confirmErrorMessage: `${reason}: shop owed less now` });
      const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
      const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', { transfer_reference: 'REF-123', attestation: true });
      const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('confirm_refused_owed_now');
      expect(body.error).toContain(reason);
    });
  // A currency problem is not a change in what the shop is owed: its own code,
  // so the admin is not asked whether the transfer was already sent.
  it('DB refusal currency_reconciliation_required → 409 confirm_refused_currency', async () => {
    setupConfirmMocks({ confirmErrorMessage: 'currency_reconciliation_required: mixed currencies' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', { transfer_reference: 'REF-123', attestation: true });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('confirm_refused_currency');
  });

  it('unverified business → 400', async () => {
    setupConfirmMocks({ bizVerification: 'unverified' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    const req = makePostRequest('/api/admin/payouts/p1/confirm-settlement', {
      transfer_reference: 'REF-123', attestation: true,
    });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('unverified');
  });
});

// ═══════════════════════════════════════════════════════════
// Source-contract: approve route allowlist
// ═══════════════════════════════════════════════════════════

describe('Manual payout: source contract', () => {
  it('ALLOWED_TRANSFER_METHODS does not include manual_cash', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/admin/payouts/[id]/approve/route.ts'), 'utf-8',
    );
    const allowlistLine = source.match(new RegExp("ALLOWED_TRANSFER_METHODS\\s*=\\s*\\[(.*?)\\]", "s"));
    expect(allowlistLine).toBeTruthy();
    expect(allowlistLine![1]).not.toContain('manual_cash');
    expect(allowlistLine![1]).toContain('manual_bank');
  });

  it('manual_bank path sets approved, not paid', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/admin/payouts/[id]/approve/route.ts'), 'utf-8',
    );
    // Find the manual path block
    const manualBlock = source.slice(
      source.indexOf('Manual methods') || source.indexOf('manual bank transfer'),
      source.indexOf('FIN-002: Atomic claim'),
    );
    // Refund fix PR 4: approval is the svc_approve_manual_payout_exact DB function
    // (shop lock + owed-now check); success is reported as 'approved'.
    expect(manualBlock).toContain("rpc('svc_approve_manual_payout_exact'");
    expect(manualBlock).toContain("manualStatus !== 'approved'");
    expect(manualBlock).toContain("status: 'approved'");
    // No direct UPDATE of business_payouts and no paid transition in this block
    expect(manualBlock).not.toContain(".update(");
    expect(manualBlock).not.toContain('paid_at');
    expect(manualBlock).not.toContain("'paid'");
  });

  it('confirm-settlement uses atomic RPC for settlement + audit', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/admin/payouts/[id]/confirm-settlement/route.ts'), 'utf-8',
    );
    // Must use the atomic RPC, not application-level CAS + separate audit
    expect(source).toContain('confirm_manual_settlement');
    expect(source).toContain('p_attestation');
    expect(source).toContain('p_transfer_ref');
    // Balance check is inside the RPC — no application-level computePlatformHeldTotals
    expect(source).not.toContain('computePlatformHeldTotals');
    expect(source).not.toContain('p_net_available');
    // Never uses non-atomic paid→approved rollback
    expect(source).not.toContain("status: 'approved', paid_at: null");
  });

  it('confirm-settlement route requires attestation before RPC call', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/admin/payouts/[id]/confirm-settlement/route.ts'), 'utf-8',
    );
    // attestation check appears before RPC call
    const attestPos = source.indexOf('attestation !== true');
    const rpcPos = source.indexOf('confirm_manual_settlement');
    expect(attestPos).toBeGreaterThan(0);
    expect(rpcPos).toBeGreaterThan(attestPos);
  });

  it('admin UI sends attestation: true and binds it in step-up params', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('admin/src/pages/Payouts.tsx'), 'utf-8',
    );
    expect(source).toContain('confirmAcknowledged');
    expect(source).toContain('attestation: true');
    expect(source).toContain('!confirmAcknowledged');
  });

  it('confirm-settlement requires transfer_reference before any DB write', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/admin/payouts/[id]/confirm-settlement/route.ts'), 'utf-8',
    );
    const refCheckPos = source.indexOf('transfer_reference is required');
    const rpcPos = source.indexOf('confirm_manual_settlement');
    expect(refCheckPos).toBeGreaterThan(0);
    expect(rpcPos).toBeGreaterThan(refCheckPos);
  });

  it('M453 uses advisory lock in both settlement and refund RPCs', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('supabase/migrations/453_settlement_confirmation.sql'), 'utf-8',
    );
    // Both RPCs must use the same advisory lock key pattern (PERFORM calls, not comments)
    const lockCalls = (source.match(/PERFORM pg_advisory_xact_lock\(hashtext\('payout_settle:/g) || []);
    expect(lockCalls.length).toBe(2); // one in confirm_manual_settlement, one in finalize_refund_execution
    // Balance check is inside the RPC, not application code
    expect(source).toContain('SUM(transaction_amount)');
    expect(source).toContain('refunded_at IS NULL');
    // Verification blocks exist
    expect(source).toContain("confirm_manual_settlement search_path incorrect");
    expect(source).toContain("claim_payout_for_transfer search_path incorrect");
  });

  it('claim_payout_for_transfer migration guards against manual_bank', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('supabase/migrations/453_settlement_confirmation.sql'), 'utf-8',
    );
    expect(source).toContain("transfer_method IS DISTINCT FROM 'manual_bank'");
    expect(source).toContain('claim_payout_for_transfer');
  });
});
