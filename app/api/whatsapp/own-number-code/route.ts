import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { ownNumberReply } from '@/lib/channels/own-number-connect';
import { confirmStepUpCode, isStepUpAction, sendStepUpCode, stepUpSession } from '@/lib/channels/own-number-step-up';
import { logger } from '@/lib/logger';

/**
 * Emailed code before connecting again, changing or leaving an own number (M568).
 *
 * POST { step: 'send', business_id, action, target_id }      → { step_up_id, email (masked) }
 * POST { step: 'confirm', business_id, step_up_id, code }    → { confirmed: true }
 *
 * Owner only. The address never comes from the request, and the code never leaves by this route. A confirmed
 * code does nothing by itself: the action uses it up.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin');
  if (origin && origin !== request.nextUrl.origin) return reply({ error: 'Invalid request' }, 403);
  const body: Record<string, unknown> = await request.json().catch(() => null) ?? {};
  const { step, business_id: businessId, action, target_id: targetId, step_up_id: stepUpId, code } = body;

  try {
    const supabase = await createClient();
    const db = createServiceClient();
    const session = await stepUpSession(supabase, db);
    if (!session) return reply({ error: 'Unauthorized' }, 401);
    if (!isUuid(businessId)) return reply({ error: 'Invalid request' }, 400);

    // The database checks the owner again, under lock.
    const shop = await supabase.from('businesses').select('id').eq('id', businessId).eq('owner_id', session.ownerId).maybeSingle();
    if (shop.error) throw new Error('shop could not be read');
    if (!shop.data) return ownNumberReply('not_owner');
    const who = { ...session, businessId };

    if (step === 'send' && isStepUpAction(action) && isUuid(targetId)) {
      const sent = await sendStepUpCode(db, who, action, targetId);
      return 'refused' in sent ? ownNumberReply(sent.refused) : reply({ step_up_id: sent.id, email: sent.email });
    }
    if (step === 'confirm') {
      if (!isUuid(stepUpId) || typeof code !== 'string' || !/^\d{6}$/.test(code)) return ownNumberReply('step_up_invalid');
      const result = await confirmStepUpCode(db, who, stepUpId.toLowerCase(), code);
      return result === true ? reply({ confirmed: true }) : ownNumberReply(result);
    }
    return reply({ error: 'Invalid request' }, 400);
  } catch {
    logger.error('[OWN-NUMBER] emailed code request failed');
    return ownNumberReply('failed');
  }
}
