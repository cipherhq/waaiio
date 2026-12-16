import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { stepUpPresent } from '@/lib/admin-step-up-db';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import {
  LATE_ADMIN_ACK_ROLES, LATE_ADMIN_WRITE_ROLES, lateAdminDbError, withLockRetry,
} from '@/lib/payments/late-payment-admin';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day as YYYY-MM-DD (2026-02-30 is refused here, not by a database cast error). */
function isCalendarDate(v: string): boolean {
  const m = DATE.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * POST /api/admin/late-payments/[id]  — late payment part 4 (L4), one case.
 *
 * { action: 'hand_close', result: 'money_returned'|'no_action', reference?, refundDate?, reason, stepUpId }  (F32)
 * { action: 'reclassify', newKind: 'late'|'payment_review', reason, stepUpId }                               (S6a)
 * { action: 'correct_custody', custody, providerReference, reason, stepUpId }                                  (F36)
 * { action: 'acknowledge' }                                                                                     (F38)
 *
 * The role check is here: the database functions have none. Each step-up is consumed
 * inside its database function (bound to this case and the exact values), which also
 * writes the history event and the audit row in the same transaction. Admin id and
 * session come from the verified admin token, never the body. Moves no customer money.
 */
export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: adminCorsHeaders(request.headers.get('origin')) });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const cors = adminCorsHeaders(request.headers.get('origin'));
  const withCors = (res: NextResponse) => {
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v as string);
    return res;
  };
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return withCors(NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })); }
  const action = body.action;
  const roles = action === 'acknowledge' ? [...LATE_ADMIN_ACK_ROLES] : [...LATE_ADMIN_WRITE_ROLES];
  const admin = await requirePlatformAdmin(request, { requiredRole: roles });
  if (!admin) return withCors(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  const { id } = await params;
  if (!UUID.test(id)) return withCors(NextResponse.json({ error: 'Not found.' }, { status: 404 }));
  const service = createServiceClient();
  const str = (v: unknown) => (typeof v === 'string' ? v : null);

  let call: () => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;
  if (action === 'acknowledge') {
    call = () => service.rpc('svc_late_payment_acknowledge', {
      p_record_id: id, p_actor: admin.userId, p_role: 'admin', p_business_id: null,
    });
  } else {
    const missing = stepUpPresent(body.stepUpId, admin.sessionId);
    if (missing) return withCors(missing);
    const common = { p_record_id: id, p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId };
    if (action === 'hand_close') {
      const refundDate = str(body.refundDate);
      if (refundDate !== null && !isCalendarDate(refundDate)) {
        return withCors(NextResponse.json({ error: 'Enter the refund date as YYYY-MM-DD.' }, { status: 400 }));
      }
      call = () => service.rpc('svc_late_payment_hand_close', {
        ...common, p_result: str(body.result), p_reference: str(body.reference), p_refund_date: refundDate, p_reason: str(body.reason),
      });
    } else if (action === 'reclassify') {
      call = () => service.rpc('svc_late_payment_reclassify', { ...common, p_new_kind: str(body.newKind), p_reason: str(body.reason) });
    } else if (action === 'correct_custody') {
      call = () => service.rpc('svc_late_payment_correct_custody', {
        ...common, p_custody: str(body.custody), p_provider_reference: str(body.providerReference), p_reason: str(body.reason),
      });
    } else {
      return withCors(NextResponse.json({ error: 'Unknown action' }, { status: 400 }));
    }
  }

  const { data, error } = await withLockRetry(call);
  if (error) {
    const mapped = lateAdminDbError(error.message);
    if (mapped) return withCors(mapped);
    logger.withContext({ op: `late_payment.admin.${String(action)}`, recordId: id, ...safeLogErrorContext(error) })
      .error('[LATE-PAYMENT] Admin action failed');
    return withCors(NextResponse.json({ error: 'Nothing was changed. Please try again.' }, { status: 500 }));
  }
  return withCors(NextResponse.json({ success: true, ...(data as Record<string, unknown>) }));
}
