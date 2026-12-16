import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { resolveBusinessRole } from '@/lib/capabilities/resolve-role';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { isPrivateUploadPathFor, signPrivateUpload } from '@/lib/storage/private-uploads';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNED_SECONDS = 600;

/**
 * Plays a chat voice note stored in the private bucket (M634): signs on read.
 * Same access as the chat inbox (/api/chat/list): the owner or an active team
 * member of the business. The message must belong to the business and its stored
 * path must sit in that business's own chat-audio folder. Redirects to a
 * 10-minute signed URL; nothing public is ever stored.
 */
export async function GET(request: NextRequest) {
  const limit = await rateLimitResponseAsync(getRateLimitKey(request, 'chat-audio'), 120, 60_000);
  if (limit) return limit;

  const businessId = request.nextUrl.searchParams.get('businessId') || '';
  const messageId = request.nextUrl.searchParams.get('messageId') || '';
  if (!UUID_RE.test(businessId) || !UUID_RE.test(messageId)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const auth = await authenticateRequest(request);
  if (auth instanceof NextResponse) return auth;
  const { user, service } = auth;

  const role = await resolveBusinessRole(service, businessId, user.id);
  if (!role.ok) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const { data: message } = await service
    .from('chat_messages')
    .select('id, business_id, media_url, media_type')
    .eq('id', messageId)
    .eq('business_id', businessId)
    .maybeSingle();
  if (!message || message.media_type !== 'audio'
    || !isPrivateUploadPathFor(message.media_url, businessId, 'chat-audio')) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const url = await signPrivateUpload(service, message.media_url as string, SIGNED_SECONDS);
  if (!url) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const res = NextResponse.redirect(url, 302);
  res.headers.set('Cache-Control', 'no-store');
  res.headers.set('Referrer-Policy', 'no-referrer');
  return res;
}
