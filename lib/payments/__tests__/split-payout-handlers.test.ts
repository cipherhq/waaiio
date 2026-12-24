/**
 * The real payout handlers (generate, auto-payout, approve, balance, nudge) leave out a
 * Paystack-split payment and still count a payment Waaiio holds for the same merchant.
 * Only the database, sign-in, settings and email are faked.
 *
 * From refund fix PR 4 the handlers no longer add up fee rows: they find the shop's
 * Waaiio-held sales by each sale's own fee row (is_direct_transfer = false) and take
 * every amount from the database (svc_payout_figures, svc_create_payout). The fake
 * database below answers those functions with what they return for these rows (only
 * held sales count); the functions themselves are proven on real PostgreSQL
 * (payout-figures.pg, payout-create-settle.pg B22, payout-one-sum.pg AT-36b).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
// Refund fix PR 6a: the weekly job's switch-on emails read every shop's figures; they are
// tested in refund-fix-emails(.pg).test.ts. Here only payout creation is counted.
vi.mock('@/lib/payouts/refund-emails', async (orig) => ({
  ...(await orig() as object),
  sendSwitchOnEmails: async () => ({ ran: false, sent: 0, skipped: 0, failed: 0 }),
}));

vi.setConfig({ testTimeout: 30_000 });
type Row = Record<string, any>;
const s = vi.hoisted(() => ({ fees: [] as Row[], inserts: [] as Row[], emails: [] as Row[], figureCalls: [] as Row[], figuresError: false, sentry: [] as unknown[] }));
const quiet: any = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; quiet.withContext = () => quiet;

function client() {
  const from = (table: string) => {
    let insert: Row | null = null; let excluded: unknown; let directOnly: unknown;
    const rows = (): Row[] => ({
      businesses: [{ id: 'b1', name: 'Shop', owner_id: 'owner', created_at: '2025-01-01', country_code: 'NG', payout_mode: 'platform_managed', verification_level: 'basic', payout_limit_monthly: 999999999, timezone: 'Africa/Lagos' }],
      // Honour the held-sale filter the handlers use (each sale's own fee row).
      platform_fees: directOnly === undefined ? s.fees : s.fees.filter(f => f.is_direct_transfer === directOnly),
      payments: s.fees.map(f => ({ id: f.payment_id, currency: 'NGN', created_at: f.created_at })),
      business_payouts: payoutRow && payoutRow.id !== excluded ? [payoutRow] : [],
      payout_accounts: payoutAccount ? [payoutAccount] : [],
      profiles: [{ email: 'owner@example.test', phone: null }],
      merchant_accounting_holds: [],
    } as Record<string, Row[]>)[table] ?? [];
    const q: any = {};
    q.eq = (k: string, v: unknown) => { if (table === 'platform_fees' && k === 'is_direct_transfer') directOnly = v; return q; };
    for (const m of ['select', 'in', 'is', 'gte', 'lte', 'lt', 'gt', 'order', 'limit', 'range', 'update', 'not', 'contains']) q[m] = () => q;
    q.neq = (k: string, v: unknown) => { if (k === 'id') excluded = v; return q; };
    q.insert = (p: Row) => { insert = p; s.inserts.push({ table, ...p }); return q; };
    const one = async () => ({ data: insert ? { id: 'new' } : rows()[0] ?? null, error: null });
    // Historical-currency probes ask for rows with no currency: there are none.
    q.single = one;
    q.maybeSingle = async () => (table === 'business_payouts' || table === 'payout_adjustments' ? { data: null, error: null } : one());
    q.then = (a: any, b: any) => Promise.resolve({ data: insert ? [insert] : rows(), error: null, count: table === 'platform_fees' ? rows().length : 0 }).then(a, b);
    return q;
  };
  return {
    from, auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) },
    rpc: async (name: string, args: Row) => {
      // What the database functions return for these rows: only Waaiio-held sales count.
      const held = s.fees.filter(f => !f.is_direct_transfer);
      const sales = held.reduce((t, f) => t + f.transaction_amount, 0);
      const fees = held.reduce((t, f) => t + f.fee_total, 0);
      const gw = held.reduce((t, f) => t + f.gateway_fee, 0);
      const owed = sales - fees - gw;
      if (name === 'svc_payout_figures') {
        s.figureCalls.push(args);
        if (s.figuresError) return { data: null, error: { message: 'connection reset' } };
        return { data: { owed_now: owed, debt_view: owed, hold_back: 0, withheld: 0, outside_refunds: 0, sales, platform_fees: fees, gateway_fees: gw, lines: 0, payouts: 0, owed_now_without_payout: owed }, error: null };
      }
      if (name === 'svc_create_payout') {
        s.inserts.push({ table: 'business_payouts', sent: args.p });
        return { data: { payout_id: 'new', status: args.p.status, hold_reason: null, net_amount: owed, gross_amount: sales, platform_fee: fees, gateway_fee: gw }, error: null };
      }
      if (name === 'svc_approve_manual_payout_exact') return { data: { status: 'approved' }, error: null };
      return { data: [], error: null };
    },
  } as any;
}
let payoutRow: Row | null = null;
let payoutAccount: Row | null = null;

const row = (is_direct_transfer: boolean) => ({ payment_id: is_direct_transfer ? 'pay-split' : 'pay-held', business_id: 'b1', created_at: '2026-10-29T12:00:00.000Z', transaction_amount: 10000, fee_total: 300, gateway_fee: 250, waived: false, is_direct_transfer, payments: { currency: 'NGN' } });
const SPLIT = row(true); const HELD = row(false);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: new Date('2026-11-02T00:30:00.000Z'), toFake: ['Date'] });
  Object.assign(s, { fees: [], inserts: [], emails: [], figureCalls: [], figuresError: false, sentry: [] });
  payoutRow = null; payoutAccount = null;
  process.env.ENABLE_PAYOUTS = 'true';
  vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: client }));
  vi.doMock('@/lib/supabase/server', () => ({ createClient: async () => client() }));
  vi.doMock('@/lib/logger', () => ({ logger: quiet }));
  vi.doMock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn((e: unknown) => { s.sentry.push(e); }) }));
  vi.doMock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: 'a', userId: 'a', role: 'admin' }) }));
  vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn() }));
  vi.doMock('@/lib/admin-step-up', () => ({ consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => true, StepUpError: class extends Error {} }));
  vi.doMock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
  vi.doMock('@/lib/observability/cron', () => ({ createCronLogger: () => ({ started: vi.fn(), completed: vi.fn(), failed: vi.fn() }) }));
  vi.doMock('@/lib/countries', async (orig) => ({ ...(await orig<object>()), loadCountries: async () => undefined }));
  vi.doMock('@/lib/constants', async (orig) => ({ ...(await orig<object>()), getCurrencyCode: () => 'NGN', getPaymentGatewayForCountry: () => 'paystack', formatCurrency: (n: number) => `NGN ${n.toLocaleString('en-US')}` }));
  vi.doMock('@/lib/platformSettings', () => ({ loadPlatformSettings: async () => ({ payout_cooling_period_days: 7, fraud_velocity_threshold: 50, minimum_payout: { NG: 100 } }) }));
  vi.doMock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
  vi.doMock('@/lib/payouts/verification-limit', () => ({ checkVerificationLimit: async () => ({ allowed: true, limit: 1e9, used: 0, remaining: 1e9 }) }));
  vi.doMock('@/lib/email/client', () => ({ sendEmail: async (m: Row) => { s.emails.push(m); } }));
  vi.doMock('@/lib/channels/send-guard', () => ({ assertMessagingAllowed: async () => undefined, MessagingSuspendedError: class extends Error {} }));
});
afterEach(() => { vi.useRealTimers(); delete process.env.ENABLE_PAYOUTS; });

const post = (url: string, body: Row) => new NextRequest(`http://localhost${url}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: 'Bearer t' } });
const get = (url: string) => new NextRequest(`http://localhost${url}`);
const payouts = () => s.inserts.filter(i => i.table === 'business_payouts');
/** A payout is created only through svc_create_payout, which is never sent an amount. */
const created = () => payouts().map(p => { expect(p.sent).not.toHaveProperty('net_amount'); return p.sent; });

const CASES = [['split only', [SPLIT], 0], ['held only', [HELD], 9450], ['both', [SPLIT, HELD], 9450]] as const;

describe.each(CASES)('%s', (_name, fees, owed) => {
  beforeEach(() => { s.fees = [...fees]; });

  it('generate', async () => {
    const { POST } = await import('@/app/api/admin/payouts/generate/route');
    expect((await POST(post('/g', { stepUpId: 'su' }))).status).toBe(200);
    expect(created()).toHaveLength(owed ? 1 : 0);
    // A shop with only split sales is never figured.
    expect(s.figureCalls).toHaveLength(owed ? 1 : 0);
  });
  it('auto-payout', async () => {
    const { GET } = await import('@/app/api/cron/auto-payout/route');
    expect((await GET(get('/a'))).status).toBe(200);
    expect(created()).toHaveLength(owed ? 1 : 0);
    expect(s.figureCalls).toHaveLength(owed ? 1 : 0);
  });
  it('balance', async () => {
    const { GET } = await import('@/app/api/payouts/balance/route');
    const body = await (await GET(get('/b?business_id=b1'))).json();
    expect(body.net_available).toBe(owed);
    expect(body.gross).toBe(owed ? 10000 : 0);
  });
  it('approve refuses more than is owed, and only that', async () => {
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const approve = async (amount: number) => {
      payoutRow = { id: 'po', business_id: 'b1', status: 'pending', currency: 'NGN', net_amount: amount, flags: [], payout_account_id: 'pa', transfer_method: null };
      payoutAccount = { id: 'pa', business_id: 'b1', is_active: true, verified_at: 'x', gateway: 'paystack' };
      const res = await POST(post('/p', { transfer_method: 'manual_bank', stepUpId: 'su' }), { params: Promise.resolve({ id: 'po' }) });
      return (await res.json()) as { error?: string; code?: string };
    };
    const over = await approve(owed + 1);
    expect(over.code).toBe('over_owed_now');
    expect(over.error).toContain(`is owed (${owed.toFixed(2)})`);
    expect((await approve(owed)).code).not.toBe('over_owed_now');
  });
  it('nudge', async () => {
    const { GET } = await import('@/app/api/cron/payout-nudge/route');
    expect((await (await GET(get('/n'))).json()).sent).toBe(owed ? 1 : 0);
    expect(s.emails).toHaveLength(owed ? 1 : 0);
    if (owed) expect(s.emails[0].subject).toMatch(/9,450/);
  });
});

describe('payout reminder: one shop\'s read error', () => {
  it('is reported and skipped; the run still answers 200 (it did not stop the run before PR 4)', async () => {
    s.fees = [HELD]; s.figuresError = true;
    const { GET } = await import('@/app/api/cron/payout-nudge/route');
    const res = await GET(get('/n'));
    expect(res.status).toBe(200);
    expect((await res.json()).sent).toBe(0);
    expect(s.emails).toEqual([]);
    expect(s.sentry).toHaveLength(1);
  });
});
