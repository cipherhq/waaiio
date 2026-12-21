import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { ownNumberOpenFor, ownNumberReply } from '@/lib/channels/own-number-connect';
import { finishAgain } from '@/lib/channels/own-number-again';
import { stepUpSession } from '@/lib/channels/own-number-step-up';
import { logger } from '@/lib/logger';

/**
 * Own number: connect again after leaving (M596, M568).
 *
 * POST { business_id, attempt_id, step_up_id } → { ok: true, channel_id, number }
 *
 * Owner only, and only the owner who started the attempt. Needs an emailed code confirmed for action
 * 'connect_again' on that ready attempt; connecting uses it up. Both switches are checked (environment here, mode
 * by the database too). Afterwards the same steps as a first connect run (lib/channels/after-connect.ts).
 * A lost answer: the page reads the connection again.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: NextRequest) {
  const deadline = Date.now() + 20_000;
  const origin = request.headers.get('origin');
  if (origin && origin !== request.nextUrl.origin) return reply({ error: 'Invalid request' }, 403);
  const body: Record<string, unknown> = await request.json().catch(() => null) ?? {};
  try {
    const supabase = await createClient();
    const db = createServiceClient();
    const session = await stepUpSession(supabase, db);
    if (!session) return ownNumberReply('session_ended');
    const { business_id: businessId, attempt_id: attemptId, step_up_id: stepUpId } = body;
    if (!isUuid(businessId) || !isUuid(attemptId)) return reply({ error: 'Invalid request' }, 400);
    // The database checks the owner again, under lock.
    const shop = await supabase.from('businesses').select('id, name').eq('id', businessId).eq('owner_id', session.ownerId).maybeSingle();
    if (shop.error) throw new Error('shop could not be read');
    if (!shop.data) return ownNumberReply('not_owner');
    if (!isUuid(stepUpId)) return ownNumberReply('step_up_invalid');
    // Both switches: the database checks its own; turning the environment switch off also stops an attempt in flight.
    if (!await ownNumberOpenFor(db, businessId)) return ownNumberReply('mode_off');

    const { data: { user } } = await supabase.auth.getUser();
    const result = await finishAgain(db, { ...session, businessId }, attemptId.toLowerCase(), stepUpId.toLowerCase(),
      shop.data.name, user?.email, deadline, request.signal);
    return 'refused' in result ? ownNumberReply(result.refused) : reply(result);
  } catch {
    logger.error('[OWN-NUMBER] connect again failed');
    return ownNumberReply('failed');
  }
}
