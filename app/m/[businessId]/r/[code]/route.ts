/**
 * The short rider invite link (Owner 2026-12-10): /m/{BOTCODE}/r/{code}.
 * Opens the shop's own WhatsApp number pre-filled with the join text. Unlike the long /m/{businessId}/rider/{code},
 * it refuses, as an invalid link, a code that is not one of this shop's invites, so a link edited to another
 * shop's bot code never opens that shop's chat. Expiry and the invited number are still checked only when the
 * message arrives (single use, bound to the invited number).
 */
import { NextRequest, NextResponse } from 'next/server';
import { rateLimit, rejectQueryParams, resolveBusinessChannel, errorResponse, temporaryRedirect } from '../../../resolve';
import { createServiceClient } from '@/lib/supabase/service';
import { hashInviteCode, riderDispatchOn } from '@/lib/rider-dispatch/server';
import { riderJoinText } from '@/lib/rider-dispatch/ids';

interface RouteContext {
  params: Promise<{ businessId: string; code: string }>;
}

const invalid = () => errorResponse(400, 'Invalid Link', 'This link is not valid.');

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const limited = await rateLimit(request);
  if (limited) return limited;
  const rejected = rejectQueryParams(request);
  if (rejected) return rejected;

  const { businessId, code: rawCode } = await context.params;
  const code = (rawCode || '').toLowerCase();
  if (!/^[a-z2-7]{10}$/.test(code)) return invalid();
  const service = createServiceClient();
  if (!(await riderDispatchOn(service))) return errorResponse(404, 'Invalid Link', 'This link is not valid.');

  const result = await resolveBusinessChannel(businessId);
  if (result instanceof NextResponse) return result;

  const { data: invite, error } = await service.from('rider_invites').select('id')
    .eq('code_hash', hashInviteCode(code)).eq('business_id', result.business.id).maybeSingle();
  if (error) return errorResponse(500, 'Service Error', 'Unable to open this link. Please try again later.');
  if (!invite) return invalid();

  return temporaryRedirect(`https://wa.me/${result.digits}?text=${encodeURIComponent(riderJoinText(result.business.name, code))}`);
}
