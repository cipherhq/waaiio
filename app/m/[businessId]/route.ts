import { merchantEntryPrefill } from '@/lib/whatsapp/prefill-messages';
/**
 * Permanent merchant WhatsApp link — /m/{businessId}
 *
 * Resolves the verified channel and composes a friendly entry message. 302 redirect, no-store, rate-limited.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  rateLimit,
  rejectQueryParams,
  resolveBusinessChannel,
  errorResponse,
  temporaryRedirect,
} from '../resolve';

interface RouteContext {
  params: Promise<{ businessId: string }>;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const limited = await rateLimit(request);
  if (limited) return limited;

  const rejected = rejectQueryParams(request);
  if (rejected) return rejected;

  const { businessId } = await context.params;
  const result = await resolveBusinessChannel(businessId);
  if (result instanceof NextResponse) return result;

  const prefill = merchantEntryPrefill(result.business, result.channel.channel_type === 'dedicated');
  if (!prefill) return errorResponse(503, 'WhatsApp Unavailable', 'This business routing code is not configured.');
  return temporaryRedirect(`https://wa.me/${result.digits}?text=${encodeURIComponent(prefill)}`);
}
