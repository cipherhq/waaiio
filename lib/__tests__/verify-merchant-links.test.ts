import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { buildVerifyPrefill, buildVerifyUrl, parseVerifyLinkCode, parseVerifyPrefill } from '@/lib/genuine/links';

const BUSINESS_ID = '550e8400-e29b-41d4-a716-446655440000';
const CODE = 'K7PM4XQ9N2WF';
const mock = vi.hoisted(() => ({
  results: {} as Record<string, { data: unknown; error: unknown }>,
  from: vi.fn(),
  eq: vi.fn(),
  limit: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: mock.rpc,
    from(table: string) {
      mock.from(table);
      const chain = {
        select: () => chain,
        eq: (column: string, value: unknown) => { mock.eq(table, column, value); return chain; },
        maybeSingle: async () => mock.results[table] ?? { data: null, error: null },
      };
      return chain;
    },
  }),
}));
vi.mock('@/lib/rate-limit', () => ({
  getRateLimitKey: (_request: unknown, prefix: string) => `${prefix}:test`,
  rateLimitResponseAsync: mock.limit,
}));

const { GET } = await import('@/app/m/[businessId]/v/[code]/route');

function business(overrides: Record<string, unknown> = {}) {
  return {
    id: BUSINESS_ID, name: 'Example Brand', country_code: 'US', status: 'active',
    messaging_suspended: false, bot_code: 'CURRENT-BRAND', assigned_channel_id: 'ch-1',
    whatsapp_channel_id: null, ...overrides,
  };
}
function channel(type: 'shared' | 'dedicated', overrides: Record<string, unknown> = {}) {
  return {
    id: 'ch-1', channel_type: type, is_active: true, connection_status: 'active',
    country_code: 'US', business_id: type === 'dedicated' ? BUSINESS_ID : null,
    phone_number: '+12025551234', ...overrides,
  };
}
function call(businessId = BUSINESS_ID, code = CODE, query = '') {
  return GET(new NextRequest(`https://waaiio.com/m/${encodeURIComponent(businessId)}/v/${encodeURIComponent(code)}${query}`), {
    params: Promise.resolve({ businessId, code }),
  });
}

describe('Verify link and prefill helpers', () => {
  it('uses the same canonical QR and item-code domain as the printer', () => {
    expect(buildVerifyUrl('current-brand', CODE)).toBe(`https://waaiio.com/m/CURRENT-BRAND/v/${CODE}`);
    expect(buildVerifyPrefill('CURRENT-BRAND', 'k7pm-4xq9 n2wf')).toBe(`CURRENT-BRAND:verify:${CODE}`);
    expect(parseVerifyPrefill(' current-brand:VERIFY:k7pm-4xq9-n2wf ')).toEqual({ botCode: 'CURRENT-BRAND', code: CODE });
  });

  it('recognizes invalid reserved envelopes without using invalid or raw code data', () => {
    expect(parseVerifyPrefill('CURRENT-BRAND:verify:bad')).toEqual({ botCode: 'CURRENT-BRAND', code: null });
    expect(parseVerifyPrefill('---:verify:K7PM4XQ9N2WF')).toEqual({ botCode: null, code: CODE });
    expect(parseVerifyPrefill('CURRENT-BRAND:verify:')).toEqual({ botCode: 'CURRENT-BRAND', code: null });
    expect(parseVerifyPrefill('CURRENT-BRAND:giving:abc')).toBeNull();
    expect(parseVerifyPrefill('VERIFY K7PM4XQ9N2WF')).toBeNull();
    for (const invalid of ['A'.repeat(100), 'abc', 'ABCDEFGHIJKL', 'ABC/123456789', 'ABC:123456789']) {
      expect(parseVerifyLinkCode(invalid)).toBeNull();
    }
    expect(buildVerifyPrefill('---', CODE)).toBeNull();
    expect(buildVerifyPrefill('bad brand', CODE)).toBeNull();
  });
});

describe('GET /m/[businessId]/v/[code]', () => {
  beforeEach(() => {
    vi.stubEnv('WAAIIO_VERIFY_ENABLED', 'true');
    vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED', 'true');
    mock.from.mockClear(); mock.eq.mockClear(); mock.limit.mockReset().mockResolvedValue(null);
    mock.rpc.mockReset().mockResolvedValue({ data: true, error: null });
    mock.results = { businesses: { data: business(), error: null }, whatsapp_channels: { data: channel('shared'), error: null } };
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['shared', 'dedicated'] as const)('redirects %s to the assigned WhatsApp using the current bot code', async (type) => {
    mock.results.whatsapp_channels = { data: channel(type), error: null };
    const response = await call();
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`https://wa.me/12025551234?text=${encodeURIComponent(`CURRENT-BRAND:verify:${CODE}`)}`);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(mock.eq).toHaveBeenCalledWith('businesses', 'id', BUSINESS_ID);
    expect(mock.eq).toHaveBeenCalledWith('whatsapp_channels', 'id', 'ch-1');
    expect(mock.limit).toHaveBeenCalledWith('merchant-verify-link:test', 600, 60_000);
  });

  it('does not query or reveal inventory existence for any well-formed item identifier', async () => {
    const response = await call('current-brand', 'NOTFOUND1234');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain(encodeURIComponent('CURRENT-BRAND:verify:NOTFOUND1234'));
    expect(mock.eq).toHaveBeenCalledWith('businesses', 'bot_code', 'CURRENT-BRAND');
    expect(mock.from.mock.calls.map(([table]) => table)).toEqual(['businesses', 'whatsapp_channels']);
  });

  it('refuses query parameters and invalid codes without business or item lookup', async () => {
    expect((await call(BUSINESS_ID, CODE, '?surprise=1')).status).toBe(400);
    expect((await call(BUSINESS_ID, 'bad')).status).toBe(400);
    expect(mock.from).not.toHaveBeenCalled();
  });

  it('uses a no-store unavailable response while rollout is off without calling a database', async () => {
    vi.stubEnv('WAAIIO_VERIFY_ENABLED', 'false');
    const response = await call();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(mock.from).not.toHaveBeenCalled();
    expect(mock.limit).not.toHaveBeenCalled();
    expect(mock.rpc).not.toHaveBeenCalled();
  });

  it('fails closed when the durable Verify switch is paused or unavailable', async () => {
    for (const state of [{ data: false, error: null }, { data: null, error: { code: 'unavailable' } }]) {
      mock.rpc.mockResolvedValueOnce(state);
      const response = await call();
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
    expect(mock.rpc).toHaveBeenCalledWith('svc_genuine_rollout_649');
    expect(mock.from).not.toHaveBeenCalled();
  });

  it('respects Verify-only rate limits before looking up the business', async () => {
    mock.limit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const response = await call();
    expect(response.status).toBe(429);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(mock.from).not.toHaveBeenCalled();
  });

  it('preserves inactive, suspended, unavailable and misconfigured channel guards', async () => {
    for (const overrides of [{ status: 'inactive' }, { messaging_suspended: true }, { assigned_channel_id: null }, { bot_code: null }]) {
      mock.results.businesses = { data: business(overrides), error: null };
      expect((await call()).status).toBe(503);
    }
    mock.results.businesses = { data: business(), error: null };
    mock.results.whatsapp_channels = { data: channel('dedicated', { business_id: 'other-business' }), error: null };
    expect((await call()).status).toBe(503);
    mock.results.businesses = { data: null, error: null };
    expect((await call()).status).toBe(404);
  });
});
