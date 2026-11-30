/**
 * The real payout handlers (generate, auto-payout, approve, balance, nudge) leave out a
 * Paystack-split payment and still count a payment Waaiio holds for the same merchant.
 * Only the database, sign-in, settings and email are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.setConfig({ testTimeout: 30_000 });
type Row = Record<string, any>;
const s = vi.hoisted(() => ({ fees: [] as Row[], inserts: [] as Row[], emails: [] as Row[] }));
const quiet: any = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; quiet.withContext = () => quiet;

function client() {
  const from = (table: string) => {
    let insert: Row | null = null; let excluded: unknown;
    const rows = (): Row[] => ({
      businesses: [{ id: 'b1', name: 'Shop', owner_id: 'owner', created_at: '2025-01-01', country_code: 'NG', payout_mode: 'platform_managed', verification_level: 'basic', payout_limit_monthly: 999999999, timezone: 'Africa/Lagos' }],
      platform_fees: s.fees,
      business_payouts: payoutRow && payoutRow.id !== excluded ? [payoutRow] : [],
      payout_accounts: payoutAccount ? [payoutAccount] : [],
      profiles: [{ email: 'owner@example.test', phone: null }],
      merchant_accounting_holds: [],
    } as Record<string, Row[]>)[table] ?? [];
    const q: any = {};
    for (const m of ['select', 'eq', 'in', 'is', 'gte', 'lte', 'lt', 'gt', 'order', 'limit', 'range', 'update', 'not', 'contains']) q[m] = () => q;
    q.neq = (k: string, v: unknown) => { if (k === 'id') excluded = v; return q; };
    q.insert = (p: Row) => { insert = p; s.inserts.push({ table, ...p }); return q; };
    const one = async () => ({ data: insert ? { id: 'new' } : rows()[0] ?? null, error: null });
    // Historical-currency probes ask for rows with no currency: there are none.
    q.single = one;
    q.maybeSingle = async () => (table === 'business_payouts' || table === 'payout_adjustments' ? { data: null, error: null } : one());
    q.then = (a: any, b: any) => Promise.resolve({ data: insert ? [insert] : rows(), error: null, count: 0 }).then(a, b);
    return q;
  };
  return {
    from, auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) },
    rpc: async (name: string) => ({ data: name.includes('currencies') ? [] : name.includes('projection') ? { affected: false } : [], error: null }),
  } as any;
}
let payoutRow: Row | null = null;
let payoutAccount: Row | null = null;

const row = (is_direct_transfer: boolean) => ({ business_id: 'b1', created_at: '2026-10-29T12:00:00.000Z', transaction_amount: 10000, fee_total: 300, gateway_fee: 250, waived: false, is_direct_transfer, payments: { currency: 'NGN' } });
const SPLIT = row(true); const HELD = row(false);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: new Date('2026-11-02T00:30:00.000Z'), toFake: ['Date'] });
  Object.assign(s, { fees: [], inserts: [], emails: [] });
  payoutRow = null; payoutAccount = null;
  process.env.ENABLE_PAYOUTS = 'true';
  vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: client }));
  vi.doMock('@/lib/supabase/server', () => ({ createClient: async () => client() }));
  vi.doMock('@/lib/logger', () => ({ logger: quiet }));
  vi.doMock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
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

const CASES = [['split only', [SPLIT], 0], ['held only', [HELD], 9450], ['both', [SPLIT, HELD], 9450]] as const;

describe.each(CASES)('%s', (_name, fees, owed) => {
  beforeEach(() => { s.fees = [...fees]; });

  it('generate', async () => {
    const { POST } = await import('@/app/api/admin/payouts/generate/route');
    expect((await POST(post('/g', { stepUpId: 'su' }))).status).toBe(200);
    expect(payouts().map(p => p.net_amount)).toEqual(owed ? [owed] : []);
  });
  it('auto-payout', async () => {
    const { GET } = await import('@/app/api/cron/auto-payout/route');
    expect((await GET(get('/a'))).status).toBe(200);
    expect(payouts().map(p => p.net_amount)).toEqual(owed ? [owed] : []);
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
      return String((await res.json()).error);
    };
    expect(await approve(owed + 1)).toContain(`exceeds available balance (${owed.toFixed(2)})`);
    expect(await approve(owed)).not.toContain('exceeds available balance');
  });
  it('nudge', async () => {
    const { GET } = await import('@/app/api/cron/payout-nudge/route');
    expect((await (await GET(get('/n'))).json()).sent).toBe(owed ? 1 : 0);
    expect(s.emails).toHaveLength(owed ? 1 : 0);
    if (owed) expect(s.emails[0].subject).toMatch(/9,450/);
  });
});
