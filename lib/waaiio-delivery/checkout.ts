/**
 * Waaiio Delivery at checkout (requirements r3.1 PR-2: WD-F10–F21, WD-S3/S7/S9, FR13).
 *
 * Server only. The price is computed in the database from the road distance (private.wdq_create_quote); the app
 * never sends a price. Coordinates are never kept in bot session data (WD-S7): a typed address is re-geocoded from
 * the 30-day cache when the customer confirms it, and a pin goes straight into the quote row.
 *
 * Logging rule (WD-S17): never log coordinates, addresses or place ids.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { CheckoutMapsProvider, LatLng } from '@/lib/maps/provider';
import { geocodeCacheKey } from '@/lib/maps/geocode-cache';

/**
 * Payment for a Waaiio Delivery order: one payment for goods and delivery, the quote bound by the payment
 * authority (M609, PR-3). The option itself stays off until the platform switch `waaiio_delivery_enabled` is on.
 */
export const WAAIIO_DELIVERY_PAYMENT_READY = true;

/** The ordering step that asks for the drop-off point; a location pin sent there reaches the flow. */
export const WD_DROPOFF_STEP = 'wd_dropoff';

export interface CheckoutPlace {
  city: { name: string; countryCode: string; centre: LatLng; radiusKm: number };
  pickup: LatLng;
}

export type CheckoutEligibility = { eligible: true; place: CheckoutPlace } | { eligible: false; blockers: string[] };

/** A quote the customer can be shown (session-safe: no coordinates). */
export interface CheckoutQuote {
  quoteId: string;
  feeMinor: number;
  roadTenthsKm: number;
  area: string;
  formatted: string;
  expiresAt: string;
}

/** W-D6 = this address is not served; W-D7 = not available right now (maps down, limits, eligibility changed). */
export type QuoteRefusal = 'not_for_address' | 'not_now';

/** International digits only ("2348012345678"), or null. */
export function phoneDigits(from: string): string | null {
  const d = (from || '').replace(/\D/g, '');
  return /^[1-9][0-9]{6,14}$/.test(d) ? d : null;
}

/** Goods value in kobo from a naira amount (orders.total_amount unit). */
export function toMinor(amount: number): number {
  return Math.round(amount * 100);
}

/** Whether to offer Waaiio Delivery at all, before any maps call (WD-F19, OL1–OL3, OL7). */
export async function checkCheckoutEligibility(
  service: SupabaseClient, provider: CheckoutMapsProvider | null,
  p: { businessId: string; phone: string | null; goodsMinor: number; at?: Date },
): Promise<CheckoutEligibility> {
  const { data, error } = await service.rpc('svc_wdq_checkout_check', {
    p_business_id: p.businessId, p_phone: p.phone, p_goods_minor: p.goodsMinor, p_order_id: null,
    p_at: (p.at ?? new Date()).toISOString(),
  });
  if (error || !data || typeof data !== 'object') return { eligible: false, blockers: ['check_failed'] };
  const d = data as { eligible?: boolean; blockers?: string[]; city?: Record<string, unknown>; pickup?: Record<string, unknown> };
  // WD-F12: no maps key → not offered.
  if (!provider) return { eligible: false, blockers: [...(d.blockers ?? []), 'maps_not_configured'] };
  if (d.eligible !== true || !d.city || !d.pickup) return { eligible: false, blockers: d.blockers ?? ['not_eligible'] };
  const n = (v: unknown) => (v === null || v === undefined || v === '' ? NaN : Number(v));
  const place: CheckoutPlace = {
    city: { name: String(d.city.name ?? ''), countryCode: String(d.city.country_code ?? ''),
      centre: { lat: n(d.city.centre_lat), lng: n(d.city.centre_lng) }, radiusKm: n(d.city.radius_km) },
    pickup: { lat: n(d.pickup.lat), lng: n(d.pickup.lng) },
  };
  const finite = [place.city.centre.lat, place.city.centre.lng, place.city.radiusKm, place.pickup.lat, place.pickup.lng]
    .every(Number.isFinite);
  if (!finite || !place.city.name || !place.city.countryCode) return { eligible: false, blockers: ['place_incomplete'] };
  return { eligible: true, place };
}

/**
 * Area shown to the customer and the rider (W-D5): the formatted address without the country, the city and
 * postcodes; the last part that is not a street line. Falls back to the city name.
 */
export function areaFromFormatted(formatted: string, cityName: string): string {
  const city = cityName.trim().toLowerCase();
  const parts = formatted.split(',')
    .map(s => s.replace(/\b\d{5,6}\b/g, '').replace(/\s{2,}/g, ' ').trim())
    .filter(s => s && s.toLowerCase() !== city && !/^(nigeria|ng)$/i.test(s) && !/\bstate$/i.test(s));
  const named = parts.filter(s => !/^\d/.test(s));
  const area = named.length > 1 ? named[named.length - 1] : (named[0] ?? parts[0] ?? cityName);
  return area.slice(0, 120);
}

export type TypedDropoff =
  | { ok: true; precise: true; point: LatLng; formatted: string; countryCode: string | null }
  | { ok: true; precise: false }
  | { ok: false };

/** Separate cache entries from PR-1's admin calculator: only precise drop-off geocodes are stored here. */
function dropoffCacheKey(text: string, place: CheckoutPlace): string {
  return geocodeCacheKey(text, place.city.countryCode, `${place.city.name}|dropoff`);
}

/** Typed address → top match biased to the city (WD-F13). Imprecise or not found → ask for a pin (W-D4). */
export async function resolveTypedDropoff(
  service: SupabaseClient, provider: CheckoutMapsProvider, text: string, place: CheckoutPlace,
): Promise<TypedDropoff> {
  const key = dropoffCacheKey(text, place);
  const { data: hit, error: readError } = await service.rpc('svc_wd_geocode_cache_get', { p_key_hash: key });
  if (!readError && hit && typeof hit === 'object') {
    const h = hit as { lat: number; lng: number; formatted_address: string; country_code: string | null };
    return { ok: true, precise: true, point: { lat: Number(h.lat), lng: Number(h.lng) },
      formatted: h.formatted_address, countryCode: h.country_code };
  }
  const geo = await provider.geocodeDropoff(text, place.city.countryCode,
    { centre: place.city.centre, radiusKm: place.city.radiusKm });
  if (!geo.ok) return geo.reason === 'not_found' ? { ok: true, precise: false } : { ok: false };
  if (!geo.value.precise) return { ok: true, precise: false };
  // A failed cache write never fails the checkout.
  await service.rpc('svc_wd_geocode_cache_put', {
    p_key_hash: key, p_lat: geo.value.lat, p_lng: geo.value.lng, p_formatted: geo.value.formattedAddress,
    p_country: geo.value.countryCode, p_place_id: geo.value.placeId,
  });
  return { ok: true, precise: true, point: { lat: geo.value.lat, lng: geo.value.lng },
    formatted: geo.value.formattedAddress, countryCode: geo.value.countryCode };
}

/** A pin → its street address (WD-F13). Failure → not available right now (W-D7). */
export async function resolvePinDropoff(
  provider: CheckoutMapsProvider, point: LatLng,
): Promise<{ ok: true; formatted: string; countryCode: string | null } | { ok: false }> {
  const geo = await provider.reverseGeocode(point);
  if (!geo.ok || !geo.value.formattedAddress) return { ok: false };
  return { ok: true, formatted: geo.value.formattedAddress, countryCode: geo.value.countryCode };
}

/** Road distance from the approved pickup, then the quote row (fee computed in SQL; FR13 caps there). */
export async function createCheckoutQuote(
  service: SupabaseClient, provider: CheckoutMapsProvider,
  p: { businessId: string; sessionId: string | null; phone: string | null; source: 'pin' | 'address'; point: LatLng;
    formatted: string; countryCode: string | null; notes: string | null; goodsMinor: number; place: CheckoutPlace },
): Promise<{ ok: true; quote: CheckoutQuote } | { ok: false; refusal: QuoteRefusal }> {
  // AT-20h: a point in another country, or with no country, is refused.
  if (p.countryCode !== p.place.city.countryCode) return { ok: false, refusal: 'not_for_address' };
  const route = await provider.roadDistanceMetres(p.place.pickup, p.point);
  if (!route.ok) return { ok: false, refusal: route.reason === 'no_route' ? 'not_for_address' : 'not_now' };
  const { data, error } = await service.rpc('svc_wdq_create_quote', {
    p_business_id: p.businessId, p_session_id: p.sessionId, p_phone: p.phone, p_source: p.source,
    p_lat: p.point.lat, p_lng: p.point.lng, p_formatted: p.formatted,
    p_area: areaFromFormatted(p.formatted, p.place.city.name), p_notes: p.notes?.slice(0, 200) ?? null,
    p_road_metres: Math.round(route.value), p_goods_minor: p.goodsMinor,
  });
  if (error || !data || typeof data !== 'object') return { ok: false, refusal: 'not_now' };
  const d = data as Record<string, unknown>;
  if (typeof d.refused === 'string') return { ok: false, refusal: refusalOf(d.refused) };
  return { ok: true, quote: toQuote(d) };
}

function toQuote(d: Record<string, unknown>): CheckoutQuote {
  return { quoteId: String(d.quote_id), feeMinor: Number(d.fee_minor), roadTenthsKm: Number(d.road_tenths_km),
    area: String(d.area), formatted: String(d.formatted), expiresAt: String(d.expires_at) };
}

function refusalOf(code: string): QuoteRefusal {
  return code === 'outside_service_area' || code === 'beyond_max_distance' ? 'not_for_address' : 'not_now';
}

/** W-D9: price the same drop-off point again (current tariff) after the quote expired. */
export async function requoteCheckout(
  service: SupabaseClient, p: { quoteId: string; businessId: string; sessionId: string; goodsMinor: number },
): Promise<{ ok: true; quote: CheckoutQuote } | { ok: false; refusal: QuoteRefusal }> {
  const { data, error } = await service.rpc('svc_wdq_requote', {
    p_quote_id: p.quoteId, p_business_id: p.businessId, p_session_id: p.sessionId, p_goods_minor: p.goodsMinor,
  });
  if (error || !data || typeof data !== 'object') return { ok: false, refusal: 'not_now' };
  const d = data as Record<string, unknown>;
  if (typeof d.refused === 'string') return { ok: false, refusal: refusalOf(d.refused) };
  return { ok: true, quote: toQuote(d) };
}

/** WD-F14: the drop-off changed or Waaiio Delivery was dropped; every open quote of the session is void. */
export async function voidCheckoutQuotes(service: SupabaseClient, businessId: string, sessionId: string): Promise<void> {
  await service.rpc('svc_wdq_void_quotes', { p_business_id: businessId, p_session_id: sessionId });
}

/** Still usable? (not void, not expired, not used, no order yet). */
export async function checkoutQuoteState(
  service: SupabaseClient, quoteId: string, businessId: string, sessionId: string,
): Promise<{ usable: true } | { usable: false; reason: string }> {
  const { data, error } = await service.rpc('svc_wdq_quote_state', {
    p_quote_id: quoteId, p_business_id: businessId, p_session_id: sessionId,
  });
  if (error || !data || typeof data !== 'object') return { usable: false, reason: 'check_failed' };
  const d = data as { usable?: boolean; reason?: string };
  return d.usable === true ? { usable: true } : { usable: false, reason: d.reason ?? 'unknown' };
}

/**
 * Tie the chosen quote to the new order (M604 private.wdq_attach_quote): the order's Waaiio Delivery record is
 * created from the quote. A retry for the same order and quote is accepted; anything else is refused.
 * Returns the fee the payment must carry, in kobo.
 */
export async function attachCheckoutQuote(
  service: SupabaseClient, p: { quoteId: string; orderId: string; businessId: string },
): Promise<{ ok: true; feeMinor: number } | { ok: false }> {
  const { data, error } = await service.rpc('svc_wdq_attach_quote', {
    p_quote_id: p.quoteId, p_order_id: p.orderId, p_business_id: p.businessId,
  });
  if (!error && data && typeof data === 'object') {
    const fee = Number((data as { fee_minor?: unknown }).fee_minor);
    return Number.isSafeInteger(fee) && fee > 0 ? { ok: true, feeMinor: fee } : { ok: false };
  }
  if (!error?.message?.includes('order_has_delivery') && !error?.message?.includes('quote_has_order')) return { ok: false };
  const { data: rec, error: recErr } = await service.from('waaiio_delivery_orders')
    .select('quote_id, business_id, fee_minor, status').eq('order_id', p.orderId).maybeSingle();
  if (recErr || !rec || rec.quote_id !== p.quoteId || rec.business_id !== p.businessId) return { ok: false };
  const fee = Number(rec.fee_minor);
  return Number.isSafeInteger(fee) && fee > 0 ? { ok: true, feeMinor: fee } : { ok: false };
}
