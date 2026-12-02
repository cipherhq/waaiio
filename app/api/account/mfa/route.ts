import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { logAdminAudit } from '@/lib/admin-audit';
import { createSecurityEvent } from '@/lib/security/create-security-event';
import { requestIp } from '@/lib/security/verify-password';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

/**
 * POST /api/account/mfa
 * Turn two-step sign-in on or off for the signed-in user.
 *
 * Both actions need a fresh 6-digit code, checked here on the server:
 *  - enable:  confirms the factor the browser just enrolled.
 *  - disable: the code is the step-up; the factor is removed only after it.
 * The audit row is written here, not by the browser.
 *
 * Body: { action: 'enable' | 'disable', factorId: string, code: string }
 * Returns the refreshed session so the browser can adopt it (same pattern
 * as /api/admin/step-up/verify).
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const limited = await rateLimitResponseAsync(`account-mfa:${user.id}`, 10, 15 * 60 * 1000);
    if (limited) return limited;

    const body = await request.json().catch(() => null) as { action?: unknown; factorId?: unknown; code?: unknown } | null;
    const action = body?.action;
    const factorId = typeof body?.factorId === 'string' ? body.factorId : '';
    const code = typeof body?.code === 'string' ? body.code : '';
    if ((action !== 'enable' && action !== 'disable') || !factorId || !/^\d{6}$/.test(code)) {
      return NextResponse.json({ error: 'Enter the 6-digit code from your authenticator app.' }, { status: 400 });
    }

    // The factor must belong to this user, and be verified when disabling.
    const { data: factors, error: listError } = await supabase.auth.mfa.listFactors();
    if (listError) return NextResponse.json({ error: 'Could not check two-step settings.' }, { status: 500 });
    const factor = (factors?.all || []).find(f => f.id === factorId);
    if (!factor || factor.factor_type !== 'totp') return NextResponse.json({ error: 'Two-step method not found.' }, { status: 404 });
    if (action === 'disable' && factor.status !== 'verified') {
      return NextResponse.json({ error: 'Two-step method not found.' }, { status: 404 });
    }

    const ip = requestIp(request);
    const { data: verified, error: verifyError } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
    if (verifyError || !verified) {
      await createSecurityEvent({
        userId: user.id,
        eventType: 'security.mfa_code_rejected',
        severity: 'warning',
        ip: ip ?? undefined,
        userAgent: request.headers.get('user-agent') ?? undefined,
        metadata: { action },
      });
      return NextResponse.json({ error: 'Invalid code. Please try again.' }, { status: 403 });
    }

    if (action === 'disable') {
      const { error: unenrollError } = await supabase.auth.mfa.unenroll({ factorId });
      if (unenrollError) return NextResponse.json({ error: unenrollError.message || 'Failed to turn off two-step sign-in.' }, { status: 400 });
    }

    await logAdminAudit({
      actorId: user.id,
      action: action === 'enable' ? 'mfa_enabled' : 'mfa_disabled',
      entityType: 'profile',
      entityId: user.id,
      details: { factor_type: 'totp' },
      ipAddress: ip,
    });
    if (action === 'disable') {
      await createSecurityEvent({
        userId: user.id,
        eventType: 'security.mfa_disabled',
        severity: 'warning',
        ip: ip ?? undefined,
        userAgent: request.headers.get('user-agent') ?? undefined,
      });
    }

    return NextResponse.json(
      { success: true, session: { access_token: verified.access_token, refresh_token: verified.refresh_token } },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    logger.error('[ACCOUNT-MFA] Error:', err);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
