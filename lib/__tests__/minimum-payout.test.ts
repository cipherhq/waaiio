/**
 * AT-10a (refund fix PR 1, updated for PR 4): the minimum payout is in whole
 * currency units.
 *
 * B3 / F24: $25, £20, CA$25, ₦5,000 and GH 50. A payout of exactly the minimum
 * is made; one cent (or one naira) less waits.
 *
 * Runs the real manual generate (POST) and weekly auto-payout (GET) handlers with
 * the real settings loader (`loadPlatformSettings`) and the real one-sum helpers
 * (lib/payouts/one-sum.ts), so the code fallback is what the handlers pass when
 * no `minimum_payout` row is stored. Only the database, sign-in, step-up, cron
 * auth, logging and email are faked.
 *
 * Since PR 4 the handlers never compare amounts themselves: they pass the
 * minimum to the database (`svc_create_payout`, p.minimum_amount) and the
 * database refuses below it (`payout_create_refused: below_minimum`, M579; its
 * real behaviour is proven in the PostgreSQL suites). The fake database below
 * applies that same rule, so these tests pin (a) the minimum each handler sends,
 * (b) that no amount is ever sent by the app, and (c) that a below-minimum
 * refusal creates nothing and is not listed as a problem. A saved 0 now means
 * no minimum (the old `|| 5000` turned it into 5,000).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.setConfig({ testTimeout: 30_000 });
type Row = Record<string, any>;
const s = vi.hoisted(() => ({
  amount: null as number | null, settings: [] as Row[], country: 'US',
  creates: [] as Row[], created: [] as Row[], writes: [] as Row[],
}));
const quiet: any = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; quiet.withContext = () => quiet;

const CURRENCY: Record<string, string> = { US: 'USD', GB: 'GBP', CA: 'CAD', NG: 'NGN', GH: 'GHS' };

/** What private.payout_figures would return for one held sale of `amount` (no fees). */
const figures = (amount: number) => ({
  owed_now: amount, debt_view: 0, hold_back: 0, withheld: 0, outside_refunds: 0,
  sales: amount, platform_fees: 0, gateway_fees: 0, lines: 1, payouts: 0,
});

function client() {
  const from = (table: string) => {
    let columns = '';
    const rows = (): Row[] => {
      switch (table) {
        case 'businesses': return [{ id: 'b1', name: 'Shop', owner_id: 'owner', created_at: '2025-01-01', country_code: s.country, payout_mode: 'platform_managed', verification_level: 'basic', payout_limit_monthly: 999999999, timezone: 'Africa/Lagos' }];
        // One Waaiio-held sale in the completed week (heldSaleCurrencies).
        case 'platform_fees': return s.amount == null ? [] : [{ payment_id: 'p1', created_at: '2026-10-29T12:00:00.000Z' }];
        case 'payments': return columns === 'id, currency' ? [{ id: 'p1', currency: CURRENCY[s.country] }] : [];
        case 'platform_settings': return s.settings;
        default: return [];
      }
    };
    const q: any = {};
    for (const m of ['eq', 'neq', 'in', 'is', 'gte', 'lte', 'lt', 'gt', 'order', 'limit', 'range', 'not', 'contains']) q[m] = () => q;
    q.select = (c: string) => { columns = c; return q; };
    for (const m of ['insert', 'update', 'upsert', 'delete']) q[m] = (p: Row) => { s.writes.push({ table, m, p }); return q; };
    const one = async () => ({ data: rows()[0] ?? null, error: null });
    q.single = one;
    q.maybeSingle = one;
    q.then = (a: any, b: any) => Promise.resolve({ data: rows(), error: null, count: 0 }).then(a, b);
    return q;
  };
  return {
    from,
    rpc: async (name: string, args: Row) => {
      if (name === 'svc_payout_figures') return { data: figures(s.amount ?? 0), error: null };
      if (name === 'svc_create_payout') {
        s.creates.push(args.p);
        // The database's rule (M579): refuse below the minimum the app passes.
        if ((s.amount ?? 0) < Number(args.p.minimum_amount)) return { data: null, error: { message: 'payout_create_refused: below_minimum' } };
        s.created.push({ currency: args.p.currency, net_amount: s.amount });
        return { data: { payout_id: 'new', status: args.p.status, hold_reason: null, net_amount: s.amount, gross_amount: s.amount, platform_fee: 0, gateway_fee: 0 }, error: null };
      }
      return { data: [], error: null };
    },
  } as any;
}

beforeEach(() => {
  vi.resetModules(); // also clears the settings loader's in-memory cache
  vi.useFakeTimers({ now: new Date('2026-11-02T00:30:00.000Z'), toFake: ['Date'] });
  Object.assign(s, { amount: null, settings: [], country: 'US', creates: [], created: [], writes: [] });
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
/** One held-money sale in the completed week whose net (no fees) is exactly `amount`. */
const sale = (amount: number) => { s.amount = amount; };

/** Every create the handler asked the database for: the minimum it sent, and never an amount. */
function checkCreates(expectedMinimum: number) {
  expect(s.creates.length).toBe(1);
  for (const p of s.creates) {
    expect(p.minimum_amount).toBe(expectedMinimum);
    for (const key of ['net_amount', 'gross_amount', 'amount', 'platform_fee', 'gateway_fee']) expect(p).not.toHaveProperty(key);
  }
  // No direct payout insert or adjustment link from the app.
  expect(s.writes).toEqual([]);
}

/**
 * The admin list (N7, refund fix PR 5): a payout under the minimum is listed
 * "below the minimum"; a payout made for this fixture's shop (it has no bank
 * account) is listed "no active bank account".
 */
function expectedList() {
  const currency = s.creates[0]?.currency;
  return [{ business_id: 'b1', currency, reason: s.created.length ? 'no_active_bank_account' : 'below_minimum' }];
}

async function runGenerate(expectedMinimum: number) {
  const { POST } = await import('@/app/api/admin/payouts/generate/route');
  const res = await POST(post('/g', { stepUpId: 'su' }));
  expect(res.status).toBe(200);
  // Listed with its reason, never failed.
  const body = await res.json();
  expect(body.needs_attention).toEqual(expectedList());
  expect(body.failed).toBe(0);
  checkCreates(expectedMinimum);
  return s.created.map(p => [p.currency, p.net_amount]);
}
async function runAutoPayout(expectedMinimum: number) {
  const { GET } = await import('@/app/api/cron/auto-payout/route');
  const res = await GET(get('/a'));
  expect(res.status).toBe(200);
  expect((await res.json()).listed).toEqual(expectedList());
  checkCreates(expectedMinimum);
  return s.created.map(p => [p.currency, p.net_amount]);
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
    sale(minimum);
    expect(await runGenerate(minimum)).toEqual([[CURRENCY[country], minimum]]);
  });
  it('generate: just below the minimum waits', async () => {
    sale(below);
    expect(await runGenerate(minimum)).toEqual([]);
  });
  it('auto-payout: exactly the minimum is paid', async () => {
    sale(minimum);
    expect(await runAutoPayout(minimum)).toEqual([[CURRENCY[country], minimum]]);
  });
  it('auto-payout: just below the minimum waits', async () => {
    sale(below);
    expect(await runAutoPayout(minimum)).toEqual([]);
  });
});

describe('stored minimum_payout row wins over the code fallback', () => {
  it('a stored whole-unit value (US 25) pays $25 in both handlers', async () => {
    s.settings = [{ key: 'minimum_payout', value: { NG: 5000, US: 25, GB: 20, CA: 25, GH: 50 } }];
    sale(25);
    expect(await runGenerate(25)).toEqual([['USD', 25]]);
    s.creates = []; s.created = [];
    vi.resetModules();
    expect(await runAutoPayout(25)).toEqual([['USD', 25]]);
  });
  it('the old stored value (US 2500) still holds back $25 until an admin changes it', async () => {
    s.settings = [{ key: 'minimum_payout', value: { NG: 5000, US: 2500, GB: 2000, CA: 2500, GH: 50 } }];
    sale(25);
    expect(await runGenerate(2500)).toEqual([]);
    s.creates = []; s.created = [];
    expect(await runAutoPayout(2500)).toEqual([]);
  });
  it('a stored 0 means no minimum in both handlers (the old `|| 5000` is gone)', async () => {
    s.settings = [{ key: 'minimum_payout', value: { NG: 0, US: 0, GB: 0, CA: 0, GH: 0 } }];
    s.country = 'NG';
    sale(1);
    expect(await runGenerate(0)).toEqual([['NGN', 1]]);
    s.creates = []; s.created = [];
    vi.resetModules();
    expect(await runAutoPayout(0)).toEqual([['NGN', 1]]);
  });
});
