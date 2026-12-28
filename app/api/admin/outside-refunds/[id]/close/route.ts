import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { btrimSpaces, stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { OUTSIDE_REFUND_REFUSAL_WORDS } from '@/lib/payments/outside-refund-admin';
import { UUID_RE } from '@/lib/admin-route';

export const dynamic = 'force-dynamic';

/**
 * POST /api/admin/outside-refunds/[id]/close  { stepUpId, reason }
 *
 * "Close — not a refund" for a reported provider event, taxed included (chargeback
 * pickup F12, F14, S4). The hold ends. The database function (M572
 * close_outside_refund) trims the reason, consumes the step-up
 * (refund_outside_close, bound to {"reason":<trimmed>}) and writes the audit row.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID_RE.test(id)) return NextResponse.json({ error: OUTSIDE_REFUND_REFUSAL_WORDS.outside_refund_not_found, code: 'outside_refund_invalid_id' }, { status: 400 });
  let body: { stepUpId?: unknown; reason?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const reason = typeof body.reason === 'string' ? body.reason : '';
  const trimmed = btrimSpaces(reason);
  if (trimmed.length < 1 || trimmed.length > 500) {
    return NextResponse.json({ error: OUTSIDE_REFUND_REFUSAL_WORDS.reason_required, code: 'outside_refund_reason_required' }, { status: 400 });
  }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;

  const { data, error } = await createServiceClient().rpc('svc_close_outside_refund', {
    p_event_id: id, p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId, p_reason: reason,
  });
  if (error) {
    const stepUp = stepUpDbError(error.message);
    if (stepUp) return stepUp;
    const known = ['outside_refund_not_found', 'reason_required'].find(code => (error.message || '').includes(code));
    if (known) {
      return NextResponse.json({ error: OUTSIDE_REFUND_REFUSAL_WORDS[known], code: known === 'reason_required' ? 'outside_refund_reason_required' : known },
        { status: known === 'reason_required' ? 400 : 404 });
    }
    logger.withContext({ op: 'outside_refund.close', eventId: id, ...safeLogErrorContext(error) }).error('[OUTSIDE-REFUND] Close failed');
    return NextResponse.json({ error: 'The event was not closed. Please try again.' }, { status: 500 });
  }
  const r = (data ?? {}) as { status?: string; reason?: string };
  if (r.status === 'refused') {
    const code = r.reason || 'refused';
    return NextResponse.json({ error: OUTSIDE_REFUND_REFUSAL_WORDS[code] ?? code, code: `outside_refund_${code}` }, { status: 409 });
  }
  return NextResponse.json({ success: true, status: 'closed' });
}
