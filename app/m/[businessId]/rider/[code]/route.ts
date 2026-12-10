/**
 * Rider dispatch step 1 (F49, S-W44): a shop's free rider invite link — /m/{businessId}/rider/{code}.
 * Opens the shop's own WhatsApp number (the one its jobs come from) pre-filled with the join text (riderJoinText).
 * New invites use the short /m/{BOTCODE}/r/{code}; this long form stays valid for links already sent.
 * The code is checked only when the message arrives (single use, bound to the invited number), never here.
 */
import { NextRequest, NextResponse } from 'next/server';
import { rateLimit, rejectQueryParams, resolveBusinessChannel, errorResponse, temporaryRedirect } from '../../../resolve';
import { createServiceClient } from '@/lib/supabase/service';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';
import { riderJoinText } from '@/lib/rider-dispatch/ids';

interface RouteContext {
  params: Promise<{ businessId: string; code: string }>;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const limited = await rateLimit(request);
  if (limited) return limited;
  const rejected = rejectQueryParams(request);
  if (rejected) return rejected;

  const { businessId, code } = await context.params;
  if (!/^[a-z2-7]{10}$/.test(code || '')) return errorResponse(400, 'Invalid Link', 'This link is not valid.');
  // Nothing about rider dispatch works while the platform switch is off.
  if (!(await riderDispatchOn(createServiceClient()))) return errorResponse(404, 'Invalid Link', 'This link is not valid.');

  const result = await resolveBusinessChannel(businessId);
  if (result instanceof NextResponse) return result;
  return temporaryRedirect(`https://wa.me/${result.digits}?text=${encodeURIComponent(riderJoinText(result.business.name, code))}`);
}
