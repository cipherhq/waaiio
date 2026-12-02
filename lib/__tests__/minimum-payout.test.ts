/**
 * AT-10a (refund fix PR 1): the minimum payout is in whole currency units.
 *
 * B3 / F24: $25, £20, CA$25, ₦5,000 and GH 50. A payout of exactly the minimum
 * is made; one cent (or one naira) less waits.
 *
 * Runs the real manual generate (POST) and weekly auto-payout (GET) handlers with
 * the real settings loader (`loadPlatformSettings`), so the code fallback is what
 * the handlers compare against when no `minimum_payout` row is stored. Only the
 * database, sign-in, step-up, cron auth, logging and email are faked.
 *
 * F23 (below-minimum money adds up, including a first sale) is NOT proven here:
 * a shop with no earlier payout counts only the latest week (lib/payouts/period.ts
 * anchorCoveredRange), which the refund fix rebuilds in a later PR.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.setConfig({ testTimeout: 30_000 });
type Row = Record<string, any>;
const s = vi.hoisted(() => ({ fees: [] as Row[], inserts: [] as Row[], settings: [] as Row[], country: 'US' }));
const quiet: any = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; quiet.withContext = () => quiet;

const CURRENCY: Record<string, string> = { US: 'USD', GB: 'GBP', CA: 'CAD', NG: 'NGN', GH: 'GHS' };

function client() {
  const from = (table: string) => {
    let insert: Row | null = null;
    const rows = (): Row[] => ({
      businesses: [{ id: 'b1', name: 'Shop', owner_id: 'owner', created_at: '2025-01-01', country_code: s.country, payout_mode: 'platform_managed', verification_level: 'basic', payout_limit_monthly: 999999999, timezone: 'Africa/Lagos' }],
      platform_fees: s.fees,
      platform_settings: s.settings,
      business_payouts: [],
      payout_accounts: [],
      merchant_accounting_holds: [],
    } as Record<string, Row[]>)[table] ?? [];
    const q: any = {};
    for (const m of ['select', 'eq', 'neq', 'in', 'is', 'gte', 'lte', 'lt', 'gt', 'order', 'limit', 'range', 'update', 'not', 'contains']) q[m] = () => q;
    q.insert = (p: Row) => { insert = p; s.inserts.push({ table, ...p }); return q; };
    const one = async () => ({ data: insert ? { id: 'new' } : rows()[0] ?? null, error: null });
    q.single = one;
    // Historical-currency probes ask for rows with no currency: there are none.
    q.maybeSingle = async () => (table === 'business_payouts' || table === 'payout_adjustments' ? { data: null, error: null } : one());
    q.then = (a: any, b: any) => Promise.resolve({ data: insert ? [insert] : rows(), error: null, count: 0 }).then(a, b);
    return q;
  };
  return {
    from,
    rpc: async (name: string) => ({ data: name.includes('currencies') ? [] : name.includes('projection') ? { affected: false } : [], error: null }),
  } as any;
}

beforeEach(() => {
  vi.resetModules(); // also clears the settings loader's in-memory cache
  vi.useFakeTimers({ now: new Date('2026-11-02T00:30:00.000Z'), toFake: ['Date'] });
  Object.assign(s, { fees: [], inserts: [], settings: [], country: 'US' });
  process.env.ENABLE_PAYOUTS = 'true';
  vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: client }));
  vi.doMock('@/lib/logger', () => ({ logger: quiet }));
  vi.doMock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
  vi.doMock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: 'a', userId: 'a', role: 'admin' }) }));
  vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn() }));
  vi.doMock('@/lib/admin-step-up', () => ({ consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => true, StepUpError: class extends Error {} }));
  vi.doMock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
  vi.doMock('@/lib/observability/cron', () => ({ createCronLogger: () => ({ started: vi.fn(), completed: vi.fn(), failed: vi.fn() }) }));
  vi.doMock('@/lib/countries', async (orig) => ({ ...(await orig<object>()), loadCountries: async () => undefined }));
  vi.doMock('@/lib/constants', async (orig) => ({
    ...(await orig<object>()),
    getCurrencyCode: (cc: string) => { if (CURRENCY[cc]) return CURRENCY[cc]; throw new Error('unknown'); },
    getPaymentGatewayForCountry: () => 'paystack',
  }));
  vi.doMock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
  vi.doMock('@/lib/payouts/verification-limit', () => ({ checkVerificationLimit: async () => ({ allowed: true, limit: 1e9, used: 0, remaining: 1e9 }) }));
  vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn() }));
});
afterEach(() => { vi.useRealTimers(); delete process.env.ENABLE_PAYOUTS; });

const post = (url: string, body: Row) => new NextRequest(`http://localhost${url}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: 'Bearer t' } });
const get = (url: string) => new NextRequest(`http://localhost${url}`);
const payouts = () => s.inserts.filter(i => i.table === 'business_payouts');
/** One held-money sale in the completed week whose net (no fees) is exactly `amount`. */
const sale = (amount: number) => ({ business_id: 'b1', created_at: '2026-10-29T12:00:00.000Z', transaction_amount: amount, fee_total: 0, gateway_fee: 0, waived: false, is_direct_transfer: false, payments: { currency: CURRENCY[s.country] } });

async function runGenerate() {
  const { POST } = await import('@/app/api/admin/payouts/generate/route');
  expect((await POST(post('/g', { stepUpId: 'su' }))).status).toBe(200);
  return payouts().map(p => [p.currency, p.net_amount]);
}
async function runAutoPayout() {
  const { GET } = await import('@/app/api/cron/auto-payout/route');
  expect((await GET(get('/a'))).status).toBe(200);
  return payouts().map(p => [p.currency, p.net_amount]);
}

describe('B3: code fallback when no minimum_payout row is stored', () => {
  it('is in whole units: NG 5000, US 25, GB 20, CA 25, GH 50', async () => {
    const { loadPlatformSettings } = await import('@/lib/platformSettings');
    const settings = await loadPlatformSettings({ useServiceClient: true });
    expect(settings.minimum_payout).toEqual({ NG: 5000, US: 25, GB: 20, CA: 25, GH: 50 });
  });
});

// [country, minimum, just below]
const MINIMUMS = [['US', 25, 24.99], ['GB', 20, 19.99], ['CA', 25, 24.99], ['NG', 5000, 4999], ['GH', 50, 49.99]] as const;

describe.each(MINIMUMS)('F24 %s (fallback minimum %s)', (country, minimum, below) => {
  beforeEach(() => { s.country = country; });

  it('generate: exactly the minimum is paid', async () => {
    s.fees = [sale(minimum)];
    expect(await runGenerate()).toEqual([[CURRENCY[country], minimum]]);
  });
  it('generate: just below the minimum waits', async () => {
    s.fees = [sale(below)];
    expect(await runGenerate()).toEqual([]);
  });
  it('auto-payout: exactly the minimum is paid', async () => {
    s.fees = [sale(minimum)];
    expect(await runAutoPayout()).toEqual([[CURRENCY[country], minimum]]);
  });
  it('auto-payout: just below the minimum waits', async () => {
    s.fees = [sale(below)];
    expect(await runAutoPayout()).toEqual([]);
  });
});

describe('stored minimum_payout row wins over the code fallback', () => {
  it('a stored whole-unit value (US 25) pays $25 in both handlers', async () => {
    s.settings = [{ key: 'minimum_payout', value: { NG: 5000, US: 25, GB: 20, CA: 25, GH: 50 } }];
    s.fees = [sale(25)];
    expect(await runGenerate()).toEqual([['USD', 25]]);
    s.inserts = [];
    vi.resetModules();
    expect(await runAutoPayout()).toEqual([['USD', 25]]);
  });
  it('the old stored value (US 2500) still holds back $25 until an admin changes it', async () => {
    s.settings = [{ key: 'minimum_payout', value: { NG: 5000, US: 2500, GB: 2000, CA: 2500, GH: 50 } }];
    s.fees = [sale(25)];
    expect(await runGenerate()).toEqual([]);
    expect(await runAutoPayout()).toEqual([]);
  });
});
