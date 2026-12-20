/**
 * ACC-204 R4: Recovery endpoint for stuck fulfillment notification intents.
 *
 * Finds intents that are reclaimable (pending, no provider_attempted_at,
 * no active lease) and re-dispatches them through the normal claim flow.
 *
 * Internal API token required. Database operations use the server service client.
 */
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { dispatchFulfillmentNotification } from '@/lib/promotions/fulfillment-notification';
import { logger } from '@/lib/logger';
import { hasBearerSecret } from '@/lib/cron-auth';

export async function POST(request: NextRequest) {
  if (!hasBearerSecret(request, process.env.INTERNAL_API_TOKEN)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const service = createServiceClient();
  const body = await request.json().catch(() => ({}));
  const limit = Math.min(Math.max(body.limit || 10, 1), 50);

  // Find recoverable intents via RPC
  const { data: intents, error: findError } = await service.rpc(
    'find_recoverable_notification_intents',
    { p_limit: limit },
  );

  if (findError) {
    logger.error('[RECOVER-NOTIF] RPC error:', findError);
    return NextResponse.json({ error: 'Failed to find recoverable intents' }, { status: 500 });
  }

  if (!intents || intents.length === 0) {
    return NextResponse.json({ recovered: 0, message: 'No recoverable intents found' });
  }

  const results: Array<{ intent_id: string; status: string; wamid?: string }> = [];

  for (const intent of intents) {
    try {
      const dispatchResult = await dispatchFulfillmentNotification(service, {
        id: intent.id,
        redemption_id: intent.redemption_id,
        to_status: intent.to_status,
        campaign_id: intent.campaign_id,
      }, intent.business_id);

      // Truthful reporting: only count as recovered when actually sent
      switch (dispatchResult.outcome) {
        case 'sent':
          results.push({ intent_id: intent.id, status: 'sent', wamid: dispatchResult.wamid });
          break;
        case 'not_claimed':
          results.push({ intent_id: intent.id, status: 'not_claimed' });
          break;
        case 'provider_ambiguous':
          results.push({ intent_id: intent.id, status: 'provider_ambiguous' });
          break;
        case 'provider_failed':
          results.push({ intent_id: intent.id, status: 'provider_failed' });
          break;
        case 'finalization_unresolved':
          results.push({ intent_id: intent.id, status: 'finalization_unresolved', wamid: dispatchResult.wamid });
          break;
        case 'pre_provider_failure':
          results.push({ intent_id: intent.id, status: 'pre_provider_failure' });
          break;
        default:
          results.push({ intent_id: intent.id, status: 'unknown' });
      }
    } catch (err) {
      logger.error('[RECOVER-NOTIF] Dispatch error for intent', intent.id, err);
      results.push({ intent_id: intent.id, status: 'error' });
    }
  }

  return NextResponse.json({
    recovered: results.filter(r => r.status === 'sent').length,
    total: results.length,
    results,
  });
}
