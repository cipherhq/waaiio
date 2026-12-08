import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { ownNumberReply } from '@/lib/channels/own-number-connect';
import { leaveOwnNumber, leaveSummary } from '@/lib/channels/own-number-leave';
import { stepUpSession } from '@/lib/channels/own-number-step-up';
import { logger } from '@/lib/logger';

/**
 * Own number S7: leave the shop's own WhatsApp number and go back to Waaiio's shared number (M596).
 *
 * GET  ?business_id=                                  → { channel_id, number, recipients, shared_available }
 * POST { business_id, channel_id, step_up_id }        → { ok: true, transfers, recipients }
 *
 * Owner only. The step_up_id is an emailed code already confirmed for action 'leave' on that number (M568);
 * the leave uses it up. Never stopped by the switch. A lost answer: the page reads the card again.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function owner(businessId: unknown) {
  const supabase = await createClient();
  const db = createServiceClient();
  const session = await stepUpSession(supabase, db);
  if (!session) return { refused: ownNumberReply('session_ended') };
  if (!isUuid(businessId)) return { refused: reply({ error: 'Invalid request' }, 400) };
  // The database checks the owner again, under lock.
  const shop = await supabase.from('businesses').select('id').eq('id', businessId).eq('owner_id', session.ownerId).maybeSingle();
  if (shop.error) throw new Error('shop could not be read');
  if (!shop.data) return { refused: ownNumberReply('not_owner') };
  const { data: { user } } = await supabase.auth.getUser();
  return { db, who: { ...session, businessId }, accountEmail: user?.email };
}

export async function GET(request: NextRequest) {
  try {
    const found = await owner(request.nextUrl.searchParams.get('business_id'));
    if ('refused' in found) return found.refused;
    const summary = await leaveSummary(found.db, found.who.businessId);
    return summary ? reply(summary) : ownNumberReply('not_connected');
  } catch {
    logger.error('[OWN-NUMBER] leave summary failed');
    return ownNumberReply('failed');
  }
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin');
  if (origin && origin !== request.nextUrl.origin) return reply({ error: 'Invalid request' }, 403);
  const body: Record<string, unknown> = await request.json().catch(() => null) ?? {};
  try {
    const found = await owner(body.business_id);
    if ('refused' in found) return found.refused;
    if (!isUuid(body.channel_id) || !isUuid(body.step_up_id)) return ownNumberReply('step_up_invalid');
    const result = await leaveOwnNumber(found.db, found.who, body.channel_id.toLowerCase(), body.step_up_id.toLowerCase(), found.accountEmail);
    return 'refused' in result ? ownNumberReply(result.refused) : reply(result);
  } catch {
    logger.error('[OWN-NUMBER] leave failed');
    return ownNumberReply('failed');
  }
}
