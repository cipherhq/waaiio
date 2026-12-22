import { fakePayoutClaimSnapshot, PAYOUT_CLAIM_TOKEN_FIXTURE } from './fixtures/payout-claim-snapshot';
/**
 * FIN-002: Atomic payout execution and provider idempotency tests
 *
 * Route-level tests (mocked dependencies, real route logic):
 * - Atomic claim prevents concurrent double-approval
 * - Server-generated tokens and provider keys are used
 * - Constrained state transitions (no backward to pending)
 * - Provider idempotency keys sent to providers
 * - Timeout/unknown → review_required
 * - Token-guarded finalization
 * - Manual methods bypass claim entirely
 * - Unsupported methods fail closed
 * - RPC errors are not treated as claim contention
 * - Failed finalization is not reported as success
 * - Feature gate blocks everything
 *
 * Database tests are in fin-002-db.test.ts (requires local Supabase).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// Mock verification limit helper — always allow in these payout-mechanism tests
vi.mock('@/lib/payouts/verification-limit', () => ({
  checkVerificationLimit: vi.fn().mockResolvedValue({ allowed: true, limit: 999_999_999, used: 0, remaining: 999_999_999 }),
}));

// ── Shared helpers ──

let capturedLogs: string[] = [];
let capturedFetchCalls: { url: string; body?: string; headers?: Record<string, string> }[] = [];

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

// ── Configurable mock factory ──

/** One-sum figures where the shop is owed more than the 100 payout without it. */
const OWED_FIGURES = { owed_now: 950, owed_now_without_payout: 950, debt_view: 0, sales: 1000, platform_fees: 50, gateway_fees: 0 };

/**
 * rpc stub for tests that track the transfer claim: the read-only one-sum
 * figures RPC answers with OWED_FIGURES and is not a claim; every other RPC
 * goes to onOther.
 */
function figuresThen(onOther: (name: string) => unknown) {
  return vi.fn().mockImplementation((name: string) => {
    if (name === 'svc_payout_figures') return Promise.resolve({ data: OWED_FIGURES, error: null });
    return onOther(name);
  });
}

interface MockConfig {
  claimResult?: Record<string, unknown> | null;
  proofResults?: boolean[];
  claimError?: unknown;
  submitResult?: unknown[] | null;
  submitError?: unknown;
  failResult?: unknown[] | null;
  reviewResult?: unknown[] | null;
  reviewThrows?: boolean;
  payoutData?: Record<string, unknown> | null;
  manualUpdateResult?: unknown[] | null;
  /** svc_approve_manual_payout_exact result (refund fix PR 4: manual approve is a DB function). */
  manualApproveResult?: Record<string, unknown> | null;
  /** svc_payout_figures result (refund fix PR 4: the one-sum amount check before step-up). */
  figures?: Record<string, unknown>;
  /** The payout row the approve route re-reads after a refused claim. */
  afterClaim?: Record<string, unknown>;
  fetchThrows?: boolean;
  payoutAccountGateway?: string;
  payoutAccountName?: string | null;
}

function setupMocks(config: MockConfig = {}) {
  const {
    claimResult,
    proofResults = [true,true],
    claimError = null,
    submitResult = [{ submitted_id: 'p1' }],
    submitError = null,
    failResult = [{ failed_id: 'p1' }],
    reviewResult = [{ review_id: 'p1' }],
    reviewThrows = false,
    payoutData = {
      id: 'p1', business_id: 'b1', status: 'pending',
      net_amount: 100, currency: 'NGN', payout_account_id: 'pa1',
      period_start: '2024-01-01', period_end: '2024-01-07',
    },
    manualUpdateResult = [{ id: 'p1' }],
    manualApproveResult = { status: 'approved' },
    figures = OWED_FIGURES,
    afterClaim,
    fetchThrows = false,
    payoutAccountGateway = 'paystack',
    payoutAccountName = 'Test',
  } = config;

  capturedFetchCalls = [];

  const mockFrom = vi.fn().mockImplementation((table: string) => {
    const chain: Record<string, unknown> = {};
    ['select', 'eq', 'neq', 'in', 'is', 'single', 'maybeSingle', 'update', 'insert'].forEach(m => {
      chain[m] = vi.fn().mockReturnValue(chain);
    });
    if (table === 'business_payouts') {
      let columns = '';
      chain.select = vi.fn().mockImplementation((c: string) => { columns = c ?? ''; return chain; });
      chain.single = vi.fn().mockImplementation(async () => ({
        data: afterClaim && columns.includes('stopped_by_refund_id') ? afterClaim : payoutData,
      }));
      // For manual update with .select('id') chain
      const updateChain: Record<string, unknown> = {};
      ['eq', 'in', 'select'].forEach(m => { updateChain[m] = vi.fn().mockReturnValue(updateChain); });
      updateChain.select = vi.fn().mockResolvedValue({ data: manualUpdateResult });
      chain.update = vi.fn().mockReturnValue(updateChain);
    } else if (table === 'businesses') {
      chain.single = vi.fn().mockResolvedValue({
        data: { verification_level: 'verified', country_code: 'NG', name: 'Test', owner_id: 'u1' },
      });
    } else if (table === 'payout_accounts') {
      chain.maybeSingle = vi.fn().mockResolvedValue({
        data: { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: payoutAccountGateway },
      });
      chain.single = vi.fn().mockResolvedValue({
        data: { bank_code: '058', account_number: '0123456789', account_name: payoutAccountName,
                stripe_account_id: 'acct_test', gateway: payoutAccountGateway },
      });
    } else if (table === 'platform_fees') {
      chain.is = vi.fn().mockResolvedValue({ data: [{ transaction_amount: 1000, fee_total: 50, is_direct_transfer: false, payments: { currency: "NGN" }}] });
    } else if (table === 'profiles') {
      chain.single = vi.fn().mockResolvedValue({ data: { email: 'test@test.com' } });
    } else {
      chain.single = vi.fn().mockResolvedValue({ data: null });
      chain.insert = vi.fn().mockResolvedValue({});
    }
    chain.neq = vi.fn().mockResolvedValue({ data: [] });
    return chain;
  });

  vi.doMock('@/lib/supabase/server', () => ({
    createClient: vi.fn().mockResolvedValue({ from: mockFrom }),
  }));

  // Service client mock — used for RPCs and SEC-005 DML on business_payouts
  const serviceUpdateChain: Record<string, ReturnType<typeof vi.fn>> = {};
  ['eq', 'in', 'select'].forEach(m => { serviceUpdateChain[m] = vi.fn().mockReturnValue(serviceUpdateChain); });
  serviceUpdateChain.select = vi.fn().mockResolvedValue({ data: manualUpdateResult });

  const serviceInsertChain: Record<string, ReturnType<typeof vi.fn>> = {};
  ['select'].forEach(m => { serviceInsertChain[m] = vi.fn().mockReturnValue(serviceInsertChain); });
  serviceInsertChain.select = vi.fn().mockReturnValue({ single: vi.fn().mockResolvedValue({ data: { id: 'new-payout-id' } }) });

  vi.doMock('@/lib/supabase/service', () => ({
    createServiceClient: vi.fn().mockReturnValue({
      rpc: vi.fn().mockImplementation((name: string, args: Record<string, unknown>) => {
        if (name === 'svc_claim_payout_for_transfer_exact') {
          if (claimError) return Promise.resolve({ data: null, error: claimError });
          return Promise.resolve({ data: claimResult === undefined ? fakePayoutClaimSnapshot(args) : claimResult, error: null });
        }
        if (name === 'svc_verify_payout_claim_snapshot') return Promise.resolve({ data: proofResults.shift() ?? false, error: null });
        if (name === 'mark_payout_provider_submitted') {
          if (submitError) return Promise.resolve({ data: null, error: submitError });
          return Promise.resolve({ data: submitResult, error: null });
        }
        if (name === 'mark_payout_transfer_failed') {
          return Promise.resolve({ data: failResult, error: null });
        }
        if (name === 'mark_payout_review_required') {
          if (reviewThrows) return Promise.reject(new Error('synthetic unavailable CAS'));
          return Promise.resolve({ data: reviewResult, error: null });
        }
        if (name === 'svc_payout_figures') {
          return Promise.resolve({ data: figures, error: null });
        }
        if (name === 'svc_approve_manual_payout_exact') {
          return Promise.resolve({ data: manualApproveResult, error: null });
        }
        if (name === 'check_session_exists') {
          return { maybeSingle: vi.fn().mockResolvedValue({ data: { exists: true }, error: null }) };
        }
        return Promise.resolve({ data: null, error: null });
      }),
      from: vi.fn().mockImplementation((table: string) => {
        // Get the base mock chain (same data as the old cookie client)
        const base = mockFrom(table);
        if (table === 'business_payouts') {
          // Overlay service-specific write operations
          base.update = vi.fn().mockReturnValue(serviceUpdateChain);
          base.insert = vi.fn().mockReturnValue(serviceInsertChain);
        }
        if (table === 'admin_audit_logs') {
          base.insert = vi.fn().mockResolvedValue({});
        }
        return base;
      }),
    }),
  }));

  vi.doMock('@/lib/admin-auth', () => ({
    requirePlatformAdmin: vi.fn().mockResolvedValue({ id: 'admin-1', role: 'admin', aal: 'aal2', bearerToken: 'test-bearer' }),
    getSessionIdFromToken: vi.fn().mockReturnValue('test-session-id'),
  }));
  vi.doMock('@/lib/admin-step-up', () => ({
    consumeStepUp: vi.fn().mockResolvedValue(true),
    StepUpError: class extends Error { constructor(m: string) { super(m); this.name = 'StepUpError'; } },
  }));
  vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
  vi.doMock('@/lib/email/templates', () => ({
    payoutApprovedEmail: vi.fn(), payoutPaidEmail: vi.fn(),
  }));
  vi.doMock('@/lib/logger', () => ({ logger: mockLogger() }));

  if (fetchThrows) {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network timeout'));
  } else {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const bodyStr = typeof init?.body === 'string' ? init.body : init?.body?.toString() || '';
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = init.headers;
        if (h instanceof Headers) h.forEach((v, k) => { headers[k] = v; });
        else if (Array.isArray(h)) h.forEach(([k, v]) => { headers[k] = v; });
        else Object.entries(h).forEach(([k, v]) => { headers[k] = v; });
      }
      capturedFetchCalls.push({ url, body: bodyStr, headers });

      if (url.includes('transferrecipient')) {
        return new Response(JSON.stringify({ status: true, data: { recipient_code: 'RCP_test' } }));
      }
      if (url.includes('paystack.co/transfer')) {
        return new Response(JSON.stringify({ status: true, data: { transfer_code: 'TRF_test' } }));
      }
      if (url.includes('stripe.com/v1/transfers')) {
        return new Response(JSON.stringify({ id: 'tr_test' }));
      }
      return new Response(JSON.stringify({}));
    });
  }
}

// ═══════════════════════════════════════════════════════════
// Atomic Claim
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Atomic payout claim', () => {
  beforeEach(() => {
    capturedLogs = [];
    capturedFetchCalls = [];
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

  it('second concurrent request returns 409 when claim returns empty', async () => {
    setupMocks({ claimResult: null });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409);
    expect(capturedFetchCalls.length).toBe(0);
  });

  it('successful claim proceeds to provider call and uses server-generated values', async () => {
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(200);
    expect(capturedFetchCalls.length).toBeGreaterThan(0);
  });

  // Refund fix PR 4: a refused claim says why, from the row read back.
  it.each([
    ['stopped by a refund', { status: 'rejected', stopped_by_refund_id: 'r1', stopped_by_outside_event_id: null }, 'payout_stopped'],
    ['stopped by an outside refund', { status: 'rejected', stopped_by_refund_id: null, stopped_by_outside_event_id: 'e1' }, 'payout_stopped'],
    ['rejected by an admin', { status: 'rejected', stopped_by_refund_id: null, stopped_by_outside_event_id: null }, 'payout_rejected'],
    ['still claimable (over owed now or figures refused)', { status: 'pending', stopped_by_refund_id: null, stopped_by_outside_event_id: null }, 'claim_refused_owed_now'],
  ] as const)('a claim refused because the payout was %s answers 409 %s', async (_label, afterClaim, code) => {
    setupMocks({ claimResult: null, afterClaim: { ...afterClaim } });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(code);
    expect(capturedFetchCalls.length).toBe(0);
  });

  it('a claim refused because the payout is already being sent says so (no stop or refusal code)', async () => {
    setupMocks({ claimResult: null, afterClaim: { status: 'processing', stopped_by_refund_id: null, stopped_by_outside_event_id: null } });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.status).toBe('already_claimed');
    expect(body.code).toBeUndefined();
  });

  it('RPC error returns 500, NOT 409 (not treated as claim contention)', async () => {
    setupMocks({ claimError: { message: 'connection refused' } });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(500);
    expect(capturedFetchCalls.length).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════
// Provider Idempotency
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Provider idempotency keys (server-generated)', () => {
  beforeEach(() => {
    capturedLogs = [];
    capturedFetchCalls = [];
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

  it('Paystack transfer uses database-returned reference field', async () => {
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    await POST(req, { params: Promise.resolve({ id: 'p1' }) });

    const transferCall = capturedFetchCalls.find(c =>
      c.url.includes('paystack.co/transfer') && !c.url.includes('recipient'));
    expect(transferCall).toBeTruthy();
    const body = JSON.parse(transferCall!.body || '{}');
    expect(body.reference).toBe('payout_p1'); // Server-generated from claim RPC
  });

  it('Stripe transfer uses database-returned Idempotency-Key header', async () => {
    setupMocks({ payoutAccountGateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'stripe_transfer' });
    await POST(req, { params: Promise.resolve({ id: 'p1' }) });

    const stripeCall = capturedFetchCalls.find(c => c.url.includes('stripe.com'));
    expect(stripeCall).toBeTruthy();
    expect(stripeCall!.headers?.['Idempotency-Key']).toBe('payout_p1');
  });
});

describe('M678 final provider boundary', () => {
  beforeEach(() => {
    capturedLogs = []; capturedFetchCalls = []; vi.restoreAllMocks(); vi.resetModules();
    process.env.ENABLE_PAYOUTS = 'true'; process.env.PAYSTACK_SECRET_KEY = ['test','paystack','key'].join('_'); process.env.STRIPE_SECRET_KEY = ['test','stripe','key'].join('_');
  });
  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS; delete process.env.PAYSTACK_SECRET_KEY; delete process.env.STRIPE_SECRET_KEY; vi.restoreAllMocks();
  });
  it.each([[false], [true, false]])('rejects lost current proof without a Paystack transfer', async (...proofResults: boolean[]) => {
    setupMocks({ proofResults });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('claim_destination_changed');
    expect(capturedFetchCalls.filter(c => c.url.endsWith('/transfer'))).toEqual([]);
    const { createServiceClient } = await import('@/lib/supabase/service');
    expect(createServiceClient().rpc).toHaveBeenCalledWith('mark_payout_review_required', { p_payout_id: 'p1', p_claim_token: PAYOUT_CLAIM_TOKEN_FIXTURE });
  });
  it('refuses Stripe money POST when the final proof is lost', async () => {
    setupMocks({ payoutAccountGateway: 'stripe', proofResults: [false] });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'stripe_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409); expect(capturedFetchCalls).toEqual([]);
  });
  it.each([
    [{account_number:null},true],
    [{claim_token:'invalid-token',account_number:null},false],
    [{claim_token:null,account_number:null},false],
    [{business_id:'another',account_number:null},false],
    [{account_id:'another',account_number:null},false],
  ] as const)('malformed claim may mark review only with its recognizable exact identity', async (patch, expectedReview)=>{
    const fixture=fakePayoutClaimSnapshot({p_payout_id:'p1',p_expected_account_id:'pa1',p_expected_amount:100,p_expected_currency:'NGN',p_transfer_method:'paystack_transfer',p_expected_country:'NG'});
    setupMocks({claimResult:{...fixture,...patch}});
    const { POST }=await import('@/app/api/admin/payouts/[id]/approve/route');
    const res=await POST(makePostRequest('/api/admin/payouts/p1/approve',{transfer_method:'paystack_transfer'}),{params:Promise.resolve({id:'p1'})});
    expect(res.status).toBe(409);expect((await res.json()).code).toBe('claim_unverified');expect(capturedFetchCalls).toEqual([]);
    const {createServiceClient}=await import('@/lib/supabase/service');const rpc=createServiceClient().rpc;
    if(expectedReview)expect(rpc).toHaveBeenCalledWith('mark_payout_review_required',{p_payout_id:'p1',p_claim_token:PAYOUT_CLAIM_TOKEN_FIXTURE});
    else expect(rpc).not.toHaveBeenCalledWith('mark_payout_review_required',expect.anything());
  });
  it('unavailable review CAS still reports no transfer and requires reconciliation', async()=>{
    const fixture=fakePayoutClaimSnapshot({p_payout_id:'p1',p_expected_account_id:'pa1',p_expected_amount:100,p_expected_currency:'NGN',p_transfer_method:'paystack_transfer',p_expected_country:'NG'});
    setupMocks({claimResult:{...fixture,account_name:null},reviewThrows:true});
    const {POST}=await import('@/app/api/admin/payouts/[id]/approve/route');
    const res=await POST(makePostRequest('/api/admin/payouts/p1/approve',{transfer_method:'paystack_transfer'}),{params:Promise.resolve({id:'p1'})});
    expect(res.status).toBe(409);expect((await res.json()).error).toContain('No transfer was requested');expect(capturedFetchCalls).toEqual([]);
  });
  it('uses locked exact destination, amount and original key instead of stale preflight fields', async () => {
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(200);
    expect(JSON.parse(capturedFetchCalls.find(c => c.url.endsWith('/transferrecipient'))!.body || '{}')).toMatchObject({ account_number:'0000000000', name:'Fixture', currency:'NGN' });
    expect(JSON.parse(capturedFetchCalls.find(c => c.url.endsWith('/transfer'))!.body || '{}')).toMatchObject({amount:10000, reference:'payout_p1'});
  });
});

// ═══════════════════════════════════════════════════════════
// Constrained State Transitions
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Constrained state transitions (no backward to pending)', () => {
  it('approve route source never calls finalize with pending status', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/admin/payouts/[id]/approve/route.ts'), 'utf-8',
    );
    // Should NOT contain finalize_payout_transfer (old generic finalizer)
    expect(source).not.toContain('finalize_payout_transfer');
    // Should NOT contain p_status (old arbitrary status parameter)
    expect(source).not.toContain('p_status');
    // Should contain the constrained RPCs
    expect(source).toContain('mark_payout_provider_submitted');
    expect(source).toContain('mark_payout_transfer_failed');
    expect(source).toContain('mark_payout_review_required');
  });

  it('cron source uses constrained RPCs, never generic finalizer', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    expect(source).not.toContain('finalize_payout_transfer');
    // No RPC call passes 'pending' as a status parameter
    expect(source).not.toMatch(/p_status.*'pending'/);
    expect(source).toContain('mark_payout_provider_submitted');
    expect(source).toContain('mark_payout_transfer_failed');
    expect(source).toContain('mark_payout_review_required');
  });

  it('migration drops old generic finalizer', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('supabase/migrations/292_atomic_payout_claim.sql'), 'utf-8',
    );
    expect(source).toContain('DROP FUNCTION IF EXISTS public.finalize_payout_transfer');
  });

  it('migration claim RPC rejects unsupported methods', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('supabase/migrations/292_atomic_payout_claim.sql'), 'utf-8',
    );
    expect(source).toContain("p_transfer_method NOT IN ('paystack_transfer', 'stripe_transfer')");
    expect(source).toContain('RAISE EXCEPTION');
  });

  it('migration has unique partial index on provider_idempotency_key', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('supabase/migrations/292_atomic_payout_claim.sql'), 'utf-8',
    );
    expect(source).toContain('CREATE UNIQUE INDEX');
    expect(source).toContain('provider_idempotency_key');
    expect(source).toContain('WHERE provider_idempotency_key IS NOT NULL');
  });
});

// ═══════════════════════════════════════════════════════════
// Timeout / Unknown-Result
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Timeout → review_required', () => {
  beforeEach(() => {
    capturedLogs = [];
    vi.restoreAllMocks();
    vi.resetModules();
    process.env.ENABLE_PAYOUTS = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'test_paystack_key';
  });

  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS;
    delete process.env.PAYSTACK_SECRET_KEY;
    vi.restoreAllMocks();
  });

  it('provider timeout calls mark_payout_review_required', async () => {
    let reviewCalled = false;

    // Full inline setup — no setupMocks call to avoid ordering issues
    const mockFrom = vi.fn().mockImplementation((table: string) => {
      const chain: Record<string, unknown> = {};
      ['select', 'eq', 'neq', 'in', 'is', 'single', 'maybeSingle', 'update'].forEach(m => {
        chain[m] = vi.fn().mockReturnValue(chain);
      });
      if (table === 'business_payouts') {
        chain.single = vi.fn().mockResolvedValue({
          data: { id: 'p1', business_id: 'b1', status: 'pending', net_amount: 100, currency: 'NGN', payout_account_id: 'pa1', period_start: '2024-01-01', period_end: '2024-01-07' },
        });
      } else if (table === 'businesses') {
        chain.single = vi.fn().mockResolvedValue({ data: { verification_level: 'verified', country_code: 'NG' } });
      } else if (table === 'payout_accounts') {
        chain.maybeSingle = vi.fn().mockResolvedValue({ data: { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: 'paystack' } });
        chain.single = vi.fn().mockResolvedValue({ data: { bank_code: '058', account_number: '0123456789', account_name: 'Test', gateway: 'paystack' } });
      } else if (table === 'platform_fees') {
        chain.is = vi.fn().mockResolvedValue({ data: [{ transaction_amount: 1000, fee_total: 50, is_direct_transfer: false, payments: { currency: "NGN" }}] });
      }
      chain.neq = vi.fn().mockResolvedValue({ data: [] });
      return chain;
    });
    vi.doMock('@/lib/supabase/server', () => ({ createClient: vi.fn().mockResolvedValue({ from: mockFrom }) }));
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn().mockReturnValue({
        rpc: vi.fn().mockImplementation((name: string, args: Record<string, unknown>) => {
          if (name === 'svc_payout_figures') return Promise.resolve({ data: OWED_FIGURES, error: null });
          if (name === 'svc_claim_payout_for_transfer_exact') {
            return Promise.resolve({ data: fakePayoutClaimSnapshot(args, 'b1'), error: null });
          }
          if (name === 'svc_verify_payout_claim_snapshot') return Promise.resolve({ data: true, error: null });
          if (name === 'mark_payout_review_required') {
            reviewCalled = true;
            return Promise.resolve({ data: [{ review_id: 'p1' }], error: null });
          }
          return Promise.resolve({ data: null, error: null });
        }),
        from: vi.fn().mockImplementation((table: string) => {
          const base = mockFrom(table);
          if (table === 'admin_audit_logs') {
            base.insert = vi.fn().mockResolvedValue({});
          }
          return base;
        }),
      }),
    }));
    vi.doMock('@/lib/admin-auth', () => ({ requirePlatformAdmin: vi.fn().mockResolvedValue({ id: 'admin-1', role: 'admin', aal: 'aal2', bearerToken: 'test-bearer' }) }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/templates', () => ({ payoutApprovedEmail: vi.fn(), payoutPaidEmail: vi.fn() }));
    vi.doMock('@/lib/logger', () => ({ logger: mockLogger() }));
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network timeout'));

    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makePostRequest('/x', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });

    expect(res.status).toBe(500);
    expect(reviewCalled).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════
// Provider Response Classification
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Provider response classification', () => {
  beforeEach(() => {
    capturedLogs = [];
    capturedFetchCalls = [];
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

  function setupWithFetchBehavior(behavior: (url: string) => Response, opts?: { gateway?: string }) {
    let lastTransition: string | null = null;
    const gw = opts?.gateway ?? 'paystack';

    const mockFrom = vi.fn().mockImplementation((table: string) => {
      const chain: Record<string, unknown> = {};
      ['select', 'eq', 'neq', 'in', 'is', 'single', 'maybeSingle', 'update', 'insert'].forEach(m => {
        chain[m] = vi.fn().mockReturnValue(chain);
      });
      if (table === 'business_payouts') {
        chain.single = vi.fn().mockResolvedValue({
          data: { id: 'p1', business_id: 'b1', status: 'pending', net_amount: 100, currency: 'NGN', payout_account_id: 'pa1', period_start: '2024-01-01', period_end: '2024-01-07' },
        });
      } else if (table === 'businesses') {
        chain.single = vi.fn().mockResolvedValue({
          data: { verification_level: 'verified', country_code: 'NG', name: 'Test', owner_id: 'u1' },
        });
      } else if (table === 'payout_accounts') {
        chain.maybeSingle = vi.fn().mockResolvedValue({
          data: { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: gw },
        });
        chain.single = vi.fn().mockResolvedValue({
          data: { bank_code: '058', account_number: '0123456789', account_name: 'Test', stripe_account_id: 'acct_test', gateway: gw },
        });
      } else if (table === 'platform_fees') {
        chain.is = vi.fn().mockResolvedValue({ data: [{ transaction_amount: 1000, fee_total: 50, is_direct_transfer: false, payments: { currency: "NGN" }}] });
      } else if (table === 'profiles') {
        chain.single = vi.fn().mockResolvedValue({ data: { email: 'test@test.com' } });
      } else {
        chain.insert = vi.fn().mockResolvedValue({});
      }
      chain.neq = vi.fn().mockResolvedValue({ data: [] });
      return chain;
    });

    vi.doMock('@/lib/supabase/server', () => ({
      createClient: vi.fn().mockResolvedValue({ from: mockFrom }),
    }));
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn().mockReturnValue({
        rpc: vi.fn().mockImplementation((name: string, args: Record<string, unknown>) => {
          if (name === 'svc_payout_figures') return Promise.resolve({ data: OWED_FIGURES, error: null });
          if (name === 'svc_claim_payout_for_transfer_exact') {
            return Promise.resolve({
              data: fakePayoutClaimSnapshot(args, 'b1'),
              error: null,
            });
          }
          if (name === 'mark_payout_transfer_failed') { lastTransition = 'failed'; }
          if (name === 'svc_verify_payout_claim_snapshot') return Promise.resolve({ data: true, error: null });
          if (name === 'mark_payout_review_required') { lastTransition = 'review_required'; }
          if (name === 'svc_verify_payout_claim_snapshot') return Promise.resolve({ data: true, error: null });
          if (name === 'mark_payout_provider_submitted') { lastTransition = 'submitted'; }
          return Promise.resolve({ data: [{ id: 'p1' }], error: null });
        }),
        from: vi.fn().mockImplementation((table: string) => {
          const base = mockFrom(table);
          if (table === 'admin_audit_logs') {
            base.insert = vi.fn().mockResolvedValue({});
          }
          return base;
        }),
      }),
    }));
    vi.doMock('@/lib/admin-auth', () => ({
      requirePlatformAdmin: vi.fn().mockResolvedValue({ id: 'admin-1', role: 'admin', aal: 'aal2', bearerToken: 'test-bearer' }),
    }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/email/templates', () => ({
      payoutApprovedEmail: vi.fn(), payoutPaidEmail: vi.fn(),
    }));
    vi.doMock('@/lib/logger', () => ({ logger: mockLogger() }));

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (url.includes('transferrecipient')) {
        return new Response(JSON.stringify({ status: true, data: { recipient_code: 'RCP_test' } }));
      }
      return behavior(url);
    });

    return () => lastTransition;
  }

  it('Paystack 400 with valid rejection body → failed', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response(JSON.stringify({ status: false, message: 'Invalid recipient' }), { status: 400 }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('failed');
  });

  it('Paystack 400 without valid rejection body → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response(JSON.stringify({ status: true }), { status: 400 }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Paystack 400 with malformed JSON → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response('<html>Bad Gateway</html>', { status: 400 }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Paystack 409 → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response(JSON.stringify({ status: false, message: 'Duplicate reference' }), { status: 409 }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Paystack 429 → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response('Rate limited', { status: 429 }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Paystack 500 → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response('Server error', { status: 500 }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Paystack malformed 200 body → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response('not json at all', { status: 200 }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Stripe 400 with valid error object → failed', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'No such destination' } }), { status: 400 }), { gateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'stripe_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('failed');
  });

  it('Stripe 400 without error object → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response(JSON.stringify({ message: 'something went wrong' }), { status: 400 }), { gateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'stripe_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Stripe 400 with empty error fields → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response(JSON.stringify({ error: { type: '', code: '', message: '' } }), { status: 400 }), { gateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'stripe_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Stripe 409 → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response(JSON.stringify({ error: { type: 'idempotency_error' } }), { status: 409 }), { gateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'stripe_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Stripe 429 → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response('Rate limited', { status: 429 }), { gateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'stripe_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Stripe 500 → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response('Internal error', { status: 500 }), { gateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'stripe_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Stripe 200 missing ID → review_required', async () => {
    const getTransition = setupWithFetchBehavior(() =>
      new Response(JSON.stringify({ object: 'transfer' }), { status: 200 }), { gateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    await POST(makePostRequest('/x', { transfer_method: 'stripe_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('review_required');
  });

  it('Accepted provider → submitted', async () => {
    const getTransition = setupWithFetchBehavior((url) => {
      if (url.includes('paystack.co/transfer')) {
        return new Response(JSON.stringify({ status: true, data: { transfer_code: 'TRF_ok' } }));
      }
      return new Response(JSON.stringify({}));
    });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(makePostRequest('/x', { transfer_method: 'paystack_transfer' }), { params: Promise.resolve({ id: 'p1' }) });
    expect(getTransition()).toBe('submitted');
    expect(res.status).toBe(200);
  });
});

// ═══════════════════════════════════════════════════════════
// Failed Finalization
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Failed finalization is not reported as success', () => {
  beforeEach(() => {
    capturedLogs = [];
    capturedFetchCalls = [];
    vi.restoreAllMocks();
    vi.resetModules();
    process.env.ENABLE_PAYOUTS = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'test_paystack_key';
  });

  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS;
    delete process.env.PAYSTACK_SECRET_KEY;
    vi.restoreAllMocks();
  });

  it('submit RPC error returns 500 and does not send success notification', async () => {
    setupMocks({ submitResult: [], submitError: { message: 'DB error' } });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain('finalization failed');
  });
});

// ═══════════════════════════════════════════════════════════
// Manual Methods
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Manual methods', () => {
  beforeEach(() => {
    capturedLogs = [];
    capturedFetchCalls = [];
    vi.restoreAllMocks();
    vi.resetModules();
    process.env.ENABLE_PAYOUTS = 'true';
  });

  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS;
    vi.restoreAllMocks();
  });

  it('manual_bank bypasses claim RPC and provider', async () => {
    let claimCalled = false;
    const manualCalls: unknown[] = [];
    setupMocks();
    // setupMocks() also mocks the service client. Pending mocks of one path are
    // registered in parallel, so let setupMocks()'s land first (one import), then
    // register this test's own and drop the cached module: this one always wins.
    await import('@/lib/supabase/service');
    vi.resetModules();
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn().mockReturnValue({
        rpc: vi.fn().mockImplementation((name: string, args: unknown) => {
          if (name === 'svc_payout_figures') return Promise.resolve({ data: OWED_FIGURES, error: null });
          // Refund fix PR 4: manual approval is one DB function (shop lock + owed-now check).
          if (name === 'svc_approve_manual_payout_exact') { manualCalls.push(args); return Promise.resolve({ data: { status: 'approved' }, error: null }); }
          claimCalled = true; return Promise.resolve({ data: [], error: null });
        }),
        from: vi.fn().mockImplementation((table: string) => {
          const chain: Record<string, unknown> = {};
          ['select', 'eq', 'neq', 'in', 'is', 'single', 'maybeSingle', 'update', 'insert'].forEach(m => {
            chain[m] = vi.fn().mockReturnValue(chain);
          });
          if (table === 'business_payouts') {
            chain.single = vi.fn().mockResolvedValue({
              data: { id: 'p1', business_id: 'b1', status: 'pending', net_amount: 100, currency: 'NGN', payout_account_id: 'pa1', period_start: '2024-01-01', period_end: '2024-01-07' },
            });
            // Manual update chain
            const updateChain: Record<string, unknown> = {};
            ['eq', 'in', 'select'].forEach(m => { updateChain[m] = vi.fn().mockReturnValue(updateChain); });
            updateChain.select = vi.fn().mockResolvedValue({ data: [{ id: 'p1' }] });
            chain.update = vi.fn().mockReturnValue(updateChain);
          } else if (table === 'businesses') {
            chain.single = vi.fn().mockResolvedValue({
              data: { verification_level: 'verified', country_code: 'NG', name: 'Test', owner_id: 'u1' },
            });
          } else if (table === 'payout_accounts') {
            chain.maybeSingle = vi.fn().mockResolvedValue({
              data: { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: 'paystack' },
            });
            chain.single = vi.fn().mockResolvedValue({
              data: { bank_code: '058', account_number: '0123456789', account_name: 'Test', gateway: 'paystack' },
            });
          } else if (table === 'platform_fees') {
            chain.is = vi.fn().mockResolvedValue({ data: [{ transaction_amount: 1000, fee_total: 50, is_direct_transfer: false, payments: { currency: "NGN" }}] });
          } else if (table === 'profiles') {
            chain.single = vi.fn().mockResolvedValue({ data: { email: 'test@test.com' } });
          } else if (table === 'notifications') {
            chain.insert = vi.fn().mockResolvedValue({});
          }
          chain.neq = vi.fn().mockResolvedValue({ data: [] });
          return chain;
        }),
      }),
    }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'manual_bank' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(200);
    expect(claimCalled).toBe(false);
    expect(manualCalls).toEqual([{ p_payout_id: 'p1', p_admin_id: 'admin-1', p_expected_account_id: 'pa1', p_reference: null, p_notes: null }]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  // Refund fix PR 4: the manual transition is svc_approve_manual_payout_exact; a
  // result other than 'approved' (e.g. the status changed concurrently) is 409.
  it('manual completion verifies the payout transitioned', async () => {
    setupMocks({ manualApproveResult: { status: 'conflict' } });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'manual_bank' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(409);
  });
});

// ═══════════════════════════════════════════════════════════
// Unsupported Methods
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Unsupported transfer methods fail closed', () => {
  beforeEach(() => {
    capturedLogs = [];
    capturedFetchCalls = [];
    vi.restoreAllMocks();
    vi.resetModules();
    process.env.ENABLE_PAYOUTS = 'true';
  });

  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS;
    vi.restoreAllMocks();
  });

  it('square_transfer rejected with 400', async () => {
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'square_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    expect(capturedFetchCalls.length).toBe(0);
  });

  it('flutterwave_transfer rejected with 400', async () => {
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'flutterwave_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    expect(capturedFetchCalls.length).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════
// Feature Gate
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Feature gate blocks everything', () => {
  beforeEach(() => {
    capturedLogs = [];
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS;
    vi.restoreAllMocks();
  });

  it('disabled gate returns 503 before any claim or provider call', async () => {
    delete process.env.ENABLE_PAYOUTS;
    setupMocks();
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(503);
    expect(capturedFetchCalls.length).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════
// Balance Reservation
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Balance reservation includes review_required', () => {
  it('the approve route reuses the canonical balance sum that reserves review_required', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(path.resolve('app/api/admin/payouts/[id]/approve/route.ts'), 'utf-8');
    const sql = fs.readFileSync(path.resolve('supabase/migrations/662_titan_dva_payable_exclusion.sql'), 'utf-8');
    expect(source.indexOf('figures = await payoutFigures')).toBeGreaterThan(0);
    expect(source.indexOf('figures = await payoutFigures')).toBeLessThan(source.indexOf("'svc_claim_payout_for_transfer_exact'"));
    const balanceSection = sql.slice(sql.indexOf('INTO v_commit FROM public.business_payouts'), sql.indexOf('v_owed := v_sales'));
    expect(balanceSection).toContain("'review_required'");
  });
});

// ═══════════════════════════════════════════════════════════
// Destination Validation Before Claim
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Destination details validated before claim', () => {
  it('approve route validates Paystack bank details before claim RPC', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/admin/payouts/[id]/approve/route.ts'), 'utf-8',
    );
    const bankCheckPos = source.indexOf('bank_code');
    const claimPos = source.indexOf("'svc_claim_payout_for_transfer_exact'");
    // First bank_code reference should be the validation check, before claim
    expect(bankCheckPos).toBeLessThan(claimPos);
  });

  it('approve route validates Stripe destination before claim RPC', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/admin/payouts/[id]/approve/route.ts'), 'utf-8',
    );
    const stripeDestPos = source.indexOf('stripe_account_id');
    const claimPos = source.indexOf("'svc_claim_payout_for_transfer_exact'");
    expect(stripeDestPos).toBeLessThan(claimPos);
  });
});

// ═══════════════════════════════════════════════════════════
// Structural: Claim → Provider → Constrained Transition
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Structural verification', () => {
  it('claim is called immediately before first provider side effect', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/admin/payouts/[id]/approve/route.ts'), 'utf-8',
    );
    const claimPos = source.indexOf("'svc_claim_payout_for_transfer_exact'");
    const paystackPos = source.indexOf('api.paystack.co');
    const stripePos = source.indexOf('api.stripe.com');
    expect(claimPos).toBeGreaterThan(0);
    expect(claimPos).toBeLessThan(paystackPos);
    expect(claimPos).toBeLessThan(stripePos);
  });

  it('cron uses same constrained RPCs', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    expect(source).toContain("'svc_claim_payout_for_transfer_exact'");
    expect(source).toContain("'mark_payout_provider_submitted'");
    expect(source).toContain("'mark_payout_transfer_failed'");
    expect(source).toContain("'mark_payout_review_required'");
    // Cron checks both data and error from claim RPC
    expect(source).toContain('claimErr');
  });

  it('migration RPCs use SECURITY DEFINER with explicit search_path', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('supabase/migrations/292_atomic_payout_claim.sql'), 'utf-8',
    );
    const rpcCount = (source.match(/SECURITY DEFINER/g) || []).length;
    expect(rpcCount).toBe(4); // claim + submitted + failed + review_required
    const searchPathCount = (source.match(/SET search_path = public/g) || []).length;
    expect(searchPathCount).toBe(4);
  });

  it('all RPCs revoke PUBLIC/anon/authenticated and grant only service_role', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('supabase/migrations/292_atomic_payout_claim.sql'), 'utf-8',
    );
    // 4 RPCs × 3 REVOKEs each = at least 12 REVOKE statements
    const revokeCount = (source.match(/REVOKE ALL/g) || []).length;
    expect(revokeCount).toBeGreaterThanOrEqual(12);
    // 4 GRANT statements
    const grantCount = (source.match(/GRANT EXECUTE/g) || []).length;
    expect(grantCount).toBe(4);
    // All grants are to service_role
    const serviceRoleGrants = (source.match(/TO service_role/g) || []).length;
    expect(serviceRoleGrants).toBe(4);
  });

  it('claim RPC generates token and key server-side', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('supabase/migrations/292_atomic_payout_claim.sql'), 'utf-8',
    );
    expect(source).toContain('v_token := gen_random_uuid()');
    expect(source).toContain("v_key := 'payout_' || p_payout_id::text");
    // Caller does NOT supply p_claim_token or p_idempotency_key
    const claimSig = source.slice(
      source.indexOf('FUNCTION public.claim_payout_for_transfer'),
      source.indexOf('RETURNS TABLE', source.indexOf('svc_claim_payout_for_transfer_exact')),
    );
    expect(claimSig).not.toContain('p_claim_token');
    expect(claimSig).not.toContain('p_idempotency_key');
  });
});

// ═══════════════════════════════════════════════════════════
// Shared Classification Helpers
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Shared provider classification helpers', () => {
  it('classifyPaystackError: 400 with status=false + message → conclusive', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: 'Invalid recipient' }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('conclusive_rejection');
  });

  it('classifyPaystackError: 400 with status=true → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: true }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('classifyPaystackError: 400 with no message → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('classifyPaystackError: 400 with HTML body → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response('<html>Bad Gateway</html>', { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('classifyPaystackError: 408 → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response('', { status: 408 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('classifyPaystackError: 409 → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: 'Duplicate' }), { status: 409 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('classifyPaystackError: 429 → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response('', { status: 429 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('classifyPaystackError: 502 → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response('Bad Gateway', { status: 502 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('classifyStripeError: 400 with error object → conclusive', async () => {
    const { classifyStripeError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'No such dest' } }), { status: 400 });
    expect(await classifyStripeError(res)).toBe('conclusive_rejection');
  });

  it('classifyStripeError: 400 without error object → review_required', async () => {
    const { classifyStripeError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ message: 'unknown' }), { status: 400 });
    expect(await classifyStripeError(res)).toBe('review_required');
  });

  it('classifyStripeError: 400 with empty error fields → review_required', async () => {
    const { classifyStripeError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ error: { type: '', code: '', message: '' } }), { status: 400 });
    expect(await classifyStripeError(res)).toBe('review_required');
  });

  it('classifyStripeError: 409 → review_required', async () => {
    const { classifyStripeError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ error: { type: 'idempotency_error' } }), { status: 409 });
    expect(await classifyStripeError(res)).toBe('review_required');
  });

  it('classifyStripeError: 503 → review_required', async () => {
    const { classifyStripeError } = await import('@/lib/payments/payout-classification');
    const res = new Response('Service Unavailable', { status: 503 });
    expect(await classifyStripeError(res)).toBe('review_required');
  });
});

// ═══════════════════════════════════════════════════════════
// Payout Account Eligibility
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Payout account eligibility', () => {
  it('isEligiblePaystackAccount accepts valid account', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: '012345', account_name: 'Test',
      verified_at: '2024-01-01', is_active: true,
    })).toBe(true);
  });

  it('rejects Stripe gateway', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'stripe',
      bank_code: '058', account_number: '012345', account_name: 'Test',
      verified_at: '2024-01-01', is_active: true,
    })).toBe(false);
  });

  it('rejects inactive account', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: '012345', account_name: 'Test',
      verified_at: '2024-01-01', is_active: false,
    })).toBe(false);
  });

  it('rejects unverified account', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: '012345', account_name: 'Test',
      verified_at: null, is_active: true,
    })).toBe(false);
  });

  it('rejects missing bank_code', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: null, account_number: '012345', account_name: 'Test',
      verified_at: '2024-01-01', is_active: true,
    })).toBe(false);
  });

  it('rejects missing account_number', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: null, account_name: 'Test',
      verified_at: '2024-01-01', is_active: true,
    })).toBe(false);
  });

  it('rejects missing account_name', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: '012345', account_name: null,
      verified_at: '2024-01-01', is_active: true,
    })).toBe(false);
  });

  it('cron source uses Paystack eligibility and country-authoritative gateway', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    expect(source).toContain('isEligiblePaystackAccount');
    expect(source).toContain('getPaymentGatewayForCountry');
    // Transfer is guarded by hasEligibleProvider in the main loop
    expect(source).toContain('hasEligibleProvider');
    // The executeAutoTransfer helper uses the claim RPC
    expect(source).toContain("'svc_claim_payout_for_transfer_exact'");
    // Eligibility is checked BEFORE executeAutoTransfer is called
    const mainLoop = source.slice(source.indexOf('export async function GET'));
    const eligPos = mainLoop.indexOf('hasEligibleProvider');
    const transferCallPos = mainLoop.indexOf('executeAutoTransfer');
    expect(eligPos).toBeLessThan(transferCallPos);
  });

  it('cron source uses shared classifyPaystackError', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    expect(source).toContain('classifyPaystackError');
    // No inline is4xx classification
    expect(source).not.toContain('is4xx');
  });

  it('cron checks both data and error on all transition RPCs', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    // The executeAutoTransfer helper checks both error and data?.length
    // on markFailed and markReview transitions
    expect(source).toContain('mark_payout_transfer_failed');
    expect(source).toContain('mark_payout_review_required');
    // Both transitions require a successful RPC and an actual returned row.
    const markFailed = source.slice(source.indexOf('const markFailed'), source.indexOf('const markReview'));
    const markReview = source.slice(source.indexOf('const markReview'), source.indexOf('const snapshot = parsePayoutClaimSnapshot'));
    expect(markFailed).toContain('if (error || !data?.length)');
    expect(markReview).toContain('if (!error && data?.length) return;');
    expect(markReview).toContain('catch');
    expect(markReview).toContain('reconciliation required');
  });
});

// ═══════════════════════════════════════════════════════════
// Cron Auto-Approval Eligibility
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Cron auto-approval requires eligible Paystack account', () => {
  it('canAutoApprove requires hasEligibleProvider and safety checks', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    const approveBlock = source.slice(
      source.indexOf('const canAutoApprove'),
      source.indexOf('const holdReasons'),
    );
    expect(approveBlock).toContain('hasEligibleProvider');
    // hasEligibleProvider: NG-only auto-approval (GH manual, Stripe disabled)
    const providerBlock = source.slice(
      source.indexOf('const hasEligibleProvider'),
      source.indexOf('const canAutoApprove'),
    );
    expect(providerBlock).toContain('AUTO_APPROVE_COUNTRIES');
    expect(providerBlock).toContain('hasEligiblePaystackAccount');
    expect(providerBlock).toContain("paystackSecretKey !== ''");
  });

  it('Stripe auto-payout is explicitly disabled (no reconciliation webhook)', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    // Stripe auto-payout is disabled — only Paystack auto-transfers
    expect(source).toContain('Stripe auto-payout is disabled');
    expect(source).not.toContain('isEligibleStripeAccount');
    expect(source).toContain('isEligiblePaystackAccount');
  });

  it('inactive Paystack account → not eligible', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: '012345', account_name: 'Test',
      verified_at: '2024-01-01', is_active: false,
    })).toBe(false);
  });

  it('unverified Paystack account → not eligible', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: '012345', account_name: 'Test',
      verified_at: null, is_active: true,
    })).toBe(false);
  });

  it('missing bank_code → not eligible', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: null, account_number: '012345', account_name: 'Test',
      verified_at: '2024-01-01', is_active: true,
    })).toBe(false);
  });

  it('missing account_number → not eligible', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: null, account_name: 'Test',
      verified_at: '2024-01-01', is_active: true,
    })).toBe(false);
  });

  it('missing account_name → not eligible', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: '012345', account_name: null,
      verified_at: '2024-01-01', is_active: true,
    })).toBe(false);
  });

  it('provider selection uses country-authoritative gateway', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    // Must use getPaymentGatewayForCountry for authoritative routing
    expect(source).toContain('getPaymentGatewayForCountry');
    // Both helper and main loop resolve gateway from the DB-backed country config
    expect(source).toContain("bizGateway === 'paystack'");
    expect(source).toContain("countryGateway === 'paystack'");
  });

  it('missing provider produces hold reason', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    // Hold reasons for ineligible provider
    expect(source).toContain('No eligible provider for automated transfer');
    expect(source).toContain('Payout account not eligible for Paystack transfer');
  });

  it('fully eligible account → canAutoApprove checks all safety conditions', async () => {
    const { isEligiblePaystackAccount } = await import('@/lib/payments/payout-classification');
    // Fully eligible Paystack account
    expect(isEligiblePaystackAccount({
      id: 'a1', business_id: 'b1', gateway: 'paystack',
      bank_code: '058', account_number: '0123456789', account_name: 'Test User',
      verified_at: '2024-01-01', is_active: true,
    })).toBe(true);
    // canAutoApprove requires hasEligibleProvider + safety checks
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve('app/api/cron/auto-payout/route.ts'), 'utf-8',
    );
    const approveBlock = source.slice(
      source.indexOf('const canAutoApprove'),
      source.indexOf('const holdReasons'),
    );
    expect(approveBlock).toContain('hasEligibleProvider');
    expect(approveBlock).toContain('bizAge >= COOLING_PERIOD_DAYS');
    expect(approveBlock).toContain('avgPerDay < VELOCITY_THRESHOLD');
    // Refund fix PR 4: the cron checks the one-sum estimate (owed now), not an in-app net.
    expect(approveBlock).toContain('estimate <= autoApproveLimit');
    expect(approveBlock).toContain("'unverified'");
  });
});

// ═══════════════════════════════════════════════════════════
// Admin Gateway / Transfer-Method Alignment
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Admin gateway/transfer-method alignment', () => {
  beforeEach(() => {
    capturedLogs = [];
    capturedFetchCalls = [];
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

  it('paystack_transfer with stripe account → 400, no claim, no provider call', async () => {
    setupMocks({ payoutAccountGateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('paystack');
    expect(capturedFetchCalls.length).toBe(0);
  });

  it('paystack_transfer with flutterwave account → 400, no claim, no provider call', async () => {
    setupMocks({ payoutAccountGateway: 'flutterwave' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    expect(capturedFetchCalls.length).toBe(0);
  });

  it('stripe_transfer with paystack account → 400, no claim, no provider call', async () => {
    setupMocks({ payoutAccountGateway: 'paystack' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'stripe_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('stripe');
    expect(capturedFetchCalls.length).toBe(0);
  });

  it('stripe_transfer with square account → 400, no claim, no provider call', async () => {
    setupMocks({ payoutAccountGateway: 'square' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'stripe_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    expect(capturedFetchCalls.length).toBe(0);
  });

  it('matching paystack gateway continues normally', async () => {
    setupMocks({ payoutAccountGateway: 'paystack' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(200);
    expect(capturedFetchCalls.length).toBeGreaterThan(0);
  });

  it('matching stripe gateway continues normally', async () => {
    setupMocks({ payoutAccountGateway: 'stripe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'stripe_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(200);
    expect(capturedFetchCalls.length).toBeGreaterThan(0);
  });
});

// ═══════════════════════════════════════════════════════════
// Paystack account_name Validation Before Claim
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Paystack account_name required before claim', () => {
  beforeEach(() => {
    capturedLogs = [];
    capturedFetchCalls = [];
    vi.restoreAllMocks();
    vi.resetModules();
    process.env.ENABLE_PAYOUTS = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'test_paystack_key';
  });

  afterEach(() => {
    delete process.env.ENABLE_PAYOUTS;
    delete process.env.PAYSTACK_SECRET_KEY;
    vi.restoreAllMocks();
  });

  it('account_name null → 400, zero claim calls, zero provider calls', async () => {
    let claimCalled = false;
    setupMocks({ payoutAccountName: null });
    // No further service client override needed — setupMocks now provides
    // a service client with from() that delegates to mockFrom (which has
    // payoutAccountName: null configured). We just need to track claimCalled.
    // Re-mock only rpc to track the claim call, keeping from from setupMocks.
    // Actually, vi.doMock replaces the whole module, so we must provide from too.
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn().mockReturnValue({
        rpc: figuresThen(() => { claimCalled = true; return Promise.resolve({ data: [], error: null }); }),
        from: vi.fn().mockImplementation((table: string) => {
          const chain: Record<string, unknown> = {};
          ['select', 'eq', 'neq', 'in', 'is', 'single', 'maybeSingle', 'update', 'insert'].forEach(m => {
            chain[m] = vi.fn().mockReturnValue(chain);
          });
          if (table === 'business_payouts') {
            chain.single = vi.fn().mockResolvedValue({
              data: { id: 'p1', business_id: 'b1', status: 'pending', net_amount: 100, currency: 'NGN', payout_account_id: 'pa1', period_start: '2024-01-01', period_end: '2024-01-07' },
            });
          } else if (table === 'businesses') {
            chain.single = vi.fn().mockResolvedValue({
              data: { verification_level: 'verified', country_code: 'NG', name: 'Test', owner_id: 'u1' },
            });
          } else if (table === 'payout_accounts') {
            chain.maybeSingle = vi.fn().mockResolvedValue({
              data: { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: 'paystack' },
            });
            chain.single = vi.fn().mockResolvedValue({
              data: { bank_code: '058', account_number: '0123456789', account_name: null, gateway: 'paystack' },
            });
          } else if (table === 'platform_fees') {
            chain.is = vi.fn().mockResolvedValue({ data: [{ transaction_amount: 1000, fee_total: 50, is_direct_transfer: false, payments: { currency: "NGN" }}] });
          }
          chain.neq = vi.fn().mockResolvedValue({ data: [] });
          return chain;
        }),
      }),
    }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('account_name');
    expect(claimCalled).toBe(false);
    expect(capturedFetchCalls.length).toBe(0);
  });

  it('account_name blank → 400, zero claim calls, zero provider calls', async () => {
    let claimCalled = false;
    setupMocks({ payoutAccountName: '   ' });
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: vi.fn().mockReturnValue({
        rpc: figuresThen(() => { claimCalled = true; return Promise.resolve({ data: [], error: null }); }),
        from: vi.fn().mockImplementation((table: string) => {
          const chain: Record<string, unknown> = {};
          ['select', 'eq', 'neq', 'in', 'is', 'single', 'maybeSingle', 'update', 'insert'].forEach(m => {
            chain[m] = vi.fn().mockReturnValue(chain);
          });
          if (table === 'business_payouts') {
            chain.single = vi.fn().mockResolvedValue({
              data: { id: 'p1', business_id: 'b1', status: 'pending', net_amount: 100, currency: 'NGN', payout_account_id: 'pa1', period_start: '2024-01-01', period_end: '2024-01-07' },
            });
          } else if (table === 'businesses') {
            chain.single = vi.fn().mockResolvedValue({
              data: { verification_level: 'verified', country_code: 'NG', name: 'Test', owner_id: 'u1' },
            });
          } else if (table === 'payout_accounts') {
            chain.maybeSingle = vi.fn().mockResolvedValue({
              data: { id: 'pa1', business_id: 'b1', is_active: true, verified_at: '2024-01-01', gateway: 'paystack' },
            });
            chain.single = vi.fn().mockResolvedValue({
              data: { bank_code: '058', account_number: '0123456789', account_name: '   ', gateway: 'paystack' },
            });
          } else if (table === 'platform_fees') {
            chain.is = vi.fn().mockResolvedValue({ data: [{ transaction_amount: 1000, fee_total: 50, is_direct_transfer: false, payments: { currency: "NGN" }}] });
          }
          chain.neq = vi.fn().mockResolvedValue({ data: [] });
          return chain;
        }),
      }),
    }));
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('account_name');
    expect(claimCalled).toBe(false);
    expect(capturedFetchCalls.length).toBe(0);
  });

  it('valid account_name → normal execution continues', async () => {
    setupMocks({ payoutAccountName: 'John Doe' });
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const req = makePostRequest('/api/admin/payouts/p1/approve', { transfer_method: 'paystack_transfer' });
    const res = await POST(req, { params: Promise.resolve({ id: 'p1' }) });
    expect(res.status).toBe(200);
    expect(capturedFetchCalls.length).toBeGreaterThan(0);
  });
});

// ═══════════════════════════════════════════════════════════
// Paystack Malformed Message Validation
// ═══════════════════════════════════════════════════════════

describe('FIN-002: Paystack rejection requires strict string message', () => {
  it('numeric message → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: 42 }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('boolean true message → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: true }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('boolean false message → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: false }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('object message → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: { error: 'fail' } }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('array message → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: ['error'] }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('null message → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: null }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('blank string message → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: '   ' }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('valid string message → conclusive_rejection', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, message: 'Invalid account' }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('conclusive_rejection');
  });

  it('data.message that is numeric → review_required', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, data: { message: 123 } }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('review_required');
  });

  it('data.message that is valid string → conclusive_rejection', async () => {
    const { classifyPaystackError } = await import('@/lib/payments/payout-classification');
    const res = new Response(JSON.stringify({ status: false, data: { message: 'Invalid recipient' } }), { status: 400 });
    expect(await classifyPaystackError(res)).toBe('conclusive_rejection');
  });
});
