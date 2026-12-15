import { sendPublicWebhook } from './public-destination';
import { decryptWebhookSecret, signWebhookPayload } from './secret';
import type { SupabaseClient } from '@supabase/supabase-js';

export type WebhookEventType =
  | 'booking.created'
  | 'booking.confirmed'
  | 'booking.cancelled'
  | 'booking.completed'
  | 'payment.received'
  | 'payment.failed'
  | 'order.created'
  | 'order.completed'
  | 'customer.checkin'
  | 'customer.created'
  | 'feedback.received'
  | 'loyalty.points_earned'
  | 'chat.escalated'
  | 'ticket.purchased'
  | 'ticket.checked_in'
  | 'event.created'
  | 'event.updated'
  | 'event.cancelled'
  | 'event.sold_out';

interface WebhookEndpoint {
  id: string;
  url: string;
  secret: string | null;
  events: string[];
  is_active: boolean;
  failure_count: number;
}

export async function dispatchWebhook(
  supabase: SupabaseClient,
  businessId: string,
  eventType: WebhookEventType,
  payload: Record<string, unknown>,
): Promise<void> {
  const { data: endpoints } = await supabase
    .from('webhook_endpoints')
    .select('id, url, secret, events, is_active, failure_count')
    .eq('business_id', businessId)
    .eq('is_active', true);

  if (!endpoints || endpoints.length === 0) return;

  const matching = endpoints.filter(
    (ep: WebhookEndpoint) => ep.events.includes(eventType) || ep.events.includes('*'),
  );

  for (const endpoint of matching) {
    const body = JSON.stringify({
      event: eventType,
      timestamp: new Date().toISOString(),
      data: payload,
    });

    let success = false;
    let responseStatus = 0;
    let responseBody = '';

    // Every delivery is signed; an endpoint without a usable secret is never sent to.
    const secret = decryptWebhookSecret(endpoint.secret);
    if (!secret) {
      responseBody = 'Signing secret unavailable; re-create this endpoint';
    } else {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Webhook-Timestamp': timestamp,
        'X-Webhook-Signature': `v1=${signWebhookPayload(secret, timestamp, body)}`,
      };
      try {
        const res = await sendPublicWebhook(endpoint.url, headers, body);
        responseStatus = res.status;
        responseBody = res.text;
        success = res.status >= 200 && res.status < 300;
      } catch (err) {
        responseBody = err instanceof Error ? err.message : 'Unknown error';
      }
    }

    // Log delivery
    await supabase.from('webhook_deliveries').insert({
      endpoint_id: endpoint.id,
      event_type: eventType,
      payload: { event: eventType, data: payload },
      response_status: responseStatus || null,
      response_body: responseBody.slice(0, 2000),
      success,
    });

    // Update endpoint stats
    await supabase
      .from('webhook_endpoints')
      .update({
        last_triggered_at: new Date().toISOString(),
        failure_count: success ? 0 : (endpoint.failure_count ?? 0) + 1,
      })
      .eq('id', endpoint.id);
  }
}
