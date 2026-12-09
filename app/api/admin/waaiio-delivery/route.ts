/**
 * Waaiio Delivery admin (requirements r3.1 §10b PR-1, WD-F40; M603).
 *
 * Roles (existing platform roles, no new ones): the dispatch desk work — pickup approvals and the on-call admin —
 * is admin + operations; tariffs and the calculator add finance; operational settings, the city area and the shop
 * terms are admin only. Every change runs inside a private.wd_* function that checks and audits it; tariff,
 * setting, area and terms changes also consume a step-up bound to the exact values.
 *
 *   GET                                           overview for the admin page
 *   POST { action: 'decide_pickup', locationId, decision: 'approve'|'reject', reason?, overrideReason? }
 *   POST { action: 'set_on_call', cityId, day: 'YYYY-MM-DD', adminUserId|null }
 *   POST { action: 'create_tariff', cityId, tariff, reason, ownerOkRef?, stepUpId }
 *   POST { action: 'set_setting', key, value, reason, ownerOkRef?, stepUpId }
 *   POST { action: 'set_city_area', cityId, centreLat, centreLng, radiusKm, active, reason, ownerOkRef?, stepUpId }
 *   POST { action: 'publish_terms', body, prohibitedItems, ownerOkRef, stepUpId }
 *   POST { action: 'quote', cityId, km, tariff? }               test calculator (no maps call)
 *   POST { action: 'quote', businessId, address }               test calculator (maps; fails closed without a key)
 */
import type { NextRequest } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import type { PlatformAdminRole } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminPreflight, adminResponder, businessNames, readJsonObject, UUID_RE } from '@/lib/admin-route';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { listPlatformAdmins } from '@/scripts/admin-provision';
import { getMapsProvider } from '@/lib/maps/provider';
import { priceDelivery, tariffProblem, type Tariff } from '@/lib/waaiio-delivery/tariff';
import { quoteWaaiioDelivery } from '@/lib/waaiio-delivery/quote';
import { cityAreaDbValues, ownerOk, tariffDbValues, termsItems, trimSpaces } from '@/lib/waaiio-delivery/step-up-params';
import { checkRateLimitAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';
const METHODS = 'GET, POST, OPTIONS';

const DESK: PlatformAdminRole[] = ['admin', 'operations'];
const TARIFFS: PlatformAdminRole[] = ['admin', 'finance'];
const VIEW: PlatformAdminRole[] = ['admin', 'operations', 'finance'];
const ROLE_FOR_ACTION: Record<string, PlatformAdminRole[]> = {
  decide_pickup: DESK, set_on_call: DESK,
  create_tariff: TARIFFS, quote: VIEW,
  set_setting: ['admin'], set_city_area: ['admin'], publish_terms: ['admin'],
};

export async function OPTIONS(request: NextRequest) {
  return adminPreflight(request, METHODS);
}

/** Straight-line distance in metres, for the 1 km profile-mismatch hint on a pending pickup. */
function metresBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = 6371008.8, rad = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * rad) / 2) ** 2
    + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLng - aLng) * rad) / 2) ** 2;
  return Math.round(2 * r * Math.asin(Math.sqrt(h)));
}

export async function GET(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const admin = await requirePlatformAdmin(request, { requiredRole: VIEW });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const service = createServiceClient();
  // Today in Lagos (every city is Africa/Lagos today; on-call days are local dates).
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
  const [cities, tariffs, settings, changes, terms, pending, onCall] = await Promise.all([
    service.from('delivery_cities').select('*').order('name'),
    service.from('delivery_tariffs').select('*').order('version', { ascending: false }),
    service.from('delivery_operational_settings').select('key, value, rule, description, updated_at').order('key'),
    service.from('delivery_operational_setting_changes').select('*').order('created_at', { ascending: false }).limit(50),
    service.from('delivery_shop_terms').select('*').order('version', { ascending: false }).limit(1),
    service.from('business_pickup_locations').select('*').eq('status', 'pending').order('created_at').limit(200),
    service.from('delivery_on_call_admins').select('city_id, day, admin_user_id, set_at').gte('day', today).order('day').limit(120),
  ]);
  const failed = [cities, tariffs, settings, changes, terms, pending, onCall].find(r => r.error);
  if (failed) {
    logger.withContext({ op: 'waaiio_delivery.admin_overview', ...safeLogErrorContext(failed.error) }).error('[WAAIIO-DELIVERY] Overview read failed');
    return reply({ error: 'Could not load Waaiio Delivery.' }, 500);
  }
  type Pending = { business_id: string; lat: number; lng: number } & Record<string, unknown>;
  const pendingRows = (pending.data || []) as Pending[];
  const names = await businessNames(service, pendingRows.map(p => p.business_id));
  const { data: profiles } = pendingRows.length
    ? await service.from('businesses').select('id, latitude, longitude').in('id', pendingRows.map(p => p.business_id))
    : { data: [] };
  const profileById = new Map(((profiles || []) as Array<{ id: string; latitude: number | null; longitude: number | null }>).map(b => [b.id, b]));
  let admins: Array<{ id: string; email: string; role: string }> = [];
  try { admins = await listPlatformAdmins(service); } catch { admins = []; }
  return reply({
    cities: cities.data, tariffs: tariffs.data, settings: settings.data, changes: changes.data,
    terms: (terms.data || [])[0] ?? null, onCall: onCall.data,
    // Pickup approvals and the admin list are desk work: finance only sees tariffs and settings.
    pendingPickups: !DESK.includes(admin.role) ? [] : pendingRows.map(p => {
      const profile = profileById.get(p.business_id);
      const fromProfile = profile?.latitude != null && profile?.longitude != null
        ? metresBetween(Number(profile.latitude), Number(profile.longitude), Number(p.lat), Number(p.lng)) : null;
      return { ...p, business_name: names.get(p.business_id) ?? 'Unknown', profile_distance_m: fromProfile };
    }),
    admins: !DESK.includes(admin.role) ? [] : admins.map(a => ({ id: a.id, email: a.email, role: a.role })),
    role: admin.role,
  });
}

const REFUSAL = /(pickup_decide|tariff|setting|city|terms|on_call)_refused: ([a-z_]+)/;

export async function POST(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const body = await readJsonObject(request);
  if (!body) return reply({ error: 'Invalid JSON' }, 400);
  const action = typeof body.action === 'string' ? body.action : '';
  const roles = ROLE_FOR_ACTION[action];
  if (!roles) return reply({ error: 'Unknown action' }, 400);
  const admin = await requirePlatformAdmin(request, { requiredRole: roles });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const service = createServiceClient();

  if (action === 'quote') return quote(body, service, reply, admin.userId);

  const needsStepUp = ['create_tariff', 'set_setting', 'set_city_area', 'publish_terms'].includes(action);
  if (needsStepUp) {
    const missing = stepUpPresent(body.stepUpId, admin.sessionId);
    if (missing) return missing;
  }
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  const base = { p_admin_id: admin.userId };
  const withStepUp = { ...base, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId };
  let call: { fn: string; args: Record<string, unknown> };
  switch (action) {
    case 'decide_pickup':
      if (typeof body.locationId !== 'string' || !UUID_RE.test(body.locationId)) return reply({ error: 'Invalid location' }, 400);
      call = { fn: 'svc_wd_decide_pickup', args: { ...base, p_location_id: body.locationId, p_decision: text(body.decision),
        p_reason: text(body.reason), p_override_reason: text(body.overrideReason) } };
      break;
    case 'set_on_call':
      if (typeof body.cityId !== 'string' || !UUID_RE.test(body.cityId) || typeof body.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.day)
        || (body.adminUserId !== null && (typeof body.adminUserId !== 'string' || !UUID_RE.test(body.adminUserId)))) {
        return reply({ error: 'Invalid request' }, 400);
      }
      call = { fn: 'svc_wd_set_on_call', args: { ...base, p_city_id: body.cityId, p_day: body.day, p_on_call: body.adminUserId } };
      break;
    case 'create_tariff': {
      const t = body.tariff as Tariff | undefined;
      if (typeof body.cityId !== 'string' || !UUID_RE.test(body.cityId) || !t || typeof t !== 'object') return reply({ error: 'Invalid request' }, 400);
      const problem = tariffProblem(t);
      if (problem) return reply({ error: problem, code: `tariff_${problem}` }, 409);
      call = { fn: 'svc_wd_create_tariff', args: { ...withStepUp, p_city_id: body.cityId,
        p_values: { ...tariffDbValues(t), owner_ok_ref: ownerOk(text(body.ownerOkRef)) },
        p_reason: trimSpaces(text(body.reason) ?? '') } };
      break;
    }
    case 'set_setting':
      if (typeof body.key !== 'string' || (typeof body.value !== 'number' && typeof body.value !== 'boolean')) return reply({ error: 'Invalid request' }, 400);
      call = { fn: 'svc_wd_set_setting', args: { ...withStepUp, p_key: body.key, p_value: body.value,
        p_reason: trimSpaces(text(body.reason) ?? ''), p_owner_ok_ref: text(body.ownerOkRef) } };
      break;
    case 'set_city_area': {
      const [lat, lng, radius] = [body.centreLat, body.centreLng, body.radiusKm].map(Number);
      if (typeof body.cityId !== 'string' || !UUID_RE.test(body.cityId) || ![lat, lng, radius].every(Number.isFinite)
        || typeof body.active !== 'boolean') return reply({ error: 'Invalid request' }, 400);
      const v = cityAreaDbValues({ centreLat: lat, centreLng: lng, radiusKm: radius, active: body.active });
      call = { fn: 'svc_wd_set_city_area', args: { ...withStepUp, p_city_id: body.cityId, p_centre_lat: v.centre_lat,
        p_centre_lng: v.centre_lng, p_radius_km: v.radius_km, p_active: v.active, p_reason: trimSpaces(text(body.reason) ?? ''),
        p_owner_ok_ref: text(body.ownerOkRef) } };
      break;
    }
    case 'publish_terms':
      if (typeof body.body !== 'string' || !Array.isArray(body.prohibitedItems) || !body.prohibitedItems.every(i => typeof i === 'string')) {
        return reply({ error: 'Invalid request' }, 400);
      }
      call = { fn: 'svc_wd_publish_terms', args: { ...withStepUp, p_body: trimSpaces(body.body),
        p_items: termsItems(body.prohibitedItems as string[]), p_owner_ok_ref: text(body.ownerOkRef) ?? '' } };
      break;
    default:
      return reply({ error: 'Unknown action' }, 400);
  }

  const { data, error } = await service.rpc(call.fn, call.args);
  if (error) {
    const stepUp = needsStepUp ? stepUpDbError(error.message) : null;
    if (stepUp) return stepUp;
    const refused = REFUSAL.exec(error.message || '');
    if (refused) return reply({ error: refused[2], code: `${refused[1]}_${refused[2]}` }, refused[2] === 'not_found' ? 404 : 409);
    logger.withContext({ op: `waaiio_delivery.${action}`, ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Admin change failed');
    return reply({ error: 'The change was not saved. Please try again.' }, 500);
  }
  return reply({ success: true, result: data });
}

async function quote(body: Record<string, unknown>, service: ReturnType<typeof createServiceClient>,
  reply: ReturnType<typeof adminResponder>, adminUserId: string) {
  if (typeof body.businessId === 'string') {
    if (!UUID_RE.test(body.businessId) || typeof body.address !== 'string' || body.address.trim() === '') {
      return reply({ error: 'Invalid request' }, 400);
    }
    // Paid maps calls once the key is on: 60 an hour per admin.
    if (!(await checkRateLimitAsync(`wd-admin-quote:${adminUserId}`, 60, 60 * 60 * 1000)).allowed) {
      return reply({ error: 'Too many requests. Try again later.' }, 429);
    }
    const outcome = await quoteWaaiioDelivery(service, getMapsProvider(), body.businessId, body.address.trim().slice(0, 300));
    return reply({ quote: outcome });
  }
  const km = Number(body.km);
  if (!Number.isFinite(km) || km < 0 || km > 1000) return reply({ error: 'Invalid distance' }, 400);
  let tariff = body.tariff as Tariff | undefined;
  if (!tariff) {
    if (typeof body.cityId !== 'string' || !UUID_RE.test(body.cityId)) return reply({ error: 'Invalid request' }, 400);
    const { data, error } = await service.from('delivery_tariffs').select('*').eq('city_id', body.cityId)
      .lte('active_from', new Date().toISOString()).order('version', { ascending: false }).limit(1).maybeSingle();
    if (error || !data) return reply({ error: 'No tariff for this city' }, 404);
    const d = data as Record<string, unknown>;
    tariff = {
      base_fee_minor: Number(d.base_fee_minor), per_km_minor: Number(d.per_km_minor), minimum_fee_minor: Number(d.minimum_fee_minor),
      maximum_fee_minor: d.maximum_fee_minor === null ? null : Number(d.maximum_fee_minor), max_distance_km: Number(d.max_distance_km),
      rounding_step_minor: Number(d.rounding_step_minor), rider_share_bps: Number(d.rider_share_bps), min_rider_pay_minor: Number(d.min_rider_pay_minor),
    };
  }
  const problem = tariffProblem(tariff);
  if (problem) return reply({ error: problem, code: `tariff_${problem}` }, 409);
  return reply({ quote: priceDelivery(tariff, Math.round(km * 1000)) });
}
