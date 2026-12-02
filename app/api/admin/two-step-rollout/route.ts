import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logAdminAudit } from '@/lib/admin-audit';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { createServiceClient } from '@/lib/supabase/service';
import { RolloutNobodyReached, clearStartDate, notifiedCount, readStartDate, runRollout } from '@/lib/auth/two-step-rollout';
import { logger } from '@/lib/logger';

/**
 * Two-step rollout (#1175 S21; §3.1 step 11). Admin role only, aal2
 * (requirePlatformAdmin), a single-use step-up bound to the operation
 * ('two_step_rollout', M560), and an audit record written before the change.
 *
 * GET              → the start date (or none) and how many merchants were told.
 * POST start       → send W12 to every merchant with an authenticator who has
 *                    not been told yet, then set the start date (7 days later).
 *                    An existing start date is kept.
 * POST clear       → remove the start date: the code step turns off.
 */

const METHODS = 'GET, POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: adminCorsHeaders(request.headers.get('origin'), METHODS) });
}

export async function GET(request: NextRequest) {
  const cors = adminCorsHeaders(request.headers.get('origin'), METHODS);
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403, headers: cors });
  try {
    const service = createServiceClient();
    const startDate = await readStartDate(service);
    return NextResponse.json(
      { startDate, notified: await notifiedCount(service, startDate) },
      { headers: { ...cors, 'Cache-Control': 'no-store' } },
    );
  } catch {
    return NextResponse.json({ error: 'The rollout status is unavailable right now.' }, { status: 503, headers: cors });
  }
}

export async function POST(request: NextRequest) {
  const cors = adminCorsHeaders(request.headers.get('origin'), METHODS);
  const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers: cors });
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return fail('Unauthorized', 403);

  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return fail('Invalid request', 400); }
  const action = body.action;
  if (action !== 'start' && action !== 'clear') return fail('Invalid action', 400);
  const stepUpId = typeof body.stepUpId === 'string' ? body.stepUpId : '';
  if (!stepUpId) return fail('Step-up required', 403);
  const service = createServiceClient();

  try {
    await consumeStepUp(admin, stepUpId, 'two_step_rollout', 'platform', { action });
    const { error: auditError } = await logAdminAudit({
      actorId: admin.userId,
      action: action === 'start' ? 'two_step_rollout_started' : 'two_step_start_cleared',
      entityType: 'platform_setting', entityId: null,
      details: { key: 'two_step_start_date' },
      ipAddress: request.headers.get('x-real-ip'),
    });
    if (auditError) return fail('The audit record could not be written; nothing was changed.', 500);

    if (action === 'clear') {
      await clearStartDate(service);
      return NextResponse.json({ cleared: true }, { headers: cors });
    }
    const result = await runRollout(service, admin.userId);
    return NextResponse.json(result, { headers: cors });
  } catch (err) {
    if (err instanceof StepUpError) return fail(err.message, 403);
    if (err instanceof RolloutNobodyReached) {
      return fail('No merchant could be reached, so the start date was not set. Check the email and WhatsApp settings, then try again.', 502);
    }
    logger.error('[ADMIN-TWO-STEP-ROLLOUT] Failed');
    return fail('The rollout did not finish. Notices already sent are recorded; run it again to continue.', 500);
  }
}
