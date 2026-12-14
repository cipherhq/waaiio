import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

/**
 * POST /api/notifications/mark-read
 * Marks the business's own dashboard notifications as read (sets read_at, M620).
 *
 * Body: { businessId, ids: string[] } for chosen rows, or { businessId, all: true } for every unread row.
 *
 * Owners have SELECT only on notifications (no UPDATE policy), so the write runs with the service
 * client after authenticateRequest has checked that the signed-in user owns businessId. Every update
 * is scoped to that business_id, so an id from another business is never touched. Rows already read
 * keep their first read_at. status (the delivery state) is never changed.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IDS = 100;

export async function POST(request: NextRequest) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'notifications-mark-read'), 60, 60_000);
    if (rateLimit) return rateLimit;

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    if (typeof body.businessId !== 'string' || !UUID.test(body.businessId)) {
      return NextResponse.json({ error: 'businessId is required' }, { status: 400 });
    }

    const all = body.all === true;
    const ids = body.ids;
    if (!all) {
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS
        || ids.some(id => typeof id !== 'string' || !UUID.test(id))) {
        return NextResponse.json({ error: 'ids must be 1 to 100 notification ids' }, { status: 400 });
      }
    }

    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
    if (auth instanceof NextResponse) return auth;

    let query = auth.service
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('business_id', auth.businessId!)
      .is('read_at', null);
    if (!all) query = query.in('id', ids as string[]);

    const { data, error } = await query.select('id');
    if (error) {
      logger.error('[NOTIFICATIONS] mark-read failed', { message: error.message });
      return NextResponse.json({ error: 'Could not mark as read. Please try again.' }, { status: 500 });
    }

    return NextResponse.json({ updated: (data || []).length });
  } catch (error) {
    logger.error('[NOTIFICATIONS] mark-read error', { message: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
