/**
 * Rider dispatch slice D, X6 (option A): the platform sign-in link — /m/rider.login/{country}/{code}.
 * Opens Waaiio's own shared WhatsApp number for that country pre-filled "RIDER LOGIN <code>" (F53). Never a
 * shop's number, never a wa.me link on the page. The shared number is looked up when the link is opened
 * (whatsapp_channels, as the bot's channel resolver does), so no stored code is needed. The "." in the path
 * cannot appear in a shop's bot code, so this never hides a shop's /m/{code} link. The code is checked only
 * when the message arrives (bound to the number that started the sign-in), never here.
 */
import { NextRequest, NextResponse } from 'next/server';
import { rateLimit, rejectQueryParams, errorResponse, temporaryRedirect } from '../../../resolve';
import { createServiceClient } from '@/lib/supabase/service';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';

interface RouteContext {
  params: Promise<{ country: string; code: string }>;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const limited = await rateLimit(request);
  if (limited) return limited;
  const rejected = rejectQueryParams(request);
  if (rejected) return rejected;

  const { country, code } = await context.params;
  if (!/^[A-Z]{2}$/.test(country || '') || !/^\d{6}$/.test(code || '')) return errorResponse(400, 'Invalid Link', 'This link is not valid.');
  const db = createServiceClient();
  // Nothing about rider dispatch works while the platform switch is off.
  if (!(await riderDispatchOn(db))) return errorResponse(404, 'Invalid Link', 'This link is not valid.');

  const shared = await new ChannelResolver(db).getSharedChannelForCountry(country, false, true);
  const digits = String(shared?.channel?.phone_number || '').replace(/\D/g, '');
  if (!shared || shared.channel.channel_type !== 'shared' || !/^[1-9]\d{6,14}$/.test(digits)) {
    return errorResponse(503, 'WhatsApp Unavailable', 'Rider sign-in is not available for this country yet.');
  }
  return temporaryRedirect(`https://wa.me/${digits}?text=${encodeURIComponent(`RIDER LOGIN ${code}`)}`);
}
