import { describe, it, expect, vi, beforeEach } from 'vitest';

// lib/encryption reads the key at import time; set it before refund-handler loads.
vi.hoisted(() => { process.env.TOKEN_ENCRYPTION_KEY = 'c'.repeat(64); });

vi.mock('../factory', () => ({
  getPaymentGatewayByName: vi.fn(),
}));

const mockServiceClient: Record<string, unknown> = {};
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: vi.fn(() => mockServiceClient),
}));

import { processRefund, dispatchApprovedRefund } from '../refund-handler';
import { getPaymentGatewayByName } from '../factory';
import { encryptToken } from '@/lib/encryption';

const mockGetGateway = getPaymentGatewayByName as ReturnType<typeof vi.fn>;

// ── Flexible mock builder ──
// Returns a chainable proxy where every method returns a thenable proxy.
// Terminal methods (.single, .maybeSingle) resolve to configured data.
// Awaiting the chain directly resolves to the array result.
function chain(terminalData: unknown = null, arrayData: unknown[] = []) {
  const result = { data: terminalData, error: null };
  const arrayResult = { data: arrayData, error: null };
  const p: Record<string, unknown> = {};
  const h: ProxyHandler<Record<string, unknown>> = {
    get(_, prop) {
      if (prop === 'then') return (r: (v: unknown) => void) => Promise.resolve(arrayResult).then(r);
      if (prop === 'single') return vi.fn().mockResolvedValue(result);
      if (prop === 'maybeSingle') return vi.fn().mockResolvedValue(result);
      return vi.fn().mockReturnValue(new Proxy(p, h));
    },
  };
  return new Proxy(p, h);
}

function errorChain(error: Record<string, unknown>) {
  const result = { data: null, error };
  const p: Record<string, unknown> = {};
  const h: ProxyHandler<Record<string, unknown>> = {
    get(_, prop) {
      if (prop === 'then') return (r: (v: unknown) => void) => Promise.resolve(result).then(r);
      if (prop === 'single') return vi.fn().mockResolvedValue(result);
      if (prop === 'maybeSingle') return vi.fn().mockResolvedValue(result);
      return vi.fn().mockReturnValue(new Proxy(p, h));
    },
  };
  return new Proxy(p, h);
}

// Track provider call count
let providerCallCount = 0;
let lastProviderIdempotencyKey: string | undefined;

function setupMocks(opts: {
  payment?: Record<string, unknown>;
  business?: Record<string, unknown>;
  ledgerRefunds?: unknown[];
  existingNonTerminal?: Record<string, unknown> | null;
  refundRow?: Record<string, unknown>;
  gatewayOutcome?: Record<string, unknown>;
  insertError?: { code: string } | null;
  credential?: Record<string, unknown> | null;
  claimResult?: unknown[];
  rpcResults?: Record<string, unknown>;
  refundUpdateError?: Record<string, unknown> | null;
  outsideEvents?: unknown[] | 'error';
}) {
  providerCallCount = 0;
  lastProviderIdempotencyKey = undefined;

  const defaultPayment = { id: 'pay-1', amount: 5000, currency: 'NGN', refund_amount: 0, status: 'success', gateway: 'paystack', gateway_reference: 'ref-1', booking_id: null, metadata: null, business_id: 'biz-1' };
  if (opts.existingNonTerminal?.gateway === 'stripe') Object.assign(defaultPayment, { gateway: 'stripe', gateway_reference: 'pi_1', currency: 'USD' });
  const defaultRefundRow = { id: 'refund-1', amount: 5000, gateway: 'paystack', refund_type: 'full', reason: null, connect_account_id: null, provider_connection_id: null, is_direct_split: false };

  // Authenticated supabase (for payment/business reads)
  const supabase = {
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'payments') return chain(opts.payment !== undefined ? opts.payment : defaultPayment);
      if (table === 'businesses') return chain(opts.business || { payout_mode: 'platform_managed' });
      return chain(null);
    }),
  };

  // Service client
  (mockServiceClient as Record<string, unknown>).from = vi.fn().mockImplementation((table: string) => {
    if (table === 'refunds') {
      return {
        select: vi.fn().mockReturnValue(
          chain(
            opts.existingNonTerminal !== undefined ? opts.existingNonTerminal : opts.refundRow || defaultRefundRow,
            opts.ledgerRefunds || [],
          )
        ),
        insert: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue(
              opts.insertError ? { data: null, error: opts.insertError } : { data: { id: 'refund-1' }, error: null }
            ),
          }),
        }),
        update: vi.fn().mockReturnValue(opts.refundUpdateError ? errorChain(opts.refundUpdateError) : chain(null)),
      };
    }
    if (table === 'business_payment_credentials') {
      return chain(opts.credential !== undefined ? opts.credential : null);
    }
    if (table === 'outside_refund_events') {
      return opts.outsideEvents === 'error' ? errorChain({ message: 'down' }) : chain(null, opts.outsideEvents ?? []);
    }
    return chain(null);
  });

  (mockServiceClient as Record<string, unknown>).rpc = vi.fn().mockImplementation((name: string, args: Record<string, unknown>) => {
    if (opts.rpcResults?.[name] !== undefined) {
      return Promise.resolve({ data: opts.rpcResults[name], error: null });
    }
    if (name === 'claim_refund_dispatch') {
      return Promise.resolve({ data: opts.claimResult || [{ claimed: true }], error: null });
    }
    if (name === 'finalize_refund_execution') {
      return Promise.resolve({ data: { finalized: true, fully_refunded: false }, error: null });
    }
    if (name === 'svc_claim_refund_recovery_673') {
      const payment=opts.payment??defaultPayment;
      return Promise.resolve({ data: { claimed:true, token: 'tok-v2', scope: { business_id:payment.business_id,
        payment_id:payment.id,gateway:payment.gateway,gateway_reference:payment.gateway_reference,currency:payment.currency,
        amount:5000,payment_amount:payment.amount,reason:null,destination:null } }, error:null });
    }
    if (name === 'svc_guard_refund_recovery_673') return Promise.resolve({ data:{allowed:true,remaining_ms:60_000}, error:null });
    if (name === 'svc_record_refund_recovery_673') return Promise.resolve({ data:{recorded:true,state:args.p_outcome==='terminal_success'?'provider_success_unfinalized':args.p_outcome==='terminal_failure'?'failed':args.p_outcome==='provider_pending'?'provider_pending':'provider_ambiguous'},error:null });
    if (name === 'recover_ambiguous_refund') {
      return Promise.resolve({ data: { recovered: true, recovery_token: 'tok-1' }, error: null });
    }
    if (name === 'recover_interrupted_dispatch') {
      return Promise.resolve({ data: { recovered: true, recovery_token: 'tok-2' }, error: null });
    }
    if (name === 'reconcile_pending_refund') {
      return Promise.resolve({ data: { reconciled: true, next_action: 'finalize' }, error: null });
    }
    return Promise.resolve({ data: null, error: null });
  });

  const mockRefundPayment = vi.fn().mockImplementation(async (callOpts: Record<string, unknown>) => {
    if (callOpts.recovery) await (callOpts.recovery as { authorizePost: () => Promise<number | null> }).authorizePost();
    providerCallCount++;
    lastProviderIdempotencyKey = callOpts.idempotencyKey as string;
    return Promise.resolve(opts.gatewayOutcome || {
      success: true, outcome: 'terminal_success',
      providerRefundId: 'prov-1', providerStatus: 'succeeded',
      gatewayRefundReference: 'gw-ref-1',
    });
  });

  const mockQueryStatus = vi.fn().mockResolvedValue({
    providerStatus: 'succeeded', outcome: 'terminal_success', providerRefundId: 'prov-1',
  });

  mockGetGateway.mockReturnValue({
    refundPayment: mockRefundPayment,
    queryRefundStatus: mockQueryStatus,
  });

  return { supabase, mockRefundPayment, mockQueryStatus };
}

describe('processRefund', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  // ── Validation tests ──

  it('requires DVA refund authority before reserving or dispatching a generic refund', async () => {
    const { supabase } = setupMocks({ payment: { id:'p', amount:5000, status:'success', gateway:'paystack', gateway_reference:'dva_synthetic', metadata:{dva:true,payment_origin:'platform'}, business_id:'biz-1' } });
    const r=await processRefund({supabase:supabase as any,paymentId:'p',businessId:'biz-1',amount:1000,initiatedBy:'u',initiatedByRole:'admin'});
    expect(r).toEqual({success:false,errorMessage:'Account-number refund authority required',state:'failed'});
    expect(providerCallCount).toBe(0);
    expect(mockGetGateway).not.toHaveBeenCalled();
  });

  it('returns error when payment not found', async () => {
    const { supabase } = setupMocks({ payment: null as any });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 1000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r.success).toBe(false);
    expect(r.errorMessage).toBe('Payment not found');
  });

  it('rejects non-refundable payment status', async () => {
    const { supabase } = setupMocks({ payment: { id: 'p', amount: 5000, status: 'pending', gateway: 'paystack', gateway_reference: 'r' } });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 1000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r.success).toBe(false);
    expect(r.errorMessage).toContain('not refundable');
  });

  it('rejects amount exceeding remaining', async () => {
    const { supabase } = setupMocks({ ledgerRefunds: [{ amount: 4000 }] });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 2000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r.success).toBe(false);
    expect(r.errorMessage).toContain('exceeds remaining');
  });

  // Chargeback pickup F17: no new refund while a provider refund or dispute is open on the payment.
  it('F17: an open provider event refuses an admin refund with the admin words; nothing is written or sent', async () => {
    const { supabase } = setupMocks({ outsideEvents: [{ id: 'ev-1' }] });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 1000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r).toEqual({ success: false, state: 'failed',
      errorMessage: 'A provider refund or dispute is already open on this payment. Resolve it in Provider refunds & disputes first.' });
    expect(providerCallCount).toBe(0);
    expect(mockServiceClient.rpc).not.toHaveBeenCalled();
  });

  it('F17: the shop gets the merchant words', async () => {
    const { supabase } = setupMocks({ outsideEvents: [{ id: 'ev-1' }] });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 1000, initiatedBy: 'u', initiatedByRole: 'business' });
    expect(r.errorMessage).toBe('Waaiio is reviewing a bank dispute or provider refund on this payment. Contact support before refunding.');
    expect(providerCallCount).toBe(0);
  });

  it('F17: when the check cannot run, nothing is sent', async () => {
    const { supabase } = setupMocks({ outsideEvents: 'error' });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 1000, initiatedBy: 'u', initiatedByRole: 'business' });
    expect(r).toEqual({ success: false, state: 'failed', errorMessage: 'The refund could not be checked right now. Please try again.' });
    expect(providerCallCount).toBe(0);
  });

  // M609: a Waaiio Delivery payment (goods ₦5,000 + delivery ₦2,300): the merchant refunds the goods only.
  it('M609: a merchant refund never reaches the Waaiio Delivery part; "full" is the whole goods part', async () => {
    const payment = { id: 'pay-wd', amount: 7300, waaiio_delivery_amount: 2300, currency: 'NGN', refund_amount: 0, status: 'success',
      gateway: 'paystack', gateway_reference: 'ref-wd', booking_id: null, metadata: null, business_id: 'biz-1' };
    const { supabase } = setupMocks({ payment });
    const over = await processRefund({ supabase: supabase as any, paymentId: 'pay-wd', businessId: 'biz-1', amount: 5000.01, initiatedBy: 'u', initiatedByRole: 'business' });
    expect(over).toMatchObject({ success: false, state: 'failed' });
    expect(over.errorMessage).toBe('Refund amount (5000.01) exceeds remaining refundable amount (5000)');
    const { supabase: s2 } = setupMocks({ payment, ledgerRefunds: [{ amount: 3000 }] });
    const rest = await processRefund({ supabase: s2 as any, paymentId: 'pay-wd', businessId: 'biz-1', amount: 2000.01, initiatedBy: 'u', initiatedByRole: 'business' });
    expect(rest.errorMessage).toBe('Refund amount (2000.01) exceeds remaining refundable amount (2000)');
    expect(providerCallCount).toBe(0);
  });

  // ── Resume: provider_success_unfinalized → finalize locally (0 provider calls) ──

  it('provider_success_unfinalized resumes with local finalization only', async () => {
    const { supabase, mockRefundPayment } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-existing', status: 'provider_success_unfinalized', gateway: 'paystack', dispatched_at: new Date().toISOString(), provider_connection_id: null },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r.success).toBe(true);
    expect(r.refundId).toBe('ref-existing');
    expect(providerCallCount).toBe(0); // NO provider call
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  // ── Resume: provider_pending → reconciliation (GET query, no dispatch) ──

  it('provider_pending resumes with reconciliation query only', async () => {
    const { supabase, mockRefundPayment, mockQueryStatus } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-pending', status: 'provider_pending', gateway: 'paystack', dispatched_at: new Date().toISOString(), provider_refund_id: 'prov-123', provider_connection_id: null },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r.success).toBe(true); // reconciliation found terminal_success → finalized
    expect(mockRefundPayment).not.toHaveBeenCalled(); // NO new dispatch
    expect(mockQueryStatus).toHaveBeenCalled(); // GET reconciliation
  });

  // ── Resume: Tier-2 ambiguous → fail closed ──

  it('Tier-2 ambiguous cannot auto-replay', async () => {
    const { supabase, mockRefundPayment } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-amb', status: 'provider_ambiguous', gateway: 'paystack', dispatched_at: new Date().toISOString(), provider_connection_id: null },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r.success).toBe(false);
    expect(r.errorMessage).toContain('reconciliation');
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  // ── Resume: Tier-2 interrupted → fail closed ──

  it('Tier-2 interrupted dispatch cannot auto-replay', async () => {
    const { supabase, mockRefundPayment } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-int', status: 'pending', gateway: 'paystack', dispatched_at: new Date().toISOString(), provider_connection_id: null },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r.success).toBe(false);
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  // ── Resume: Tier-1 ambiguous → same-attempt recovery ──

  it('Tier-1 ambiguous recovery reuses same refund ID', async () => {
    const { supabase } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-amb-t1', status: 'provider_ambiguous', gateway: 'stripe', dispatched_at: new Date().toISOString(), provider_connection_id: null },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    // The single claim acquires and consumes the recovery token atomically.
    const rpcCalls = (mockServiceClient as Record<string, unknown>).rpc as ReturnType<typeof vi.fn>;
    const claimCall = rpcCalls.mock.calls.find((c: unknown[]) => c[0] === 'svc_claim_refund_recovery_673');
    expect(claimCall?.[1]).toMatchObject({p_refund_id:'ref-amb-t1',p_mode:'ambiguous',p_prior:null});
    expect(rpcCalls.mock.calls.find((c:unknown[])=>c[0]==='svc_record_refund_recovery_673')?.[1]).toMatchObject({p_token:'tok-v2'});
    expect(lastProviderIdempotencyKey).toBe('ref-amb-t1');
  });

  // ── New attempt: uses refund ID as idempotency key ──

  it('new attempt uses refund row ID as provider idempotency key', async () => {
    const { supabase } = setupMocks({});
    await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(lastProviderIdempotencyKey).toBe('refund-1');
  });

  // ── Resume: Tier-1 interrupted → token-bound recovery + re-dispatch ──

  it('Tier-1 interrupted recovery dispatches with recovery token (same attempt)', async () => {
    const { supabase } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-int-t1', status: 'pending', gateway: 'stripe', dispatched_at: new Date().toISOString(), provider_connection_id: null, connect_account_id: null },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    const rpcCalls = (mockServiceClient as Record<string, unknown>).rpc as ReturnType<typeof vi.fn>;
    expect(rpcCalls.mock.calls.find((c: unknown[]) => c[0] === 'svc_claim_refund_recovery_673')?.[1])
      .toMatchObject({p_refund_id:'ref-int-t1',p_mode:'interrupted',p_prior:null});
    expect(rpcCalls.mock.calls.find((c: unknown[]) => c[0] === 'svc_guard_refund_recovery_673')?.[1]).toMatchObject({p_token:'tok-v2'});
    // Exactly one provider dispatch (same attempt, not a new one)
    expect(providerCallCount).toBe(1);
  });

  it('a lost recovered claim acknowledgment fails closed without another provider send', async () => {
    const {supabase,mockRefundPayment}=setupMocks({insertError:{code:'23505'},existingNonTerminal:{id:'ref-recover-lost-claim',status:'pending',gateway:'stripe',dispatched_at:new Date().toISOString()}});
    const rpc=mockServiceClient.rpc as ReturnType<typeof vi.fn>;
    const inner=rpc.getMockImplementation()! as (name: string, args: Record<string, unknown>) => unknown;
    rpc.mockImplementation((name:string,args:Record<string,unknown>)=>name==='svc_claim_refund_recovery_673'
      ? Promise.resolve({data:null,error:{message:'connection reset'}}):inner(name,args));
    const outcome=await processRefund({supabase:supabase as any,paymentId:'p',businessId:'biz-1',amount:5000,initiatedBy:'u',initiatedByRole:'admin'});
    expect(outcome).toMatchObject({success:false,state:'pending'});
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expect(rpc.mock.calls.some(c=>c[0]==='claim_refund_dispatch' || c[0]==='finalize_refund_execution')).toBe(false);
  });

  it('a lost recovered result acknowledgment retains durable state and never falls back to direct status or finalization writes',async()=>{
    const {supabase,mockRefundPayment}=setupMocks({insertError:{code:'23505'},existingNonTerminal:{id:'ref-recover-lost-result',status:'pending',gateway:'stripe',dispatched_at:new Date().toISOString()}});
    const rpc=mockServiceClient.rpc as ReturnType<typeof vi.fn>;
    const inner=rpc.getMockImplementation()! as (name: string, args: Record<string, unknown>) => unknown;
    rpc.mockImplementation((name:string,args:Record<string,unknown>)=>name==='svc_record_refund_recovery_673'
      ? Promise.resolve({data:null,error:{message:'connection reset'}}):inner(name,args));
    const outcome=await processRefund({supabase:supabase as any,paymentId:'p',businessId:'biz-1',amount:5000,initiatedBy:'u',initiatedByRole:'admin'});
    expect(outcome).toMatchObject({success:false,state:'pending'});
    expect(mockRefundPayment).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls.some(c=>c[0]==='finalize_refund_execution')).toBe(false);
    const from=mockServiceClient.from as ReturnType<typeof vi.fn>;
    for (const call of from.mock.results) expect(call.value.update?.mock.calls ?? []).toHaveLength(0);
  });

  // ── Refund fix PR 7a (Codex P1): a resumed Stripe send whose body differs from the first one ──

  it('Tier-1 recovery that meets a Stripe idempotency conflict stays unknown: never failed, payouts not rebuilt', async () => {
    const { supabase } = setupMocks({
      insertError: { code: '23505' },
      payment: { id: 'pay-1', amount: 5000, currency: 'USD', refund_amount: 0, status: 'success', gateway: 'stripe', gateway_reference: 'pi_1', booking_id: null, metadata: null, business_id: 'biz-1' },
      existingNonTerminal: { id: 'ref-int-t1', status: 'pending', gateway: 'stripe', dispatched_at: new Date().toISOString(), provider_connection_id: null, connect_account_id: null },
      refundRow: { id: 'ref-int-t1', amount: 5000, gateway: 'stripe', refund_type: 'full', reason: null, connect_account_id: null, provider_connection_id: null, is_direct_split: false },
    });
    // The real Stripe adapter; Stripe answers the reused key (first sent without an amount) with idempotency_error.
    const { StripeGateway } = await vi.importActual<typeof import('../stripe')>('../stripe');
    const prevKey = process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_SECRET_KEY = ['not', 'a', 'real', 'key'].join('-');
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.method !== 'POST'
      ? ({ok:true,status:200,json:async()=>({id:'pi_1',amount:500000,currency:'usd',transfer_data:null})})
      : ({ ok: false, status: 400, headers: { get: () => null },
      json: async () => ({ error: { type: 'idempotency_error', message: 'Keys for idempotent requests can only be used with the same parameters' } }) }));
    vi.stubGlobal('fetch', fetchMock);
    mockGetGateway.mockReturnValue(new StripeGateway());
    try {
      const r = await processRefund({ supabase: supabase as any, paymentId: 'pay-1', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
      expect(r).toMatchObject({ success: false, state: 'provider_ambiguous' });
      expect(fetchMock.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1);
      const from = (mockServiceClient as Record<string, unknown>).from as ReturnType<typeof vi.fn>;
      const tables = from.mock.calls.map((c: unknown[]) => c[0]);
      // The failure path rebuilds stopped payouts (it reads business_payouts first); this path never does.
      expect(tables).not.toContain('business_payouts');
      const calls=mockServiceClient.rpc as ReturnType<typeof vi.fn>;
      expect(calls.mock.calls.find(c=>c[0]==='svc_record_refund_recovery_673')?.[1]).toMatchObject({p_outcome:'transport_unknown'});

    } finally {
      vi.unstubAllGlobals();
      if (prevKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = prevKey;
    }
  });

  // ── Refund fix PR 6b (R8.5): only the provider's own refusal is marked as its reason ──

  it('a provider terminal failure with a reason is marked providerReason; without one (our default text) it is not', async () => {
    const { supabase } = setupMocks({ gatewayOutcome: { success: false, outcome: 'terminal_failure', errorMessage: 'Card issuer declined the refund' } });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r).toMatchObject({ state: 'failed', errorMessage: 'Card issuer declined the refund', providerReason: true });
    const { supabase: s2 } = setupMocks({ gatewayOutcome: { success: false, outcome: 'terminal_failure' } });
    const r2 = await processRefund({ supabase: s2 as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r2).toMatchObject({ state: 'failed', errorMessage: 'Gateway refund failed' });
    expect(r2).not.toHaveProperty('providerReason');
  });

  // ── Post-dispatch persistence failure → recovery-required, no replacement ──

  it('post-dispatch persistence failure returns recovery-required without replacement attempt', async () => {
    const { supabase, mockRefundPayment } = setupMocks({
      refundUpdateError: { message: 'DB write failed', code: '42000' },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(r.success).toBe(false);
    expect(r.errorMessage).toContain('persistence failed');
    // Only one provider call — no replacement attempt
    expect(providerCallCount).toBe(1);
  });

  // ── Refund fix PR 7a: the status check uses the same connected account as the send ──

  it('reconciliation with no credential row asks with the refund row\'s own connect_account_id (as the send did)', async () => {
    const { supabase, mockQueryStatus } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-split', status: 'provider_pending', gateway: 'paystack', dispatched_at: new Date().toISOString(), provider_refund_id: 'psr_9', provider_connection_id: null, connect_account_id: 'ACCT_shop_9' },
    });
    await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(mockQueryStatus).toHaveBeenCalledWith('psr_9', { byoSecretKey: undefined, connectAccountId: 'ACCT_shop_9' });
  });

  // ── BYO credential identity honored on reconciliation ──

  it('reconciliation uses persisted BYO provider credential identity', async () => {
    const { supabase, mockQueryStatus } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-byo', status: 'provider_pending', gateway: 'stripe', dispatched_at: new Date().toISOString(), provider_refund_id: 'prov-byo', provider_connection_id: 'cred-123', connect_account_id: null },
      credential: { secret_key: 'test-byo-key-mock', connect_account_id: 'acct_byo' },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    // queryRefundStatus must use the persisted BYO credential
    expect(mockQueryStatus).toHaveBeenCalledWith('prov-byo', {
      byoSecretKey: 'test-byo-key-mock',
      connectAccountId: 'acct_byo',
    });
  });
});

// BYO credentials are stored encrypted; the provider must receive the plaintext key.
describe('BYO refund credential is decrypted before reaching the provider', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

  it('new dispatch sends the decrypted merchant key', async () => {
    const { supabase, mockRefundPayment } = setupMocks({
      refundRow: { id: 'refund-1', amount: 5000, gateway: 'paystack', refund_type: 'full', reason: null, connect_account_id: null, provider_connection_id: 'cred-1', is_direct_split: false },
      credential: { secret_key: encryptToken('sk_test_merchant_refund'), connect_account_id: null, connection_type: null },
    });
    await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(mockRefundPayment).toHaveBeenCalledTimes(1);
    expect(mockRefundPayment.mock.calls[0][0].byoSecretKey).toBe('sk_test_merchant_refund');
  });

  it('reconciliation queries with the decrypted merchant key', async () => {
    const { supabase, mockQueryStatus } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-byo', status: 'provider_pending', gateway: 'paystack', dispatched_at: new Date().toISOString(), provider_refund_id: 'prov-byo', provider_connection_id: 'cred-1', connect_account_id: null },
      credential: { secret_key: encryptToken('sk_test_merchant_refund'), connect_account_id: null },
    });
    await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(mockQueryStatus).toHaveBeenCalledWith('prov-byo', { byoSecretKey: 'sk_test_merchant_refund', connectAccountId: undefined });
  });

  it('undecryptable key never reaches the provider and parks the refund for reconciliation', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { supabase, mockRefundPayment } = setupMocks({
      refundRow: { id: 'refund-1', amount: 5000, gateway: 'paystack', refund_type: 'full', reason: null, connect_account_id: null, provider_connection_id: 'cred-1', is_direct_split: false },
      credential: { secret_key: 'aa:bb:cc', connect_account_id: null, connection_type: null },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expect(r.success).toBe(false);
    expect(r.state).toBe('provider_ambiguous');
    vi.unstubAllEnvs();
  });

  it('undecryptable key during reconciliation does not query the provider and stays pending', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { supabase, mockQueryStatus } = setupMocks({
      insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-byo', status: 'provider_pending', gateway: 'paystack', dispatched_at: new Date().toISOString(), provider_refund_id: 'prov-byo', provider_connection_id: 'cred-1', connect_account_id: null },
      credential: { secret_key: 'aa:bb:cc', connect_account_id: null },
    });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'p', businessId: 'biz-1', amount: 5000, initiatedBy: 'u', initiatedByRole: 'admin' });
    expect(mockQueryStatus).not.toHaveBeenCalled();
    expect(r.state).toBe('provider_pending');
    vi.unstubAllEnvs();
  });
});

// #980: exercise the real refund handler; only DB/provider boundaries are mocked.
describe('tax refund reservation before dispatch', () => {
  const taxed = { id: 'pay-tax', amount: 12, currency: 'USD', refund_amount: 0, status: 'success', gateway: 'stripe',
    gateway_reference: 'ref-tax', business_id: 'biz-1', metadata: {}, tax_allocation: { version: 1 } };
  const selection = { mode: 'items' as const, items: [{ id: 'item', quantity: 1 }] };
  const requestId = '20000000-0000-4000-8000-000000000001';
  it('reserves selected items before the existing idempotent provider dispatch', async () => {
    const { supabase } = setupMocks({ payment: taxed,
      refundRow: { id:'refund-tax',amount:6,gateway:'stripe',refund_type:'partial',is_direct_split:false },
      rpcResults: { reserve_merchant_tax_refund_980: { taxable:true,refund_id:'refund-tax',reused:false } } });
    const result = await processRefund({ supabase: supabase as any,paymentId:'pay-tax',businessId:'biz-1',amount:6,
      initiatedBy:'owner',initiatedByRole:'business',taxSelection:selection,requestId });
    expect(result.success).toBe(true);
    expect(providerCallCount).toBe(1);
    const calls = (mockServiceClient.rpc as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]).toEqual(['reserve_merchant_tax_refund_980', expect.objectContaining({p_selection:selection,p_request_id:requestId,p_amount:6})]);
    expect(calls.findIndex(call=>call[0]==='claim_refund_dispatch')).toBeGreaterThan(0);
  });
  it('records zero-value returns without contacting a provider', async () => {
    const { supabase } = setupMocks({ payment: taxed,
      rpcResults: { reserve_merchant_tax_refund_980: { taxable:true,zero_value:true,return_id:'return-tax' } } });
    const result = await processRefund({ supabase: supabase as any,paymentId:'pay-tax',businessId:'biz-1',amount:0,
      initiatedBy:'owner',initiatedByRole:'business',taxSelection:selection,requestId });
    expect(result).toMatchObject({success:true,zeroValueReturn:true,returnId:'return-tax',state:'success'});
    expect(providerCallCount).toBe(0);
  });
  it('chargeback pickup F17: a zero-value return is not blocked by an open provider event (no money moves)', async () => {
    const { supabase } = setupMocks({ payment: taxed, outsideEvents: [{ id: 'ev-1' }],
      rpcResults: { reserve_merchant_tax_refund_980: { taxable:true,zero_value:true,return_id:'return-tax' } } });
    const result = await processRefund({ supabase: supabase as any,paymentId:'pay-tax',businessId:'biz-1',amount:0,
      initiatedBy:'owner',initiatedByRole:'business',taxSelection:selection,requestId });
    expect(result).toMatchObject({success:true,zeroValueReturn:true,returnId:'return-tax',state:'success'});
    expect((mockServiceClient.from as ReturnType<typeof vi.fn>).mock.calls.some(c => c[0] === 'outside_refund_events')).toBe(false);
  });
  it('never dispatches when SQL denies the requested allocation', async () => {
    const { supabase } = setupMocks({ payment: taxed });
    const result = await processRefund({ supabase: supabase as any,paymentId:'pay-tax',businessId:'biz-1',amount:6,
      initiatedBy:'owner',initiatedByRole:'business',taxSelection:selection,requestId });
    expect(result.success).toBe(false);expect(providerCallCount).toBe(0);
  });
  it('replays a completed request without another provider refund', async () => {
    const { supabase } = setupMocks({ payment: taxed,
      rpcResults: { reserve_merchant_tax_refund_980: { taxable:true,reused:true,refund_id:'refund-tax',status:'success' } } });
    const result = await processRefund({ supabase: supabase as any,paymentId:'pay-tax',businessId:'biz-1',amount:6,
      initiatedBy:'owner',initiatedByRole:'business',taxSelection:selection,requestId });
    expect(result).toMatchObject({success:true,refundId:'refund-tax'});expect(providerCallCount).toBe(0);
  });
});

// ── Refund fix PR 5: the approval gate (M573 claim_refund_dispatch with p_gate) ──
describe('approval gate (refund fix PR 5)', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  const claimCalls = () => (mockServiceClient.rpc as ReturnType<typeof vi.fn>).mock.calls.filter(c => c[0] === 'claim_refund_dispatch');
  const shopRefund = (supabase: unknown, extra: Record<string, unknown> = {}) => processRefund({
    supabase: supabase as any, paymentId: 'pay-1', businessId: 'biz-1', amount: 5000, initiatedBy: 'owner', initiatedByRole: 'business', ...extra,
  });

  it('every claim is the 3-argument form with the gate on (first sends and recoveries)', async () => {
    const { supabase } = setupMocks({});
    await shopRefund(supabase);
    expect(claimCalls()).toEqual([['claim_refund_dispatch', { p_refund_id: 'refund-1', p_recovery_token: null, p_gate: true }]]);
    vi.clearAllMocks();
    const recovery = setupMocks({ insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-amb', status: 'provider_ambiguous', gateway: 'stripe', dispatched_at: new Date().toISOString(), provider_connection_id: null } });
    await shopRefund(recovery.supabase);
    expect(claimCalls()).toEqual([]);
    expect((mockServiceClient.rpc as ReturnType<typeof vi.fn>).mock.calls).toContainEqual(['svc_claim_refund_recovery_673',{p_refund_id:'ref-amb',p_business_id:'biz-1',p_payment_id:'pay-1',p_mode:'ambiguous',p_prior:null,p_hourly:false}]);
  });

  it('a claim RPC error is not "not claimed": nothing is sent and the durable state is reported', async () => {
    const { supabase, mockRefundPayment } = setupMocks({ refundRow: { id: 'refund-1', status: 'pending' } });
    const rpc = mockServiceClient.rpc as ReturnType<typeof vi.fn>;
    const inner = rpc.getMockImplementation() as (name: string, args: unknown) => unknown;
    rpc.mockImplementation((name: string, args: unknown) =>
      name === 'claim_refund_dispatch' ? Promise.resolve({ data: null, error: { message: 'connection reset' } }) : inner(name, args));
    const r = await shopRefund(supabase);
    expect(r).toMatchObject({ success: false, refundId: 'refund-1', state: 'pending', errorMessage: 'The refund could not be started. Please try again.' });
    expect(r.errorMessage).not.toBe('Failed to claim refund for dispatch');
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  it('a claim RPC error after the gate committed (answer lost): the row decides, waiting or N30', async () => {
    for (const [status, expected] of [
      ['awaiting_approval', { success: true, state: 'awaiting_approval' }],
      ['declined', { success: false, state: 'declined', errorMessage: 'Not approved' }],
    ] as const) {
      vi.clearAllMocks();
      const { supabase, mockRefundPayment } = setupMocks({ refundRow: { id: 'refund-1', status } });
      const rpc = mockServiceClient.rpc as ReturnType<typeof vi.fn>;
      const inner = rpc.getMockImplementation() as (name: string, args: unknown) => unknown;
      rpc.mockImplementation((name: string, args: unknown) =>
        name === 'claim_refund_dispatch' ? Promise.resolve({ data: null, error: { message: 'connection reset' } }) : inner(name, args));
      expect(await shopRefund(supabase)).toMatchObject({ refundId: 'refund-1', ...expected });
      expect(mockRefundPayment).not.toHaveBeenCalled();
    }
  });

  it('held by the gate: the request worked, the refund is waiting, nothing is sent', async () => {
    const { supabase, mockRefundPayment } = setupMocks({ claimResult: [{ claimed: false, awaiting_approval: true }] });
    const r = await shopRefund(supabase);
    expect(r).toMatchObject({ success: true, refundId: 'refund-1', state: 'awaiting_approval' });
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  it('"waiting" is read from the row: a re-claim says awaiting_approval = false but the row is still waiting', async () => {
    const { supabase, mockRefundPayment } = setupMocks({ claimResult: [{ claimed: false, awaiting_approval: false }],
      refundRow: { id: 'refund-1', status: 'awaiting_approval' } });
    expect(await shopRefund(supabase)).toMatchObject({ success: true, state: 'awaiting_approval' });
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  it('pressing Refund again while one waits: still waiting, no second claim, nothing sent', async () => {
    const { supabase, mockRefundPayment } = setupMocks({ insertError: { code: '23505' },
      existingNonTerminal: { id: 'ref-wait', status: 'awaiting_approval', gateway: 'paystack', dispatched_at: null, provider_connection_id: null } });
    expect(await shopRefund(supabase)).toMatchObject({ success: true, refundId: 'ref-wait', state: 'awaiting_approval' });
    expect(claimCalls()).toEqual([]);
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  it('a replayed taxed request whose refund was declined shows N30, not "already being processed"', async () => {
    const taxed = { id: 'pay-tax', amount: 12, currency: 'USD', refund_amount: 0, status: 'success', gateway: 'stripe',
      gateway_reference: 'ref-tax', business_id: 'biz-1', metadata: {}, tax_allocation: { version: 1 } };
    const { supabase, mockRefundPayment } = setupMocks({ payment: taxed,
      rpcResults: { reserve_merchant_tax_refund_980: { taxable: true, reused: true, refund_id: 'refund-tax', status: 'declined' } } });
    const r = await processRefund({ supabase: supabase as any, paymentId: 'pay-tax', businessId: 'biz-1', amount: 6, initiatedBy: 'owner',
      initiatedByRole: 'business', taxSelection: { mode: 'items', items: [{ id: 'item', quantity: 1 }] }, requestId: '20000000-0000-4000-8000-000000000001' });
    expect(r).toMatchObject({ success: false, refundId: 'refund-tax', state: 'declined', errorMessage: 'Not approved' });
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  it('an approved refund is sent at once (F68); one that is not approved-and-unsent is never sent here', async () => {
    const approved = { id: 'refund-1', payment_id: 'pay-1', business_id: 'biz-1', status: 'pending', approved_at: '2026-12-02T10:00:00Z', dispatched_at: null,
      amount: 5000, gateway: 'paystack', refund_type: 'full', reason: null, connect_account_id: null, provider_connection_id: null, is_direct_split: false };
    const { mockRefundPayment } = setupMocks({ refundRow: approved });
    const from = mockServiceClient.from as ReturnType<typeof vi.fn>;
    const inner = from.getMockImplementation() as (table: string) => unknown;
    from.mockImplementation((table: string) => table === 'payments'
      ? chain({ id: 'pay-1', amount: 5000, currency: 'NGN', refund_amount: 0, status: 'success', gateway: 'paystack', gateway_reference: 'ref-1', business_id: 'biz-1', metadata: null })
      : table === 'businesses' ? chain({ payout_mode: 'platform_managed' }) : inner(table));
    expect(await dispatchApprovedRefund('refund-1')).toMatchObject({ success: true, state: 'success' });
    expect(mockRefundPayment).toHaveBeenCalledTimes(1);
    expect(claimCalls()).toEqual([['claim_refund_dispatch', { p_refund_id: 'refund-1', p_recovery_token: null, p_gate: true }]]);

    vi.clearAllMocks();
    const notApproved = setupMocks({ refundRow: { ...approved, approved_at: null } });
    expect(await dispatchApprovedRefund('refund-1')).toMatchObject({ success: false, state: 'pending' });
    expect(notApproved.mockRefundPayment).not.toHaveBeenCalled();
  });
});

