import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { sendFeedbackReply, MAX_REPLY_LENGTH } from '@/lib/feedback/send-reply';
import { REPLY_ALREADY_SENT, REPLY_IN_PROGRESS, replyFailureText, type ReplyFailure } from '@/lib/feedback/reply-words';
import { logger } from '@/lib/logger';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** HTTP status per reason a reply was not sent: the same as /api/chat/send for the same reason. */
const FAILURE_STATUS: Record<ReplyFailure, number> = {
  not_permitted: 403,
  no_channel: 400,
  window_closed: 409,
  not_messaged_yet: 409,
  reply_limit: 402,
  send_failed: 502,
};

/**
 * POST /api/feedback/reply { businessId, feedbackId, reply }
 * The business owner replies to one feedback entry. The reply is sent to the customer on WhatsApp and
 * the result is recorded on the entry (M621). `delivered` says whether WhatsApp accepted it.
 */
export async function POST(request: NextRequest) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'feedback-reply'), 20, 60_000);
    if (rateLimit) return rateLimit;

    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

    const feedbackId = typeof body.feedbackId === 'string' ? body.feedbackId : '';
    const reply = typeof body.reply === 'string' ? body.reply.trim() : '';
    if (!UUID.test(feedbackId) || !reply) {
      return NextResponse.json({ error: 'businessId, feedbackId and reply are required' }, { status: 400 });
    }
    if (reply.length > MAX_REPLY_LENGTH) {
      return NextResponse.json({ error: `Your reply is too long. Keep it under ${MAX_REPLY_LENGTH} characters.` }, { status: 400 });
    }

    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
    if (auth instanceof NextResponse) return auth;
    const businessId = auth.businessId!;

    const resolver = new ChannelResolver(auth.service);
    const result = await sendFeedbackReply(auth.service, id => resolver.resolveByBusinessId(id), { businessId, feedbackId, reply });

    switch (result.outcome) {
      case 'sent':
        return NextResponse.json({ delivered: true });
      case 'not_found':
        return NextResponse.json({ error: 'Feedback not found' }, { status: 404 });
      case 'already_sent':
        return NextResponse.json({ delivered: false, code: 'already_sent', error: REPLY_ALREADY_SENT }, { status: 409 });
      case 'in_progress':
        return NextResponse.json({ delivered: false, code: 'in_progress', error: REPLY_IN_PROGRESS }, { status: 409 });
      case 'not_sent':
        return NextResponse.json(
          { delivered: false, code: result.failure, error: replyFailureText(result.failure) },
          { status: FAILURE_STATUS[result.failure] },
        );
    }
  } catch (error) {
    logger.error('[FEEDBACK-REPLY] Route error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
