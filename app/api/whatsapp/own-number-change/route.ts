import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { ownNumberOpenFor, ownNumberReply } from '@/lib/channels/own-number-connect';
import { cancelChange, finishChange } from '@/lib/channels/own-number-change';
import { stepUpSession } from '@/lib/channels/own-number-step-up';
import { logger } from '@/lib/logger';

/**
 * Own number S7c: finish or give up a change of number (M596, M569).
 *
 * POST { step: 'finish', business_id, attempt_id, step_up_id } → { ok: true, channel_id, number }
 * POST { step: 'cancel', business_id, attempt_id }             → { cancelled: boolean }
 *
 * Owner only, and only the owner who started the change. Finish needs an emailed code confirmed for action
 * 'change' on that attempt (M568); the change uses it up. Finish also needs both switches: the database checks its
 * mode; the environment switch is checked here, so turning it off stops a change in flight. Cancel is always allowed.
 * A lost answer: the page reads the change again.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin');
  if (origin && origin !== request.nextUrl.origin) return reply({ error: 'Invalid request' }, 403);
  const body: Record<string, unknown> = await request.json().catch(() => null) ?? {};
  try {
    const supabase = await createClient();
    const db = createServiceClient();
    const session = await stepUpSession(supabase, db);
    if (!session) return ownNumberReply('session_ended');
    const { step, business_id: businessId, attempt_id: attemptId, step_up_id: stepUpId } = body;
    if ((step !== 'finish' && step !== 'cancel') || !isUuid(businessId) || !isUuid(attemptId)) return reply({ error: 'Invalid request' }, 400);
    // The database checks the owner again, under lock.
    const shop = await supabase.from('businesses').select('id, name').eq('id', businessId).eq('owner_id', session.ownerId).maybeSingle();
    if (shop.error) throw new Error('shop could not be read');
    if (!shop.data) return ownNumberReply('not_owner');

    if (step === 'cancel') return reply({ cancelled: await cancelChange(db, businessId, session.ownerId, attemptId.toLowerCase()) });

    if (!isUuid(stepUpId)) return ownNumberReply('step_up_invalid');
    if (!await ownNumberOpenFor(db, businessId)) return ownNumberReply('mode_off');
    const { data: { user } } = await supabase.auth.getUser();
    const result = await finishChange(db, { ...session, businessId }, attemptId.toLowerCase(), stepUpId.toLowerCase(),
      shop.data.name, user?.email);
    return 'refused' in result ? ownNumberReply(result.refused) : reply(result);
  } catch {
    logger.error('[OWN-NUMBER] change failed');
    return ownNumberReply('failed');
  }
}
