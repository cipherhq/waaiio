import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';

const mocks = vi.hoisted(() => ({ admin: vi.fn(), rpc: vi.fn(), limit: vi.fn(), fetch: vi.fn() }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: mocks.admin }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ rpc: mocks.rpc }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: mocks.limit }));
import { GET } from '@/app/api/admin/titan-dva/route';

const business = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const session = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const integration = 66501;
const key = ['rk_test', 'syntheticfixture'].join('_');
const query = '?check=provider-readiness';
const origin = 'https://admin-staging.waaiio.com';
const request = (search = query, authorization: string | null = 'Bearer synthetic-session') => new NextRequest(
  `https://staging.waaiio.com/api/admin/titan-dva${search}`,
  { headers: { Origin: origin, Cookie: 'synthetic=fixture', ...(authorization === null ? {} : { Authorization: authorization }) } },
);
const envelope = (data: unknown, status = 200, code?: string) => new Response(JSON.stringify({ status: status < 400, data, ...(code ? { code } : {}) }), { status });
const identity = () => envelope([{ integration, domain: 'test', email: 'private-fixture@example.invalid', customer_code: 'PRIVATE-CUSTOMER-FIXTURE' }]);
const providers = () => envelope([{ provider_slug: 'test-bank', bank_name: 'PRIVATE-PROVIDER-FIXTURE' }]);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging');
  vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
  vi.stubEnv('TITAN_DVA_STAGING_TEST_BUSINESS_ID', business);
  vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY', key);
  vi.stubEnv('PAYSTACK_DVA_TEST_INTEGRATION_ID', String(integration));
  vi.stubEnv('TITAN_DVA_EMAIL_HMAC_SECRET', 'synthetic-only-hmac-at-least-32-bytes');
  vi.stubEnv('PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET', 'whsec_syntheticfixture');
  mocks.admin.mockResolvedValue({ userId: actor, sessionId: session });
  mocks.rpc.mockImplementation(async (name: string) => name === 'svc_dva_admin_status'
    ? { data: { status: 'ok', live_activation: 'blocked', test_rollout_enabled: false }, error: null }
    : { data: [], error: null });
  mocks.limit.mockResolvedValue(null);
  mocks.fetch.mockImplementation(async (url: string) => url.includes('/customer?') ? identity() : providers());
  vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function expectNoProbe() {
  expect(mocks.limit).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
}

function expectStatusOnly() {
  expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual(['svc_dva_admin_status']);
  expect(mocks.rpc).toHaveBeenCalledWith('svc_dva_admin_status', { p_admin_id: actor, p_session_id: session });
}

describe('Explicit read-only Titan provider availability', () => {
  it('keeps default status GET with cookie auth unchanged and never calls provider or limiter', async () => {
    const response = await GET(request('', null));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', test_rollout_enabled: false, configured_test_integration_id: integration, review_items: [] });
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual(['svc_dva_admin_status', 'svc_dva_admin_w30_list', 'svc_dva_fee_preflight']);
    expectNoProbe();
  });

  it.each(['?check=other', '?check=provider-readiness&check=provider-readiness', '?check=provider-readiness&business=other', '?other=provider-readiness'])('rejects ambiguous or unrelated query %s', async search => {
    const response = await GET(request(search));
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.admin).not.toHaveBeenCalled(); expect(mocks.rpc).not.toHaveBeenCalled(); expectNoProbe();
  });

  it.each([null, 'Basic synthetic-session', 'Bearer', 'bearer synthetic-session', 'Bearer two tokens', 'Bearer  synthetic-session'])('rejects missing or malformed Bearer even with cookie (case %#)', async authorization => {
    const response = await GET(request(query, authorization));
    expect(response.status).toBe(403);
    expect(mocks.admin).not.toHaveBeenCalled(); expect(mocks.rpc).not.toHaveBeenCalled(); expectNoProbe();
  });

  it.each([null, { userId: actor }])('requires the normal verified admin/finance AAL2 session (case %#)', async admin => {
    mocks.admin.mockResolvedValueOnce(admin);
    expect((await GET(request())).status).toBe(403);
    expect(mocks.admin).toHaveBeenCalledWith(expect.anything(), { requiredRole: ['admin', 'finance'] });
    expect(mocks.rpc).not.toHaveBeenCalled(); expectNoProbe();
  });

  it.each([['WAAIIO_ENVIRONMENT','production'], ['VERCEL_PROJECT_ID','wrong'], ['NEXT_PUBLIC_SUPABASE_URL','https://other.invalid']])('denies nonstage %s', async (variable, value) => {
    vi.stubEnv(variable, value);
    expect((await GET(request())).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled(); expectNoProbe();
  });

  it.each([{ data: null, error: { message: 'PRIVATE-DB-FIXTURE' } }, { data: { status: 'denied' }, error: null }])('requires independent live M665 status proof (case %#)', async denied => {
    mocks.rpc.mockResolvedValueOnce(denied);
    const response = await GET(request());
    expect(response.status).toBe(503); expectStatusOnly(); expectNoProbe();
    expect(await response.text()).not.toContain('PRIVATE-DB-FIXTURE');
  });

  it('denies a thrown status RPC safely before the limiter or provider', async () => {
    mocks.rpc.mockRejectedValueOnce(new Error('PRIVATE-DB-FIXTURE'));
    const response = await GET(request());
    expect(response.status).toBe(503); expectStatusOnly(); expectNoProbe();
    expect(await response.text()).not.toContain('PRIVATE-DB-FIXTURE');
  });

  it.each(['PAYSTACK_DVA_TEST_SECRET_KEY', 'PAYSTACK_DVA_TEST_INTEGRATION_ID', 'TITAN_DVA_EMAIL_HMAC_SECRET', 'PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET', 'TITAN_DVA_STAGING_TEST_BUSINESS_ID'])('requires exact configured %s before provider', async variable => {
    vi.stubEnv(variable, '');
    expect((await GET(request())).status).toBe(409); expectStatusOnly(); expectNoProbe();
  });

  it.each(['sk_test', 'rk_test'])('returns only observed exact test identity and availability via same-key GETs (case %#)', async prefix => {
    const serverKey = [prefix, 'syntheticfixture'].join('_');
    vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY', serverKey);
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    const body = await response.json();
    expect(body).toEqual({ status: 'available', configured_test_business_id: business, configured_test_integration_id: integration,
      provider_domain: 'test', identity_verified: true, provider_available: true, checked_at: expect.any(String) });
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE-|syntheticfixture|@/);
    expectStatusOnly();
    expect(mocks.limit).toHaveBeenCalledWith(`titan-dva-provider-readiness:${integration}`, 3, 60_000);
    expect(mocks.rpc.mock.invocationCallOrder[0]).toBeLessThan(mocks.limit.mock.invocationCallOrder[0]);
    expect(mocks.limit.mock.invocationCallOrder[0]).toBeLessThan(mocks.fetch.mock.invocationCallOrder[0]);
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual(['https://api.paystack.co/customer?perPage=1', 'https://api.paystack.co/dedicated_account/available_providers']);
    expect(mocks.fetch.mock.calls.every(([, init]) => init.method === 'GET' && init.redirect === 'error' && init.cache === 'no-store' && init.signal instanceof AbortSignal && init.headers.Authorization === `Bearer ${serverKey}`)).toBe(true);
  });

  it('honestly distinguishes proven identity but unavailable provider from successful availability', async () => {
    mocks.fetch.mockResolvedValueOnce(identity()).mockResolvedValueOnce(envelope([], 403, 'feature_unavailable'));
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'not_available', identity_verified: true, provider_available: false });
    expect(mocks.fetch).toHaveBeenCalledTimes(2); expectStatusOnly();
  });

  it.each([
    () => envelope([]), () => envelope([{ integration: integration + 1, domain: 'test' }]),
    () => envelope([{ integration, domain: 'live' }]), () => envelope([], 401),
    () => envelope([], 403, 'scope_denied'), () => envelope([], 429),
    () => new Response('PRIVATE-PROVIDER-FIXTURE', { status: 200 }),
  ])('does not advance past unverified customer identity or permission failure (case %#)', async first => {
    mocks.fetch.mockResolvedValueOnce(first());
    const response = await GET(request());
    expect(response.status).toBe(503);
    const result = await response.json();
    expect(result).toMatchObject({ status: 'unverified', identity_verified: false, provider_available: null });
    expect(JSON.stringify(result)).not.toContain('PRIVATE-PROVIDER-FIXTURE');
    expect(mocks.fetch).toHaveBeenCalledTimes(1); expectStatusOnly();
  });

  it.each(['timeout', 'scope-denied', 'malformed'])('treats a provider-list %s as unverified, with no retry', async problem => {
    mocks.fetch.mockResolvedValueOnce(identity());
    if (problem === 'timeout') mocks.fetch.mockRejectedValueOnce(new DOMException('PRIVATE-TIMEOUT-FIXTURE', 'TimeoutError'));
    else if (problem === 'scope-denied') mocks.fetch.mockResolvedValueOnce(envelope([], 403, 'scope_denied'));
    else mocks.fetch.mockResolvedValueOnce(envelope(null));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ status: 'unverified', identity_verified: false, provider_available: null });
    expect(mocks.fetch).toHaveBeenCalledTimes(2); expectStatusOnly();
  });

  it('uses a server-derived integration cap across admin actors and denies blocked or failing limiter before provider', async () => {
    mocks.limit.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '23' } }));
    const limited = await GET(request());
    expect(limited.status).toBe(429); expect(limited.headers.get('Retry-After')).toBe('23');
    expect(limited.headers.get('Cache-Control')).toBe('no-store');
    expect(limited.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    mocks.admin.mockResolvedValueOnce({ userId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', sessionId: session });
    mocks.limit.mockRejectedValueOnce(new Error('PRIVATE-LIMITER-FIXTURE'));
    const failed = await GET(request());
    expect(failed.status).toBe(503); expect(await failed.text()).not.toContain('PRIVATE-LIMITER-FIXTURE');
    expect(mocks.limit.mock.calls).toEqual([[`titan-dva-provider-readiness:${integration}`, 3, 60_000], [`titan-dva-provider-readiness:${integration}`, 3, 60_000]]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('uses the existing per-instance limiter in staging without Redis', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', undefined);
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', undefined);
    const real = await vi.importActual<typeof import('@/lib/rate-limit')>('@/lib/rate-limit');
    mocks.limit.mockImplementation(real.rateLimitResponseAsync);
    // Each admitted request makes the same two bounded provider reads.
    for (let i = 0; i < 3; i++) expect((await GET(request())).status).toBe(200);
    expect((await GET(request())).status).toBe(429);
    expect(mocks.fetch).toHaveBeenCalledTimes(6);
  });
});
