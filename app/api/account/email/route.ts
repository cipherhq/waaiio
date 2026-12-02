import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { logAdminAudit } from '@/lib/admin-audit';
import { verifyUserPassword, requestIp } from '@/lib/security/verify-password';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * POST /api/account/email
 * Start an email change for the signed-in user. The password is checked on
 * the server, Supabase then sends its confirmation link, and the audit row
 * is written here rather than by the browser.
 *
 * Body: { password: string, newEmail: string }
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const limited = await rateLimitResponseAsync(`account-email:${user.id}`, 5, 15 * 60 * 1000);
    if (limited) return limited;

    const body = await request.json().catch(() => null) as { password?: unknown; newEmail?: unknown; captchaToken?: unknown; forwardCaptchaToken?: unknown } | null;
    const password = typeof body?.password === 'string' ? body.password : '';
    const newEmail = typeof body?.newEmail === 'string' ? body.newEmail.trim() : '';

    if (!password) return NextResponse.json({ error: 'Please enter your password.' }, { status: 400 });
    if (!EMAIL_RE.test(newEmail)) return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 });
    if (!user.email) return NextResponse.json({ error: 'Your account has no email address.' }, { status: 400 });

    const checked = await verifyUserPassword({
      email: user.email,
      password,
      captchaToken: body?.captchaToken,
      forwardCaptchaToken: body?.forwardCaptchaToken,
      headers: request.headers,
      wrongPasswordMessage: 'Incorrect password. Please try again.',
    });
    if (!checked.ok) {
      return NextResponse.json({ error: checked.message, code: checked.code }, { status: checked.status });
    }

    const { error } = await supabase.auth.updateUser({ email: newEmail });
    if (error) return NextResponse.json({ error: error.message || 'Failed to update email.' }, { status: 400 });

    await logAdminAudit({
      actorId: user.id,
      action: 'email_changed',
      entityType: 'profile',
      entityId: user.id,
      details: { new_email: newEmail },
      ipAddress: requestIp(request),
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    logger.error('[ACCOUNT-EMAIL] Error:', err);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
