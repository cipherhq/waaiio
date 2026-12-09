/**
 * Waaiio Delivery quote (WD-S9). PR-1 uses it only for the admin test calculator; checkout uses it from PR-2.
 *
 * Inputs come from private.wd_quote_context, which reads only the shop's APPROVED pickup location (never the
 * shop-editable businesses.latitude/longitude, AT-4) and the city's active tariff. Any maps failure means
 * "not offered" — never a default price (WD-F12, AT-2).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MapsProvider } from '@/lib/maps/provider';
import { geocodeAddressCached } from '@/lib/maps/geocode-cache';
import { priceDelivery, type Tariff } from './tariff';

export interface QuoteContext {
  pickup: { id: string; version: number; lat: number; lng: number; formatted_address: string };
  city: { id: string; name: string; country_code: string; currency: string; centre_lat: number | null;
    centre_lng: number | null; radius_km: number | null };
  tariff: Tariff & { id: string; version: number };
  max_goods_value_minor: number;
  /** Why a customer would not be offered Waaiio Delivery right now (platform off, desk closed, …). */
  blockers: string[];
}

export type QuoteOutcome =
  | { offered: true; feeMinor: number; riderPayMinor: number; waaiioShareMinor: number; roadTenthsKm: number;
      currency: string; tariffVersion: number; pickupVersion: number; dropoffFormatted: string; blockers: string[] }
  | { offered: false; reason: string; blockers?: string[] };

const NOT_AVAILABLE = 'maps_unavailable';

export async function loadQuoteContext(service: SupabaseClient, businessId: string, at = new Date()):
  Promise<{ ok: true; context: QuoteContext } | { ok: false; reason: string }> {
  const { data, error } = await service.rpc('svc_wd_quote_context', { p_business_id: businessId, p_at: at.toISOString() });
  if (error || !data) return { ok: false, reason: 'context_unavailable' };
  const d = data as Record<string, unknown>;
  if (typeof d.refused === 'string') return { ok: false, reason: d.refused };
  const t = d.tariff as Record<string, unknown>;
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    ok: true,
    context: {
      pickup: d.pickup as QuoteContext['pickup'],
      city: d.city as QuoteContext['city'],
      tariff: {
        id: String(t.id), version: Number(t.version),
        base_fee_minor: Number(t.base_fee_minor), per_km_minor: Number(t.per_km_minor),
        minimum_fee_minor: Number(t.minimum_fee_minor), maximum_fee_minor: num(t.maximum_fee_minor),
        max_distance_km: Number(t.max_distance_km), rounding_step_minor: Number(t.rounding_step_minor),
        rider_share_bps: Number(t.rider_share_bps), min_rider_pay_minor: Number(t.min_rider_pay_minor),
      },
      max_goods_value_minor: Number(d.max_goods_value_minor),
      blockers: Array.isArray(d.blockers) ? (d.blockers as string[]) : [],
    },
  };
}

function haversineMetres(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = 6371008.8, rad = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * rad) / 2) ** 2
    + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLng - aLng) * rad) / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/** Price a drop-off address for a shop. `provider` null = maps not configured → not offered. */
export async function quoteWaaiioDelivery(
  service: SupabaseClient, provider: MapsProvider | null, businessId: string, dropoffAddress: string, at = new Date(),
): Promise<QuoteOutcome> {
  const loaded = await loadQuoteContext(service, businessId, at);
  if (!loaded.ok) return { offered: false, reason: loaded.reason };
  const ctx = loaded.context;
  if (!provider) return { offered: false, reason: NOT_AVAILABLE, blockers: ctx.blockers };

  const geo = await geocodeAddressCached(service, provider, dropoffAddress, ctx.city.country_code, ctx.city.name);
  if (!geo.ok) return { offered: false, reason: NOT_AVAILABLE, blockers: ctx.blockers };
  // AT-20h: a geocode in another country, or with no country at all, is refused.
  if (geo.value.countryCode !== ctx.city.country_code) {
    return { offered: false, reason: 'outside_service_area', blockers: ctx.blockers };
  }
  // WD-F9: both points inside the service area.
  const { centre_lat: cLat, centre_lng: cLng, radius_km: radius } = ctx.city;
  if (cLat === null || cLng === null || radius === null
      || haversineMetres(Number(cLat), Number(cLng), geo.value.lat, geo.value.lng) > Number(radius) * 1000) {
    return { offered: false, reason: 'outside_service_area', blockers: ctx.blockers };
  }

  const route = await provider.roadDistanceMetres(
    { lat: Number(ctx.pickup.lat), lng: Number(ctx.pickup.lng) }, { lat: geo.value.lat, lng: geo.value.lng });
  if (!route.ok) return { offered: false, reason: NOT_AVAILABLE, blockers: ctx.blockers };

  const price = priceDelivery(ctx.tariff, route.value);
  if (!price.offered) return { offered: false, reason: price.reason, blockers: ctx.blockers };
  return {
    offered: true,
    feeMinor: price.feeMinor, riderPayMinor: price.riderPayMinor, waaiioShareMinor: price.waaiioShareMinor,
    roadTenthsKm: price.roadTenthsKm, currency: ctx.city.currency, tariffVersion: ctx.tariff.version,
    pickupVersion: ctx.pickup.version, dropoffFormatted: geo.value.formattedAddress, blockers: ctx.blockers,
  };
}
