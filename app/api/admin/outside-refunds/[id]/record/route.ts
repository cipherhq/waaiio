import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { OUTSIDE_REFUND_REFUSAL_WORDS } from '@/lib/payments/outside-refund-admin';
import { UUID_RE } from '@/lib/admin-route';

export const dynamic = 'force-dynamic';

const NOT_SAVED = 'The refund was not recorded. Please try again.';

/**
 * POST /api/admin/outside-refunds/[id]/record  { stepUpId, providerStatus }
 *
 * "Record refund" for a reported, untaxed provider refund or chargeback (chargeback
 * pickup F11, S4). The provider id and amount are the event's own, read here, never
 * taken from the request. The database function (M609 record_outside_refund) checks
 * them again, consumes the step-up (refund_record_outside, bound to {"amount":"x.xx"})
 * and finishes the refund like any other.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID_RE.test(id)) return NextResponse.json({ error: OUTSIDE_REFUND_REFUSAL_WORDS.outside_refund_not_found, code: 'outside_refund_invalid_id' }, { status: 400 });
  let body: { stepUpId?: unknown; providerStatus?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;

  const service = createServiceClient();
  const { data: event, error: readErr } = await service.from('outside_refund_events')
    .select('id, provider_refund_id, amount').eq('id', id).maybeSingle();
  if (readErr) {
    logger.withContext({ op: 'outside_refund.record', eventId: id, ...safeLogErrorContext(readErr) }).error('[OUTSIDE-REFUND] Event read failed');
    return NextResponse.json({ error: NOT_SAVED }, { status: 500 });
  }
  if (!event) return NextResponse.json({ error: OUTSIDE_REFUND_REFUSAL_WORDS.outside_refund_not_found, code: 'outside_refund_not_found' }, { status: 404 });

  const { data, error } = await service.rpc('svc_record_outside_refund', {
    p_event_id: id, p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId,
    p_provider_refund_id: event.provider_refund_id,
    p_provider_status: typeof body.providerStatus === 'string' ? body.providerStatus : null,
    p_provider_amount: Number(event.amount).toFixed(2),
  });
  if (error) {
    const stepUp = stepUpDbError(error.message);
    if (stepUp) return stepUp;
    if ((error.message || '').includes('outside_refund_not_found')) {
      return NextResponse.json({ error: OUTSIDE_REFUND_REFUSAL_WORDS.outside_refund_not_found, code: 'outside_refund_not_found' }, { status: 404 });
    }
    logger.withContext({ op: 'outside_refund.record', eventId: id, ...safeLogErrorContext(error) }).error('[OUTSIDE-REFUND] Record failed');
    return NextResponse.json({ error: NOT_SAVED }, { status: 500 });
  }
  const r = (data ?? {}) as { status?: string; reason?: string; refund_id?: string };
  if (r.status === 'refused') {
    const reason = r.reason || 'refused';
    return NextResponse.json({ error: OUTSIDE_REFUND_REFUSAL_WORDS[reason] ?? reason, code: `outside_refund_${reason}` }, { status: 409 });
  }
  return NextResponse.json({ success: true, status: 'recorded', refundId: r.refund_id ?? null });
}
