/**
 * Owner decision 2026-11-30: a refund of a payment Paystack split to the merchant is
 * refused in Waaiio when it would leave Waaiio's account. Real processRefund and real
 * refund routes' error text; database and provider are faked. The fake gateway counts
 * every call that would reach Paystack.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.TOKEN_ENCRYPTION_KEY = 'c'.repeat(64); });
type Row = Record<string, any>;
const s = vi.hoisted(() => ({ refunds: [] as Row[], business: {} as Row, payment: {} as Row, fail: '' as string, calls: 0, rpcs: [] as string[], onInsert: null as null | (() => void) }));

vi.mock('@/lib/logger', () => { const l: any = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; l.withContext = () => l; return { logger: l }; });
vi.mock('../factory', () => ({
  getPaymentGatewayByName: () => ({
    refundPayment: async () => { s.calls++; return { success: true, outcome: 'terminal_success', providerRefundId: 'r', providerStatus: 'processed' }; },
    queryRefundStatus: async () => ({ providerStatus: 'processed', outcome: 'terminal_success' }),
  }),
}));
const OPEN = ['pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized'];
function client() {
  const from = (table: string) => {
    let op = 'select'; let payload: any; const eq: Row = {}; let statuses: string[] | null = null;
    const run = (terminal: string): any => {
      if (s.fail === table) return { data: null, error: { message: 'down' } };
      if (table === 'payments') return { data: s.payment, error: null };
      if (table === 'businesses') return { data: s.business, error: null };
      if (table === 'refunds') {
        if (op === 'insert') {
          if (s.refunds.some(r => OPEN.includes(r.status))) return { data: null, error: { code: '23505' } };
          const row = { id: `rf-${s.refunds.length + 1}`, dispatched_at: null, ...payload }; s.refunds.push(row); s.onInsert?.(); return { data: row, error: null };
        }
        const rows = s.refunds.filter(r => Object.entries(eq).every(([k, v]) => r[k] === v) && (!statuses || statuses.includes(r.status)));
        if (op === 'update') { rows.forEach(r => Object.assign(r, payload)); return { data: rows, error: null }; }
        return terminal === 'list' ? { data: rows, error: null } : { data: rows[0] ?? null, error: null };
      }
      return { data: null, error: null };
    };
    const q: any = {};
    for (const m of ['select', 'limit', 'order']) q[m] = () => q;
    q.eq = (k: string, v: unknown) => { eq[k] = v; return q; };
    q.in = (_k: string, v: string[]) => { statuses = v; return q; };
    q.insert = (p: any) => { op = 'insert'; payload = p; return q; };
    q.update = (p: any) => { op = 'update'; payload = p; return q; };
    q.single = async () => run('single'); q.maybeSingle = async () => run('single');
    q.then = (a: any, b: any) => Promise.resolve(run('list')).then(a, b);
    return q;
  };
  const rpc = async (name: string, args: Row) => {
    s.rpcs.push(name);
    if (name === 'claim_refund_dispatch') {
      const r = s.refunds.find(x => x.id === args.p_refund_id);
      if (!r || r.dispatched_at) return { data: [{ claimed: false }], error: null };
      r.dispatched_at = 'now'; return { data: [{ claimed: true }], error: null };
    }
    if (name === 'finalize_refund_execution') { const r = s.refunds.find(x => x.id === args.p_refund_id); if (r) r.status = 'success'; return { data: { finalized: true }, error: null }; }
    if (name === 'reconcile_pending_refund') return { data: { reconciled: true }, error: null };
    if (name === 'reserve_merchant_tax_refund_980') return { data: args.p_amount === 0 ? { taxable: true, zero_value: true, return_id: 'ret' } : { taxable: true, refund_id: 'x' }, error: null };
    return { data: null, error: null };
  };
  return { from, rpc } as any;
}
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => client() }));
import { processRefund } from '../refund-handler';

const MERCHANT = "Waaiio can't send refunds for this payment yet, because Paystack split it to your account. Please refund the customer directly.";
const ADMIN = 'Refund blocked: Paystack split this payment to the merchant. The merchant must refund the customer directly.';
const SPLIT = { payment_origin: 'platform', provider_split: 'paystack_subaccount' };
const go = (extra: Row = {}) => processRefund({ supabase: client(), paymentId: 'p1', businessId: 'biz', amount: 5000, initiatedBy: 'u', initiatedByRole: 'business', ...extra } as never);
const row = (extra: Row) => s.refunds.push({ id: 'rf-old', payment_id: 'p1', amount: 5000, gateway: 'paystack', refund_type: 'full', status: 'pending', dispatched_at: null, is_direct_split: false, initiated_by_role: 'business', ...extra });

beforeEach(() => {
  Object.assign(s, { refunds: [], business: { payout_mode: 'platform_managed' }, fail: '', calls: 0, rpcs: [], onInsert: null });
  s.payment = { id: 'p1', amount: 5000, currency: 'NGN', status: 'success', gateway: 'paystack', gateway_reference: 'ref', business_id: 'biz', metadata: SPLIT, tax_allocation: null };
});

describe('new refund of a split payment', () => {
  it.each([['full', 5000], ['partial', 1200]])('%s is refused with the approved merchant wording: no refund row, no provider call', async (_n, amount) => {
    expect(await go({ amount })).toMatchObject({ success: false, state: 'failed', errorMessage: MERCHANT });
    expect([s.refunds.length, s.calls, s.rpcs.length]).toEqual([0, 0, 0]);
  });
  it('admin gets the approved admin wording', async () => {
    expect((await go({ initiatedByRole: 'admin' })).errorMessage).toBe(ADMIN);
    expect(s.calls).toBe(0);
  });
  it('taxed refund is refused before the tax reservation is called', async () => {
    s.payment.tax_allocation = { lines: [] };
    expect((await go()).errorMessage).toBe(MERCHANT);
    expect(s.rpcs).toEqual([]);
  });
  it('taxed amount 0 (a return with no money) still works', async () => {
    s.payment.tax_allocation = { lines: [] };
    expect(await go({ amount: 0 })).toMatchObject({ success: true, zeroValueReturn: true });
    expect(s.calls).toBe(0);
  });
  it('a checkout from before the mark existed is refused too', async () => {
    s.payment.metadata = { payment_origin: 'platform', provider_account_id: 'ACCT_old' };
    expect((await go()).errorMessage).toBe(MERCHANT);
  });
  it('repeat after a successful refund is refused, not sent', async () => {
    row({ status: 'success', dispatched_at: 'then' });
    expect((await go()).errorMessage).toBe(MERCHANT);
    expect(s.calls).toBe(0);
  });
  it.each(['refunds', 'businesses'])('when %s cannot be read, nothing is sent and the state is unknown, not failed', async table => {
    s.fail = table;
    expect(await go()).toMatchObject({ success: false, state: 'provider_ambiguous' });
    expect([s.refunds.length, s.calls]).toEqual([0, 0]);
  });
  it("another business's payment is still rejected as before", async () => {
    s.payment.business_id = 'other';
    expect((await go()).errorMessage).toBe('Business ID does not match the payment record');
    expect(s.calls).toBe(0);
  });
});

describe('refund rows that already exist', () => {
  it('pending and never sent: refused and left as it is', async () => {
    row({});
    expect((await go()).errorMessage).toBe(MERCHANT);
    expect(s.refunds[0]).toMatchObject({ status: 'pending', dispatched_at: null });
    expect(s.calls).toBe(0);
  });
  it('already sent and confirmed by Paystack: finishes without a new provider call', async () => {
    row({ status: 'provider_success_unfinalized', dispatched_at: 'then' });
    expect(await go()).toMatchObject({ success: true, state: 'success' });
    expect(s.calls).toBe(0);
  });
  it('sent, outcome unknown: stays for manual check, never sent again', async () => {
    row({ dispatched_at: 'then' });
    expect(await go()).toMatchObject({ success: false, state: 'provider_ambiguous' });
    expect(s.calls).toBe(0);
  });
  it('a sent refund of a different amount does not stand in for this one', async () => {
    row({ status: 'provider_success_unfinalized', dispatched_at: 'then', amount: 700 });
    expect((await go()).errorMessage).toBe(MERCHANT);
    expect(s.refunds[0].status).toBe('provider_success_unfinalized');
  });
});

describe('unchanged', () => {
  it('direct_split merchant: still a record only, no provider call', async () => {
    s.business = { payout_mode: 'direct_split' };
    expect(await go()).toMatchObject({ success: true, isDirectSplit: true });
    expect(s.calls).toBe(0);
    expect(s.refunds[0]).toMatchObject({ status: 'success', is_direct_split: true });
  });
  it('a pending record-only refund still finishes after the merchant leaves direct_split', async () => {
    row({ is_direct_split: true });
    expect((await go()).success).toBe(true);
    expect(s.calls).toBe(0);
  });
  it('merchant leaves direct_split mid-request: the second guard stops the send', async () => {
    let reads = 0;
    s.business = { get payout_mode() { return reads++ === 0 ? 'direct_split' : 'platform_managed'; } };
    expect((await go()).errorMessage).toBe(MERCHANT);
    expect(s.calls).toBe(0);
  });
  it.each([
    ['Waaiio-held Paystack', { metadata: { payment_origin: 'platform' } }],
    ['own-key Paystack', { metadata: { payment_origin: 'byo', byo: true } }],
    ['Stripe', { gateway: 'stripe', metadata: { provider_account_id: 'acct_1' } }],
    ['no metadata', { metadata: null }],
  ])('%s refund is sent as before', async (_n, extra) => {
    Object.assign(s.payment, extra);
    expect((await go()).success).toBe(true);
    expect(s.calls).toBe(1);
  });
  it.each([[0, 'must be greater than 0'], [9000, 'exceeds remaining']])('bad amount %s on a held payment keeps its message', async (amount, text) => {
    s.payment.metadata = null;
    expect((await go({ amount })).errorMessage).toContain(text);
  });
});
