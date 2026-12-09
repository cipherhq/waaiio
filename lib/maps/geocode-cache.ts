/**
 * Geocode cache (WD-S8 (b)). Key = sha256(normalised text | country | city); the row holds no customer identity.
 * Rows live at most 30 days: Google Maps Platform Service Specific Terms §6.3.1 allow lat/lng from the Geocoding
 * API to be cached for up to 30 consecutive calendar days (M603 enforces it with a CHECK and deletes on read).
 * Route distances are NOT cached: the Routes API terms (§20.3) allow caching lat/lng only.
 */
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { GeocodeResult, MapsProvider, MapsResult } from './provider';

export function normaliseAddress(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s,.;]+/g, ' ').trim();
}

export function geocodeCacheKey(text: string, countryCode: string, city: string): string {
  return createHash('sha256')
    .update(`${normaliseAddress(text)}|${countryCode.toUpperCase()}|${city.trim().toLowerCase()}`)
    .digest('hex');
}

/** Cached geocode of a typed address; one provider call per distinct address in 30 days. */
export async function geocodeAddressCached(
  service: SupabaseClient, provider: MapsProvider, text: string, countryCode: string, city: string,
): Promise<MapsResult<GeocodeResult>> {
  const key = geocodeCacheKey(text, countryCode, city);
  const { data: hit, error: readError } = await service.rpc('svc_wd_geocode_cache_get', { p_key_hash: key });
  if (!readError && hit && typeof hit === 'object') {
    const h = hit as { lat: number; lng: number; formatted_address: string; country_code: string | null; place_id: string | null };
    return { ok: true, value: { lat: Number(h.lat), lng: Number(h.lng), formattedAddress: h.formatted_address,
      countryCode: h.country_code, placeId: h.place_id } };
  }
  const result = await provider.geocodeAddress(text, countryCode);
  if (result.ok) {
    // A failed cache write never fails the geocode.
    await service.rpc('svc_wd_geocode_cache_put', {
      p_key_hash: key, p_lat: result.value.lat, p_lng: result.value.lng, p_formatted: result.value.formattedAddress,
      p_country: result.value.countryCode, p_place_id: result.value.placeId,
    });
  }
  return result;
}
