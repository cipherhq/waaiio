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

const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(new Date(v).getTime());

/**
 * POST /api/admin/businesses/[id]/replies/price  { currency, rateMinor, reason, startsAt?, endsAt, stepUpId }
 *
 * Sets one shop's extra-reply price (§18, R-P2): never above the country price (O1), with an end date (O2).
 * The role check is here: the database function has none. It locks the shop, consumes the step-up (action
 * reply_rate_set, target the shop, bound to currency, price, reason and the times in whole seconds) and writes
 * the audit row. Admin id and session come from the verified admin token, never the body.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: [...REPLY_ADMIN_ROLES] });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  let body: { currency?: unknown; rateMinor?: unknown; reason?: unknown; startsAt?: unknown; endsAt?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  if (typeof body.currency !== 'string' || typeof body.rateMinor !== 'number' || !Number.isInteger(body.rateMinor)
    || typeof body.reason !== 'string' || !isTime(body.endsAt) || (body.startsAt != null && !isTime(body.startsAt))) {
    return NextResponse.json({ error: 'Enter the currency, price, reason and end date.' }, { status: 400 });
  }

  const { data, error } = await createServiceClient().rpc('svc_set_business_reply_rate', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId, p_business_id: id,
    p_currency: body.currency, p_rate_minor: body.rateMinor, p_reason: body.reason,
    p_starts_at: body.startsAt ?? null, p_ends_at: body.endsAt, p_step_up_id: body.stepUpId,
  });
  if (error) {
    const mapped = replyAdminDbError(error.message);
    if (mapped) return mapped;
    logger.withContext({ op: 'reply.rate_set', businessId: id, ...safeLogErrorContext(error) }).error('[REPLIES] Price set failed');
    return NextResponse.json({ error: 'The price was not saved. Please try again.' }, { status: 500 });
  }
  // O3: the shop is told about the new price at once (the email never blocks or undoes the change).
  const shopId = id;
  if (shopId) after(notifyReplyPriceChange(shopId).catch(() => undefined));
  return NextResponse.json({ success: true, ...(data as Record<string, unknown>) });
}
