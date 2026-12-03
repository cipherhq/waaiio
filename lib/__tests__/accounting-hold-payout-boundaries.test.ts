import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as approve } from '@/app/api/admin/payouts/[id]/approve/route';
import { POST as confirm } from '@/app/api/admin/payouts/[id]/confirm-settlement/route';
import { POST as force } from '@/app/api/admin/payouts/[id]/force-settle/route';
import { POST as generate } from '@/app/api/admin/payouts/generate/route';
import { GET as cron } from '@/app/api/cron/auto-payout/route';
// Refund fix PR 6a: the weekly job's switch-on emails read every shop's figures; they are
// tested in refund-fix-emails(.pg).test.ts. Here only payout creation is counted.
vi.mock('@/lib/payouts/refund-emails', async (orig) => ({
  ...(await orig() as object),
  sendSwitchOnEmails: async () => ({ sent: 0, skipped: 0, failed: 0 }),
}));

const f = vi.hoisted(() => ({ hold: vi.fn(), consume: vi.fn(), audit: vi.fn(), provider: vi.fn(), writes: vi.fn(), rpc: vi.fn(), taxReads: vi.fn(), figures: vi.fn(), reads: [] as string[], mode: 'single', seedRelease: false, holdReason: null as string | null }));
vi.mock('@/lib/payouts/accounting-hold', () => ({ getMerchantAccountingHold: f.hold }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: 'admin', userId: 'admin', role: 'admin', aal: 'aal2' }) }));
vi.mock('@/lib/admin-step-up', () => ({ consumeStepUp: f.consume, consumeStepUpOrPasskeyWaiver: f.consume, StepUpError: class extends Error {} }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: f.audit }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/observability/cron', () => ({ createCronLogger: () => ({ started: vi.fn(), completed: vi.fn(), failed: vi.fn() }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => { const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; return { logger: { ...log, withContext: () => log } }; });
vi.mock('@/lib/errors', () => ({ safeLogErrorContext: () => ({}) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: f.provider }));
vi.mock('@/lib/email/templates', () => ({ payoutApprovedEmail: vi.fn(), payoutPaidEmail: vi.fn(), payoutFailedEmail: vi.fn() }));
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn() }));
vi.mock('@/lib/constants', () => ({ getCurrencyCode: () => 'NGN', getPaymentGatewayForCountry: () => 'paystack' }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: async () => ({ payout_cooling_period_days: 7, fraud_velocity_threshold: 100, minimum_payout: 1 }) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => client }));
const business = { id: 'business-1', country_code: 'NG', created_at: '2020-01-01', verification_level: 'verified', timezone: 'Africa/Lagos', payout_mode: 'platform_managed' };
const client = {
  rpc: (name: string, ...args: unknown[]) => {
    // These lookups are read-only; f.rpc continues to count authority calls
    // (svc_create_payout, svc_release_held_payout, claims, approvals).
    if (name === 'tax_refund_payout_currencies_980') { f.taxReads(name, ...args); return Promise.resolve({ data: [], error: null }); }
    if (name === 'tax_refund_payout_projection_980') { f.taxReads(name, ...args); return Promise.resolve({ data: { affected: false }, error: null }); }
    // The one sum (refund fix PR 4): nothing owed now, so no payout is attempted.
    if (name === 'svc_payout_figures') { f.figures(name, ...args); return Promise.resolve({ data: { owed_now: f.mode === 'generate' ? 100 : 0, debt_view: 0, hold_back: 0, withheld: 0, outside_refunds: 0, sales: 100, platform_fees: 0, gateway_fees: 0, lines: 1, payouts: 0 }, error: null }); }
    return f.rpc(name, ...args);
  },
  from(table: string) {
    let columns = ''; let write = false; const isNull: string[] = [];
    const q: Record<string, any> = {};
    for (const method of ['eq', 'in', 'gte', 'lt', 'lte', 'limit', 'order', 'not', 'neq', 'range']) q[method] = () => q;
    q.is = (column: string, value: unknown) => { if (value === null) isNull.push(column); return q; };
    q.select = (value: string) => { columns = value; f.reads.push(table + ':' + value); return q; };
    for (const method of ['insert', 'update', 'delete', 'upsert']) q[method] = (payload: unknown) => { write = true; f.writes(table, method, payload); return q; };
    const result = () => {
      if (write) return { data: [], error: null };
      if (f.mode === 'single') return { data: { id: 'payout-1', business_id: 'business-1', status: 'paid', transfer_method: 'manual_bank', currency: 'NGN' }, error: null };
      if (table === 'businesses') return { data: [business], error: null };
      // One Waaiio-held sale (heldSaleCurrencies reads only these non-money columns).
      if (table === 'platform_fees') return { data: [{ payment_id: 'pay-1', created_at: '2020-06-01T00:00:00.000Z' }], error: null };
      if (table === 'payments' && columns === 'id, currency') return { data: [{ id: 'pay-1', currency: 'NGN' }], error: null };
      if (f.mode === 'generate' && table === 'business_payouts') return { data: null, error: { message: 'dedup control' } };
      if (f.mode === 'cron' && f.seedRelease && table === 'business_payouts' && columns === 'id, business_id, currency, flags, hold_reason') {
        const rows = [{ id: 'old-held', business_id: business.id, currency: 'NGN', flags: [], hold_reason: f.holdReason }];
        return { data: isNull.includes('hold_reason') ? rows.filter(r => r.hold_reason === null) : rows, error: null };
      }
      if (f.mode === 'cron' && f.seedRelease && table === 'payout_accounts') return { data: { id: 'account-1', business_id: business.id, is_active: true }, error: null };
      return { data: [], error: null };
    };
    q.single = async () => result(); q.maybeSingle = async () => result();
    q.then = (resolve: any, reject: any) => Promise.resolve(result()).then(resolve, reject);
    return q;
  },
};
const request = () => new NextRequest('https://example.invalid/api/payouts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transfer_method: 'manual_bank', transfer_reference: 'fixture-reference', reason: 'fixture prior authority evidence', attestation: true, stepUpId: 'step-1' }) });
const context = () => ({ params: Promise.resolve({ id: 'payout-1' }) });
beforeEach(() => {
  vi.clearAllMocks(); f.mode = 'single'; f.seedRelease = false; f.holdReason = null; f.reads = [];
  f.hold.mockResolvedValue(true); f.consume.mockResolvedValue(undefined); f.audit.mockResolvedValue(undefined);
  f.provider.mockImplementation(() => { throw Error('Provider network forbidden in fixture'); });
  vi.stubGlobal('fetch', f.provider); vi.stubEnv('ENABLE_PAYOUTS', 'true');
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
function noTaxRead() { expect(f.taxReads).not.toHaveBeenCalled(); }
function noAuthority() { expect(f.writes).not.toHaveBeenCalled(); expect(f.rpc).not.toHaveBeenCalled(); expect(f.provider).not.toHaveBeenCalled(); }
/** Reads a held shop may get before its hold is checked: the shop list and which currencies it holds sales in (no money columns). */
const HELD_SHOP_READS = ['businesses:', 'platform_fees:payment_id, created_at', 'payments:id, currency', 'merchant_accounting_holds:'];

describe.each([['approve', approve], ['confirm', confirm]] as const)('%s actual held-domain handler', (_name, handler) => {
  it('denies held business before step-up consumption or payout/provider mutation', async () => {
    const response = await handler(request(), context());
    expect(response.status).toBe(409); expect((await response.json()).code).toBe('merchant_accounting_held');
    expect(f.hold).toHaveBeenCalledWith(client, 'business-1'); expect(f.consume).not.toHaveBeenCalled(); noAuthority(); noTaxRead();
    expect(f.figures).not.toHaveBeenCalled();
  });
  it('fails closed before authority when hold lookup fails', async () => {
    f.hold.mockRejectedValue(new Error('fixture database unavailable'));
    const response = await handler(request(), context());
    expect(response.status).toBe(503); expect((await response.json()).error).toBe('Unable to verify accounting reconciliation state');
    expect(f.consume).not.toHaveBeenCalled(); noAuthority(); noTaxRead(); expect(f.figures).not.toHaveBeenCalled();
  });
  it('lets unheld requests reach unchanged payout-status validation', async () => {
    f.hold.mockResolvedValue(false);
    const response = await handler(request(), context()); const body = await response.json();
    expect(response.status).toBe(400); expect(body.error).toMatch(/status/i); expect(body.code).not.toBe('merchant_accounting_held');
    expect(f.hold).toHaveBeenCalledWith(client, 'business-1'); noAuthority(); noTaxRead();
  });
});
// Refund fix PR 4: force-settle is retired. It used to share the held-domain
// checks above; its equivalent guarantee now is that it can do nothing at all,
// held shop or not: 410 before any read, step-up or authority.
describe('force-settle (retired) held-domain handler', () => {
  it.each([['held', true], ['unheld', false]] as const)('%s business: 410 route_retired before any read, step-up or authority', async (_label, heldNow) => {
    f.hold.mockResolvedValue(heldNow);
    const response = await force(request());
    expect(response.status).toBe(410); expect((await response.json()).code).toBe('route_retired');
    expect(f.hold).not.toHaveBeenCalled(); expect(f.consume).not.toHaveBeenCalled(); expect(f.reads).toEqual([]);
    expect(f.figures).not.toHaveBeenCalled(); noAuthority(); noTaxRead();
  });
  it('a failing hold lookup cannot turn it into anything but 410', async () => {
    f.hold.mockRejectedValue(new Error('fixture database unavailable'));
    const response = await force(request());
    expect(response.status).toBe(410); expect(f.consume).not.toHaveBeenCalled(); noAuthority(); noTaxRead();
  });
});
describe('generation authority boundary', () => {
  it('counts held business without creating payout or touching its financial rows', async () => {
    f.mode = 'generate'; f.hold.mockResolvedValue(true); const response = await generate(request()); const body = await response.json();
    expect(response.status).toBe(200); expect(body).toMatchObject({ created: 0, held: 0, skipped: 1, failed: 0, accounting_held: 1, message: '1 businesses awaiting accounting reconciliation' });
    // Refund fix PR 4: the admin list (N7) names the held shop with its reason only — no amounts or figures.
    expect(body.needs_attention).toEqual([{ business_id: 'business-1', currency: null, reason: 'accounting_hold' }]);
    expect(f.consume).toHaveBeenCalledWith(expect.anything(), 'step-1', 'payout_generate', null, { action: 'generate' });
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ needs_attention: body.needs_attention, payouts_held: 0 }) }));
    expect(f.reads.every(read => HELD_SHOP_READS.some(allowed => read.startsWith(allowed)))).toBe(true);
    expect(f.figures).not.toHaveBeenCalled(); noAuthority(); noTaxRead();
  });
  it('reports lookup failure and does not generate', async () => {
    f.mode = 'generate'; f.hold.mockRejectedValue(Error('fixture unavailable'));
    const response = await generate(request()); expect(response.status).toBe(207);
    const body = await response.json();
    expect(body).toMatchObject({ created: 0, failed: 1, held: 0 });
    expect(body.needs_attention).toEqual([{ business_id: 'business-1', currency: null, reason: 'error' }]);
    expect(f.hold).toHaveBeenCalledWith(client, 'business-1');
    expect(f.figures).not.toHaveBeenCalled(); noAuthority(); noTaxRead();
  });
  it('lets unheld generation reach the one sum and the covered-range check', async () => {
    f.mode = 'generate'; f.hold.mockResolvedValue(false);
    const response = await generate(request()); expect(response.status).toBe(207);
    expect(f.figures).toHaveBeenCalledWith('svc_payout_figures', { p_business_id: 'business-1', p_currency: 'NGN', p_payout_id: null });
    // The covered-range read fails in this fixture (dedup control), so nothing is created.
    expect(f.reads).toContain('business_payouts:covered_to, period_end'); noAuthority(); noTaxRead();
  });
});
describe('scheduled payout authority boundaries', () => {
  it('does not generate or auto-release an existing payout for a held business', async () => {
    f.mode = 'cron'; f.seedRelease = true; f.hold.mockResolvedValue(true);
    const response = await cron(new NextRequest('https://example.invalid/api/cron/auto-payout'));
    expect(response.status).toBe(200); const body = await response.json();
    expect(body).toMatchObject({ generated: 0, transferred: 0, released: 0, held: 1 });
    expect(body.listed).toEqual([{ business_id: 'business-1', currency: null, reason: 'accounting_hold' }]);
    expect(f.hold).toHaveBeenCalledTimes(2); expect(f.figures).not.toHaveBeenCalled(); noAuthority(); noTaxRead();
  });
  it('fails closed on lookup failure with no new authority', async () => {
    // Refund fix PR 4 (F29): one shop's failed lookup no longer fails the whole
    // run (was 500); that shop is listed 'error' and gets no payout.
    f.mode = 'cron'; f.hold.mockRejectedValue(Error('fixture unavailable'));
    const response = await cron(new NextRequest('https://example.invalid/api/cron/auto-payout'));
    expect(response.status).toBe(200); const body = await response.json();
    expect(body).toMatchObject({ generated: 0, transferred: 0, released: 0 });
    expect(body.listed).toEqual([{ business_id: 'business-1', currency: null, reason: 'error' }]);
    expect(f.figures).not.toHaveBeenCalled(); noAuthority(); noTaxRead();
  });
  it('rechecks hold state before releasing an older payout and fails closed if that read fails', async () => {
    f.mode = 'cron'; f.seedRelease = true;
    f.hold.mockResolvedValueOnce(false).mockRejectedValueOnce(Error('fixture release lookup unavailable'));
    const response = await cron(new NextRequest('https://example.invalid/api/cron/auto-payout'));
    // Refund fix PR 4: a failed release lookup skips that payout (not released) instead of failing the run.
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ generated: 0, transferred: 0, released: 0 });
    expect(f.hold).toHaveBeenCalledTimes(2); noAuthority(); noTaxRead();
    // The unheld shop did reach the one sum in the generation step.
    expect(f.figures).toHaveBeenCalledWith('svc_payout_figures', { p_business_id: 'business-1', p_currency: 'NGN', p_payout_id: null });
  });
  it('preserves ordinary eligible release for an unheld business, through the database (held to pending)', async () => {
    f.mode = 'cron'; f.seedRelease = true; f.hold.mockResolvedValue(false);
    f.rpc.mockResolvedValue({ data: { status: 'released' }, error: null });
    const response = await cron(new NextRequest('https://example.invalid/api/cron/auto-payout'));
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ generated: 0, transferred: 0, released: 1 });
    // Refund fix PR 4: no direct UPDATE to 'approved'; svc_release_held_payout only.
    expect(f.writes).not.toHaveBeenCalled();
    expect(f.rpc.mock.calls).toEqual([['svc_release_held_payout', { p_payout_id: 'old-held' }]]);
    expect(f.provider).not.toHaveBeenCalled(); noTaxRead();
  });
  it('never releases a held payout that has a hold reason (waits for an admin)', async () => {
    f.mode = 'cron'; f.seedRelease = true; f.holdReason = 'first_payout_under_sum'; f.hold.mockResolvedValue(false);
    f.rpc.mockResolvedValue({ data: { status: 'released' }, error: null });
    const response = await cron(new NextRequest('https://example.invalid/api/cron/auto-payout'));
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ generated: 0, transferred: 0, released: 0 });
    expect(f.reads).toContain('business_payouts:id, business_id, currency, flags, hold_reason');
    noAuthority(); noTaxRead();
  });
});
