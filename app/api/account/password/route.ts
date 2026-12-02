import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { logAdminAudit } from '@/lib/admin-audit';
import { createSecurityEvent } from '@/lib/security/create-security-event';
import { verifyUserPassword, requestIp } from '@/lib/security/verify-password';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

/**
 * POST /api/account/password
 * Change the signed-in user's password. The current password is checked
 * on the server before anything changes, and the audit row is written here.
 *
 * Body: { currentPassword: string, newPassword: string }
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const limited = await rateLimitResponseAsync(`account-password:${user.id}`, 5, 15 * 60 * 1000);
    if (limited) return limited;

    const body = await request.json().catch(() => null) as { currentPassword?: unknown; newPassword?: unknown } | null;
    const currentPassword = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';

    if (!currentPassword) return NextResponse.json({ error: 'Please enter your current password.' }, { status: 400 });
    if (newPassword.length < 6) return NextResponse.json({ error: 'New password must be at least 6 characters.' }, { status: 400 });
    if (!user.email) return NextResponse.json({ error: 'Your account has no email address.' }, { status: 400 });

    const ip = requestIp(request);
    if (!(await verifyUserPassword(user.email, currentPassword))) {
      await createSecurityEvent({
        userId: user.id,
        eventType: 'security.password_change_rejected',
        severity: 'warning',
        ip: ip ?? undefined,
        userAgent: request.headers.get('user-agent') ?? undefined,
      });
      return NextResponse.json({ error: 'Current password is incorrect.' }, { status: 403 });
    }

    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) return NextResponse.json({ error: error.message || 'Failed to update password.' }, { status: 400 });

    await logAdminAudit({
      actorId: user.id,
      action: 'password_changed',
      entityType: 'profile',
      entityId: user.id,
      ipAddress: ip,
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    logger.error('[ACCOUNT-PASSWORD] Error:', err);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
