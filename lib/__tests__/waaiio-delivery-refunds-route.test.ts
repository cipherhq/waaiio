/**
 * Waaiio Delivery PR-3 (M609, X8 = B; AT-14 handler side): the admin delivery refund route and lib/waaiio-delivery/refunds.ts.
 * Real route handler and real refund module; the database, Paystack, WhatsApp and email are stand-ins that record each call.
 * The database functions themselves (step-up, payment-row lock, caps, race, double click) are proven on real PostgreSQL in
 * waaiio-delivery-609.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;
const st = vi.hoisted(() => ({
  role: 'finance' as string, sessionId: 'sess-1' as string | undefined,
  rpc: [] as [string, Row][], rpcAnswer: {} as Record<string, { data?: unknown; error?: { message: string } | null }>,
  refunds: [] as Row[], refundAnswer: { outcome: 'terminal_success', providerRefundId: 'rf_1', providerStatus: 'processed' } as Row | Error,
  query: null as Row | null, row: null as Row | null, mails: [] as Row[], texts: [] as Row[],
  window: 'open' as string, suspension: 'clear' as string,
}));

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async (_r: unknown, opts?: { requiredRole?: string | string[] }) => {
    const need = opts?.requiredRole ? (Array.isArray(opts.requiredRole) ? opts.requiredRole : [opts.requiredRole]) : null;
    if (need && !need.includes(st.role)) return null;
    return { id: 'admin-1', userId: 'admin-1', role: st.role, aal: 'aal2', sessionId: st.sessionId };
  }),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async (m: Row) => { st.mails.push(m); return { success: true }; }) }));
vi.mock('@/lib/payments/factory', () => ({
  getPaymentGatewayByName: (name: string) => ({
    name,
    refundPayment: vi.fn(async (r: Row) => {
      st.refunds.push(r);
      if (st.refundAnswer instanceof Error) throw st.refundAnswer;
      return st.refundAnswer;
    }),
    queryRefundStatus: vi.fn(async () => st.query),
  }),
}));
vi.mock('@/lib/customer-suspension', () => ({ proactiveSuspensionStatus: vi.fn(async () => st.suspension) }));
vi.mock('@/lib/forms/form-send', () => ({ serviceWindowState: vi.fn(async () => st.window) }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId() {
      return { channel: { id: 'ch-1' }, sender: { sendText: async (m: Row) => { st.texts.push(m); } } };
    }
  },
}));

function fakeService() {
  const from = (_table: string) => {
    const q: Row = {};
    for (const m of ['select', 'eq']) q[m] = () => q;
    q.maybeSingle = async () => ({ data: st.row, error: null });
    return q;
  };
  return {
    from,
    rpc: async (name: string, args: Row) => {
      st.rpc.push([name, args]);
      return st.rpcAnswer[name] ?? { data: null, error: null };
    },
  };
}
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => fakeService() }));

const PAYMENT = '11111111-1111-4111-8111-111111111111';
const KEY = '22222222-2222-4222-8222-222222222222';
const STEP = '33333333-3333-4333-8333-333333333333';
const REFUND = '44444444-4444-4444-8444-444444444444';
const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });
const ask = (over: Row = {}) => ({ action: 'request', paymentId: PAYMENT, amountMinor: 250000, reason: '  No rider found  ',
  requestKey: KEY, stepUpId: STEP, ...over });

beforeEach(() => {
  Object.assign(st, { role: 'finance', sessionId: 'sess-1', rpc: [], refunds: [], mails: [], texts: [], query: null, row: null,
    window: 'open', suspension: 'clear',
    refundAnswer: { outcome: 'terminal_success', providerRefundId: 'rf_1', providerStatus: 'processed' } });
  st.rpcAnswer = {
    svc_wdm_request_delivery_refund: { data: { refund_id: REFUND, status: 'pending', amount: 2500, replay: false }, error: null },
    svc_wdm_claim_delivery_refund: { data: { claimed: true, gateway_reference: 'ps_ref_1', amount: 2500, currency: 'NGN' }, error: null },
    svc_wdm_finish_delivery_refund: { data: { status: 'success', replay: false }, error: null },
    svc_wdm_claim_delivery_refund_notice: { data: { claimed: true, amount: 2500, reference_code: 'ORD-7', business_id: 'b-1',
      customer_phone: '+234 801 234 5678', payment_id: PAYMENT, reason: 'No rider found' }, error: null },
  };
});

const route = () => import('@/app/api/admin/waaiio-delivery/refunds/route');
const names = () => st.rpc.map(([n]) => n);

describe('POST /api/admin/waaiio-delivery/refunds', () => {
  it('money roles only: support and operations get 403 and nothing is called', async () => {
    const { POST } = await route();
    for (const role of ['support', 'operations']) {
      st.role = role;
      expect((await POST(post(ask()))).status).toBe(403);
    }
    expect(st.rpc).toEqual([]);
  });

  it('a request needs a step-up and well-formed fields (lowercase key, whole kobo > 0)', async () => {
    const { POST } = await route();
    const bad = [ask({ stepUpId: undefined }), ask({ requestKey: 'AAAAAAAA-2222-4222-8222-222222222222' }), ask({ amountMinor: 2500.5 }),
      ask({ amountMinor: 0 }), ask({ paymentId: 'x' }), ask({ reason: 5 }), { action: 'nope' }];
    const codes = [];
    for (const b of bad) codes.push((await POST(post(b))).status);
    expect(codes).toEqual([403, 400, 400, 400, 400, 400, 400]);
    st.sessionId = undefined;
    expect((await POST(post(ask()))).status).toBe(403);
    expect(st.rpc).toEqual([]);
  });

  it('AT-14: request → claim → Paystack partial refund keyed by the refund id → finish → customer and Waaiio told', async () => {
    const { POST } = await route();
    const res = await POST(post(ask()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, result: { refundId: REFUND, status: 'success', replay: false } });
    expect(st.rpc[0]).toEqual(['svc_wdm_request_delivery_refund', { p_request_key: KEY, p_payment_id: PAYMENT, p_amount: 2500,
      p_reason: 'No rider found', p_admin_id: 'admin-1', p_session_id: 'sess-1', p_step_up_id: STEP }]);
    expect(names()).toEqual(['svc_wdm_request_delivery_refund', 'svc_wdm_claim_delivery_refund', 'svc_wdm_finish_delivery_refund',
      'svc_wdm_claim_delivery_refund_notice']);
    expect(st.refunds).toEqual([expect.objectContaining({ gatewayReference: 'ps_ref_1', amount: 2500, currency: 'NGN', idempotencyKey: REFUND })]);
    expect(st.rpc[2][1]).toEqual({ p_refund_id: REFUND, p_outcome: 'success', p_provider_refund_id: 'rf_1', p_provider_status: 'processed' });
    expect(st.texts).toEqual([{ to: '2348012345678', text: 'Your ₦2,500 Waaiio Delivery refund has been sent. It can take a few days to show.',
      messageCategory: 'service', noRetry: true, billingPurpose: 'refund' }]);
    expect(st.mails).toHaveLength(1);
    expect(st.mails[0]).toMatchObject({ to: 'hello@waaiio.com', idempotencyKey: `waaiio-delivery-refund/${REFUND}` });
    expect(st.mails[0].html).toContain('Customer told on WhatsApp.');
  });

  it('a replay of a refund already sent is not sent again (AT-14 (d) double click)', async () => {
    st.rpcAnswer.svc_wdm_request_delivery_refund = { data: { refund_id: REFUND, status: 'success', amount: 2500, replay: true }, error: null };
    const { POST } = await route();
    expect(await (await POST(post(ask()))).json()).toEqual({ success: true, result: { refundId: REFUND, status: 'success', replay: true } });
    expect(names()).toEqual(['svc_wdm_request_delivery_refund']);
    expect(st.refunds).toEqual([]);
  });

  it('a provider throw is recorded as ambiguous, never failed; nobody is told', async () => {
    st.refundAnswer = new Error('socket hang up');
    st.rpcAnswer.svc_wdm_finish_delivery_refund = { data: { status: 'provider_ambiguous', replay: false }, error: null };
    const { POST } = await route();
    expect(await (await POST(post(ask()))).json()).toMatchObject({ result: { status: 'provider_ambiguous' } });
    expect(st.rpc[2][1]).toMatchObject({ p_outcome: 'provider_ambiguous', p_provider_refund_id: null });
    expect(names()).not.toContain('svc_wdm_claim_delivery_refund_notice');
    expect(st.mails).toEqual([]);
  });

  it('outside the customer\'s window the customer is not messaged and Waaiio\'s copy says so', async () => {
    st.window = 'closed';
    const { POST } = await route();
    expect((await POST(post(ask()))).status).toBe(200);
    expect(st.texts).toEqual([]);
    expect(st.mails[0].html).toContain('Customer NOT told (window_closed)');
  });

  it('database refusals map to 409 with their code; step-up refusals to 403; other errors to 500', async () => {
    const { POST } = await route();
    const cases: [string, number, string | undefined][] = [
      ['wdm_refund_refused: over_payment', 409, 'wdm_refund_refused_over_payment'],
      ['wdm_refund_refused: route_not_supported', 409, 'wdm_refund_refused_route_not_supported'],
      ['step_up_invalid', 403, 'step_up_required'],
      ['connection reset', 500, undefined],
    ];
    for (const [message, status, code] of cases) {
      st.rpcAnswer.svc_wdm_request_delivery_refund = { data: null, error: { message } };
      const res = await POST(post(ask()));
      expect({ message, status: res.status, code: (await res.json()).code }).toEqual({ message, status, code });
    }
    expect(st.refunds).toEqual([]);
  });

  it('recheck asks Paystack again only for a pending refund with a provider id, and finishes it', async () => {
    const { POST } = await route();
    st.row = { status: 'provider_pending', provider_refund_id: 'rf_9' };
    st.query = { outcome: 'terminal_failure', providerStatus: 'failed' };
    st.rpcAnswer.svc_wdm_finish_delivery_refund = { data: { status: 'failed', replay: false }, error: null };
    expect(await (await POST(post({ action: 'recheck', refundId: REFUND }))).json()).toEqual({ success: true, result: { status: 'failed' } });
    expect(st.rpc).toEqual([['svc_wdm_finish_delivery_refund', { p_refund_id: REFUND, p_outcome: 'failed', p_provider_refund_id: 'rf_9',
      p_provider_status: 'failed' }]]);
    st.rpc = [];
    st.row = { status: 'success', provider_refund_id: 'rf_9' };
    expect(await (await POST(post({ action: 'recheck', refundId: REFUND }))).json()).toEqual({ success: true, result: { status: 'success' } });
    expect(st.rpc).toEqual([]);
    expect((await POST(post({ action: 'recheck', refundId: 'x' }))).status).toBe(400);
  });
});
