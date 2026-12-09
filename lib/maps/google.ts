/**
 * Google Geocoding API + Routes API computeRoutes (Essentials: distance only, TRAFFIC_UNAWARE, DRIVE).
 * 5-second timeout, at most one retry (network error, timeout or 5xx only). WD-S6.
 *
 * DRIVE, not TWO_WHEELER: two-wheeler routing for Nigeria is UNVERIFIED (requirements WD-S6); a car route is the
 * conservative distance until Google confirms coverage.
 */
import type { CheckoutMapsProvider, DropoffGeocode, GeocodeResult, LatLng, MapsResult, SearchArea } from './provider';

const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
export const MAPS_TIMEOUT_MS = 5_000;

type Attempt = { kind: 'response'; res: Response } | { kind: 'timeout' } | { kind: 'error' };

async function attempt(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Attempt> {
  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(MAPS_TIMEOUT_MS), cache: 'no-store' });
    return { kind: 'response', res };
  } catch (e) {
    const name = (e as { name?: string })?.name;
    return name === 'TimeoutError' || name === 'AbortError' ? { kind: 'timeout' } : { kind: 'error' };
  }
}

/** One call plus one retry for a timeout, a network error or a 5xx. */
async function callWithOneRetry(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<MapsResult<unknown>> {
  let last: Attempt = { kind: 'error' };
  for (let i = 0; i < 2; i++) {
    last = await attempt(url, init, fetchImpl);
    if (last.kind === 'response' && last.res.status < 500) break;
  }
  if (last.kind === 'timeout') return { ok: false, reason: 'timeout' };
  if (last.kind === 'error') return { ok: false, reason: 'provider_error' };
  if (!last.res.ok) return { ok: false, reason: 'provider_error' };
  try {
    return { ok: true, value: await last.res.json() };
  } catch {
    return { ok: false, reason: 'provider_error' };
  }
}

interface GeocodeBody {
  status?: string;
  results?: Array<{
    formatted_address?: string;
    place_id?: string;
    geometry?: { location?: { lat?: number; lng?: number } };
    address_components?: Array<{ short_name?: string; types?: string[] }>;
    partial_match?: boolean;
    types?: string[];
  }>;
}

/** Street-level result types: a match of one of these (and not a partial match) needs no pin (WD-F13). */
const STREET_LEVEL_TYPES = ['street_address', 'premise', 'subpremise', 'route', 'intersection', 'establishment',
  'point_of_interest'];

function isPrecise(body: unknown): boolean {
  const r = (body as { results?: Array<{ partial_match?: boolean; types?: string[]; geometry?: { location_type?: string } }> })
    ?.results?.[0];
  if (!r || r.partial_match) return false;
  const lt = r.geometry?.location_type;
  return lt === 'ROOFTOP' || lt === 'RANGE_INTERPOLATED'
    || (Array.isArray(r.types) && r.types.some(t => STREET_LEVEL_TYPES.includes(t)));
}

/** A rectangle around the service area for Geocoding API `bounds` (a bias, not a limit). */
function boundsFor(area: SearchArea): string {
  const dLat = area.radiusKm / 111.195;
  const dLng = area.radiusKm / (111.195 * Math.max(Math.cos((area.centre.lat * Math.PI) / 180), 0.01));
  const f = (n: number) => n.toFixed(5);
  return `${f(area.centre.lat - dLat)},${f(area.centre.lng - dLng)}|${f(area.centre.lat + dLat)},${f(area.centre.lng + dLng)}`;
}

function readGeocode(body: unknown): MapsResult<GeocodeResult> {
  const b = body as GeocodeBody;
  if (b?.status === 'ZERO_RESULTS') return { ok: false, reason: 'not_found' };
  if (b?.status !== 'OK' || !Array.isArray(b.results) || b.results.length === 0) return { ok: false, reason: 'provider_error' };
  const r = b.results[0];
  const lat = r.geometry?.location?.lat, lng = r.geometry?.location?.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !r.formatted_address) return { ok: false, reason: 'provider_error' };
  const country = r.address_components?.find(c => c.types?.includes('country'))?.short_name;
  return {
    ok: true,
    value: {
      lat, lng,
      formattedAddress: r.formatted_address,
      countryCode: country && /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : null,
      placeId: r.place_id ?? null,
    },
  };
}

export function createGoogleMapsProvider(key: string, fetchImpl: typeof fetch = fetch): CheckoutMapsProvider {
  return {
    name: 'google',

    async geocodePlace(placeId) {
      const url = `${GEOCODE_URL}?${new URLSearchParams({ place_id: placeId, key })}`;
      const r = await callWithOneRetry(url, { method: 'GET' }, fetchImpl);
      return r.ok ? readGeocode(r.value) : r;
    },

    async geocodeAddress(text, countryCode) {
      const url = `${GEOCODE_URL}?${new URLSearchParams({ address: text, components: `country:${countryCode}`, key })}`;
      const r = await callWithOneRetry(url, { method: 'GET' }, fetchImpl);
      return r.ok ? readGeocode(r.value) : r;
    },

    async geocodeDropoff(text: string, countryCode: string, area: SearchArea): Promise<MapsResult<DropoffGeocode>> {
      const url = `${GEOCODE_URL}?${new URLSearchParams({ address: text, components: `country:${countryCode}`,
        bounds: boundsFor(area), key })}`;
      const r = await callWithOneRetry(url, { method: 'GET' }, fetchImpl);
      if (!r.ok) return r;
      const g = readGeocode(r.value);
      return g.ok ? { ok: true, value: { ...g.value, precise: isPrecise(r.value) } } : g;
    },

    async reverseGeocode(point: LatLng) {
      const url = `${GEOCODE_URL}?${new URLSearchParams({ latlng: `${point.lat},${point.lng}`, key })}`;
      const r = await callWithOneRetry(url, { method: 'GET' }, fetchImpl);
      return r.ok ? readGeocode(r.value) : r;
    },

    async roadDistanceMetres(from: LatLng, to: LatLng) {
      const r = await callWithOneRetry(ROUTES_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': key,
          // Essentials SKU: ask for the distance only.
          'X-Goog-FieldMask': 'routes.distanceMeters',
        },
        body: JSON.stringify({
          origin: { location: { latLng: { latitude: from.lat, longitude: from.lng } } },
          destination: { location: { latLng: { latitude: to.lat, longitude: to.lng } } },
          travelMode: 'DRIVE',
          routingPreference: 'TRAFFIC_UNAWARE',
        }),
      }, fetchImpl);
      if (!r.ok) return r;
      const route = (r.value as { routes?: Array<{ distanceMeters?: number }> })?.routes?.[0];
      if (!route) return { ok: false, reason: 'no_route' };
      // Proto3 JSON leaves out a zero distance (same point).
      const metres = route.distanceMeters ?? 0;
      if (typeof metres !== 'number' || !Number.isFinite(metres) || metres < 0) return { ok: false, reason: 'no_route' };
      return { ok: true, value: metres };
    },
  };
}
