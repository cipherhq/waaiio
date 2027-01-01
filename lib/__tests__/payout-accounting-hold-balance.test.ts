import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/payouts/balance/route';
import { getMerchantAccountingHold } from '@/lib/payouts/accounting-hold';

// Refund fix PR 4: platform_managed figures come from svc_payout_figures (the one
// sum), after heldSaleCurrencies reads platform_fees (held only) and payments.
const FIGURES = { sales: 1000, platform_fees: 100, gateway_fees: 20, owed_now: 880, owed_now_without_payout: 880, debt_view: 0, hold_back: 0, withheld: 0, outside_refunds: 0, lines: 0, payouts: 0 };
const f = vi.hoisted(() => ({ user: true, owns: true, active: true as boolean | null, holdError: false, mode: 'platform_managed', currency: 'NGN' as string | null, tier: 'free', customPct: null as number | null, calls: [] as unknown[][], service: vi.fn(), figures: {} as Record<string, unknown>, rpcCalls: [] as unknown[][] }));
vi.mock('@/lib/payments/merchant-recorded-report', () => ({ readMerchantRecordedFees: async () => ({ currency: 'NGN', connected: { hasPayments: true, gross: 1000, platformFees: 10, providerFees: 15, net: 975, complete: true, providerVerified: true } }) }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn() }));
vi.mock('@/lib/constants', () => ({ getCurrencyCode: () => 'NGN' }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: async () => ({ default_platform_fee_percent: 10, pricing_tiers: { free: { feePercentage: 3, feeFlat: 0 }, growth: { feePercentage: 1.5, feeFlat: 0 }, business: { feePercentage: 1, feeFlat: 0 } } }) }));
vi.mock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => { f.service(); return service; } }));
/** Held-sale reads (heldSaleCurrencies): platform_fees then payments. */
function heldSaleChain(table: string, columns: string) {
  const eqs: Array<[string, unknown]> = [];
  const q: Record<string, any> = {};
  q.eq = (key: string, value: unknown) => { eqs.push([key, value]); f.calls.push(['eq', key, value]); return q; };
  q.order = () => q; q.range = () => q; q.in = () => q;
  q.then = (resolve: any, reject: any) => {
    const data = table === 'platform_fees'
      // Only held sales are listed (the route asks for is_direct_transfer = false).
      ? (eqs.some(([k, v]) => k === 'is_direct_transfer' && v === false) ? [{ payment_id: 'pay-1', created_at: '2026-11-01T00:00:00Z' }] : [])
      : [{ id: 'pay-1', currency: f.currency }];
    return Promise.resolve({ data, error: null }).then(resolve, reject);
  };
  f.calls.push(['select', columns]);
  return q;
}
const service = {
  from(table: string) {
    f.calls.push(['table', table]);
    return { select(columns: string) {
      if (table === 'platform_fees' || table === 'payments') return heldSaleChain(table, columns);
      f.calls.push(['select', columns]); return { eq(key: string, value: string) {
      f.calls.push(['eq', key, value]); return {
        maybeSingle: async () => ({ data: f.active === null ? null : { active: f.active }, error: f.holdError ? { message: 'private error' } : null }),
        // Fee basis read (direct_split only): plan tier and per-business override.
        single: async () => (table === 'businesses' ? { data: { subscription_tier: f.tier, trial_ends_at: null, custom_fee_percentage: f.customPct, custom_fee_flat: null }, error: null } : { data: null, error: { message: 'unexpected' } }),
      };
    } }; } };
  },
  rpc: async (name: string, args: unknown) => {
    f.rpcCalls.push([name, args]);
    if (name === 'svc_payout_figures') return { data: f.figures, error: null };
    return { data: null, error: { message: 'unexpected rpc' } };
  },
};
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  auth: { getUser: async () => ({ data: { user: f.user ? { id: 'owner' } : null } }) },
  from(table: string) {
    let columns = '';
    const q: Record<string, any> = {};
    for (const method of ['eq', 'in', 'is', 'not', 'order', 'range']) q[method] = () => q;
    q.select = (value: string) => { columns = value; return q; };
    const result = () => ({ data: table === 'businesses' ? (f.owns ? { id: 'b1', country_code: 'NG', payout_mode: f.mode } : null)
      // direct_split still reads its own totals; platform_managed reads none of these (one sum).
      : table === 'platform_fees' ? [{ transaction_amount: 1000, fee_total: 100, gateway_fee: 20, waived: false, is_direct_transfer: false, payments: { currency: f.currency } }]
      : table === 'payout_accounts' ? { platform_percentage: 10 }
      : table === 'orders' && columns !== 'id' ? [{ total_amount: 1000 }]
      : [], error: null, count: 0 });
    q.single = async () => result(); q.maybeSingle = async () => result();
    q.then = (resolve: any, reject: any) => Promise.resolve(result()).then(resolve, reject);
    return q;
  },
}) }));
const request = (query = '?business_id=b1') => new NextRequest('https://example.invalid/api/payouts/balance' + query);
beforeEach(() => { Object.assign(f, { user: true, owns: true, active: true, holdError: false, mode: 'platform_managed', currency: 'NGN', tier: 'free', customPct: null, calls: [], figures: { ...FIGURES }, rpcCalls: [] }); vi.clearAllMocks(); });
describe('service-only accounting hold read', () => {
  it.each([[true, true], [false, false], [null, false]])('reads active %s as %s with exact business scope', async (active, expected) => {
    f.active = active;
    expect(await getMerchantAccountingHold(service as any, 'b1')).toBe(expected);
    expect(f.calls).toEqual([['table', 'merchant_accounting_holds'], ['select', 'active'], ['eq', 'business_id', 'b1']]);
  });
  it('fails closed on database errors without disclosing their detail', async () => {
    f.holdError = true;
    await expect(getMerchantAccountingHold(service as any, 'b1')).rejects.toThrow('Unable to verify merchant accounting hold');
  });
});
describe('actual balance handler', () => {
  it.each([[false, true, 401], [true, false, 404]])('denies unauthorized ownership before creating service client', async (user, owns, status) => {
    f.user = user; f.owns = owns;
    expect((await GET(request())).status).toBe(status);
    expect(f.service).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
  });
  it('requires business id before service use', async () => {
    expect((await GET(request(''))).status).toBe(400); expect(f.service).not.toHaveBeenCalled();
  });
  it('returns hold state without zeroing or changing accounting totals', async () => {
    const held = await GET(request()); expect(held.status).toBe(200); const a = await held.json();
    f.active = false; const b = await (await GET(request())).json();
    expect(a.settlement_held).toBe(true); expect(b.settlement_held).toBe(false);
    // From the one sum: gross = sales, fees = platform + gateway fees, net = owed now.
    expect(a.net_available).toBe(880); expect(a.gross).toBe(1000); expect(a.fees).toBe(120); expect(a.owed).toBe(0);
    expect({ ...a, settlement_held: false }).toEqual(b);
    expect(f.rpcCalls).toContainEqual(['svc_payout_figures', { p_business_id: 'b1', p_currency: 'NGN', p_payout_id: null }]);
    // Held sales only: platform_fees read with is_direct_transfer = false for this shop.
    expect(f.calls).toContainEqual(['eq', 'is_direct_transfer', false]);
  });
  it('a shop that owes Waaiio shows nothing available and what it owes', async () => {
    f.active = false; f.figures = { ...FIGURES, owed_now: -50, debt_view: -50 };
    const body = await (await GET(request())).json();
    expect(body.net_available).toBe(0); expect(body.owed).toBe(50);
  });
  it('refused figures are a 409 with the reason and the hold state, never an invented amount', async () => {
    f.figures = { refused: 'deferred_refunds' };
    const res = await GET(request()); const body = await res.json();
    expect(res.status).toBe(409); expect(body.reason).toBe('deferred_refunds'); expect(body.settlement_held).toBe(true);
    expect(body).not.toHaveProperty('net_available');
  });
  // Under an accounting hold the database refuses the figures (accounting_hold).
  // The payouts page reads settlement_held from a 409 and shows its "Settlement
  // held" banner without a balance; a 200 with no amounts would draw the stats
  // cards with an invented 0.
  it('under an accounting hold: 409 accounting_hold with settlement_held true, so the page keeps its banner, and no amounts', async () => {
    f.figures = { refused: 'accounting_hold' };
    const res = await GET(request()); const body = await res.json();
    expect(res.status).toBe(409); expect(body.reason).toBe('accounting_hold'); expect(body.settlement_held).toBe(true);
    for (const k of ['net_available', 'gross', 'fees', 'owed']) expect(body).not.toHaveProperty(k);
  });
  it('preserves canonical held totals and independent provider-owned earnings after a mode switch', async () => {
    f.mode = 'direct_split'; const a = await (await GET(request())).json();
    f.active = false; const b = await (await GET(request())).json();
    // Starter plan rate 3% of 1000 (not the legacy payout_accounts.platform_percentage 10)
    expect(a.net_available).toBe(880); expect(a.connected_earnings.net).toBe(975); expect({ ...a, settlement_held: false }).toEqual(b);
  });
  it.each([['free', null], ['growth', null], ['business', null], ['free', 2]])(
    'direct split reports actual recorded fees independent of current tier %s and override %s',
    async (tier, customPct) => {
      f.mode = 'direct_split'; f.active = false; f.tier = tier as string; f.customPct = customPct as number | null;
      const body = await (await GET(request())).json();
      expect(body.fees).toBe(120); expect(body.platform_fees).toBe(100); expect(body.gateway_fees).toBe(20);
      expect(body.net_available).toBe(880); expect(body.connected_earnings).toMatchObject({ platformFees: 10, providerFees: 15, net: 975 });
      expect(f.calls).not.toContainEqual(['table', 'businesses']);
    });
  it('exposes held state on currency reconciliation denial without inventing amounts', async () => {
    f.currency = null; const res = await GET(request()); const body = await res.json();
    expect(res.status).toBe(409); expect(body.settlement_held).toBe(true); expect(body).not.toHaveProperty('net_available');
    // Refused before the figures are read.
    expect(f.rpcCalls).toEqual([]);
  });
  it('held sales in a currency other than the home currency → 409 currency reconciliation, no figures read', async () => {
    f.currency = 'USD'; f.active = false; const res = await GET(request()); const body = await res.json();
    expect(res.status).toBe(409); expect(body.settlement_held).toBe(false); expect(body).not.toHaveProperty('net_available');
    expect(f.rpcCalls).toEqual([]);
  });
  it('does not return available amounts when hold lookup fails', async () => {
    f.holdError = true; const res = await GET(request());
    expect(res.status).toBe(500); expect(await res.json()).toEqual({ error: 'Failed to calculate balance' });
  });
});
