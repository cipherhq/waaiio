import { merchantObjectEntryPrefill } from '@/lib/whatsapp/prefill-messages';
/** Permanent Verify QR link. A well-formed code always reaches the currently
 * assigned business chat; the bot, not this HTTP route, checks the item. */
import { NextRequest, NextResponse } from 'next/server';
import {
  rateLimitVerifyLink,
  rejectQueryParams,
  resolveBusinessChannel,
  errorResponse,
  temporaryRedirect,
} from '../../../resolve';
import { buildVerifyPrefill, parseVerifyLinkCode } from '@/lib/genuine/links';
import { verifyRolloutEnabled } from '@/lib/genuine/service';
import { createServiceClient } from '@/lib/supabase/service';

interface RouteContext {
  params: Promise<{ businessId: string; code: string }>;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const rejected = rejectQueryParams(request);
  if (rejected) return rejected;
  if (!verifyRolloutEnabled()) {
    return errorResponse(503, 'Verify Unavailable', 'Product verification is currently unavailable.');
  }
  const limited = await rateLimitVerifyLink(request);
  if (limited) return limited;

  const { businessId, code } = await context.params;
  const normalizedCode = parseVerifyLinkCode(code);
  if (!normalizedCode) return errorResponse(400, 'Invalid Link', 'This verification link is not valid.');

  // M649's durable rollout state closes the redirect during a pause and on
  // a missing or unavailable migration; no item lookup is performed here.
  try {
    const { data, error } = await createServiceClient().rpc('svc_genuine_rollout_649');
    if (error || data !== true) {
      return errorResponse(503, 'Verify Unavailable', 'Product verification is currently unavailable.');
    }
  } catch {
    return errorResponse(503, 'Verify Unavailable', 'Product verification is currently unavailable.');
  }

  const result = await resolveBusinessChannel(businessId);
  if (result instanceof NextResponse) return result;

  const prefill = buildVerifyPrefill(result.business.bot_code || '', normalizedCode);
  if (!prefill) return errorResponse(503, 'WhatsApp Unavailable', 'This business routing code is not configured.');
  return temporaryRedirect(`https://wa.me/${result.digits}?text=${encodeURIComponent(merchantObjectEntryPrefill(result.business.name, prefill, 'verify'))}`);
}
