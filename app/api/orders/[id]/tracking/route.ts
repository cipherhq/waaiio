import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { prepareOrderStatusNotice, revalidateOrderStatusNotice, canSendOrderStatusText, type PreparedOrderStatusNotice } from '@/lib/channels/order-status-template';
import { isAcceptedWhatsAppSend } from '@/lib/channels/single-attempt-send';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { POD_STATUS_REFUSED_MESSAGE } from '@/lib/orders/pay-on-delivery';

/**
 * PATCH /api/orders/[id]/tracking
 *
 * Atomic tracking mutation with audit log and durable notification intent.
 * The tracking edit commits atomically (RPC) and notification failure
 * does NOT roll back the committed tracking change.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const rateLimit = await rateLimitResponseAsync(
      getRateLimitKey(request, 'order-tracking-edit'),
      30,
      60_000,
    );
    if (rateLimit) return rateLimit;

    const { id: orderId } = await params;
    const body = await request.json();
    const { businessId, carrier, trackingNumber, notifyCustomer } = body;

    if (!orderId || !businessId) {
      return NextResponse.json(
        { error: 'orderId (path) and businessId (body) required' },
        { status: 400 },
      );
    }

    // ── Input length validation ──
    const MAX_TRACKING_FIELD_LENGTH = 200;
    if (carrier && typeof carrier === 'string' && carrier.length > MAX_TRACKING_FIELD_LENGTH) {
      return NextResponse.json(
        { error: 'carrier exceeds maximum length of 200 characters' },
        { status: 400 },
      );
    }
    if (trackingNumber && typeof trackingNumber === 'string' && trackingNumber.length > MAX_TRACKING_FIELD_LENGTH) {
      return NextResponse.json(
        { error: 'trackingNumber exceeds maximum length of 200 characters' },
        { status: 400 },
      );
    }

    // ── Auth: verify user owns the business ──
    const authSupabase = await createClient();
    const {
      data: { user },
    } = await authSupabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const service = createServiceClient();

    // ── Capability enforcement: ordering/manage_existing ──
    const guard = await requireCapability(authSupabase, service, {
      businessId,
      userId: user.id,
      capability: 'ordering',
      action: 'manage_existing',
    });
    if (!guard.allowed) {
      return NextResponse.json(guard.denial, { status: guard.status });
    }

    // ── Atomic tracking mutation via RPC ──
    const { data: rpcResult, error: rpcError } = await service.rpc(
      'update_order_tracking',
      {
        p_order_id: orderId,
        p_business_id: businessId,
        p_user_id: user.id,
        p_carrier: carrier || null,
        p_tracking_number: trackingNumber || null,
        p_notify_customer: notifyCustomer === true,
      },
    );

    if (rpcError) {
      logger.error('[TRACKING-EDIT] RPC error:', rpcError);
      return NextResponse.json(
        { error: 'Failed to update tracking' },
        { status: 500 },
      );
    }

    const result = rpcResult as {
      success: boolean;
      error?: string;
      detail?: string;
      no_op?: boolean;
      revision?: number;
      notification_id?: string;
      pending_notification?: boolean;
      shipped_at?: string;
    };

    if (!result.success) {
      const statusMap: Record<string, number> = {
        order_not_found: 404,
        access_denied: 403,
        invalid_order_status: 422,
        payment_due_unpaid: 409,
      };
      const httpStatus = statusMap[result.error ?? ''] ?? 400;
      return NextResponse.json(
        { error: result.error, detail: result.error === 'payment_due_unpaid' ? POD_STATUS_REFUSED_MESSAGE : result.detail },
        { status: httpStatus },
      );
    }

    // ── Notification dispatch (fire-and-forget relative to tracking edit) ──
    let notificationStatus: 'not_requested' | 'sent' | 'failed' | 'indeterminate' | 'preflight_failed' =
      'not_requested';
    let providerMessageId: string | undefined;

    let notificationId = result.notification_id;
    // M606 returns a pending notification for a same-revision no-op, but an
    // expired claiming lease is recovered by the existing M360 claim RPC.
    // Only the same authorized no-op notification may be recovered here.
    if (!notificationId && result.no_op === true && notifyCustomer === true && Number.isSafeInteger(result.revision)) {
      const { data: expired, error } = await service.from('order_tracking_notifications')
        .select('id').eq('business_id', businessId).eq('order_id', orderId)
        .eq('revision', result.revision).eq('status', 'claiming')
        .lt('lease_expires_at', new Date().toISOString()).maybeSingle();
      if (error) notificationStatus = 'preflight_failed';
      else if (expired?.id) notificationId = expired.id;
    }
    if (notificationId && Number.isSafeInteger(result.revision)) {
      notificationStatus = await dispatchTrackingNotification(
        service,
        orderId,
        businessId,
        notificationId,
        result.revision!,
        carrier || null,
        trackingNumber || null,
      );
    } else if (notificationId) notificationStatus = 'preflight_failed';

    return NextResponse.json({
      success: true,
      no_op: result.no_op ?? false,
      revision: result.revision,
      shipped_at: result.shipped_at,
      notification: {
        status: notificationStatus,
        provider_message_id: providerMessageId,
      },
    });
  } catch (error) {
    logger.error('[TRACKING-EDIT] Unexpected error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 },
    );
  }
}

/**
 * Preflight data needed before crossing the dispatch barrier.
 * All DB lookups, phone validation, channel resolution, and message
 * construction happen here — before any provider API call.
 */
interface NotificationPreflight {
  message: string;
  prepared: PreparedOrderStatusNotice;
}

/**
 * Performs all non-provider preflight work for a tracking notification.
 * Returns null if any preflight step fails (safely retryable).
 */
async function performNotificationPreflight(
  service: ReturnType<typeof createServiceClient>,
  orderId: string,
  businessId: string,
  revision: number,
  carrier: string | null,
  trackingNumber: string | null,
): Promise<{ data: NotificationPreflight } | { error: string }> {
  const prepared = await prepareOrderStatusNotice(service, { orderId, businessId, status: 'shipped',
    tracking: { revision, carrier, trackingNumber } });
  if (!prepared || (prepared.sender.sendTemplate && !prepared.template)) return { error: 'Order notification could not be verified' };
  if (!prepared.template && !await canSendOrderStatusText(service, prepared)) return { error: 'Order notification service window unavailable' };
  let message = `Your order *${prepared.reference}* from *${prepared.businessName}* has updated tracking!`;
  if (carrier) {
    message += `\n\nCarrier: ${carrier}`;
  }
  if (trackingNumber) {
    message += `\nTracking: ${trackingNumber}`;
  }

  return {
    data: { message, prepared },
  };
}

/**
 * Dispatches a tracking notification through the claim/dispatch/send/outcome
 * lifecycle. Notification failure does NOT roll back the tracking edit.
 *
 * Dispatch barrier contract:
 * - ALL preflight (DB lookups, phone validation, channel resolution, message
 *   construction) completes BEFORE crossing the barrier
 * - After the barrier, exactly ONE provider API call is made (no retry, no fallback)
 * - Ambiguous outcomes (network error, 5xx) -> indeterminate, NOT blind resend
 * - Retrying the same revision after dispatched/indeterminate -> zero additional calls
 */
async function dispatchTrackingNotification(
  service: ReturnType<typeof createServiceClient>,
  orderId: string,
  businessId: string,
  notificationId: string,
  revision: number,
  carrier: string | null,
  trackingNumber: string | null,
): Promise<'sent' | 'failed' | 'indeterminate' | 'preflight_failed'> {
  try {
    // ── Step 1: ALL preflight BEFORE any claim/dispatch ──
    const preflight = await performNotificationPreflight(
      service,
      orderId,
      businessId,
      revision,
      carrier,
      trackingNumber,
    );

    if ('error' in preflight) {
      // Deterministic preflight failure — notification row stays in 'pending' (retryable).
      // Do NOT call record_tracking_notification_outcome here: the RPC requires a matching
      // claim_token + status='dispatched', neither of which exist pre-claim.
      // The pending state is the correct durable representation — a later retry can
      // claim and dispatch successfully once the preflight issue is resolved.
      logger.warn('[TRACKING-NOTIF] Preflight failed, notification remains pending:', preflight.error);
      return 'preflight_failed';
    }

    const { message, prepared } = preflight.data;
    const { phone, sender, template } = prepared;

    // ── Step 2: Claim the notification ──
    const { data: claimResult, error: claimError } = await service.rpc(
      'claim_tracking_notification',
      { p_notification_id: notificationId, p_business_id: businessId },
    );

    if (claimError || !(claimResult as { success: boolean })?.success) {
      logger.warn('[TRACKING-NOTIF] Claim failed:', claimError ?? claimResult);
      return 'failed';
    }

    const claimToken = (claimResult as { claim_token: string }).claim_token;

    // Final scoped checks may fail after the claim; leave that lease to the
    // existing recovery path. There has been no emission or dispatch barrier.
    if (!(template ? await revalidateOrderStatusNotice(service, prepared) : await canSendOrderStatusText(service, prepared))) return 'preflight_failed';

    // ── Step 3: Mark dispatched — THIS IS THE DURABLE DISPATCH BARRIER ──
    // After this point: at most ONE provider call, no retry, no fallback
    const { data: dispatchResult, error: dispatchError } = await service.rpc(
      'mark_tracking_notification_dispatched',
      { p_notification_id: notificationId, p_claim_token: claimToken },
    );

    if (dispatchError || !(dispatchResult as { success: boolean })?.success) {
      logger.warn('[TRACKING-NOTIF] Dispatch barrier failed:', dispatchError ?? dispatchResult);
      return 'failed';
    }

    // ── Step 4: Exactly ONE provider API call (no retry, no fallback) ──
    let outcome: 'sent' | 'failed' | 'indeterminate' = 'indeterminate';
    let providerMessageId: string | null = null;
    let errorMessage: string | null = null;

    try {
      // Attempt template send if available — with noRetry to prevent duplicate POSTs
      if (template && sender.sendTemplate) {
        const tmplResult = await sender.sendTemplate({
          to: phone,
          ...template,
          noRetry: true,
        });
        if (isAcceptedWhatsAppSend(tmplResult)) {
          outcome = 'sent';
          providerMessageId = tmplResult.messageId ?? null;
        } else if (tmplResult.success === false) {
          // Template returned definitive failure (no messageId, success=false)
          // Do NOT fall back to text — the template outcome is known
          outcome = 'failed';
          errorMessage = 'Template send returned failure';
        } else {
          errorMessage = 'Template acceptance could not be verified';
        }
      } else {
        // No template support — single-attempt text send
        const textResult = await sender.sendText({
          to: phone,
          text: message,
          messageCategory: 'service',
          noRetry: true,
        });
        if (isAcceptedWhatsAppSend(textResult)) {
          outcome = 'sent';
          providerMessageId = textResult.messageId ?? null;
        } else if (textResult.success === false) {
          outcome = 'failed';
          errorMessage = 'Text send returned failure';
        } else {
          errorMessage = 'Text acceptance could not be verified';
        }
      }
    } catch (err) {
      // Post-dispatch unknown (network error, 5xx, timeout):
      // Record as indeterminate — NO automatic retry, NO text fallback
      outcome = 'indeterminate';
      errorMessage = err instanceof Error ? err.message : String(err);
      logger.error('[TRACKING-NOTIF] Send error (post-dispatch, single attempt):', err);
    }

    // ── Step 5: Record outcome — persistence must positively succeed for truthful reporting ──
    const { data: outcomeData, error: outcomeError } = await service.rpc('record_tracking_notification_outcome', {
      p_notification_id: notificationId,
      p_claim_token: claimToken,
      p_outcome: outcome,
      p_provider_message_id: providerMessageId,
      p_error_message: errorMessage,
    });

    // Require both: no transport error AND positive data.success === true.
    // The SECURITY DEFINER RPC may return {success: false} for a rejected
    // state/claim transition without producing a transport error.
    const persisted = !outcomeError && (outcomeData as Record<string, unknown>)?.success === true;
    if (!persisted) {
      // Outcome not durably committed — row remains dispatched/unknown.
      // Cannot truthfully report 'sent' or 'failed'; surface indeterminate.
      logger.error('[TRACKING-NOTIF] Outcome persistence not confirmed, returning indeterminate:', outcomeError ?? outcomeData);
      return 'indeterminate';
    }

    return outcome;
  } catch (err) {
    logger.error('[TRACKING-NOTIF] Lifecycle error:', err);
    return 'failed';
  }
}
