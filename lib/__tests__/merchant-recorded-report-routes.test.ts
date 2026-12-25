import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as detail } from '@/app/api/payments/recorded-detail/route';
import { GET as totals } from '@/app/api/payments/recorded-fees/route';

const shop = '00000000-0000-4000-8000-000000000001';
const paymentId = '00000000-0000-4000-8000-000000000002';
const other = '00000000-0000-4000-8000-000000000003';
const f = vi.hoisted(() => ({ user: 'owner', ownerReads: 0, revoke: false, tables: {} as Record<string, Array<Record<string, any>>>, service: vi.fn(), reads: [] as string[] }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: f.user ? { id: f.user } : null } }) }, from: query }) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => { f.service(); return { from: query }; } }));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => undefined }));
vi.mock('@/lib/constants', () => ({ getCurrencyCode: () => 'NGN' }));
function query(table: string) {
  const filters: Array<(r: Record<string, any>) => boolean> = [];
  let limit = 1000; let from = 0;
  const q: Record<string, any> = {};
  q.select = () => q;
  q.eq = (key: string, value: unknown) => { filters.push(r => r[key] === value); return q; };
  q.is = (key: string, value: unknown) => { filters.push(r => (r[key] ?? null) === value); return q; };
  q.order = () => q;
  q.limit = (n: number) => { limit = n; return q; };
  q.range = (a: number, b: number) => { from = a; limit = b - a + 1; return q; };
  const run = () => {
    f.reads.push(table);
    const rows = table === 'businesses' && f.revoke && ++f.ownerReads > 1 ? [] : f.tables[table] ?? [];
    const matched = rows.filter(r => filters.every(fn => fn(r)));
    return { data: matched.slice(from, from + limit), count: matched.length, error: null };
  };
  q.maybeSingle = async () => { const r = run(); return { data: r.data[0] ?? null, error: null }; };
  q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject);
  return q;
}
const req = (id = paymentId, business = shop) => new NextRequest(`https://example.test/api/payments/recorded-detail?businessId=${business}&paymentId=${id}`);
beforeEach(() => {
  Object.assign(f, { user: 'owner', revoke: false, ownerReads: 0, reads: [], tables: { businesses: [{ id: shop, owner_id: 'owner', payout_mode: 'platform_managed', country_code: 'NG' }],
    payments: [{ id: paymentId, business_id: shop, order_id: 'order', amount: 1000, currency: 'NGN', gateway: 'paystack', status: 'success', refund_amount: 0, metadata: { private: 'never-return' }, fee_basis: { payment_routing: 'platform' }, tax_allocation: null, deleted_at: null, dva_sale_visible: true, gateway_fee: 15, verified_gateway_fee: 15, gateway_fee_contract_version: 1, gateway_fee_claim_snapshot: 15, gateway_fee_claim_sealed_at: '2026-12-21', created_at: '2026-12-21' }],
    platform_fees: [{ id: 'fee', business_id: shop, payment_id: paymentId, transaction_amount: 1000, fee_total: 30, fee_percentage: 3, gateway_fee: 15, waived: false, is_direct_transfer: false, refunded_at: null }],
    orders: [{ id: 'order', business_id: shop, status: 'confirmed', deleted_at: null, total_amount: 1000 }], refunds: [] } });
  f.service.mockClear();
});
describe('exact merchant selected payment and report routes', () => {
  it('shows 1000/30/15/955 held with verified fee, safe shape and no store', async () => {
    const res = await detail(req()); expect(res.status).toBe(200); expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = await res.json(); expect(body).toMatchObject({ paymentId, currency: 'NGN', gross: 1000, route: { kind: 'held' }, waaiio_fee: { amount: 30 }, provider_fee: { amount: 15, proof: 'verified' }, shop_gets: { amount: 955, proof: 'verified' } });
    for (const key of ['metadata', 'fee_basis', 'balance', 'business_id', 'token']) expect(body).not.toHaveProperty(key);
    expect(JSON.stringify(body)).not.toContain('never-return'); expect(f.reads).not.toContain('business_payouts');
  });
  it('shows exact provider-owned and bank amounts in actual payment currency', async () => {
    Object.assign(f.tables.payments[0], { currency: 'GBP', fee_basis: { payment_routing: 'byo' } }); Object.assign(f.tables.platform_fees[0], { is_direct_transfer: true, fee_total: 10 });
    expect(await (await detail(req())).json()).toMatchObject({ currency: 'GBP', route: { kind: 'own_account' }, shop_gets: { amount: 975 } });
    Object.assign(f.tables.payments[0], { gateway: 'direct', gateway_fee: 0 }); Object.assign(f.tables.platform_fees[0], { fee_total: 0, fee_percentage: 0, gateway_fee: 0 });
    expect(await (await detail(req())).json()).toMatchObject({ route: { kind: 'bank' }, shop_gets: { amount: 1000 } });
  });
  it('denies foreign or deleted/hidden, malformed ID, owner loss and no auth', async () => {
    expect((await detail(req(other))).status).toBe(404);
    expect((await detail(req(paymentId, other))).status).toBe(403);
    expect((await detail(req('bad'))).status).toBe(400);
    f.tables.payments[0].dva_sale_visible = false; expect((await detail(req())).status).toBe(404);
    f.tables.payments[0].dva_sale_visible = true;
    for (const status of ['pending', 'failed', 'refunded']) { f.tables.payments[0].status = status; expect((await detail(req())).status).toBe(404); }
    f.tables.payments[0].status = 'success'; f.revoke = true; expect((await detail(req())).status).toBe(409);
    f.user = ''; f.service.mockClear(); expect((await detail(req())).status).toBe(403); expect(f.service).not.toHaveBeenCalled();
  });
  it('declines ambiguous or unproved fee share and refund in progress', async () => {
    f.tables.platform_fees.push({ ...f.tables.platform_fees[0], id: 'another' });
    expect(await (await detail(req())).json()).toMatchObject({ shop_gets: { amount: null }, provider_fee: { amount: null } });
    f.tables.platform_fees.pop(); f.tables.refunds.push({ business_id: shop, payment_id: paymentId, status: 'provider_pending' });
    expect(await (await detail(req())).json()).toMatchObject({ shop_gets: { amount: null } });
  });
  it('matches a bank transfer recorded in naira, and not one recorded in kobo (M694)', async () => {
    Object.assign(f.tables.payments[0], { gateway: 'direct', payment_method: 'bank_transfer', gateway_fee: 0, fee_basis: null });
    Object.assign(f.tables.platform_fees[0], { is_direct_transfer: true, fee_total: 0, fee_percentage: 0, gateway_fee: 0 });
    const summary = async () => (await (await totals(req())).json()).summary;
    expect(await summary()).toMatchObject({ matchedRevenue: 1000, platformFees: 0, allFeesComplete: true, matchedComplete: true,
      connected: { gross: 1000, platformFees: 0, providerFees: 0, net: 1000, complete: true } });
    f.tables.platform_fees[0].transaction_amount = 100000;
    expect(await summary()).toMatchObject({ platformFees: null, matchedComplete: false, connected: { net: null, complete: false } });
  });
  it('aggregate reads exact owner and returns no payment identifiers or raw metadata', async () => {
    const res = await totals(req()); expect(res.status).toBe(200); const body = await res.json();
    expect(body.summary).toMatchObject({ currency: 'NGN', platformFees: 30, providerFees: 15, matchedRevenue: 1000, matchedComplete: true });
    expect(JSON.stringify(body)).not.toContain(paymentId); expect(JSON.stringify(body)).not.toContain('never-return');
    f.revoke = true; expect((await totals(req())).status).toBe(403);
  });
});
