/**
 * Route-handler tests for merchant-local payout period integration.
 *
 * Tests actual POST (manual generate) and GET (cron auto-payout) handlers
 * with mocked DB/provider boundaries. These are NOT real DB/RLS/Bearer tests.
 *
 * Refund fix PR 4 (one sum): the handlers no longer read fee rows for a week,
 * add them up, or insert payouts. Per shop and currency they read which
 * currencies hold Waaiio-held sales (heldSaleCurrencies), ask the database for
 * the figures (svc_payout_figures), work out the dates the next payout covers
 * (nextCoveredRange: from where the last payout that was not stopped ended, or
 * from the oldest held sale; to the end of the preceding completed local week)
 * and ask the database to create it (svc_create_payout), which refuses an
 * overlapping range (week_exists). These tests pin those dates per timezone,
 * the payload sent to svc_create_payout (never an amount), and the release
 * step (svc_release_held_payout, never a direct UPDATE).
 *
 * Fixed clock: 2026-11-02T00:30:00Z
 *   Africa/Lagos (UTC+1): Mon 2026-11-02 01:30 → completed week Oct 26–Nov 1
 *   Pacific/Pago_Pago (UTC-11): Sat 2026-11-01 13:30 → completed week Oct 19–Oct 25
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The first test in each block imports a payout route cold (~3 s locally); under
// parallel CI load that can pass the 5 s default and fail at random (review r2-796 P2-3).
vi.setConfig({ testTimeout: 30_000 });
import { NextRequest } from 'next/server';
// Refund fix PR 6a: the weekly job's switch-on emails read every shop's figures; they are
// tested in refund-fix-emails(.pg).test.ts. Here only payout creation is counted.
vi.mock('@/lib/payouts/refund-emails', async (orig) => ({
  ...(await orig() as object),
  sendSwitchOnEmails: async () => ({ sent: 0, skipped: 0, failed: 0 }),
}));

// ── Fixed clock ──
const FIXED_NOW = new Date('2026-11-02T00:30:00.000Z');
// Lagos (UTC+1): local Mon 2026-11-02 01:30 → preceding completed Mon Oct 26 – Sun Nov 1
const LAGOS_START = '2026-10-26';
const LAGOS_END = '2026-11-01';
const LAGOS_Q_END = '2026-11-01T23:00:00.000Z';   // next Mon 00:00 WAT
// Pago Pago (UTC-11): local Sat 2026-11-01 13:30 → preceding completed Mon Oct 19 – Sun Oct 25
const PAGO_START = '2026-10-19';
const PAGO_END = '2026-10-25';
const PAGO_Q_END = '2026-10-26T11:00:00.000Z';    // Mon 00:00 SST = Mon 11:00 UTC

// ── Shared fake database ──

type Row = Record<string, any>;
interface Fake {
  businesses: Row[];
  /** Waaiio-held fee rows per shop, with their payment's currency. */
  heldSales: Record<string, { payment_id: string; created_at: string; currency: string }[]>;
  /** business_payouts rows per `${shop}:${currency}` (nextCoveredRange reads). */
  history: Record<string, Row[]>;
  /** Held payouts the release step reads. */
  heldPayouts: Row[];
  accounts: Record<string, Row | null>;
  owedNow: number;
  /** A database refusal for svc_create_payout (payout_create_refused: <reason>). */
  createRefusal: string | null;
  /** A currency whose figures read fails with a database error. */
  figuresErrorFor?: string;
  /** Shops whose payout account read fails. */
  accountErrorFor?: string[];
  /** The held-payouts read (release step) fails. */
  heldReadError?: boolean;
  /** What svc_release_held_payout answers (default released). */
  releaseResult?: Row;
}
interface Seen {
  figures: Row[]; creates: Row[]; releases: string[]; writes: Row[]; otherRpc: string[];
  historyReads: { business: string; currency: string; isNull: string[]; notNull: string[] }[];
  velocity: { business: string; gte: string; lt: string }[];
  heldQueries: number;
}

let fake: Fake;
let seen: Seen;
const mockLoggerError = vi.fn();
const mockLoggerWarn = vi.fn();

function resetFake(partial: Partial<Fake>) {
  fake = { businesses: [], heldSales: {}, history: {}, heldPayouts: [], accounts: {}, owedNow: 100, createRefusal: null, ...partial };
  seen = { figures: [], creates: [], releases: [], writes: [], otherRpc: [], historyReads: [], velocity: [], heldQueries: 0 };
}

function fakeClient() {
  const from = (table: string) => {
    let columns = '';
    const eq: Record<string, unknown> = {};
    const isNull: string[] = [];
    const notNull: string[] = [];
    let inIds: string[] = [];
    let gte = ''; let lt = '';
    const q: Record<string, any> = {};
    q.select = (c: string) => { columns = c; return q; };
    q.eq = (col: string, v: unknown) => { eq[col] = v; return q; };
    q.is = (col: string, v: unknown) => { if (v === null) isNull.push(col); return q; };
    q.in = (_col: string, v: string[]) => { inIds = v; return q; };
    q.gte = (_col: string, v: string) => { gte = v; return q; };
    q.lt = (_col: string, v: string) => { lt = v; return q; };
    q.not = (col: string, op: string, v: unknown) => { if (op === 'is' && v === null) notNull.push(col); return q; };
    for (const m of ['neq', 'lte', 'gt', 'order', 'range', 'limit', 'contains']) q[m] = () => q;
    for (const m of ['insert', 'update', 'upsert', 'delete']) q[m] = (p: unknown) => { seen.writes.push({ table, m, p }); return q; };

    const result = (): { data: unknown; error: null; count?: number } => {
      const business = String(eq.business_id ?? '');
      switch (table) {
        case 'businesses': return { data: fake.businesses, error: null };
        case 'platform_fees': return { data: (fake.heldSales[business] ?? []).map(({ payment_id, created_at }) => ({ payment_id, created_at })), error: null };
        case 'payments': {
          if (columns === 'id, currency') {
            const all = Object.values(fake.heldSales).flat();
            return { data: all.filter(s => inIds.includes(s.payment_id)).map(s => ({ id: s.payment_id, currency: s.currency })), error: null };
          }
          // Velocity reads (generate: created_at rows; weekly job: exact count).
          seen.velocity.push({ business, gte, lt });
          return { data: [], error: null, count: 0 };
        }
        case 'business_payouts': {
          if (columns === 'covered_to, period_end') {
            const currency = String(eq.currency ?? '');
            seen.historyReads.push({ business, currency, isNull: [...isNull], notNull: [...notNull] });
            const rows = (fake.history[`${business}:${currency}`] ?? [])
              .filter(r => isNull.every(col => r[col] == null) && notNull.every(col => r[col] != null));
            return { data: rows, error: null };
          }
          if (columns === 'id, business_id, currency, flags, hold_reason') {
            seen.heldQueries++;
            if (fake.heldReadError) return { data: null, error: { message: 'connection reset' } } as never;
            return { data: fake.heldPayouts.filter(r => isNull.every(col => r[col] == null)), error: null };
          }
          return { data: [], error: null }; // monthly-limit read
        }
        case 'payout_accounts':
          if (fake.accountErrorFor?.includes(business)) return { data: null, error: { message: 'connection reset' } } as never;
          return { data: fake.accounts[business] ?? null, error: null };
        default: return { data: null, error: null }; // merchant_accounting_holds: none
      }
    };
    q.single = async () => result();
    q.maybeSingle = async () => result();
    q.then = (a: any, b: any) => Promise.resolve(result()).then(a, b);
    return q;
  };
  const rpc = async (name: string, args: Row) => {
    if (name === 'svc_payout_figures') {
      seen.figures.push(args);
      if (fake.figuresErrorFor === args.p_currency) return { data: null, error: { message: 'connection reset' } };
      return { data: { owed_now: fake.owedNow, debt_view: 0, hold_back: 0, withheld: 0, outside_refunds: 0, sales: fake.owedNow, platform_fees: 0, gateway_fees: 0, lines: 1, payouts: 0 }, error: null };
    }
    if (name === 'svc_create_payout') {
      seen.creates.push(args.p);
      if (fake.createRefusal) return { data: null, error: { message: `payout_create_refused: ${fake.createRefusal}` } };
      return { data: { payout_id: `payout-${args.p.business_id}-${args.p.currency}`, status: args.p.status, hold_reason: null, net_amount: fake.owedNow, gross_amount: fake.owedNow, platform_fee: 0, gateway_fee: 0 }, error: null };
    }
    if (name === 'svc_release_held_payout') { seen.releases.push(args.p_payout_id); return { data: fake.releaseResult ?? { status: 'released' }, error: null }; }
    seen.otherRpc.push(name);
    return { data: null, error: null };
  };
  return { from, rpc };
}

/** The app never sends an amount to the database: the database works it out. */
function expectNoAmounts(p: Row) {
  for (const key of ['net_amount', 'gross_amount', 'amount', 'platform_fee', 'gateway_fee']) expect(p).not.toHaveProperty(key);
}

function makePostRequest(url: string, body: Record<string, unknown>) {
  return new NextRequest(new URL(url, 'http://localhost:3000'), {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-token' },
  });
}

function makeGetRequest(url: string) {
  return new NextRequest(new URL(url, 'http://localhost:3000'), {
    method: 'GET', headers: { 'Authorization': 'Bearer cron-secret' },
  });
}

const lagosShop = (id: string, extra: Row = {}) => ({ id, name: id, created_at: '2025-01-01', verification_level: 'basic', payout_limit_monthly: 500000, country_code: 'NG', timezone: 'Africa/Lagos', payout_mode: 'platform_managed', ...extra });

// ═══════════════════════════════════════════════════════════════
// Manual generate route
// ═══════════════════════════════════════════════════════════════

describe('payouts/generate: merchant-local period', () => {
  let generateModule: typeof import('@/app/api/admin/payouts/generate/route');

  beforeEach(async () => {
    vi.clearAllMocks(); mockLoggerError.mockClear(); mockLoggerWarn.mockClear();
    vi.resetModules();
    vi.useFakeTimers({ now: FIXED_NOW, toFake: ['Date'] });

    vi.doMock('@/lib/admin-auth', () => ({ requirePlatformAdmin: vi.fn().mockResolvedValue({ id: 'admin-1', userId: 'admin-1', email: 'a@t.com', role: 'admin', aal: 'aal2', bearerToken: 'b' }) }));
    vi.doMock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock('@/lib/admin-step-up', () => ({ consumeStepUp: vi.fn().mockResolvedValue(true), consumeStepUpOrPasskeyWaiver: vi.fn().mockResolvedValue(true), StepUpError: class extends Error { constructor(m: string) { super(m); } } }));
    vi.doMock('@/lib/countries', () => ({ loadCountries: vi.fn() }));
    vi.doMock('@/lib/constants', () => ({ getCurrencyCode: vi.fn((cc: string) => { const m: Record<string,string> = { NG:'NGN', US:'USD' }; if (m[cc]) return m[cc]; throw new Error('unknown'); }), CountryCode: {}, VerificationLevel: {} }));
    vi.doMock('@/lib/platformSettings', () => ({ loadPlatformSettings: vi.fn().mockResolvedValue({ payout_cooling_period_days: 7, fraud_velocity_threshold: 50, minimum_payout: { NG: 100 } }) }));
    vi.doMock('@/lib/logger', () => ({ logger: { error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(), withContext: vi.fn(() => ({ error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn() })) }, safeLogErrorContext: vi.fn(() => ({})) }));
    vi.doMock('@/lib/errors', () => ({ safeLogErrorContext: vi.fn(() => ({})) }));
    vi.doMock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: vi.fn(() => fakeClient()) }));
  });

  afterEach(() => { vi.useRealTimers(); });

  async function runGenerate() {
    generateModule = await import('@/app/api/admin/payouts/generate/route');
    const res = await generateModule.POST(makePostRequest('/api/admin/payouts/generate', { stepUpId: 'su-1' }));
    return { res, body: await res.json() };
  }

  it('invalid timezone: HTTP 207 with failed>0, listed, no payout created', async () => {
    resetFake({
      businesses: [lagosShop('b1', { timezone: 'Invalid/Zone' })],
      heldSales: { b1: [{ payment_id: 'pay-1', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }] },
    });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(207);
    expect(body.failed).toBeGreaterThan(0);
    expect(body.needs_attention).toEqual([{ business_id: 'b1', currency: null, reason: 'invalid_timezone' }]);
    expect(seen.figures).toEqual([]);
    expect(seen.creates).toEqual([]);
    expect(seen.writes).toEqual([]);
  });

  it('one currency\'s error never skips the shop\'s other currency: NGN listed as an error, USD still created (held for currency review)', async () => {
    resetFake({
      businesses: [lagosShop('b1')], accounts: { b1: { id: 'pa-1' } }, figuresErrorFor: 'NGN',
      heldSales: { b1: [{ payment_id: 'pay-n', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }, { payment_id: 'pay-u', created_at: '2026-10-30T12:00:00.000Z', currency: 'USD' }] },
    });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(207);
    expect(body.needs_attention).toEqual([{ business_id: 'b1', currency: 'NGN', reason: 'error' }]);
    expect(seen.creates.map(p => [p.currency, p.status])).toEqual([['USD', 'held']]);
  });

  it('a failed payout-account read fails closed with its own reason: no payout for that currency', async () => {
    resetFake({ businesses: [lagosShop('b1')], accountErrorFor: ['b1'], heldSales: { b1: [{ payment_id: 'pay-1', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }] } });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(207);
    expect(body.needs_attention).toEqual([{ business_id: 'b1', currency: 'NGN', reason: 'account_read_failed' }]);
    expect(seen.creates).toEqual([]);
  });

  it('first payout covers from the oldest held sale to the end of the completed local week; velocity uses the same bounds; create payload correct', async () => {
    resetFake({
      businesses: [lagosShop('b1')],
      // Held money from before this week is included in a first payout (F23).
      heldSales: { b1: [{ payment_id: 'pay-1', created_at: '2026-10-20T10:00:00.000Z', currency: 'NGN' }] },
      accounts: { b1: { id: 'pa-1' } },
    });
    const { res, body } = await runGenerate();

    // HTTP response
    expect(res.status).toBe(200);
    expect(body.created).toBe(1);
    expect(body.failed).toBe(0);
    expect(body.held).toBe(0);
    expect(body.needs_attention).toEqual([]);
    expect(body.period).toEqual({ start: LAGOS_START, end: LAGOS_END });

    // Figures from the database for this shop and currency (no payout yet)
    expect(seen.figures).toEqual([{ p_business_id: 'b1', p_currency: 'NGN', p_payout_id: null }]);
    // Covered-range read excludes payouts stopped by a refund or an outside event
    // Two single-row reads: the newest covered_to, and the newest period_end of older rows without one.
    expect(seen.historyReads).toEqual([
      { business: 'b1', currency: 'NGN', isNull: ['stopped_by_refund_id', 'stopped_by_outside_event_id'], notNull: ['covered_to'] },
      { business: 'b1', currency: 'NGN', isNull: ['stopped_by_refund_id', 'stopped_by_outside_event_id', 'covered_to'], notNull: [] },
    ]);
    // Velocity check uses the exact covered bounds
    // The first payout starts at local Monday 00:00 of the oldest held sale's week (contract reading 3).
    expect(seen.velocity).toEqual([{ business: 'b1', gte: '2026-10-18T23:00:00.000Z', lt: LAGOS_Q_END }]);

    // Create payload: dates, account and minimum; never an amount
    expect(seen.creates).toEqual([{
      business_id: 'b1', currency: 'NGN',
      period_start: '2026-10-19', period_end: LAGOS_END,
      covered_from: '2026-10-18T23:00:00.000Z', covered_to: LAGOS_Q_END,
      status: 'pending', flags: [], payout_account_id: 'pa-1', auto_generated: false, minimum_amount: 100,
    }]);
    expectNoAmounts(seen.creates[0]);
    expect(seen.writes).toEqual([]);
  });

  it('M521: after a timezone change, counts from where last week\'s payout ended (no double count)', async () => {
    // Last week (2026-10-19..25) was paid while the business was on Pacific/Pago_Pago:
    // it counted up to Mon 2026-10-26 11:00 UTC, 12h after this Lagos week starts.
    resetFake({
      businesses: [lagosShop('b1')],
      heldSales: { b1: [{ payment_id: 'pay-1', created_at: '2026-10-01T12:00:00.000Z', currency: 'NGN' }] },
      history: { 'b1:NGN': [{ period_end: '2026-10-25', covered_to: '2026-10-26T11:00:00.000Z' }] },
      accounts: { b1: { id: 'pa-1' } },
    });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.created).toBe(1);
    expect(seen.velocity).toEqual([{ business: 'b1', gte: '2026-10-26T11:00:00.000Z', lt: LAGOS_Q_END }]);
    expect(seen.creates).toHaveLength(1);
    expect(seen.creates[0]).toMatchObject({ period_start: LAGOS_START, period_end: LAGOS_END, covered_from: '2026-10-26T11:00:00.000Z', covered_to: LAGOS_Q_END });
  });

  it('M521: after a week with no payout, counts from the last recorded end (quiet weeks roll forward)', async () => {
    // Paid through 2026-10-12..18 (ended Sun 2026-10-18 23:00 UTC); 10-19..25 made no payout.
    // An older payout with no recorded range counts to the day after its period_end.
    resetFake({
      businesses: [lagosShop('b1')],
      heldSales: { b1: [{ payment_id: 'pay-1', created_at: '2026-09-01T12:00:00.000Z', currency: 'NGN' }] },
      history: { 'b1:NGN': [
        { period_end: '2026-10-11', covered_to: null },
        { period_end: '2026-10-18', covered_to: '2026-10-18T23:00:00.000Z' },
      ] },
    });
    const { res } = await runGenerate();
    expect(res.status).toBe(200);
    expect(seen.velocity).toEqual([{ business: 'b1', gte: '2026-10-18T23:00:00.000Z', lt: LAGOS_Q_END }]);
    expect(seen.creates[0]).toMatchObject({ period_start: '2026-10-19', period_end: LAGOS_END, covered_from: '2026-10-18T23:00:00.000Z', covered_to: LAGOS_Q_END });
  });

  it('a payout stopped by a refund does not count as covered (its week is paid again from the last good end)', async () => {
    resetFake({
      businesses: [lagosShop('b1')],
      heldSales: { b1: [{ payment_id: 'pay-1', created_at: '2026-09-01T12:00:00.000Z', currency: 'NGN' }] },
      history: { 'b1:NGN': [
        { period_end: '2026-10-18', covered_to: '2026-10-18T23:00:00.000Z' },
        { period_end: LAGOS_END, covered_to: LAGOS_Q_END, stopped_by_refund_id: 'refund-1' },
      ] },
    });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.created).toBe(1);
    expect(seen.creates[0]).toMatchObject({ covered_from: '2026-10-18T23:00:00.000Z', covered_to: LAGOS_Q_END });
  });

  it('M521 (replaces the payout-history row-cap test): a range the database finds overlapping is refused (week_exists): no payout, listed', async () => {
    // The app reads every non-stopped payout to find where the next range starts;
    // if that read ever misses one, the database's overlap check refuses the create.
    resetFake({
      businesses: [lagosShop('b1')],
      heldSales: { b1: [{ payment_id: 'pay-1', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }] },
      createRefusal: 'week_exists',
    });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.created).toBe(0);
    expect(body.held).toBe(0);
    expect(body.needs_attention).toEqual([{ business_id: 'b1', currency: 'NGN', reason: 'week_exists' }]);
    expect(seen.creates).toHaveLength(1);
    expect(seen.writes).toEqual([]);
  });

  it('M521: a recorded payout already covering this week means nothing new: no velocity read, no create, not listed', async () => {
    resetFake({
      businesses: [lagosShop('b1')],
      heldSales: { b1: [{ payment_id: 'pay-1', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }] },
      history: { 'b1:NGN': [{ period_end: '2026-11-08', covered_to: '2026-11-08T10:00:00.000Z' }] },
    });
    const { res, body } = await runGenerate();
    expect(res.status).toBe(200);
    expect(body.created).toBe(0);
    expect(body.needs_attention).toEqual([]);
    expect(seen.velocity).toEqual([]);
    expect(seen.creates).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════
// Cron auto-payout route
// ═══════════════════════════════════════════════════════════════

const cronStarted = vi.fn();
const cronCompleted = vi.fn();
const cronFailed = vi.fn();

describe('cron/auto-payout: merchant-local period', () => {
  let cronModule: typeof import('@/app/api/cron/auto-payout/route');

  beforeEach(async () => {
    vi.clearAllMocks(); mockLoggerError.mockClear(); mockLoggerWarn.mockClear();
    vi.resetModules();
    vi.useFakeTimers({ now: FIXED_NOW, toFake: ['Date'] });
    process.env.ENABLE_PAYOUTS = 'true';

    cronStarted.mockClear(); cronCompleted.mockClear(); cronFailed.mockClear();
    vi.doMock('@/lib/cron-auth', () => ({ verifyCronAuth: vi.fn().mockReturnValue(null) }));
    vi.doMock('@/lib/observability/cron', () => ({ createCronLogger: vi.fn(() => ({ started: cronStarted, completed: cronCompleted, failed: cronFailed })) }));
    vi.doMock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
    vi.doMock('@/lib/countries', () => ({ loadCountries: vi.fn() }));
    vi.doMock('@/lib/constants', () => ({ getCurrencyCode: vi.fn((cc: string) => { const m: Record<string,string> = { NG:'NGN', US:'USD' }; if (m[cc]) return m[cc]; throw new Error('unknown'); }), getPaymentGatewayForCountry: vi.fn(() => 'paystack'), CountryCode: {}, VerificationLevel: {} }));
    vi.doMock('@/lib/platformSettings', () => ({ loadPlatformSettings: vi.fn().mockResolvedValue({ payout_cooling_period_days: 7, fraud_velocity_threshold: 50, minimum_payout: { NG: 100 } }) }));
    vi.doMock('@/lib/logger', () => ({ logger: { error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn(), withContext: vi.fn(() => ({ error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn() })) }, safeLogErrorContext: vi.fn(() => ({})) }));
    vi.doMock('@/lib/errors', () => ({ safeLogErrorContext: vi.fn(() => ({})) }));
    vi.doMock('@/lib/email/client', () => ({ sendEmail: vi.fn() }));
    vi.doMock('@/lib/email/templates', () => ({ payoutFailedEmail: vi.fn() }));
    vi.doMock('@/lib/payouts/verification-limit', () => ({ checkVerificationLimit: vi.fn().mockResolvedValue({ allowed: true, limit: 999_999_999, used: 0, remaining: 999_999_999 }) }));
    vi.doMock('@/lib/payouts/auto-payout-decision', () => ({ decideAutoPayoutOutcome: vi.fn(({ holdReasons }: { holdReasons: string[] }) => ({ status: 'held', overLimit: false, flags: holdReasons.map((r: string) => ({ type: 'hold', message: r, severity: 'warning' })), structuredFlags: holdReasons.map((r: string) => ({ type: 'hold', message: r, severity: 'warning' })) })) }));
    vi.doMock('@/lib/payments/payout-classification', () => ({ classifyPaystackError: vi.fn(), isEligiblePaystackAccount: vi.fn().mockReturnValue(false) }));
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: vi.fn(() => fakeClient()) }));
  });

  afterEach(() => { delete process.env.ENABLE_PAYOUTS; vi.useRealTimers(); });

  async function runCron() {
    cronModule = await import('@/app/api/cron/auto-payout/route');
    const res = await cronModule.GET(makeGetRequest('/api/cron/auto-payout'));
    return { res, body: await res.json() };
  }

  it('invalid timezone: HTTP 200, generated=0, error logged, listed', async () => {
    resetFake({
      businesses: [lagosShop('bad-tz', { timezone: 'Fake/Zone' })],
      heldSales: { 'bad-tz': [{ payment_id: 'pay-1', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }] },
    });
    const { res, body } = await runCron();
    expect(res.status).toBe(200);
    expect(body.generated).toBe(0);
    expect(body.listed).toEqual([{ business_id: 'bad-tz', currency: null, reason: 'invalid_timezone' }]);
    expect(mockLoggerError.mock.calls.some((a: unknown[]) => typeof a[0] === 'string' && a[0].includes('Invalid timezone'))).toBe(true);
    expect(seen.figures).toEqual([]);
    expect(seen.creates).toEqual([]);
    // Cron lifecycle: started once, completed once, never failed
    expect(cronStarted).toHaveBeenCalledTimes(1);
    expect(cronCompleted).toHaveBeenCalledTimes(1);
    expect(cronFailed).toHaveBeenCalledTimes(0);
  });

  it('mixed timezones: exact two periods, no single period field; per-shop bounds; held once; already-covered currency not remade', async () => {
    resetFake({
      businesses: [lagosShop('lagos-biz'), lagosShop('pago-biz', { timezone: 'Pacific/Pago_Pago' })],
      heldSales: {
        'lagos-biz': [
          { payment_id: 'pay-l1', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' },
          { payment_id: 'pay-l2', created_at: '2026-10-29T12:00:00.000Z', currency: 'USD' },
        ],
        'pago-biz': [{ payment_id: 'pay-p1', created_at: '2026-10-22T12:00:00.000Z', currency: 'NGN' }],
      },
      // lagos-biz already has an NGN payout covering its week.
      history: { 'lagos-biz:NGN': [{ period_end: LAGOS_END, covered_to: LAGOS_Q_END }] },
    });
    const { res, body } = await runCron();
    expect(res.status).toBe(200);

    // ── Response metadata: exactly two distinct periods, no single 'period' field ──
    expect(body.period).toBeUndefined();
    expect(Array.isArray(body.periods)).toBe(true);
    expect(body.periods.length).toBe(2);
    const periodStrs = body.periods.map((p: { start: string; end: string }) => `${p.start}:${p.end}`);
    expect(periodStrs).toContain(`${LAGOS_START}:${LAGOS_END}`);
    expect(periodStrs).toContain(`${PAGO_START}:${PAGO_END}`);

    // ── Per shop and currency covered-range reads, stopped payouts excluded ──
    const stopped = ['stopped_by_refund_id', 'stopped_by_outside_event_id'];
    const reads = (business: string, currency: string) => [
      { business, currency, isNull: stopped, notNull: ['covered_to'] },
      { business, currency, isNull: [...stopped, 'covered_to'], notNull: [] },
    ];
    expect(seen.historyReads).toEqual(expect.arrayContaining([
      ...reads('lagos-biz', 'NGN'), ...reads('lagos-biz', 'USD'), ...reads('pago-biz', 'NGN'),
    ]));
    expect(seen.historyReads).toHaveLength(6);

    // ── Velocity bounds are each shop's own covered range ──
    expect(seen.velocity).toEqual(expect.arrayContaining([
      { business: 'lagos-biz', gte: '2026-10-25T23:00:00.000Z', lt: LAGOS_Q_END },
      { business: 'pago-biz', gte: '2026-10-19T11:00:00.000Z', lt: PAGO_Q_END },
    ]));
    expect(seen.velocity).toHaveLength(2);

    // ── lagos-biz NGN already covered → only USD created for lagos; NGN for pago ──
    const lagosCreates = seen.creates.filter(p => p.business_id === 'lagos-biz');
    const pagoCreates = seen.creates.filter(p => p.business_id === 'pago-biz');
    expect(lagosCreates).toHaveLength(1);
    expect(lagosCreates[0]).toMatchObject({
      currency: 'USD', period_start: '2026-10-26', period_end: LAGOS_END,
      covered_from: '2026-10-25T23:00:00.000Z', covered_to: LAGOS_Q_END, status: 'held', auto_generated: true, minimum_amount: 0,
    });
    // Non-home currency is held for currency review.
    expect(lagosCreates[0].flags).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'currency_review' })]));
    expect(pagoCreates).toHaveLength(1);
    expect(pagoCreates[0]).toMatchObject({
      currency: 'NGN', period_start: '2026-10-19', period_end: PAGO_END,
      covered_from: '2026-10-19T11:00:00.000Z', covered_to: PAGO_Q_END, auto_generated: true, minimum_amount: 100,
    });
    for (const p of seen.creates) expectNoAmounts(p);

    // ── Held-release queried exactly once across all shops; nothing to release; no direct writes ──
    expect(seen.heldQueries).toBe(1);
    expect(seen.releases).toEqual([]);
    expect(seen.writes).toEqual([]);
    expect(body.generated).toBe(2);
    expect(body.transferred).toBe(0);
  });

  it('one currency\'s error never skips the shop\'s other currency: NGN listed as an error, USD still created (held for currency review)', async () => {
    resetFake({
      businesses: [lagosShop('b1')], accounts: { b1: { id: 'pa-1' } }, figuresErrorFor: 'NGN',
      heldSales: { b1: [{ payment_id: 'pay-n', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }, { payment_id: 'pay-u', created_at: '2026-10-30T12:00:00.000Z', currency: 'USD' }] },
    });
    const { res, body } = await runCron();
    expect(res.status).toBe(200);
    expect(body.listed).toEqual([{ business_id: 'b1', currency: 'NGN', reason: 'error' }]);
    expect(seen.creates.map(p => [p.currency, p.status])).toEqual([['USD', 'held']]);
  });

  it('a failed payout-account read fails closed with its own reason: the shop is neither paid nor released', async () => {
    resetFake({
      businesses: [lagosShop('b1')], accountErrorFor: ['b1'],
      heldSales: { b1: [{ payment_id: 'pay-1', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }] },
      heldPayouts: [{ id: 'held-1', business_id: 'b1', currency: 'NGN', flags: [], hold_reason: null }],
    });
    const { res, body } = await runCron();
    expect(res.status).toBe(200);
    expect(body.listed).toEqual([
      { business_id: 'b1', currency: null, reason: 'account_read_failed' },
      { business_id: 'b1', currency: 'NGN', reason: 'account_read_failed' },
    ]);
    expect(seen.creates).toEqual([]);
    expect(seen.releases).toEqual([]);
  });

  it('a failed held-payouts read releases nothing and is listed (and sent to Sentry), not silent', async () => {
    resetFake({ businesses: [lagosShop('b1')], accounts: { b1: { id: 'pa-1' } }, heldReadError: true });
    const { res, body } = await runCron();
    expect(res.status).toBe(200);
    expect(body.listed).toEqual([{ business_id: null, currency: null, reason: 'held_payouts_read_failed' }]);
    expect(body.released).toBe(0);
    expect(seen.releases).toEqual([]);
  });

  it('a release the database refuses or stops is listed with why; nothing is counted as released', async () => {
    for (const [result, reason] of [[{ status: 'refused', reason: 'over_owed_now' }, 'release_refused:over_owed_now'], [{ status: 'stopped' }, 'release_stopped']] as const) {
      resetFake({
        businesses: [lagosShop('b1')], accounts: { b1: { id: 'pa-1' } }, releaseResult: result,
        heldPayouts: [{ id: 'held-1', business_id: 'b1', currency: 'NGN', flags: [], hold_reason: null }],
      });
      const { body } = await runCron();
      expect(seen.releases).toEqual(['held-1']);
      expect(body.released).toBe(0);
      expect(body.listed).toEqual([{ business_id: 'b1', currency: 'NGN', reason }]);
    }
  });

  it('ENABLE_PAYOUTS=false returns 503', async () => {
    process.env.ENABLE_PAYOUTS = 'false';
    resetFake({ businesses: [lagosShop('b1')] });
    cronModule = await import('@/app/api/cron/auto-payout/route');
    const res = await cronModule.GET(makeGetRequest('/api/cron/auto-payout'));
    expect(res.status).toBe(503);
    expect(seen.figures).toEqual([]);
    expect(seen.creates).toEqual([]);
  });

  it('M521: a shop whose recorded payout already covers this week gets no new payout; paired control does', async () => {
    resetFake({
      businesses: [lagosShop('ok-biz'), lagosShop('covered-biz')],
      accounts: { 'ok-biz': { id: 'pa-ok' }, 'covered-biz': { id: 'pa-covered' } },
      heldSales: {
        'ok-biz': [{ payment_id: 'pay-1', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }],
        'covered-biz': [{ payment_id: 'pay-2', created_at: '2026-10-29T12:00:00.000Z', currency: 'NGN' }],
      },
      history: { 'covered-biz:NGN': [{ period_end: '2026-11-08', covered_to: '2026-11-08T10:00:00.000Z' }] },
    });
    const { res, body } = await runCron();
    expect(res.status).toBe(200);
    expect(seen.creates.map(p => p.business_id)).toEqual(['ok-biz']);
    expect(seen.velocity.map(v => v.business)).toEqual(['ok-biz']);
    // "Nothing new" is quiet: not listed as a problem.
    expect(body.listed).toEqual([]);
  });

  it('held-release (replaces the invalid-timezone release guard test): only eligible held payouts are released, through the database; paired positive/negatives', async () => {
    // All otherwise eligible: old enough, verified, active account, no flags.
    resetFake({
      businesses: [lagosShop('ok-biz'), lagosShop('split-biz', { payout_mode: 'direct_split' })],
      accounts: { 'ok-biz': { id: 'pa-ok' }, 'split-biz': { id: 'pa-split' } },
      heldPayouts: [
        { id: 'held-ok', business_id: 'ok-biz', currency: 'NGN', flags: [], hold_reason: null },
        // Waits for an admin: held by the database with a reason (first payout under the sum).
        { id: 'held-reason', business_id: 'ok-biz', currency: 'NGN', flags: [], hold_reason: 'first_payout_under_sum' },
        // A shop now on split: its held money waits for an admin (B22).
        { id: 'held-split', business_id: 'split-biz', currency: 'NGN', flags: [], hold_reason: null },
        // Non-home currency and currency-review flag stay held.
        { id: 'held-usd', business_id: 'ok-biz', currency: 'USD', flags: [], hold_reason: null },
        { id: 'held-review', business_id: 'ok-biz', currency: 'NGN', flags: [{ type: 'currency_review' }], hold_reason: null },
      ],
    });
    const { res, body } = await runCron();
    expect(res.status).toBe(200);
    expect(seen.heldQueries).toBe(1);
    // Positive control released, through svc_release_held_payout (held → pending)
    expect(seen.releases).toEqual(['held-ok']);
    expect(body.released).toBe(1);
    // Never a direct UPDATE to 'approved'
    expect(seen.writes).toEqual([]);
    expect(seen.otherRpc).toEqual([]);
    expect(body.generated).toBe(0);
  });

  it('held-release fails closed on a shop timezone that cannot be read; paired control is released', async () => {
    resetFake({
      businesses: [lagosShop('ok-biz'), lagosShop('bad-tz', { timezone: 'Fake/Zone' })],
      accounts: { 'ok-biz': { id: 'pa-ok' }, 'bad-tz': { id: 'pa-bad' } },
      heldPayouts: [
        { id: 'held-ok', business_id: 'ok-biz', currency: 'NGN', flags: [], hold_reason: null },
        { id: 'held-bad-tz', business_id: 'bad-tz', currency: 'NGN', flags: [], hold_reason: null },
      ],
    });
    const { res, body } = await runCron();
    expect(res.status).toBe(200);
    expect(seen.releases).toEqual(['held-ok']);
    expect(body.released).toBe(1);
    expect(seen.writes).toEqual([]);
  });
});
