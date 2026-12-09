import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpPresent } from '@/lib/admin-step-up-db';
import { REPLY_ADMIN_ROLES, replyAdminDbError } from '@/lib/messaging/reply-admin';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/admin/businesses/[id]/replies/topup  { replies, reason, stepUpId }
 *
 * Gives one shop extra free replies for this month (Q10, O4: 1 to 600 a time). The role check is here: the
 * database function has none. It consumes the step-up (action reply_topup, target the shop, bound to the
 * replies and reason) and writes the audit row in the same transaction. Admin id and session come from the
 * verified admin token, never the body.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: [...REPLY_ADMIN_ROLES] });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  let body: { replies?: unknown; reason?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  if (typeof body.replies !== 'number' || !Number.isInteger(body.replies) || typeof body.reason !== 'string') {
    return NextResponse.json({ error: 'Enter the number of replies and a reason.' }, { status: 400 });
  }

  const { data, error } = await createServiceClient().rpc('svc_add_business_reply_topup', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId, p_business_id: id,
    p_replies: body.replies, p_reason: body.reason, p_step_up_id: body.stepUpId,
  });
  if (error) {
    const mapped = replyAdminDbError(error.message);
    if (mapped) return mapped;
    logger.withContext({ op: 'reply.topup', businessId: id, ...safeLogErrorContext(error) }).error('[REPLIES] Top-up failed');
    return NextResponse.json({ error: 'The free replies were not added. Please try again.' }, { status: 500 });
  }
  return NextResponse.json({ success: true, ...(data as Record<string, unknown>) });
}
