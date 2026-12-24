/**
 * Waaiio Delivery desk controls (M618, PR-5b; requirements r3.1 WD-F37, §10a): stops, desk alerts, an admin's alert
 * number, and where the Owner report goes.
 *
 *   GET   open and recent stops, the last 50 alerts (the live list), your alert number, the report settings
 *   POST { action: 'stop', code: SC2|SC7|SC8, cityId?, reason }               admin, operations; no step-up (it only stops)
 *        { action: 'clear', stopId, ownerOkRef, reason, stepUpId }           admin; step-up bound to {owner_ok_ref, reason,
 *                                                                            stop_id}; SC1 only once reconciliation matches
 *        { action: 'number_start', phone } | { action: 'number_confirm', code } | { action: 'number_opt', optedIn }
 *                                                                            any admin role, for their own number only; the
 *                                                                            code goes from Waaiio's number (authentication
 *                                                                            template), the database keeps its hash only
 *        { action: 'report_settings', email, sendMinute, timezone, stepUpId } admin; step-up bound to the new values.
 *                                                                            Empty = no email (no default recipient).
 */
import type { NextRequest } from 'next/server';
import { randomInt } from 'node:crypto';
import { requirePlatformAdmin, type PlatformAdminRole } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminPreflight, adminResponder, readJsonObject, UUID_RE } from '@/lib/admin-route';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { isDeskStopCode, normaliseReportSettings } from '@/lib/waaiio-delivery/stops';
import { trimSpaces } from '@/lib/waaiio-delivery/step-up-params';
import { sendPlatformAuthCode } from '@/lib/auth/platform-whatsapp';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';
const METHODS = 'GET, POST, OPTIONS';
const ALL: PlatformAdminRole[] = ['admin', 'operations', 'finance', 'support'];
const DESK: PlatformAdminRole[] = ['admin', 'operations'];
const ADMIN: PlatformAdminRole[] = ['admin'];

export async function OPTIONS(request: NextRequest) {
  return adminPreflight(request, METHODS);
}

export async function GET(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const admin = await requirePlatformAdmin(request, { requiredRole: ALL });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const service = createServiceClient();
  const [stops, alerts, number, settings] = await Promise.all([
    service.from('waaiio_delivery_stops').select('id, code, kind, city_id, reason, started_at, cleared_at, owner_ok_ref, clear_reason')
      .order('started_at', { ascending: false }).limit(30),
    service.from('waaiio_delivery_desk_alerts').select('id, event, job_id, stop_id, details, email_state, created_at')
      .order('created_at', { ascending: false }).limit(50),
    service.rpc('svc_wda_number_get', { p_admin_id: admin.userId }),
    service.rpc('svc_wdo_settings_get'),
  ]);
  const failed = [stops, alerts, number, settings].find(r => r.error);
  if (failed) {
    logger.withContext({ op: 'waaiio_delivery.control.list', ...safeLogErrorContext(failed.error) }).error('[WAAIIO-DELIVERY] Desk controls failed');
    return reply({ error: 'The desk controls could not be loaded.' }, 500);
  }
  const s = (settings.data ?? {}) as { email?: string | null; send_minute?: number | null; timezone?: string | null };
  return reply({
    stops: stops.data, alerts: alerts.data, myNumber: number.data ?? null,
    // The address is shown to admins only; others see whether one is set.
    report: admin.role === 'admin' ? s : { emailSet: !!s.email, send_minute: s.send_minute ?? null, timezone: s.timezone ?? null },
  });
}

export async function POST(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const body = await readJsonObject(request);
  if (!body || typeof body.action !== 'string') return reply({ error: 'Invalid request' }, 400);
  const service = createServiceClient();
  const fail = (op: string, error: { message?: string }) => {
    const stepUp = stepUpDbError(error.message);
    if (stepUp) return stepUp;
    logger.withContext({ op: `waaiio_delivery.control.${op}`, ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Desk control failed');
    return reply({ error: 'The change was not saved. Please try again.' }, 500);
  };
  const answer = (data: unknown) => {
    const r = (data ?? {}) as { ok?: boolean; reason?: string };
    return r.ok ? reply({ success: true, result: r }) : reply({ error: r.reason ?? 'refused', code: r.reason ?? 'refused' }, 409);
  };

  switch (body.action) {
    case 'stop': {
      if (!isDeskStopCode(body.code) || typeof body.reason !== 'string'
        || (body.cityId !== undefined && body.cityId !== null && (typeof body.cityId !== 'string' || !UUID_RE.test(body.cityId)))) {
        return reply({ error: 'Invalid request' }, 400);
      }
      const admin = await requirePlatformAdmin(request, { requiredRole: DESK });
      if (!admin) return reply({ error: 'Unauthorized' }, 403);
      const { data, error } = await service.rpc('svc_wds_desk_stop', { p_admin_id: admin.userId, p_code: body.code,
        p_city_id: (body.cityId as string | null | undefined) ?? null, p_reason: trimSpaces(body.reason) });
      return error ? fail('stop', error) : answer(data);
    }
    case 'clear': {
      if (typeof body.stopId !== 'string' || !UUID_RE.test(body.stopId) || typeof body.ownerOkRef !== 'string' || typeof body.reason !== 'string') {
        return reply({ error: 'Invalid request' }, 400);
      }
      const admin = await requirePlatformAdmin(request, { requiredRole: ADMIN });
      if (!admin) return reply({ error: 'Unauthorized' }, 403);
      const missing = stepUpPresent(body.stepUpId, admin.sessionId);
      if (missing) return missing;
      const { data, error } = await service.rpc('svc_wds_clear', { p_admin_id: admin.userId, p_session_id: admin.sessionId ?? null,
        p_step_up_id: body.stepUpId, p_stop_id: body.stopId, p_owner_ok_ref: trimSpaces(body.ownerOkRef), p_reason: trimSpaces(body.reason) });
      return error ? fail('clear', error) : answer(data);
    }
    case 'number_start': {
      const phone = typeof body.phone === 'string' ? body.phone.replace(/\D/g, '') : '';
      if (!/^[1-9]\d{7,14}$/.test(phone)) return reply({ error: 'Invalid request' }, 400);
      const admin = await requirePlatformAdmin(request, { requiredRole: ALL });
      if (!admin) return reply({ error: 'Unauthorized' }, 403);
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const { data, error } = await service.rpc('svc_wda_number_start', { p_admin_id: admin.userId, p_phone: phone, p_code: code });
      if (error) return fail('number_start', error);
      if (!(data as { ok?: boolean } | null)?.ok) return answer(data);
      if (!(await sendPlatformAuthCode(phone, code))) return reply({ error: 'The code could not be sent to that number.', code: 'send_failed' }, 502);
      return reply({ success: true });
    }
    case 'number_confirm': {
      if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) return reply({ error: 'Invalid request' }, 400);
      const admin = await requirePlatformAdmin(request, { requiredRole: ALL });
      if (!admin) return reply({ error: 'Unauthorized' }, 403);
      const { data, error } = await service.rpc('svc_wda_number_confirm', { p_admin_id: admin.userId, p_code: body.code });
      return error ? fail('number_confirm', error) : answer(data);
    }
    case 'number_opt': {
      if (typeof body.optedIn !== 'boolean') return reply({ error: 'Invalid request' }, 400);
      const admin = await requirePlatformAdmin(request, { requiredRole: ALL });
      if (!admin) return reply({ error: 'Unauthorized' }, 403);
      const { data, error } = await service.rpc('svc_wda_number_opt', { p_admin_id: admin.userId, p_opted_in: body.optedIn });
      return error ? fail('number_opt', error) : answer(data);
    }
    case 'report_settings': {
      const str = (v: unknown) => v === null || v === undefined || typeof v === 'string';
      if (!str(body.email) || !str(body.timezone)
        || !(body.sendMinute === null || body.sendMinute === undefined || (Number.isInteger(body.sendMinute) && (body.sendMinute as number) >= 0
          && (body.sendMinute as number) <= 1439))) {
        return reply({ error: 'Invalid request' }, 400);
      }
      const admin = await requirePlatformAdmin(request, { requiredRole: ADMIN });
      if (!admin) return reply({ error: 'Unauthorized' }, 403);
      const missing = stepUpPresent(body.stepUpId, admin.sessionId);
      if (missing) return missing;
      const n = normaliseReportSettings({ email: (body.email as string | null) ?? null, sendMinute: (body.sendMinute as number | null) ?? null,
        timezone: (body.timezone as string | null) ?? null });
      const { data, error } = await service.rpc('svc_wdo_settings_set', { p_admin_id: admin.userId, p_session_id: admin.sessionId ?? null,
        p_step_up_id: body.stepUpId, p_email: n.email, p_send_minute: n.sendMinute, p_timezone: n.timezone });
      return error ? fail('report_settings', error) : answer(data);
    }
    default:
      return reply({ error: 'Invalid request' }, 400);
  }
}
