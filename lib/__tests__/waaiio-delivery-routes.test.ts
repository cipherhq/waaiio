/**
 * Waaiio Delivery PR-1 route handlers (M603), called as real Next.js handlers. The database functions are proven on
 * real PostgreSQL in waaiio-delivery-603.pg.test.ts; here: fail-closed maps, the server geocode being the only
 * source of the pickup's address point (AT-4), owner checks, admin role per action, step-up presence and the
 * mapping of database refusals.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const s = vi.hoisted(() => ({
  provider: null as any,
  rpc: vi.fn(),
  owned: true,
  role: 'admin' as string | null,
  country: 'NG' as string | null,
  state: {} as Record<string, unknown>,
}));
// svc_wd_shop_state answers from s.state; every other call goes to s.rpc (asserted by the tests).
const rpc = (fn: string, args: unknown) => (fn === 'svc_wd_shop_state' ? Promise.resolve({ data: s.state, error: null }) : s.rpc(fn, args));

vi.mock('@/lib/api-auth', () => ({
  authenticateRequest: vi.fn(async () => (s.owned
    ? { user: { id: 'owner-1' }, businessId: 'biz-1', service: { rpc, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { country_code: s.country } }) }) }) }) } }
    : NextResponse.json({ error: 'Forbidden' }, { status: 403 }))),
}));
vi.mock('@/lib/maps/provider', () => ({ getMapsProvider: () => s.provider }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimitResponseAsync: vi.fn(async () => null),
  checkRateLimitAsync: vi.fn(async () => ({ allowed: true, remaining: 1, resetAt: 0 })),
}));
vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async (_req: unknown, opts: { requiredRole: string[] }) =>
    (s.role && opts.requiredRole.includes(s.role) ? { userId: 'admin-1', role: s.role, sessionId: 'sess-1' } : null)),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: s.rpc,
    from: () => {
      const q: any = {};
      for (const k of ['select', 'eq', 'lte', 'order', 'limit', 'in', 'gte']) q[k] = () => q;
      q.maybeSingle = async () => ({ data: { base_fee_minor: 80000, per_km_minor: 15000, minimum_fee_minor: 120000, maximum_fee_minor: null,
        max_distance_km: '25.0', rounding_step_minor: 5000, rider_share_bps: 8000, min_rider_pay_minor: 80000 }, error: null });
      return q;
    },
  }),
}));
vi.mock('@/scripts/admin-provision', () => ({ listPlatformAdmins: vi.fn(async () => []) }));

import { GET as shopGet, POST as shopPost } from '@/app/api/waaiio-delivery/shop/route';
import { POST as adminPost } from '@/app/api/admin/waaiio-delivery/route';

const req = (url: string, body?: unknown) => new NextRequest(`http://localhost${url}`,
  body === undefined ? { method: 'GET' } : { method: 'POST', body: JSON.stringify(body) });
const GEO = { lat: 6.6018, lng: 3.3515, formattedAddress: '12 Allen Ave, Ikeja', countryCode: 'NG', placeId: 'pid-server' };
const STEP = '11111111-1111-4111-8111-111111111111';
const CITY = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  s.provider = null; s.owned = true; s.role = 'admin'; s.country = 'NG';
  s.state = { platform_enabled: true, plan_ok: true };
  s.rpc.mockReset();
  s.rpc.mockResolvedValue({ data: { ok: true }, error: null });
});

describe('shop route', () => {
  it('fails closed with no maps key: 503 and nothing written', async () => {
    for (const body of [{ businessId: 'biz-1', action: 'lookup', address: '12 Allen' }, { businessId: 'biz-1', action: 'submit_pickup', placeId: 'p' }]) {
      const res = await shopPost(req('/api/waaiio-delivery/shop', body));
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe('maps_unavailable');
    }
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('no paid maps call while the platform switch is off or the plan does not include it', async () => {
    s.provider = { geocodePlace: vi.fn(), geocodeAddress: vi.fn() };
    for (const state of [{ platform_enabled: false, plan_ok: true }, { platform_enabled: true, plan_ok: false }]) {
      s.state = state;
      for (const body of [{ businessId: 'biz-1', action: 'lookup', address: '12 Allen' }, { businessId: 'biz-1', action: 'submit_pickup', placeId: 'p' }]) {
        const res = await shopPost(req('/api/waaiio-delivery/shop', body));
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('not_available');
      }
    }
    expect(s.provider.geocodePlace).not.toHaveBeenCalled();
    expect(s.provider.geocodeAddress).not.toHaveBeenCalled();
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('AT-4: the address point, country and place id come from the server geocode; the browser sends only a pin', async () => {
    s.provider = { geocodePlace: vi.fn(async () => ({ ok: true, value: GEO })), geocodeAddress: vi.fn() };
    s.rpc.mockResolvedValue({ data: { id: 'loc', status: 'pending', version: 1 }, error: null });
    const res = await shopPost(req('/api/waaiio-delivery/shop', { businessId: 'biz-1', action: 'submit_pickup', placeId: 'pid-browser',
      pinLat: 6.6019, pinLng: 3.3516, geoLat: 1, geoLng: 1, geoCountry: 'NG', notes: 'Blue gate', requestReview: false }));
    expect(res.status).toBe(200);
    expect(s.provider.geocodePlace).toHaveBeenCalledWith('pid-browser');
    expect(s.rpc).toHaveBeenCalledWith('svc_wd_submit_pickup', {
      p_business_id: 'biz-1', p_user_id: 'owner-1', p_place_id: 'pid-server', p_formatted: '12 Allen Ave, Ikeja', p_lat: 6.6019, p_lng: 3.3516,
      p_notes: 'Blue gate', p_phone: null, p_geo_lat: 6.6018, p_geo_lng: 3.3515, p_geo_country: 'NG', p_request_review: false,
    });
  });

  it('a refusal from the database comes back as 409 with its code and distance', async () => {
    s.provider = { geocodePlace: vi.fn(async () => ({ ok: true, value: GEO })) };
    s.rpc.mockResolvedValue({ data: { refused: 'pin_too_far', distance_m: 151 }, error: null });
    const res = await shopPost(req('/api/waaiio-delivery/shop', { businessId: 'biz-1', action: 'submit_pickup', placeId: 'p', pinLat: 6.6, pinLng: 3.3 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'pin_too_far', code: 'pin_too_far', distanceM: 151 });
  });

  it('a geocode failure is 503 (or 404 for no result), never a write', async () => {
    s.provider = { geocodePlace: vi.fn(async () => ({ ok: false, reason: 'timeout' })), geocodeAddress: vi.fn(async () => ({ ok: false, reason: 'not_found' })) };
    expect((await shopPost(req('/api/waaiio-delivery/shop', { businessId: 'biz-1', action: 'submit_pickup', placeId: 'p' }))).status).toBe(503);
    const r = await shopPost(req('/api/waaiio-delivery/shop', { businessId: 'biz-1', action: 'lookup', address: 'nowhere' }));
    expect(r.status).toBe(404);
    expect(s.provider.geocodeAddress).toHaveBeenCalledWith('nowhere', 'NG');
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('only the owner gets through; set_enabled passes the terms version; bad input is 400', async () => {
    s.owned = false;
    expect((await shopGet(req('/api/waaiio-delivery/shop?businessId=biz-1'))).status).toBe(403);
    expect((await shopPost(req('/api/waaiio-delivery/shop', { businessId: 'biz-1', action: 'set_enabled', enabled: true, termsVersion: 1 }))).status).toBe(403);
    s.owned = true;
    s.rpc.mockResolvedValue({ data: { enabled: true, terms_version: 1 }, error: null });
    expect((await shopPost(req('/api/waaiio-delivery/shop', { businessId: 'biz-1', action: 'set_enabled', enabled: true, termsVersion: 1 }))).status).toBe(200);
    expect(s.rpc).toHaveBeenCalledWith('svc_wd_set_shop', { p_business_id: 'biz-1', p_user_id: 'owner-1', p_enabled: true, p_terms_version: 1 });
    expect((await shopPost(req('/api/waaiio-delivery/shop', { businessId: 'biz-1', action: 'set_enabled', enabled: 'yes' }))).status).toBe(400);
    expect((await shopPost(req('/api/waaiio-delivery/shop', { businessId: 'biz-1', action: 'set_enabled', enabled: true, termsVersion: 1.5 }))).status).toBe(400);
    expect((await shopPost(req('/api/waaiio-delivery/shop', { businessId: 'biz-1', action: 'nope' }))).status).toBe(400);
  });
});

describe('admin route', () => {
  it('each action needs its role: desk = admin/operations, tariffs = admin/finance, settings = admin', async () => {
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ['decide_pickup', { locationId: STEP, decision: 'approve' }, ['admin', 'operations']],
      ['create_tariff', { cityId: CITY, tariff: {}, stepUpId: STEP }, ['admin', 'finance']],
      ['set_setting', { key: 'min_rider_age', value: 21, stepUpId: STEP }, ['admin']],
      ['publish_terms', { body: 'x', prohibitedItems: ['Cash'], stepUpId: STEP }, ['admin']],
    ];
    for (const [action, body, allowed] of cases) {
      for (const role of ['admin', 'operations', 'finance', 'support']) {
        s.role = role;
        const res = await adminPost(req('/api/admin/waaiio-delivery', { action, ...body }));
        expect({ action, role, forbidden: res.status === 403 && (await res.json()).error === 'Unauthorized' })
          .toEqual({ action, role, forbidden: !allowed.includes(role) });
      }
    }
  });

  it('step-up changes need a step-up id; database refusals map to codes; step-up refusals to step_up_required', async () => {
    const missing = await adminPost(req('/api/admin/waaiio-delivery', { action: 'set_setting', key: 'min_rider_age', value: 21 }));
    expect(missing.status).toBe(403);
    expect((await missing.json()).code).toBe('step_up_required');
    s.rpc.mockResolvedValue({ data: null, error: { message: 'setting_refused: owner_ok_required' } });
    const refused = await adminPost(req('/api/admin/waaiio-delivery', { action: 'set_setting', key: 'min_rider_age', value: 18, reason: 'r', stepUpId: STEP }));
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe('setting_owner_ok_required');
    expect(s.rpc).toHaveBeenCalledWith('svc_wd_set_setting', { p_admin_id: 'admin-1', p_session_id: 'sess-1', p_step_up_id: STEP,
      p_key: 'min_rider_age', p_value: 18, p_reason: 'r', p_owner_ok_ref: null });
    s.rpc.mockResolvedValue({ data: null, error: { message: 'step_up_invalid' } });
    const bad = await adminPost(req('/api/admin/waaiio-delivery', { action: 'set_setting', key: 'min_rider_age', value: 18, reason: 'r', stepUpId: STEP }));
    expect((await bad.json()).code).toBe('step_up_required');
  });

  it('AT-1c at the route: a tariff with a negative Waaiio share is refused before the database', async () => {
    const res = await adminPost(req('/api/admin/waaiio-delivery', { action: 'create_tariff', cityId: CITY, reason: 'test', stepUpId: STEP,
      tariff: { base_fee_minor: 0, per_km_minor: 15000, minimum_fee_minor: 60000, maximum_fee_minor: null, max_distance_km: 25,
        rounding_step_minor: 5000, rider_share_bps: 8000, min_rider_pay_minor: 80000 } }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('tariff_waaiio_share_negative');
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('calculator: 10 km with the city tariff is ₦2,300; by address with no maps key is not offered', async () => {
    s.role = 'finance';
    const res = await adminPost(req('/api/admin/waaiio-delivery', { action: 'quote', cityId: CITY, km: 10 }));
    expect((await res.json()).quote).toEqual({ offered: true, roadTenthsKm: 100, feeMinor: 230000, riderPayMinor: 184000, waaiioShareMinor: 46000 });
    s.rpc.mockResolvedValue({ data: { pickup: { id: 'l', version: 1, lat: 6.5, lng: 3.3 }, city: { country_code: 'NG' }, tariff: {}, blockers: [] }, error: null });
    const byAddress = await adminPost(req('/api/admin/waaiio-delivery', { action: 'quote', businessId: STEP, address: '12 Allen Ave' }));
    expect((await byAddress.json()).quote).toMatchObject({ offered: false, reason: 'maps_unavailable' });
  });
});
