/**
 * Waaiio Delivery — the shop's own settings (requirements r3.1 WD-S1, OL4; M603).
 *
 *   GET  ?businessId=…                 the card's state (platform switch, plan, area, pickup, terms)
 *   POST { businessId, action: 'lookup', address }
 *        Server geocode of the typed address (country-restricted) → a candidate to confirm. No database write.
 *   POST { businessId, action: 'submit_pickup', placeId, pinLat?, pinLng?, notes?, phone?, requestReview? }
 *        The server geocodes placeId itself; the browser's coordinates are only the pin, checked against the
 *        server geocode (150 m) and the shop's country inside private.wd_submit_pickup. It waits for approval.
 *   POST { businessId, action: 'set_enabled', enabled, termsVersion? }
 *        Turning on needs the current terms accepted and a pickup location (OL-T2).
 *
 * Every maps call fails closed: with no GOOGLE_MAPS_SERVER_KEY the route answers 503 and writes nothing.
 * Logging rule (WD-S17): no coordinates, addresses or place ids in logs.
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { getMapsProvider } from '@/lib/maps/provider';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

const mapsUnavailable = () => NextResponse.json(
  { error: 'Address search is not available right now.', code: 'maps_unavailable' }, { status: 503 });

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null);

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true });
  if (auth instanceof NextResponse) return auth;
  const { data, error } = await auth.service.rpc('svc_wd_shop_state', { p_business_id: auth.businessId, p_user_id: auth.user.id });
  if (error || !data) {
    logger.withContext({ op: 'waaiio_delivery.shop_state', ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] State read failed');
    return NextResponse.json({ error: 'Could not load Waaiio Delivery.' }, { status: 500 });
  }
  if ((data as { refused?: string }).refused) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json({ state: data }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
  if (auth instanceof NextResponse) return auth;
  const { service, user } = auth;
  const businessId = auth.businessId as string;

  if (body.action === 'lookup' || body.action === 'submit_pickup') {
    // Each one is a paid maps call once the key is on: 20 an hour per shop.
    const limited = await rateLimitResponseAsync(`wd-pickup:${businessId}`, 20, 60 * 60 * 1000);
    if (limited) return limited as NextResponse;
    const provider = getMapsProvider();
    if (!provider) return mapsUnavailable();
    // No paid call for a shop that cannot use Waaiio Delivery (platform switch off, or plan).
    const { data: state, error: stateError } = await service.rpc('svc_wd_shop_state', { p_business_id: businessId, p_user_id: user.id });
    if (stateError || !state) {
      logger.withContext({ op: 'waaiio_delivery.shop_state', ...safeLogErrorContext(stateError) }).error('[WAAIIO-DELIVERY] State read failed');
      return NextResponse.json({ error: 'Could not load Waaiio Delivery.' }, { status: 500 });
    }
    const st = state as Record<string, unknown>;
    if (st.refused || st.platform_enabled !== true || st.plan_ok !== true) {
      return NextResponse.json({ error: 'Waaiio Delivery is not available in your area yet.', code: 'not_available' }, { status: 409 });
    }

    if (body.action === 'lookup') {
      const address = str(body.address, 300);
      if (!address) return NextResponse.json({ error: 'Type the shop address.' }, { status: 400 });
      const { data: biz } = await service.from('businesses').select('country_code').eq('id', businessId).maybeSingle();
      const country = (biz as { country_code?: string | null } | null)?.country_code;
      if (!country) return NextResponse.json({ error: 'Waaiio Delivery is not available in your area yet.', code: 'outside_service_area' }, { status: 409 });
      const geo = await provider.geocodeAddress(address, country);
      if (!geo.ok) {
        return geo.reason === 'not_found'
          ? NextResponse.json({ error: 'We could not find that address. Check it and try again.', code: 'not_found' }, { status: 404 })
          : mapsUnavailable();
      }
      return NextResponse.json({ candidate: {
        placeId: geo.value.placeId, formattedAddress: geo.value.formattedAddress, lat: geo.value.lat, lng: geo.value.lng,
      } });
    }

    const placeId = str(body.placeId, 300);
    if (!placeId) return NextResponse.json({ error: 'Choose your shop address first.' }, { status: 400 });
    const geo = await provider.geocodePlace(placeId);
    if (!geo.ok) {
      return geo.reason === 'not_found'
        ? NextResponse.json({ error: 'We could not find that address. Check it and try again.', code: 'not_found' }, { status: 404 })
        : mapsUnavailable();
    }
    // No pin from the browser = the server's own point.
    const pinLat = num(body.pinLat) ?? geo.value.lat;
    const pinLng = num(body.pinLng) ?? geo.value.lng;
    const { data, error } = await service.rpc('svc_wd_submit_pickup', {
      p_business_id: businessId, p_user_id: user.id, p_place_id: geo.value.placeId ?? placeId,
      p_formatted: geo.value.formattedAddress, p_lat: pinLat, p_lng: pinLng,
      p_notes: typeof body.notes === 'string' ? body.notes : null,
      p_phone: typeof body.phone === 'string' && body.phone.trim() !== '' ? body.phone.trim() : null,
      p_geo_lat: geo.value.lat, p_geo_lng: geo.value.lng, p_geo_country: geo.value.countryCode,
      p_request_review: body.requestReview === true,
    });
    if (error) {
      logger.withContext({ op: 'waaiio_delivery.submit_pickup', ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Pickup submit failed');
      return NextResponse.json({ error: 'Your pickup location was not saved. Please try again.' }, { status: 500 });
    }
    const r = data as { refused?: string; distance_m?: number };
    if (r.refused) return NextResponse.json({ error: r.refused, code: r.refused, distanceM: r.distance_m ?? null }, { status: 409 });
    return NextResponse.json({ pickup: data });
  }

  if (body.action === 'set_enabled') {
    if (typeof body.enabled !== 'boolean') return NextResponse.json({ error: 'enabled must be true or false' }, { status: 400 });
    const terms = body.termsVersion === null || body.termsVersion === undefined ? null
      : Number.isInteger(body.termsVersion) ? body.termsVersion as number : NaN;
    if (Number.isNaN(terms)) return NextResponse.json({ error: 'Invalid terms version' }, { status: 400 });
    const { data, error } = await service.rpc('svc_wd_set_shop', {
      p_business_id: businessId, p_user_id: user.id, p_enabled: body.enabled, p_terms_version: terms,
    });
    if (error) {
      logger.withContext({ op: 'waaiio_delivery.set_shop', ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Shop switch failed');
      return NextResponse.json({ error: 'Your change was not saved. Please try again.' }, { status: 500 });
    }
    const r = data as { refused?: string };
    if (r.refused) return NextResponse.json({ error: r.refused, code: r.refused }, { status: 409 });
    return NextResponse.json({ shop: data });
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
