import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { deliverMerchantNotification } from './delivery';
import { isMerchantNotificationsEnabled, type MerchantNotificationDelivery } from './types';

/**
 * Alert kinds with no #511 database trigger (#1193 Q9 = A). Orders, bookings, reservations,
 * ticket sales, invoice payments, donations and other payments are captured by the #511
 * trigger, so their bot-flow and Stage-3 callers no longer send WhatsApp themselves.
 */
export type InlineMerchantAlertKind =
  | 'subscription_signup' | 'renewal_failed' | 'refund_request'
  | 'new_inquiry' | 'new_queue_checkin' | 'low_stock'
  /** Q17 = A (Owner 2026-11-29): a customer accepting a price is a new order. */
  | 'new_order';

export interface InlineMerchantAlert {
  businessId: string;
  kind: InlineMerchantAlertKind;
  /** One key per business event: a repeat with the same key is never sent or charged twice (F31). */
  eventKey: string;
  title: string;
  reference: string;
  detail: string;
  /** A source row the fence re-checks (status, tenant); defaults to a standalone event. */
  source?: { table: 'orders'; id: string };
}

/**
 * Queue a paid WhatsApp alert (approved utility template, never free text) for the owner's
 * confirmed number and any extra recipient whose box covers it, then try to deliver it now.
 * Anything not delivered now is picked up by the every-minute dispatcher. Never throws.
 */
export async function queueMerchantAlert(db: SupabaseClient, alert: InlineMerchantAlert, options: { deliverNow?: boolean } = {}): Promise<number> {
  if (!isMerchantNotificationsEnabled()) return 0;
  try {
    const { data, error } = await db.rpc('svc_enqueue_merchant_alert', {
      p_business_id: alert.businessId, p_kind: alert.kind,
      p_source_table: alert.source?.table ?? 'alert_events', p_source_id: alert.source?.id ?? null,
      p_event_key: alert.eventKey, p_title: alert.title, p_reference: alert.reference, p_detail: alert.detail,
    });
    if (error) { logger.error('[MERCHANT-ALERT] enqueue failed:', error.message); return 0; }
    const ids = (Array.isArray(data) ? data : []) as string[];
    // Payment webhooks and crons queue only; the every-minute dispatcher sends (no added latency).
    if (options.deliverNow === false) return ids.length;
    for (const id of ids) {
      const claim = await db.rpc('svc_claim_merchant_alert', { p_id: id });
      if (claim.error || !claim.data) continue;
      await deliverMerchantNotification(db, claim.data as MerchantNotificationDelivery)
        .catch(err => logger.error('[MERCHANT-ALERT] inline delivery failed:', (err as Error).message));
    }
    return ids.length;
  } catch (err) {
    logger.error('[MERCHANT-ALERT] queue failed:', (err as Error).message);
    return 0;
  }
}
