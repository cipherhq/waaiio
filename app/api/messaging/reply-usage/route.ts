import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { logger } from '@/lib/logger';
import { REPLY_CARD_INFO, replyBanner, replyCardTitle, replyCardLine, replyCardRows, type ReplyStatus } from '@/lib/messaging/reply-warnings';

export const dynamic = 'force-dynamic';

/**
 * GET /api/messaging/reply-usage?businessId=...
 *
 * Fair-use replies (R-D1, R-D2): the shop's free replies this month and the warning banner, for the billing card
 * and the dashboard home. Only the shop's owner (authenticateRequest with business ownership); the numbers come
 * from the service-role reader svc_business_reply_status (M602), never a table grant.
 * `active: false` hides the card: counting is not on, or the shop pays Meta itself (Q9).
 */
export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true });
  if (auth instanceof NextResponse) return auth;

  const { data, error } = await auth.service.rpc('svc_business_reply_status', { p_business_id: auth.businessId });
  if (error) {
    logger.warn('[REPLY-USAGE] Status read failed:', error.message);
    return NextResponse.json({ error: 'Could not load your replies. Please try again.' }, { status: 500 });
  }
  const st = (data ?? null) as ReplyStatus | null;
  if (!st?.active) return NextResponse.json({ active: false });

  return NextResponse.json({
    active: true,
    title: replyCardTitle(st),
    line: replyCardLine(st),
    rows: replyCardRows(st),
    info: REPLY_CARD_INFO,
    banner: replyBanner(st),
    used: st.used ?? 0,
    included: st.included ?? 0,
    resetsAt: st.resets_at ?? null,
  });
}
