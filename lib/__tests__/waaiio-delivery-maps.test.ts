/**
 * Waaiio Delivery PR-1 unit tests (requirements r3.1 §10b): tariff arithmetic (AT-1, AT-1b, AT-1c), the maps
 * provider failing closed (AT-2, no key → no network call), the geocode cache (AT-3), the quote calculator and the
 * server key never being public (AT-1d). The provider is exercised with a mocked fetch; nothing calls Google.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { LAGOS_TARIFF_V1, metresToTenthsKm, priceDelivery, tariffProblem, formatNaira, type Tariff } from '@/lib/waaiio-delivery/tariff';
import { createGoogleMapsProvider, MAPS_TIMEOUT_MS } from '@/lib/maps/google';
import { getMapsProvider, type MapsProvider } from '@/lib/maps/provider';
import { geocodeAddressCached, geocodeCacheKey, normaliseAddress } from '@/lib/maps/geocode-cache';
import { quoteWaaiioDelivery } from '@/lib/waaiio-delivery/quote';
import { tariffStepUpParams, settingStepUpParams, cityAreaStepUpParams, termsStepUpParams, trimSpaces } from '@/lib/waaiio-delivery/step-up-params';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const GEOCODE_OK = {
  status: 'OK',
  results: [{ formatted_address: '12 Allen Ave, Ikeja, Lagos, Nigeria', place_id: 'pid-1',
    geometry: { location: { lat: 6.6018, lng: 3.3515 } },
    address_components: [{ short_name: 'Ikeja', types: ['locality'] }, { short_name: 'NG', types: ['country', 'political'] }] }],
};

describe('tariff (AT-1, AT-1b, AT-1c)', () => {
  it('AT-1b: Lagos v1 — 10 km is ₦2,300, 0.5 km is ₦1,200, 25.1 km is not offered', () => {
    expect(priceDelivery(LAGOS_TARIFF_V1, 10_000)).toEqual({ offered: true, roadTenthsKm: 100, feeMinor: 230_000, riderPayMinor: 184_000, waaiioShareMinor: 46_000 });
    expect(priceDelivery(LAGOS_TARIFF_V1, 500)).toEqual({ offered: true, roadTenthsKm: 5, feeMinor: 120_000, riderPayMinor: 96_000, waaiioShareMinor: 24_000 });
    expect(priceDelivery(LAGOS_TARIFF_V1, 25_100)).toEqual({ offered: false, reason: 'beyond_max_distance' });
    expect(priceDelivery(LAGOS_TARIFF_V1, 25_001)).toEqual({ offered: false, reason: 'beyond_max_distance' }); // 25.01 km rounds up to 25.1
    expect(formatNaira(230_000)).toBe('₦2,300');
  });

  it('AT-1: distance rounds up to 0.1 km; the price steps up to ₦50; a maximum caps it', () => {
    expect(metresToTenthsKm(0)).toBe(0);
    expect(metresToTenthsKm(1)).toBe(1);
    expect(metresToTenthsKm(100)).toBe(1);
    expect(metresToTenthsKm(101)).toBe(2);
    expect(() => metresToTenthsKm(-1)).toThrow('invalid_distance');
    // 3.1 km: 800 + 150 × 3.1 = 1,265 → ₦1,265 is above the ₦1,200 minimum → stepped to ₦1,300.
    expect(priceDelivery(LAGOS_TARIFF_V1, 3_050)).toMatchObject({ roadTenthsKm: 31, feeMinor: 130_000 });
    const capped: Tariff = { ...LAGOS_TARIFF_V1, maximum_fee_minor: 300_000 };
    expect(priceDelivery(capped, 20_000)).toMatchObject({ feeMinor: 300_000, riderPayMinor: 240_000 });
    // Rider pay rounds down to a whole naira and never goes under the minimum rider pay.
    const odd: Tariff = { ...LAGOS_TARIFF_V1, rounding_step_minor: 1, rider_share_bps: 7_777 };
    const p = priceDelivery(odd, 7_300);
    expect(p.offered && p.riderPayMinor % 100).toBe(0);
    expect(priceDelivery({ ...LAGOS_TARIFF_V1, rider_share_bps: 0 }, 1_000)).toMatchObject({ riderPayMinor: 80_000 });
  });

  it('AT-1c: tariffs that would leave Waaiio a negative share, or are malformed, are refused', () => {
    expect(tariffProblem(LAGOS_TARIFF_V1)).toBeNull();
    expect(tariffProblem({ ...LAGOS_TARIFF_V1, base_fee_minor: 0, minimum_fee_minor: 60_000 })).toBe('waaiio_share_negative');
    expect(tariffProblem({ ...LAGOS_TARIFF_V1, maximum_fee_minor: 70_000, minimum_fee_minor: 60_000, base_fee_minor: 0 })).toBe('waaiio_share_negative');
    expect(tariffProblem({ ...LAGOS_TARIFF_V1, maximum_fee_minor: 100_000 })).toBe('maximum_below_minimum');
    expect(tariffProblem({ ...LAGOS_TARIFF_V1, rider_share_bps: 10_001 })).toBe('invalid_rider_share');
    expect(tariffProblem({ ...LAGOS_TARIFF_V1, max_distance_km: 25.05 })).toBe('invalid_max_distance');
    expect(tariffProblem({ ...LAGOS_TARIFF_V1, rounding_step_minor: 0 })).toBe('invalid_step');
    expect(tariffProblem({ ...LAGOS_TARIFF_V1, per_km_minor: -1 })).toBe('negative_value');
    expect(tariffProblem({ ...LAGOS_TARIFF_V1, per_km_minor: 1.5 })).toBe('missing_value');
    const { per_km_minor: _omit, ...partial } = LAGOS_TARIFF_V1;
    expect(tariffProblem(partial)).toBe('missing_value');
  });
});

describe('Google maps provider (AT-2: any failure → no answer, never a guessed price)', () => {
  it('geocodes a place and reads the country; sends the key only to Google', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => json(GEOCODE_OK));
    const p = createGoogleMapsProvider('server-key', fetchMock as unknown as typeof fetch);
    expect(await p.geocodePlace('pid-1')).toEqual({ ok: true, value: { lat: 6.6018, lng: 3.3515,
      formattedAddress: '12 Allen Ave, Ikeja, Lagos, Nigeria', countryCode: 'NG', placeId: 'pid-1' } });
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.origin).toBe('https://maps.googleapis.com');
    expect(url.searchParams.get('place_id')).toBe('pid-1');
    await p.geocodeAddress('12 Allen Ave', 'NG');
    expect(new URL(String(fetchMock.mock.calls[1][0])).searchParams.get('components')).toBe('country:NG');
  });

  it('ZERO_RESULTS → not_found; a bad body → provider_error; a 4xx is not retried', async () => {
    const zero = vi.fn(async () => json({ status: 'ZERO_RESULTS', results: [] }));
    expect(await createGoogleMapsProvider('k', zero as unknown as typeof fetch).geocodeAddress('x', 'NG')).toEqual({ ok: false, reason: 'not_found' });
    const denied = vi.fn(async () => json({ status: 'REQUEST_DENIED' }));
    expect(await createGoogleMapsProvider('k', denied as unknown as typeof fetch).geocodeAddress('x', 'NG')).toEqual({ ok: false, reason: 'provider_error' });
    const forbidden = vi.fn(async () => json({}, 403));
    expect(await createGoogleMapsProvider('k', forbidden as unknown as typeof fetch).geocodePlace('x')).toEqual({ ok: false, reason: 'provider_error' });
    expect(forbidden).toHaveBeenCalledTimes(1);
    const noLatLng = vi.fn(async () => json({ status: 'OK', results: [{ formatted_address: 'x', geometry: {} }] }));
    expect(await createGoogleMapsProvider('k', noLatLng as unknown as typeof fetch).geocodePlace('x')).toEqual({ ok: false, reason: 'provider_error' });
  });

  it('a 5xx or a timeout is retried exactly once', async () => {
    const flaky = vi.fn().mockResolvedValueOnce(json({}, 503)).mockResolvedValueOnce(json(GEOCODE_OK));
    expect((await createGoogleMapsProvider('k', flaky as unknown as typeof fetch).geocodePlace('x')).ok).toBe(true);
    expect(flaky).toHaveBeenCalledTimes(2);
    const down = vi.fn(async () => json({}, 500));
    expect(await createGoogleMapsProvider('k', down as unknown as typeof fetch).geocodePlace('x')).toEqual({ ok: false, reason: 'provider_error' });
    expect(down).toHaveBeenCalledTimes(2);
    const slow = vi.fn(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); });
    expect(await createGoogleMapsProvider('k', slow as unknown as typeof fetch).roadDistanceMetres({ lat: 1, lng: 1 }, { lat: 2, lng: 2 }))
      .toEqual({ ok: false, reason: 'timeout' });
    expect(slow).toHaveBeenCalledTimes(2);
    const offline = vi.fn(async () => { throw new TypeError('fetch failed'); });
    expect(await createGoogleMapsProvider('k', offline as unknown as typeof fetch).geocodePlace('x')).toEqual({ ok: false, reason: 'provider_error' });
    expect(MAPS_TIMEOUT_MS).toBe(5_000);
  });

  it('routes: distance only (Essentials field mask), DRIVE; no route → no_route; same point → 0 m', async () => {
    const fetchMock = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => json({ routes: [{ distanceMeters: 10_000 }] }));
    const p = createGoogleMapsProvider('server-key', fetchMock as unknown as typeof fetch);
    expect(await p.roadDistanceMetres({ lat: 6.5, lng: 3.3 }, { lat: 6.6, lng: 3.4 })).toEqual({ ok: true, value: 10_000 });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Goog-FieldMask']).toBe('routes.distanceMeters');
    expect(headers['X-Goog-Api-Key']).toBe('server-key');
    expect(JSON.parse(String(init.body))).toMatchObject({ travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' });
    const none = vi.fn(async () => json({}));
    expect(await createGoogleMapsProvider('k', none as unknown as typeof fetch).roadDistanceMetres({ lat: 1, lng: 1 }, { lat: 2, lng: 2 }))
      .toEqual({ ok: false, reason: 'no_route' });
    const zero = vi.fn(async () => json({ routes: [{}] }));
    expect(await createGoogleMapsProvider('k', zero as unknown as typeof fetch).roadDistanceMetres({ lat: 1, lng: 1 }, { lat: 1, lng: 1 }))
      .toEqual({ ok: true, value: 0 });
  });

  it('no GOOGLE_MAPS_SERVER_KEY → no provider and no network call', () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(getMapsProvider({} as NodeJS.ProcessEnv)).toBeNull();
    expect(getMapsProvider({ GOOGLE_MAPS_SERVER_KEY: '   ' } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(getMapsProvider({ NEXT_PUBLIC_GOOGLE_MAPS_SERVER_KEY: 'k' } as unknown as NodeJS.ProcessEnv)).toBeNull();
    // The browser key (NEXT_PUBLIC_GOOGLE_MAPS_API_KEY / _PLACES_) is never used as the server key.
    expect(getMapsProvider({ NEXT_PUBLIC_GOOGLE_MAPS_API_KEY: 'k', NEXT_PUBLIC_GOOGLE_PLACES_API_KEY: 'k' } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(getMapsProvider({ GOOGLE_MAPS_SERVER_KEY: 'k' } as unknown as NodeJS.ProcessEnv)?.name).toBe('google');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

/** A fake service client: records RPC calls; the geocode cache lives in a Map. */
function fakeService(context: unknown) {
  const cache = new Map<string, unknown>();
  const calls: string[] = [];
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    calls.push(fn);
    if (fn === 'svc_wd_quote_context') return { data: context, error: null };
    if (fn === 'svc_wd_geocode_cache_get') return { data: cache.get(String(args.p_key_hash)) ?? null, error: null };
    if (fn === 'svc_wd_geocode_cache_put') {
      cache.set(String(args.p_key_hash), { lat: args.p_lat, lng: args.p_lng, formatted_address: args.p_formatted,
        country_code: args.p_country, place_id: args.p_place_id });
      return { data: null, error: null };
    }
    return { data: null, error: { message: `unexpected ${fn}` } };
  });
  return { client: { rpc } as never, calls, cache };
}

function fakeProvider(o: { geo?: Awaited<ReturnType<MapsProvider['geocodeAddress']>>; metres?: Awaited<ReturnType<MapsProvider['roadDistanceMetres']>> } = {}) {
  return {
    name: 'google' as const,
    geocodePlace: vi.fn(),
    geocodeAddress: vi.fn(async () => o.geo ?? { ok: true as const, value: { lat: 6.6018, lng: 3.3515, formattedAddress: '12 Allen Ave', countryCode: 'NG', placeId: 'p' } }),
    roadDistanceMetres: vi.fn(async () => o.metres ?? { ok: true as const, value: 10_000 }),
  };
}

const CONTEXT = {
  pickup: { id: 'loc', version: 3, lat: 6.5244, lng: 3.3792, formatted_address: 'Shop' },
  city: { id: 'lagos', name: 'Lagos', country_code: 'NG', currency: 'NGN', centre_lat: 6.5244, centre_lng: 3.3792, radius_km: 30 },
  tariff: { id: 't', version: 1, ...LAGOS_TARIFF_V1, max_distance_km: '25.0' },
  max_goods_value_minor: 10_000_000,
  blockers: ['platform_off'],
};

describe('geocode cache (AT-3) and the quote calculator', () => {
  it('the same address (any spacing or case) is geocoded once', async () => {
    const svc = fakeService(CONTEXT);
    const provider = fakeProvider();
    const a = await geocodeAddressCached(svc.client, provider, '12 Allen Ave,  Ikeja', 'NG', 'Lagos');
    const b = await geocodeAddressCached(svc.client, provider, '12 allen ave ikeja', 'ng', ' lagos ');
    expect(a).toEqual(b);
    expect(provider.geocodeAddress).toHaveBeenCalledTimes(1);
    expect(normaliseAddress(' 12  Allen Ave., IKEJA ')).toBe('12 allen ave ikeja');
    expect(geocodeCacheKey('x', 'NG', 'Lagos')).not.toBe(geocodeCacheKey('x', 'GH', 'Lagos'));
    expect(geocodeCacheKey('x', 'NG', 'Lagos')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a failed geocode is not cached', async () => {
    const svc = fakeService(CONTEXT);
    const provider = fakeProvider({ geo: { ok: false, reason: 'timeout' } });
    await geocodeAddressCached(svc.client, provider, 'a', 'NG', 'Lagos');
    expect(svc.cache.size).toBe(0);
    expect(svc.calls).not.toContain('svc_wd_geocode_cache_put');
  });

  it('prices from the approved pickup and the active tariff; returns blockers, tariff and pickup versions', async () => {
    const svc = fakeService(CONTEXT);
    const provider = fakeProvider();
    const q = await quoteWaaiioDelivery(svc.client, provider, 'biz', '12 Allen Ave');
    expect(q).toEqual({ offered: true, feeMinor: 230_000, riderPayMinor: 184_000, waaiioShareMinor: 46_000, roadTenthsKm: 100,
      currency: 'NGN', tariffVersion: 1, pickupVersion: 3, dropoffFormatted: '12 Allen Ave', blockers: ['platform_off'] });
    expect(provider.roadDistanceMetres).toHaveBeenCalledWith({ lat: 6.5244, lng: 3.3792 }, { lat: 6.6018, lng: 3.3515 });
  });

  it('AT-2: no provider, a failed geocode or a failed route → not offered, never a price', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await quoteWaaiioDelivery(fakeService(CONTEXT).client, null, 'biz', 'x')).toEqual({ offered: false, reason: 'maps_unavailable', blockers: ['platform_off'] });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    for (const reason of ['timeout', 'provider_error', 'not_found'] as const) {
      expect(await quoteWaaiioDelivery(fakeService(CONTEXT).client, fakeProvider({ geo: { ok: false, reason } }), 'biz', 'x'))
        .toMatchObject({ offered: false, reason: 'maps_unavailable' });
    }
    for (const reason of ['timeout', 'provider_error', 'no_route'] as const) {
      expect(await quoteWaaiioDelivery(fakeService(CONTEXT).client, fakeProvider({ metres: { ok: false, reason } }), 'biz', 'x'))
        .toMatchObject({ offered: false, reason: 'maps_unavailable' });
    }
    expect(await quoteWaaiioDelivery(fakeService(CONTEXT).client, fakeProvider({ metres: { ok: true, value: 25_100 } }), 'biz', 'x'))
      .toMatchObject({ offered: false, reason: 'beyond_max_distance' });
  });

  it('AT-20h for drop-offs: another country, no country, or outside the area is refused; no context is refused', async () => {
    const geo = (countryCode: string | null, lat = 6.6, lng = 3.35) => ({ ok: true as const, value: { lat, lng, formattedAddress: 'x', countryCode, placeId: null } });
    expect(await quoteWaaiioDelivery(fakeService(CONTEXT).client, fakeProvider({ geo: geo('GH') }), 'biz', 'x')).toMatchObject({ offered: false, reason: 'outside_service_area' });
    expect(await quoteWaaiioDelivery(fakeService(CONTEXT).client, fakeProvider({ geo: geo(null) }), 'biz', 'x')).toMatchObject({ offered: false, reason: 'outside_service_area' });
    expect(await quoteWaaiioDelivery(fakeService(CONTEXT).client, fakeProvider({ geo: geo('NG', 9.07, 7.39) }), 'biz', 'x')).toMatchObject({ offered: false, reason: 'outside_service_area' });
    const noArea = { ...CONTEXT, city: { ...CONTEXT.city, centre_lat: null, centre_lng: null, radius_km: null } };
    expect(await quoteWaaiioDelivery(fakeService(noArea).client, fakeProvider(), 'biz', 'x')).toMatchObject({ offered: false, reason: 'outside_service_area' });
    expect(await quoteWaaiioDelivery(fakeService({ refused: 'no_approved_pickup' }).client, fakeProvider(), 'biz', 'x'))
      .toEqual({ offered: false, reason: 'no_approved_pickup' });
  });
});

describe('step-up parameter builders match the SQL canonical text', () => {
  it('trims only ASCII spaces like SQL btrim, and keeps tariff decimals fixed', () => {
    expect(trimSpaces('  a b  ')).toBe('a b');
    expect(trimSpaces('\ta\t')).toBe('\ta\t');
    expect(tariffStepUpParams(LAGOS_TARIFF_V1, ' why ')).toEqual({ base_fee_minor: 80_000, per_km_minor: 15_000, minimum_fee_minor: 120_000,
      maximum_fee_minor: null, max_distance_km: '25.0', rounding_step_minor: 5_000, rider_share_bps: 8_000, min_rider_pay_minor: 80_000, owner_ok_ref: null, reason: 'why' });
    expect(tariffStepUpParams(LAGOS_TARIFF_V1, 'why', ' Owner OK 2026-12-08 ')).toMatchObject({ owner_ok_ref: 'Owner OK 2026-12-08' });
    // PostgreSQL prints a numeric zero without a sign.
    expect(cityAreaStepUpParams({ centreLat: -0.00000001, centreLng: 0, radiusKm: 1, active: false }, 'r', null))
      .toMatchObject({ centre_lat: '0.0000000', centre_lng: '0.0000000' });
    expect(settingStepUpParams(5, ' r ', null)).toEqual({ value: 5, reason: 'r', owner_ok_ref: null });
    expect(cityAreaStepUpParams({ centreLat: 6.5244, centreLng: 3.3792, radiusKm: 30, active: true }, 'r', 'ok'))
      .toEqual({ centre_lat: '6.5244000', centre_lng: '3.3792000', radius_km: '30.0', active: true, reason: 'r', owner_ok_ref: 'ok' });
    expect(termsStepUpParams(' body ', [' Cash ', '', 'Weapons'], 'ok')).toEqual({ body: 'body', prohibited_items: ['Cash', 'Weapons'], owner_ok_ref: 'ok' });
  });
});

describe('AT-1d: the maps server key is never public', () => {
  // Walks the WHOLE repository (every folder, dot-folders included) except build output, dependencies, git data
  // and local-only folders. Other test files create and delete temp folders while this runs, so an entry that
  // disappears between listing and reading is ignored.
  const SKIP = ['node_modules', '.next', '.git', 'dist', 'coverage', '.claude', 'artifacts', 'graphify-out'];
  const wanted = (name: string) => /\.(ts|tsx|js|mjs|cjs|json|yml|yaml|md|example)$/.test(name) || name.startsWith('.env');
  const PUBLIC_SERVER_KEY = /(NEXT_PUBLIC|VITE)_\w*GOOGLE_MAPS_SERVER_KEY/;
  function files(dir: string, out: string[] = []): string[] {
    let names: string[];
    try { names = readdirSync(dir); } catch { return out; }
    for (const name of names) {
      if (SKIP.includes(name)) continue;
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) files(p, out);
      else if (wanted(name)) out.push(p);
    }
    return out;
  }
  const read = (p: string) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
  function scan(root: string, self?: string) {
    const all = files(root);
    return { all, offenders: all.filter(p => p !== self && PUBLIC_SERVER_KEY.test(read(p))).map(p => relative(root, p)) };
  }

  it('no file in the repository names NEXT_PUBLIC_/VITE_…GOOGLE_MAPS_SERVER_KEY, and the maps code reads no NEXT_PUBLIC_ value', () => {
    const root = process.cwd();
    const { all, offenders } = scan(root, join(root, 'lib/__tests__/waaiio-delivery-maps.test.ts'));
    expect(offenders).toEqual([]);
    // The walk really covered the repository, including folders an allow-list would miss.
    expect(all.length).toBeGreaterThan(3000);
    const rel = new Set(all.map(p => relative(root, p)));
    for (const f of ['admin/.env.example', '.env.example', 'package.json', '.github/workflows/ci.yml']) expect(rel.has(f), f).toBe(true);
    for (const d of ['admin/', 'hooks/', 'shared/', 'supabase/', 'e2e/']) expect([...rel].some(f => f.startsWith(d)), d).toBe(true);
    for (const f of ['lib/maps/provider.ts', 'lib/maps/google.ts', 'lib/maps/geocode-cache.ts', 'lib/waaiio-delivery/quote.ts']) {
      const src = readFileSync(join(root, f), 'utf8');
      expect(src).not.toMatch(/env(\.|\[')NEXT_PUBLIC_/);
    }
    expect(readFileSync(join(root, 'lib/maps/provider.ts'), 'utf8')).toMatch(/env\.GOOGLE_MAPS_SERVER_KEY/);
    // The check targets only the server key: the existing browser key name is allowed and the server code never reads it.
    expect(PUBLIC_SERVER_KEY.test('NEXT_PUBLIC_GOOGLE_MAPS_API_KEY')).toBe(false);
    for (const f of ['lib/maps/provider.ts', 'lib/maps/google.ts']) expect(readFileSync(join(root, f), 'utf8')).not.toMatch(/GOOGLE_MAPS_API_KEY|GOOGLE_PLACES_API_KEY/);
  }, 60_000);

  it('a public server key planted in any folder (not only an allow-list) is caught', () => {
    const root = mkdtempSync(join(tmpdir(), 'at1d-'));
    try {
      mkdirSync(join(root, 'admin'), { recursive: true });
      mkdirSync(join(root, 'hooks', 'deep', '.hidden'), { recursive: true });
      mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(root, 'admin', '.env.example'), 'VITE_GOOGLE_MAPS_SERVER_KEY=\n');
      writeFileSync(join(root, 'hooks', 'deep', '.hidden', 'useMap.ts'), 'export const k = process.env.NEXT_PUBLIC_GOOGLE_MAPS_SERVER_KEY;\n');
      writeFileSync(join(root, 'hooks', 'ok.ts'), 'export const k = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;\n');
      writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'NEXT_PUBLIC_GOOGLE_MAPS_SERVER_KEY');
      expect(scan(root).offenders.sort()).toEqual(['admin/.env.example', join('hooks', 'deep', '.hidden', 'useMap.ts')].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('M603 step-up actions', () => {
  it('delivery_tariff_create and delivery_setting_change are never passkey-waivable and the prepare route accepts them', async () => {
    const { PASSKEY_WAIVABLE_ACTIONS } = await import('@/lib/admin-passkey');
    for (const a of ['delivery_tariff_create', 'delivery_setting_change']) {
      expect({ a, waivable: PASSKEY_WAIVABLE_ACTIONS.has(a as never) }).toEqual({ a, waivable: false });
      expect(readFileSync(join(process.cwd(), 'app/api/admin/step-up/prepare/route.ts'), 'utf8')).toContain(`'${a}'`);
    }
  });
});
