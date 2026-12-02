import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { ownNumberOpenFor, ownNumberReply } from '@/lib/channels/own-number-connect';
import { numberChange, numberChangeReady } from '@/lib/channels/number-change-proof';
import { logger } from '@/lib/logger';

/**
 * POST { business_id } → where the owner's change of number stands (M569):
 *   { state: 'none', connected }   no open change; the own number the shop has now
 *   { state: 'preparing' | 'waiting' | 'ready' | 'ended', attemptId, number, endsAt, returning }
 *
 * Owner only. A change whose message arrived becomes ready here; nothing is connected, changed or sent.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin');
  if (origin && origin !== request.nextUrl.origin) return reply({ error: 'Invalid request' }, 403);
  const body: Record<string, unknown> = await request.json().catch(() => null) ?? {};
  const businessId = body.business_id;

  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    // Signed out meanwhile: the approved "Something went wrong" text (row 11), as the code route does.
    if (!user) return ownNumberReply('session_ended');
    if (typeof businessId !== 'string' || !UUID.test(businessId)) return reply({ error: 'Invalid request' }, 400);
    const shop = await supabase.from('businesses').select('id').eq('id', businessId).eq('owner_id', user.id).maybeSingle();
    if (shop.error) throw new Error('shop could not be read');
    if (!shop.data) return ownNumberReply('not_owner');

    const db = createServiceClient();
    const change = await numberChange(db, businessId, user.id);
    if (change.state === 'none') return reply(change);
    if (!await ownNumberOpenFor(db, businessId)) return ownNumberReply('mode_off');
    if (change.state === 'ready' && !await numberChangeReady(db, change.attemptId, businessId, user.id)) {
      // It ended, or was finished or given up, between the two reads.
      const now = await numberChange(db, businessId, user.id);
      return reply(now.state === 'ready' ? { ...now, state: 'ended' } : now);
    }
    return reply(change);
  } catch {
    logger.error('[OWN-NUMBER] change could not be read');
    return ownNumberReply('failed');
  }
}
