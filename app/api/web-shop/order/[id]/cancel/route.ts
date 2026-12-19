import { NextRequest, NextResponse } from 'next/server';
import { prepareManagedCardClosure } from '@/lib/shop/web-bank-card';
import { managedAccess, managedRequestAllowed, bankRpc, managedScope } from '@/lib/shop/web-bank-service';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { hasBearerSecret } from '@/lib/cron-auth';
import { reconcilePayment } from '@/lib/payments/reconcile';
import { classifyProviderCheck, combineChecks, isOrderId, isPastHold, type ProviderCheck } from '../order-view';

/** WS-O5: wait up to 10 seconds for a charge the provider is still processing. */
const IN_FLIGHT_WAIT_MS = 10_000;
const POLL_MS = 2_000;

type CancelBody = { cancelled: boolean; reason: string };

function reply(body: CancelBody, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Ask the provider about every pending payment of the order. Reconcile runs the normal success path on a hit. */
async function checkProvider(supabase: ReturnType<typeof createServiceClient>, paymentIds: string[]): Promise<ProviderCheck> {
  const checks: ProviderCheck[] = [];
  for (const paymentId of paymentIds) {
    try {
      checks.push(classifyProviderCheck(await reconcilePayment(supabase, paymentId, 'cron')));
    } catch (err) {
      logger.warn('[WEB-ORDER-CANCEL] provider check failed', { paymentId, error: (err as Error).message });
      checks.push('error');
    }
  }
  return combineChecks(checks);
}

/**
 * POST /api/web-shop/order/[id]/cancel
 *
 * WS-O5 (customer "Cancel order") and WS-O2 (the 30-minute release, called by the
 * web-order-cleanup Edge Function with `Authorization: Bearer <CRON_SECRET>`).
 *
 * Only a pending web order. The provider is asked first: a charge that landed takes the normal
 * success path and the order is not cancelled; a charge still processing is waited for (10 s);
 * a provider that cannot be read means no cancel. Then `cancel_order_immediate` cancels and
 * restores stock in one transaction, behind its own payment fence (M606).
 * The order UUID is the customer's only credential, as for the order page.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!isOrderId(id)) return reply({ cancelled: false, reason: 'not_found' }, 404);

  const automatic = hasBearerSecret(request, process.env.CRON_SECRET);
  if (!automatic) {
    const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'web-order-cancel'), 5, 60_000);
    if (limited) return limited;
  }
  const reason = automatic ? 'auto_cancel' : 'customer_cancel';

  try {
    const supabase = createServiceClient();
    const access = await managedAccess(supabase, request, id);
    if (access.kind !== 'legacy') {
      // Legacy cron must never close a managed hold; managed expiry has independent authority.
      if (automatic || access.kind === 'denied' || !managedRequestAllowed(request)) return reply({ cancelled: false, reason: 'not_found' }, 404);
      const body = await request.json().catch(() => ({}));
      if (body.revision !== access.status.revision || (access.status.method === 'bank_transfer' && body.noFundsSent !== true)) {
        return reply({ cancelled: false, reason: 'confirmation_required' }, 409);
      }
      if (!(await prepareManagedCardClosure(supabase, access))) return reply({ cancelled: false, reason: 'payment_in_progress' }, 409);
      const result = await bankRpc<{ cancelled?: boolean; error?: string } | null>(supabase, 'customer_decision', {
        ...managedScope(access.tender, access.digest), p_revision: body.revision,
        p_offer: access.status.method === 'bank_transfer' ? access.status.offer_id : null,
        p_action: 'cancel', p_no_funds_sent: access.status.method === 'bank_transfer' ? true : null,
      });
      if (!result?.cancelled) return reply({ cancelled: false, reason: 'not_pending' }, 409);
      const { data: biz } = await supabase.from('businesses').select('name').eq('id', access.tender.business_id).maybeSingle();
      const { fireCustomerOrderCancelled } = await import('@/lib/bot/automation/order-status-automation');
      const { proactiveRuleSender } = await import('@/lib/bot/automation/proactive-sender');
      await fireCustomerOrderCancelled(supabase, access.tender.business_id, biz?.name || '', id, result,
        proactiveRuleSender(supabase, access.tender.business_id));
      return reply({ cancelled: true, reason: 'customer_cancel' });
    }

    const { data: order, error } = await supabase
      .from('orders')
      .select('id, status, channel, business_id, created_at')
      .eq('id', id)
      .eq('channel', 'web')
      .maybeSingle();
    if (error) return reply({ cancelled: false, reason: 'try_again' }, 503);
    if (!order) return reply({ cancelled: false, reason: 'not_found' }, 404);
    if (order.status !== 'pending') return reply({ cancelled: false, reason: 'not_pending' }, 409);
    // The automatic release only ever touches orders past the 30-minute hold.
    if (automatic && !isPastHold(order.created_at as string)) return reply({ cancelled: false, reason: 'within_hold' }, 409);

    const { data: payments, error: payErr } = await supabase
      .from('payments')
      .select('id, status, gateway_reference')
      .eq('order_id', id)
      .eq('business_id', order.business_id);
    if (payErr) return reply({ cancelled: false, reason: 'try_again' }, 503);
    const rows = (payments || []) as Array<{ id: string; status: string; gateway_reference: string | null }>;
    if (rows.some(p => p.status === 'success')) return reply({ cancelled: false, reason: 'payment_found' });

    // No payment row, or a pending row the provider never confirmed (no reference, so the customer
    // was never given a payment page): nothing can have been charged, the order can go.
    const pendingIds = rows.filter(p => p.status === 'pending' && !!p.gateway_reference).map(p => p.id);
    if (pendingIds.length > 0) {
      const deadline = Date.now() + IN_FLIGHT_WAIT_MS;
      let check = await checkProvider(supabase, pendingIds);
      while (check === 'in_flight' && Date.now() + POLL_MS <= deadline) {
        await sleep(POLL_MS);
        check = await checkProvider(supabase, pendingIds);
      }
      if (check === 'paid') return reply({ cancelled: false, reason: 'payment_found' });
      if (check === 'in_flight') return reply({ cancelled: false, reason: 'payment_in_progress' }, 409);
      if (check === 'error') return reply({ cancelled: false, reason: 'try_again' }, 503);
    }

    const { data: result, error: rpcErr } = await supabase.rpc('cancel_order_immediate', {
      p_order_id: id,
      p_reason: reason,
    });
    if (rpcErr) {
      logger.error('[WEB-ORDER-CANCEL] cancel RPC failed', { orderId: id, error: rpcErr.message });
      return reply({ cancelled: false, reason: 'try_again' }, 503);
    }
    const r = (result || {}) as { cancelled?: boolean; reason?: string; stock_restored?: boolean; items_restored?: number };
    if (r.cancelled !== true) {
      // The database's payment fence saw a charge the provider check did not: never cancel over it.
      const why = r.reason === 'has_successful_payment' ? 'payment_found' : 'not_pending';
      return reply({ cancelled: false, reason: why }, why === 'payment_found' ? 200 : 409);
    }

    const { error: logErr } = await supabase.from('web_order_events').insert({
      order_id: id,
      type: reason,
      metadata: { stock_restored: r.stock_restored === true, items_restored: r.items_restored ?? 0 },
    });
    if (logErr) logger.warn('[WEB-ORDER-CANCEL] event log failed', { orderId: id, error: logErr.message });

    // Rules "Order Cancelled" + Sequences "After Cancellation", as for a WhatsApp cancel
    // (Owner 2026-12-17). Only a person's cancel fires them (Owner Q3, 2026-12-14); the
    // 30-minute release is automatic and fires nothing. Never throws.
    if (!automatic) {
      const { data: biz } = await supabase.from('businesses').select('name').eq('id', order.business_id).maybeSingle();
      const { fireCustomerOrderCancelled } = await import('@/lib/bot/automation/order-status-automation');
      const { proactiveRuleSender } = await import('@/lib/bot/automation/proactive-sender');
      await fireCustomerOrderCancelled(supabase, order.business_id, biz?.name || '', id, r,
        proactiveRuleSender(supabase, order.business_id));
    }

    return reply({ cancelled: true, reason });
  } catch (err) {
    logger.error('[WEB-ORDER-CANCEL] error', { orderId: id, error: (err as Error).message });
    return reply({ cancelled: false, reason: 'try_again' }, 500);
  }
}
