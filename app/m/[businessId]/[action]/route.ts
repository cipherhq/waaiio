import { merchantEntryPrefill } from '@/lib/whatsapp/prefill-messages';
/**
 * Permanent merchant action link — /m/{businessId}/{action}
 *
 * Shared and dedicated routes carry a friendly action and checked routing reference.
 * Attendance remains the web check-in route.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  rateLimit,
  rejectQueryParams,
  resolveBusinessChannel,
  isValidUUID,
  errorResponse,
  temporaryRedirect,
} from '../../resolve';
import { ACTION_CAPABILITY_MAP, canonicalPublicOrigin } from '@/lib/url';

const VALID_ACTIONS = new Set([...Object.keys(ACTION_CAPABILITY_MAP), 'attendance']);

interface RouteContext {
  params: Promise<{ businessId: string; action: string }>;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const limited = await rateLimit(request);
  if (limited) return limited;

  const { businessId, action } = await context.params;

  const normalizedAction = action?.toLowerCase();
  if (!normalizedAction || !VALID_ACTIONS.has(normalizedAction)) {
    return errorResponse(400, 'Invalid Action', 'This action is not recognized.');
  }

  // Attendance: validate UUID + reject query params, then redirect to web checkin
  if (normalizedAction === 'attendance') {
    if (!businessId || !isValidUUID(businessId)) {
      return errorResponse(400, 'Invalid Link', 'This link is not valid.');
    }
    const rejected = rejectQueryParams(request);
    if (rejected) return rejected;
    const origin = canonicalPublicOrigin();
    return temporaryRedirect(`${origin}/checkin/${businessId}`);
  }

  const rejected = rejectQueryParams(request);
  if (rejected) return rejected;

  const result = await resolveBusinessChannel(businessId);
  if (result instanceof NextResponse) return result;

  const capability = ACTION_CAPABILITY_MAP[normalizedAction];

  const prefill = merchantEntryPrefill(result.business, result.channel.channel_type === 'dedicated', capability);
  if (!prefill) return errorResponse(503, 'WhatsApp Unavailable', 'This business routing code is not configured.');
  return temporaryRedirect(`https://wa.me/${result.digits}?text=${encodeURIComponent(prefill)}`);
}
