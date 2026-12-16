/**
 * Waaiio Delivery PR-6 (M624, WD-F55, T-W22): a transfer event from the rider-payout Paystack account (its signature
 * was already checked with PAYSTACK_RIDER_PAYOUT_SECRET_KEY by the caller). Applied once per event through
 * private.wdp_apply_result: `paid` only on transfer.success; failed releases the float and schedules the retry;
 * reversed credits the float and goes back to a desk check. Never touches business_payouts.
 *
 * Answers: 200 when applied, already applied, or not a rider payout (Paystack stops retrying); 500 only when the
 * database could not save the result (Paystack retries, and the event id makes the retry safe).
 */
import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { applyResult } from './worker';

const REF = /^rdrpay_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_[0-9]{1,2}$/;
const EVENTS: Record<string, 'success' | 'failed' | 'reversed'> = {
  'transfer.success': 'success', 'transfer.failed': 'failed', 'transfer.reversed': 'reversed',
};

export function isRiderPayoutReference(v: unknown): boolean {
  return typeof v === 'string' && v.startsWith('rdrpay_');
}

export async function handleRiderTransferEvent(db: SupabaseClient, rawBody: string): Promise<NextResponse> {
  let body: any;
  try { body = JSON.parse(rawBody); } catch { return NextResponse.json({ received: true, ignored: 'unreadable' }); }
  const event = EVENTS[String(body?.event ?? '')];
  const data = body?.data ?? {};
  const reference = typeof data.reference === 'string' ? data.reference : '';
  if (!event || !REF.test(reference)) {
    logger.withContext({ op: 'waaiio_delivery.payouts.webhook_ignored' }).warn('[WAAIIO-DELIVERY] Rider-account event ignored');
    return NextResponse.json({ received: true, ignored: 'not_a_rider_payout' });
  }
  const amount = Number(data.amount);
  const r = await applyResult(db, {
    reference, transferCode: typeof data.transfer_code === 'string' ? data.transfer_code.slice(0, 80) : null, event,
    amountMinor: Number.isSafeInteger(amount) ? amount : null, eventId: `webhook:${body.event}:${reference}`, source: 'webhook',
    reason: typeof data.reason === 'string' ? data.reason.slice(0, 200)
      : typeof data.gateway_response === 'string' ? data.gateway_response.slice(0, 200) : null,
  });
  if (!r.ok) return NextResponse.json({ error: 'Not saved' }, { status: 500 });
  return NextResponse.json({ received: true, outcome: r.outcome });
}
