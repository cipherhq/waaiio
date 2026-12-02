import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/logger';
import { logAdminAudit } from '@/lib/admin-audit';

/**
 * POST /api/account/audit
 * Logs a user's privacy-preference change (consent) to admin_audit_logs.
 * Called client-side after the consent save succeeds.
 *
 * Security changes (password, email, two-step) are NOT accepted here: their
 * own server routes (/api/account/password, /email, /mfa) write the audit row,
 * so it cannot be skipped or forged by the browser.
 *
 * Body: { action: string, details?: Record<string, unknown> }
 * Allowed actions: consent_updated
 */

const ALLOWED_ACTIONS = ['consent_updated'];

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { action, details } = body as { action: string; details?: Record<string, unknown> };

    if (!action || !ALLOWED_ACTIONS.includes(action)) {
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    }

    // Use service client to bypass RLS (admin_audit_logs insert requires admin role via RLS)
    await logAdminAudit({
      actorId: user.id,
      action,
      entityType: 'profile',
      entityId: user.id,
      details: details || {},
    });

    return NextResponse.json({ logged: true });
  } catch (error) {
    logger.error('[ACCOUNT-AUDIT] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
