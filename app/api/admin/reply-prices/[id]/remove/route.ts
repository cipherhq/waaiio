import { NextRequest, NextResponse, after } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpPresent } from '@/lib/admin-step-up-db';
import { REPLY_ADMIN_ROLES, replyAdminDbError } from '@/lib/messaging/reply-admin';
import { logger } from '@/lib/logger';
import { notifyReplyPriceChange } from '@/lib/messaging/reply-price-notice';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/admin/reply-prices/[id]/remove  { reason, stepUpId }
 *
 * Removes one shop's extra-reply price (§18); the country price applies again. The row is kept (never deleted).
 * The role check is here: the database function has none. It consumes the step-up (action reply_rate_remove,
 * target the price row, bound to the reason) and writes the audit row.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: [...REPLY_ADMIN_ROLES] });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  let body: { reason?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  if (typeof body.reason !== 'string') return NextResponse.json({ error: 'Enter a reason.' }, { status: 400 });

  const { data, error } = await createServiceClient().rpc('svc_remove_business_reply_rate', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId, p_override_id: id,
    p_reason: body.reason, p_step_up_id: body.stepUpId,
  });
  if (error) {
    const mapped = replyAdminDbError(error.message);
    if (mapped) return mapped;
    logger.withContext({ op: 'reply.rate_remove', overrideId: id, ...safeLogErrorContext(error) }).error('[REPLIES] Price removal failed');
    return NextResponse.json({ error: 'The price was not removed. Please try again.' }, { status: 500 });
  }
  // O3: the shop is told about the new price at once (the email never blocks or undoes the change).
  const shopId = String((data as { business_id?: string } | null)?.business_id ?? '');
  if (shopId) after(notifyReplyPriceChange(shopId).catch(() => undefined));
  return NextResponse.json({ success: true, ...(data as Record<string, unknown>) });
}
