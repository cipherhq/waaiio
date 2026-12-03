import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Exercise real route/auth/prepare/verify/consume code; only external Auth and
// PostgREST boundaries are synthetic. This is not a live database proof.
const fixture = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>, token: 'admin-token', session: 'session-a',
  role: 'admin', aal: 'aal2', active: true, user: 'admin-a',
  writes: [] as Array<{ table: string; values: any }>, clients: [] as any[], taxReads: [] as unknown[],
  // One-sum RPCs (refund fix PR 4): figures per shop/currency, and payout creation.
  sumCalls: [] as unknown[], figures: {} as Record<string, any>,
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: (options: any) => {
  fixture.clients.push(options);
  return {
    auth: {
      getClaims: async (token: string) => token === fixture.token
        ? { data: { claims: { sub: fixture.user, aal: fixture.aal, session_id: fixture.session } } }
        : { error: new Error('invalid token') },
      getUser: async () => ({ data: { user: { id: fixture.user, app_metadata: { role: fixture.role } } } }),
    },
    rpc: (name: string, args: unknown) => {
      if (name === 'tax_refund_payout_currencies_980') { fixture.taxReads.push([name, args]); return Promise.resolve({ data: [], error: null }); }
      if (name === 'tax_refund_payout_projection_980') { fixture.taxReads.push([name, args]); return Promise.resolve({ data: { affected: false }, error: null }); }
      if (name === 'svc_payout_figures') {
        fixture.sumCalls.push([name, args]);
        return Promise.resolve({ data: fixture.figures[(args as any).p_currency] ?? { refused: 'no_fixture' }, error: null });
      }
      if (name === 'svc_create_payout') {
        // Stands in for private.create_payout: the database works out the amount
        // (here the fixture's owed_now) and keeps the status the app asked for.
        fixture.sumCalls.push([name, args]);
        const p = (args as any).p;
        const owed = Number(fixture.figures[p.currency]?.owed_now ?? 0);
        const row = { id: `business_payouts-${(fixture.rows.business_payouts ||= []).length}`, business_id: p.business_id, currency: p.currency, status: p.status, flags: p.flags, net_amount: owed };
        fixture.rows.business_payouts.push(row);
        return Promise.resolve({ data: { payout_id: row.id, status: p.status, hold_reason: null, net_amount: owed, gross_amount: owed, platform_fee: 0, gateway_fee: 0 }, error: null });
      }
      return { maybeSingle: async () => ({ data: { session_exists: fixture.active } }) };
    },
    from: (table: string) => {
      let mode = 'select', values: any, single = false, range: [number, number] | null = null;
      const filters: Array<(row: any) => boolean> = [];
      const query: any = {
        select: () => query,
        insert: (v: any) => { mode = 'insert'; values = v; return query; },
        update: (v: any) => { mode = 'update'; values = v; return query; },
        eq: (k: string, v: any) => { filters.push(r => r[k] === v); return query; },
        is: (k: string, v: any) => { filters.push(r => (r[k] ?? null) === v); return query; },
        not: (k: string, _op: string, v: any) => { filters.push(r => (r[k] ?? null) !== v); return query; },
        gt: (k: string, v: any) => { filters.push(r => r[k] > v); return query; },
        gte: () => query, lt: () => query, lte: () => query, limit: () => query, order: () => query,
        in: (k: string, v: any[]) => { filters.push(r => v.includes(r[k])); return query; },
        range: (from: number, to: number) => { range = [from, to]; return query; },
        single: () => { single = true; return query; },
        maybeSingle: () => { single = true; return query; },
        then: (resolve: any, reject: any) => {
          try {
            const rows = fixture.rows[table] ||= [];
            let result = rows.filter(r => filters.every(f => f(r)));
            if (range) result = result.slice(range[0], range[1] + 1);
            if (mode === 'insert') {
              const row = { id: `${table}-${rows.length}`, ...values };
              rows.push(row); result = [row]; fixture.writes.push({ table, values });
            } else if (mode === 'update') {
              result.forEach(r => Object.assign(r, values));
              if (result.length) fixture.writes.push({ table, values });
            }
            return Promise.resolve({ data: single ? result[0] ?? null : result, error: null }).then(resolve, reject);
          } catch (e) { return Promise.reject(e).then(resolve, reject); }
        },
      };
      return query;
    },
  };
}}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => { throw new Error('Cookie client must not perform bearer generation'); } }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: async () => ({ payout_cooling_period_days: 0, fraud_velocity_threshold: 100, minimum_payout: { NG: 1 } }) }));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => [] }));
vi.mock('@/lib/constants', () => ({ getCurrencyCode: () => 'NGN' }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn() }));
vi.mock('@/lib/admin-mfa-transport', () => ({ verifyTotpOnSingleConnection: async (options: any) => {
  await options.bindChallenge('challenge-a');
  return { access_token: 'rotated-access', refresh_token: 'rotated-refresh' };
}}));

import { POST as prepare } from '@/app/api/admin/step-up/prepare/route';
import { POST as verify } from '@/app/api/admin/step-up/verify/route';
import { POST as generate } from '@/app/api/admin/payouts/generate/route';
const request = (path: string, body: any, token = fixture.token) => new NextRequest(`https://fixture.invalid/api/admin/${path}`, {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
async function grant(params: any = { action: 'generate' }) {
  const response = await prepare(request('step-up/prepare', { actionType: 'payout_generate', targetId: null, params }));
  expect(response.status).toBe(200);
  const { stepUpId } = await response.json();
  const verified = await verify(request('step-up/verify', { stepUpId, code: '123456' }));
  expect(verified.status).toBe(200);
  expect(verified.headers.get('cache-control')).toBe('no-store');
  expect(await verified.json()).toMatchObject({ verified: true, session: { access_token: 'rotated-access', refresh_token: 'rotated-refresh' } });
  return stepUpId;
}
beforeEach(() => {
  Object.assign(fixture, { rows: {}, writes: [], clients: [], taxReads: [], sumCalls: [], figures: {}, role: 'admin', aal: 'aal2', active: true, session: 'session-a', user: 'admin-a' });
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://auth.fixture.invalid');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'synthetic-public');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/auth/v1/user')) return Response.json({ factors: [{ id: 'factor-a', factor_type: 'totp', status: 'verified' }] });
    if (url.endsWith('/factor-a/challenge')) return Response.json({ id: 'challenge-a' });
    if (url.endsWith('/factor-a/verify')) return Response.json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh' });
    throw new Error(`Unexpected external request ${url}`);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe('canonical admin → backend prepare/verify/generate compatibility', () => {
  it.each(['unknown_action'])('denies unsupported %s without issuing grants', async actionType => {
    expect((await prepare(request('step-up/prepare', { actionType, params: { action: 'generate' } }))).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled(); expect(fixture.writes).toEqual([]);
  });
  it.each(['payout_approve', 'payout_reject', 'payout_confirm_settlement', 'refund', 'business_status'])('prepares the explicitly supported %s action with the submitted binding', async actionType => {
    const params = { fixture: 'operation-bound' };
    const response = await prepare(request('step-up/prepare', { actionType, targetId: 'payout-fixture', params }));
    expect(response.status).toBe(200);
    const row = fixture.rows.admin_step_up_authorizations?.[0];
    expect(row).toMatchObject({ action_type: actionType, target_id: 'payout-fixture' });
  });
  it('uses actual auth and single-use grant before bearer generation, with service audit', async () => {
    const stepUpId = await grant();
    expect((await generate(request('payouts/generate', { stepUpId }))).status).toBe(200);
    expect(fixture.rows.admin_step_up_authorizations[0].consumed_at).toBeTruthy();
    await vi.waitFor(() => expect(fixture.rows.admin_audit_logs?.some(r => r.action === 'step_up_consumed')).toBe(true));
    expect((await generate(request('payouts/generate', { stepUpId }))).status).toBe(403);
  });
  it.each(['aal1', 'missing-role', 'revoked', 'invalid-token'])('denies %s before Auth challenge or business mutation', async failure => {
    if (failure === 'aal1') fixture.aal = 'aal1';
    if (failure === 'missing-role') fixture.role = 'merchant';
    if (failure === 'revoked') fixture.active = false;
    const response = await prepare(request('step-up/prepare', { actionType: 'payout_generate', params: { action: 'generate' } }, failure === 'invalid-token' ? 'bad' : fixture.token));
    expect(response.status).toBe(403); expect(fetch).not.toHaveBeenCalled();
    expect(fixture.writes.every(w => w.table === 'admin_audit_logs')).toBe(true);
  });
  it.each(['session', 'admin', 'params', 'expired', 'unverified'])('denies mismatched %s grant at actual generation boundary', async failure => {
    const id = await grant(failure === 'params' ? { action: 'other' } : undefined);
    const row = fixture.rows.admin_step_up_authorizations[0];
    if (failure === 'session') fixture.session = 'other-session';
    if (failure === 'admin') fixture.user = 'other-admin';
    if (failure === 'expired') row.expires_at = new Date(0).toISOString();
    if (failure === 'unverified') row.verified_at = null;
    fixture.writes = [];
    expect((await generate(request('payouts/generate', { stepUpId: id }))).status).toBe(403);
    expect(fixture.writes).toEqual([]); expect(row.consumed_at).toBeUndefined();
    expect(fixture.taxReads).toEqual([]);
    expect(fixture.sumCalls).toEqual([]);
  });
  // Refund fix PR 4: amounts now come from the one sum in the database
  // (svc_payout_figures / svc_create_payout). This keeps the same guarantees:
  // one payout per Waaiio-held currency, the non-home currency held for
  // currency review, and connected-provider (direct-transfer) sales excluded.
  it('preserves separate currency platform-held totals while excluding connected-provider funds', async () => {
    const id = await grant();
    fixture.rows.businesses = [{ id: 'business-a', status: 'active', payout_mode: 'platform_managed', country_code: 'NG', verification_level: 'verified', created_at: '2020-01-01', payout_limit_monthly: 0, timezone: 'Africa/Lagos' }];
    fixture.rows.platform_fees = [
      { business_id: 'business-a', payment_id: 'pay-ngn', created_at: '2020-02-01T00:00:00Z', is_direct_transfer: false },
      { business_id: 'business-a', payment_id: 'pay-usd', created_at: '2020-02-02T00:00:00Z', is_direct_transfer: false },
      { business_id: 'business-a', payment_id: 'pay-ngn-direct', created_at: '2020-02-03T00:00:00Z', is_direct_transfer: true },
      { business_id: 'business-a', payment_id: 'pay-gbp-direct', created_at: '2020-02-04T00:00:00Z', is_direct_transfer: true },
    ];
    fixture.rows.payments = [
      { id: 'pay-ngn', currency: 'NGN' }, { id: 'pay-usd', currency: 'USD' },
      { id: 'pay-ngn-direct', currency: 'NGN' }, { id: 'pay-gbp-direct', currency: 'GBP' },
    ];
    fixture.figures = { NGN: { owed_now: 85 }, USD: { owed_now: 47 }, GBP: { owed_now: 9000 } };
    expect((await generate(request('payouts/generate', { stepUpId: id }))).status).toBe(200);
    expect(fixture.rows.business_payouts.map(r => [r.currency, r.net_amount])).toEqual([['NGN', 85], ['USD', 47]]);
    expect(fixture.rows.business_payouts.map(r => r.status)).toEqual(['pending', 'held']);
    expect(fixture.rows.business_payouts[0].flags).not.toContainEqual(expect.objectContaining({ type: 'currency_review' }));
    expect(fixture.rows.business_payouts[1].flags).toContainEqual(expect.objectContaining({ type: 'currency_review' }));
    // Figures are read only for currencies with Waaiio-held sales: never GBP, whose sales were all connected-provider.
    expect(fixture.sumCalls.filter((c: any) => c[0] === 'svc_payout_figures')).toEqual([
      ['svc_payout_figures', { p_business_id: 'business-a', p_currency: 'NGN', p_payout_id: null }],
      ['svc_payout_figures', { p_business_id: 'business-a', p_currency: 'USD', p_payout_id: null }],
    ]);
    expect(fixture.sumCalls.filter((c: any) => c[0] === 'svc_create_payout').map((c: any) => [c[1].p.currency, c[1].p.status])).toEqual([['NGN', 'pending'], ['USD', 'held']]);
    expect(fetch).toHaveBeenCalledTimes(1); // Factor lookup only; paired Auth transport is mocked separately.
  });
});
