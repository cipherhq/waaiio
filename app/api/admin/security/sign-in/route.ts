import { type NextRequest } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { adminPreflight, adminRequestIp, adminResponder, readJsonObject } from '@/lib/admin-route';
import { createSecurityEvent } from '@/lib/security/create-security-event';
import { bindSession } from '@/lib/security/session-bind';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { createServiceClient } from '@/lib/supabase/service';

const PLATFORM_ROLES = ['admin', 'support', 'finance', 'operations'];

export async function OPTIONS(request: NextRequest) {
  return adminPreflight(request);
}

/**
 * POST /api/admin/security/sign-in
 * The admin console reports its sign-in steps here so they are logged on the
 * server (security_events):
 *  - { event: 'signed_in' }   after the second step succeeds (needs aal2).
 *    Also records the session, which emails the admin on a new device.
 *  - { event: 'code_failed' } after a wrong sign-in code. The password step
 *    has passed (aal1), so the token is checked here directly.
 */
export async function POST(request: NextRequest) {
  const respond = adminResponder(request);
  const body = await readJsonObject(request);
  const event = body?.event;
  const ip = adminRequestIp(request);
  const userAgent = request.headers.get('user-agent') || 'unknown';

  if (event === 'signed_in') {
    const admin = await requirePlatformAdmin(request);
    if (!admin) return respond({ error: 'Unauthorized' }, 403);
    await createSecurityEvent({
      userId: admin.userId,
      eventType: 'security.admin_sign_in',
      severity: 'info',
      ip: ip ?? undefined,
      userAgent,
      metadata: { role: admin.role },
    });
    await bindSession({
      userId: admin.userId,
      sessionId: admin.sessionId || admin.bearerToken.slice(-32),
      ip: ip || 'unknown',
      userAgent,
      country: request.headers.get('x-vercel-ip-country') || undefined,
      email: admin.email,
      newDeviceEventType: 'security.admin_new_device_sign_in',
    });
    return respond({ logged: true });
  }

  if (event === 'code_failed') {
    const authHeader = request.headers.get('Authorization');
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) return respond({ error: 'Unauthorized' }, 401);
    const { data } = await createServiceClient().auth.getUser(token);
    const user = data?.user;
    if (!user || !PLATFORM_ROLES.includes(String(user.app_metadata?.role))) {
      return respond({ error: 'Unauthorized' }, 403);
    }
    const limited = await rateLimitResponseAsync(`admin-code-failed:${user.id}`, 30, 15 * 60 * 1000);
    if (limited) return limited;
    await createSecurityEvent({
      userId: user.id,
      eventType: 'security.admin_sign_in_code_failed',
      severity: 'warning',
      ip: ip ?? undefined,
      userAgent,
    });
    return respond({ logged: true });
  }

  return respond({ error: 'Unknown event' }, 400);
}
