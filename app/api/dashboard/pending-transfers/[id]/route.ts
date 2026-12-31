import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { bankRpc, managedRequestAllowed, uuidPattern } from '@/lib/shop/web-bank-service';
import { classifyManagedTransfer, resumeManagedFulfillment } from '@/lib/shop/web-bank-merchant';
import { createServiceClient } from '@/lib/supabase/service';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import * as Sentry from '@sentry/nextjs';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { sendOrEmail, findCustomerEmail } from '@/lib/channels/send-or-email';
import { businessNotificationEmail } from '@/lib/email/templates';
import { createNotification } from '@/lib/bot/flows/shared/notifications';
import { alreadyPaidOnline, checkOpenLink, REFUSED_BY_DATABASE } from '@/lib/payments/transfer-link-check';
import { confirmDirectTicketPayment } from '@/lib/payments/direct-ticket-confirmation';

/**
 * PATCH /api/dashboard/pending-transfers/[id]
 * Confirm or reject a pending bank transfer.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id: transferId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const { action, reason, business_id, approve_fulfillment } = body;

    if (!action || !['confirm', 'reject'].includes(action)) {
      return NextResponse.json({ error: 'action must be "confirm" or "reject"' }, { status: 400 });
    }
    if (!business_id) {
      return NextResponse.json({ error: 'business_id is required' }, { status: 400 });
    }

    // Verify ownership
    const { data: business } = await supabase
      .from('businesses')
      .select('id, subscription_tier, trial_ends_at, custom_fee_percentage, custom_fee_flat, payout_mode, reseller_id')
      .eq('id', business_id)
      .eq('owner_id', user.id)
      .maybeSingle();

    if (!business) {
      return NextResponse.json({ error: 'Business not found or access denied' }, { status: 403 });
    }

    const service = createServiceClient();

    // Fetch the transfer
    const { data: transfer } = await service
      .from('pending_transfers')
      .select('*')
      .eq('id', transferId)
      .eq('business_id', business_id)
      .maybeSingle();

    if (!transfer) {
      return NextResponse.json({ error: 'Transfer not found' }, { status: 404 });
    }

    const managed = await classifyManagedTransfer(service, business_id, transfer);
    if (managed.kind !== 'legacy') {
      if (!managedRequestAllowed(request) || managed.kind !== 'managed' || !managed.offer.accepted_proof_id || !uuidPattern.test(body.requestId ?? '')
        || body.offerId !== managed.offer.id || body.proofId !== managed.offer.accepted_proof_id || body.revision !== managed.offer.revision
        || (action === 'confirm' && typeof approve_fulfillment !== 'boolean')) {
        return NextResponse.json({ error: 'Review the accepted proof before making a decision' }, { status: 409 });
      }
      const result = await bankRpc<{ resolution: string; payment_id?: string } | null>(service, 'resolve', {
        p_business: business_id, p_order: managed.offer.order_id, p_revision: managed.offer.revision,
        p_offer: managed.offer.id, p_proof: managed.offer.accepted_proof_id, p_owner: user.id, p_request: body.requestId,
        p_action: action, p_approve: action === 'confirm' ? approve_fulfillment : null,
        p_reason: action === 'reject' ? (typeof reason === 'string' ? reason.trim() : '') : null,
      });
      if (!result) return NextResponse.json({ error: 'This proof cannot be resolved. Reload and try again.' }, { status: 409 });
      let finalizationStatus = 'deferred';
      if (action === 'confirm' && approve_fulfillment && result.payment_id) {
        try { finalizationStatus = (await resumeManagedFulfillment(service, result.payment_id)).status; }
        catch { finalizationStatus = 'error'; }
      }
      return NextResponse.json({ success: true, action: result.resolution, paymentId: result.payment_id, finalizationStatus });
    }

    // R3-B9: Already-confirmed order transfer retry — exact fail-closed lookup
    if (transfer.status !== 'pending') {
      if (transfer.status === 'confirmed' && transfer.order_id && action === 'confirm') {
        // Exact fail-closed lookup: all provenance fields required
        const { data: directPayments, error: retryLookupErr } = await service
          .from('payments')
          .select('id, metadata, payment_authority_version')
          .eq('order_id', transfer.order_id)
          .eq('business_id', business_id)
          .eq('gateway', 'direct')
          .eq('status', 'success')
          .not('payment_authority_version', 'is', null);

        if (retryLookupErr) {
          logger.error('[PENDING_TRANSFERS] Retry lookup error:', retryLookupErr.message);
          return NextResponse.json({ error: 'Retry lookup failed' }, { status: 500 });
        }

        // Filter by durable provenance
        const candidates = (directPayments || []).filter((p: any) => {
          const meta = (p.metadata || {}) as Record<string, unknown>;
          return meta._direct_transfer === true && meta.pending_transfer_id === transferId;
        });

        if (candidates.length === 0) {
          return NextResponse.json({ error: 'No matching direct payment found for retry' }, { status: 409 });
        }
        if (candidates.length > 1) {
          logger.error(`[PENDING_TRANSFERS] CRITICAL: Multiple direct payments for transfer ${transferId} — fail closed`);
          Sentry.captureException(new Error(`Multiple direct payments for transfer ${transferId}`), {
            tags: { component: 'pending-transfers', operation: 'retry-lookup' },
          });
          return NextResponse.json({ error: 'Multiple matching payments — contact support' }, { status: 409 });
        }

        const exactPaymentId = candidates[0].id;

        // #736: Fail-closed order status + tenant check before retry finalization.
        // Finding 1: Bind to business_id to prevent cross-tenant retry.
        // Finding 2: Allow retries for approved lifecycle states (confirmed,
        //   processing, shipped, ready, delivered) — these may need Stage 3
        //   notification retry. Block pre-approval and terminal-ineligible states.
        const { data: orderCheck, error: orderCheckErr } = await service
          .from('orders')
          .select('status, business_id')
          .eq('id', transfer.order_id)
          .eq('business_id', business_id)
          .single();

        if (orderCheckErr || !orderCheck) {
          logger.error('[PENDING_TRANSFERS] Retry order lookup failed — fail closed:', orderCheckErr?.message);
          return NextResponse.json({ error: 'Order not found or access denied' }, { status: 500 });
        }

        if (orderCheck.status === 'paid_pending_approval') {
          return NextResponse.json({
            success: true, status: 'confirmed',
            finalization_status: 'deferred',
            message: 'Payment verified. Use Approve to confirm the order.',
          });
        }

        // Explicit allowlist: only post-approval lifecycle states eligible for
        // Stage 2/3 retry. Unknown/future states fail closed.
        const ELIGIBLE_RETRY_STATES = new Set(['confirmed', 'processing', 'shipped', 'ready', 'delivered']);
        if (!ELIGIBLE_RETRY_STATES.has(orderCheck.status)) {
          logger.warn(`[PENDING_TRANSFERS] Retry blocked: order ${transfer.order_id} status=${orderCheck.status}`);
          return NextResponse.json(
            { error: `Order is ${orderCheck.status} — not eligible for retry` },
            { status: 409 },
          );
        }

        let retryFinalizationStatus = 'pending';
        try {
          const { resumeSuccessfulPaymentFinalization } = await import('@/lib/payments/authority');
          const { processSuccessfulPayment } = await import('@/lib/payments/process-success');
          const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
          const lifecycle = await resumeSuccessfulPaymentFinalization(
            service, exactPaymentId,
            (sb, pay) => processSuccessfulPayment(sb, pay),
            (sb, pay, opts) => sendProactiveConfirmation(sb, pay, { logPrefix: '[TRANSFER-RETRY]', exactEntityFamily: opts?.exactEntityFamily }),
          );
          retryFinalizationStatus = lifecycle.status;
          if (lifecycle.status === 'rejected') {
            logger.error(`[PENDING_TRANSFERS] Retry resume returned rejected: ${lifecycle.reason}`);
            Sentry.captureException(new Error(`Direct retry rejected: ${lifecycle.reason}`), {
              tags: { component: 'pending-transfers', operation: 'retry-resume' },
            });
          }
        } catch (resumeErr) {
          logger.error('[PENDING_TRANSFERS] Retry resume error (non-fatal):', resumeErr);
          Sentry.captureException(resumeErr, { tags: { component: 'pending-transfers', operation: 'retry-resume' } });
          retryFinalizationStatus = 'error';
        }
        return NextResponse.json({ success: true, status: 'confirmed', finalization_status: retryFinalizationStatus });
      }

      const paidOnline = action === 'confirm' && transfer.status === 'cancelled' ? await alreadyPaidOnline(service, transfer) : null;
      return NextResponse.json(
        { error: paidOnline ?? `Transfer already ${transfer.status}` },
        { status: 409 },
      );
    }

    // ── Reject ──
    if (action === 'reject') {
      // M393: Order-linked rejection uses atomic RPC (restores stock, cancels order)
      if (transfer.order_id) {
        const { data: rejectResult, error: rejectErr } = await service.rpc('reject_order_transfer_atomic', {
          p_transfer_id: transferId,
          p_order_id: transfer.order_id,
          p_business_id: business_id,
          p_reason: reason || 'merchant_rejected',
        });

        if (rejectErr) {
          logger.error('[PENDING_TRANSFERS] reject_order_transfer_atomic error:', rejectErr.message);
          return NextResponse.json({ error: 'Failed to reject transfer' }, { status: 500 });
        }

        if (!rejectResult?.rejected) {
          return NextResponse.json(
            { error: `Cannot reject: ${rejectResult?.reason || 'unknown'}` },
            { status: 409 },
          );
        }

        // Notify customer — order is cancelled, not just transfer rejected
        if (transfer.customer_phone) {
          try {
            const resolver = new ChannelResolver(service);
            // R28/B5: Exact channel only for new M393 order transfers — no arbitrary fallback
            const transferMeta = (transfer.metadata || {}) as Record<string, unknown>;
            const exactChannelId = transferMeta._inbound_channel_id as string | undefined;
            if (!exactChannelId) {
              logger.error(`[PENDING_TRANSFERS] Order transfer ${transferId} has no exact channel evidence — skipping notification`);
            }
            const resolved = exactChannelId
              // A bank-transfer result may use the shop's left own number inside its receipt window (r5 §6.1).
              ? await resolver.resolveByChannelIdForBusiness(exactChannelId, business_id, { allowRetired: true })
              : null;
            if (resolved) {
              const { data: biz } = await service.from('businesses').select('name').eq('id', business_id).single();
              const bizName = biz?.name || 'the business';
              const rejectionReason = reason || 'No reason provided';
              // A left own number takes no new chats, so it does not invite one (S6a follow-up 2).
              const messageText = `❌ Your bank transfer (Ref: *${transfer.reference_code}*) was not verified by *${bizName}*.\nReason: ${rejectionReason}\n\nYour order has been cancelled.${resolved.retiredPass ? '' : ' Send *Hi* to start a new order.'}`;

              const customerEmail = await findCustomerEmail(service, transfer.customer_phone, business_id);
              await sendOrEmail({
                supabase: service,
                sender: resolved.sender,
                to: transfer.customer_phone,
                text: messageText,
                // #1710: without a category the send guard refuses it (missing_message_category); as expire-transfers (#721).
                messageCategory: 'service',
                billingPurpose: 'bill_sent',
                businessName: bizName,
                alwaysEmail: true,
                email: customerEmail ? {
                  address: customerEmail,
                  subject: `Transfer Not Verified - ${bizName}`,
                  html: businessNotificationEmail({
                    businessName: bizName,
                    title: 'Transfer Not Verified',
                    message: `Your bank transfer (Ref: ${transfer.reference_code}) was not verified.\nReason: ${rejectionReason}\n\nYour order has been cancelled.`,
                    details: { 'Reference': transfer.reference_code, 'Reason': rejectionReason },
                  }).html,
                } : null,
              });
            }
          } catch (notifyErr) {
            logger.error('[PENDING_TRANSFERS] Rejection notification error:', notifyErr);
          }
        }

        return NextResponse.json({ success: true, status: 'rejected' });
      }

      // Non-order rejection: preserve existing behavior
      const { error: rejectErr } = await service
        .from('pending_transfers')
        .update({
          status: 'rejected',
          rejected_reason: reason || null,
        })
        .eq('id', transferId);

      if (rejectErr) {
        logger.error('[PENDING_TRANSFERS] Reject error:', rejectErr.message);
        return NextResponse.json({ error: 'Failed to reject transfer' }, { status: 500 });
      }

      // Notify customer via WhatsApp (with email fallback) that their transfer was rejected
      if (transfer.customer_phone) {
        try {
          const resolver = new ChannelResolver(service);
          const resolved = await resolver.resolveByBusinessId(business_id);
          if (resolved) {
            const { data: biz } = await service
              .from('businesses')
              .select('name')
              .eq('id', business_id)
              .single();
            const bizName = biz?.name || 'the business';
            const rejectionReason = reason || 'No reason provided';
            const messageText = `❌ Your bank transfer (Ref: *${transfer.reference_code}*) was not verified by *${bizName}*.\nReason: ${rejectionReason}\n\nPlease try again or use the online payment link. Send *Hi* to start over.`;

            const customerEmail = await findCustomerEmail(service, transfer.customer_phone, business_id);
            await sendOrEmail({
              supabase: service,
              sender: resolved.sender,
              to: transfer.customer_phone,
              text: messageText,
              // #1710: without a category the send guard refuses it (missing_message_category); as expire-transfers (#721).
              messageCategory: 'service',
              billingPurpose: 'bill_sent',
              businessName: bizName,
              alwaysEmail: true,
              email: customerEmail ? {
                address: customerEmail,
                subject: `Transfer Not Verified - ${bizName}`,
                html: businessNotificationEmail({
                  businessName: bizName,
                  title: 'Transfer Not Verified',
                  message: `Your bank transfer (Ref: ${transfer.reference_code}) was not verified.\nReason: ${rejectionReason}\n\nPlease try again or use the online payment link.`,
                  details: {
                    'Reference': transfer.reference_code,
                    'Reason': rejectionReason,
                  },
                }).html,
              } : null,
            });
          }
        } catch (notifyErr) {
          logger.error('[PENDING_TRANSFERS] Rejection notification error:', notifyErr);
        }
      }

      return NextResponse.json({ success: true, status: 'rejected' });
    }

    // ── Confirm ──

    // M393: Order-linked confirmation uses atomic RPC
    if (transfer.order_id) {
      // M475: 5-arg with explicit approval control. approve_fulfillment must be explicitly provided.
      if (typeof approve_fulfillment !== 'boolean') {
        return NextResponse.json({ error: 'approve_fulfillment (boolean) is required for order transfers' }, { status: 400 });
      }
      const stop = await checkOpenLink(service, transfer);
      if (stop) return NextResponse.json({ error: stop }, { status: 409 });

      // Late payment part 2 (S8): an opposite lock pair with the payment path; retried on deadlock.
      const { rpcWithLockRetry } = await import('@/lib/payments/late-payment-record');
      const { data: confirmResult, error: confirmErr } = await rpcWithLockRetry(service, 'confirm_order_transfer_atomic', {
        p_transfer_id: transferId,
        p_order_id: transfer.order_id,
        p_business_id: business_id,
        p_confirmed_by: user.id,
        p_approve_fulfillment: approve_fulfillment,
      });

      if (confirmErr) {
        const refused = REFUSED_BY_DATABASE[confirmErr.message ?? ''];
        if (refused) return NextResponse.json({ error: refused }, { status: 409 });
        logger.error('[PENDING_TRANSFERS] confirm_order_transfer_atomic error:', confirmErr.message);
        return NextResponse.json({ error: 'Failed to confirm transfer' }, { status: 500 });
      }

      if (!confirmResult?.confirmed) {
        return NextResponse.json(
          { error: await alreadyPaidOnline(service, transfer, confirmResult?.reason) ?? `Cannot confirm: ${confirmResult?.reason || 'unknown'}` },
          { status: 409 },
        );
      }

      // #736 Finding 1: Only run Stage 2→3 when merchant also approves fulfillment.
      // When approve_fulfillment=false, order is paid_pending_approval — defer
      // fulfillment effects and notifications until explicit merchant approval.
      const paymentId = confirmResult.payment_id as string;
      let finalizationStatus = approve_fulfillment ? 'pending' : 'deferred';
      if (approve_fulfillment) {
        try {
          const { resumeSuccessfulPaymentFinalization } = await import('@/lib/payments/authority');
          const { processSuccessfulPayment } = await import('@/lib/payments/process-success');
          const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
          const lifecycle = await resumeSuccessfulPaymentFinalization(
            service, paymentId,
            (sb, pay) => processSuccessfulPayment(sb, pay),
            (sb, pay, opts) => sendProactiveConfirmation(sb, pay, { logPrefix: '[TRANSFER-CONFIRM]', exactEntityFamily: opts?.exactEntityFamily }),
          );
          finalizationStatus = lifecycle.status;
        } catch (resumeErr) {
          logger.error('[PENDING_TRANSFERS] Payment Authority resume error (non-fatal):', resumeErr);
          Sentry.captureException(resumeErr, { tags: { component: 'pending-transfers', operation: 'resume-finalization' } });
          finalizationStatus = 'error';
        }
      }
      // When deferred: the approve route triggers Stage 2→3 after merchant approves.

      return NextResponse.json({ success: true, status: 'confirmed', finalization_status: finalizationStatus });
    }

    // ── M475: Non-order confirmation via atomic RPC ──
    // Replaces inline logic with confirm_nonorder_transfer_atomic which handles:
    // transfer+payment+fee+entity in one PostgreSQL transaction.
    if (typeof approve_fulfillment !== 'boolean') {
      return NextResponse.json({ error: 'approve_fulfillment (boolean) is required' }, { status: 400 });
    }

    const stop = await checkOpenLink(service, transfer);
    if (stop) return NextResponse.json({ error: stop }, { status: 409 });

    const { data: nonOrderResult, error: nonOrderErr } = await service.rpc('confirm_nonorder_transfer_atomic', {
      p_transfer_id: transferId,
      p_business_id: business_id,
      p_confirmed_by: user.id,
      p_approve_fulfillment: approve_fulfillment,
    });

    if (nonOrderErr) {
      const refused = REFUSED_BY_DATABASE[nonOrderErr.message];
      if (refused) return NextResponse.json({ error: refused }, { status: 409 });
      logger.error('[PENDING_TRANSFERS] confirm_nonorder_transfer_atomic error:', nonOrderErr.message);
      return NextResponse.json({ error: 'Failed to confirm transfer' }, { status: 500 });
    }

    if (!nonOrderResult?.confirmed) {
      return NextResponse.json(
        { error: await alreadyPaidOnline(service, transfer, nonOrderResult?.reason) ?? `Cannot confirm: ${nonOrderResult?.reason || 'unknown'}` },
        { status: 409 },
      );
    }

    // #1712: a confirmed ticket booking gets the card-payment confirmation (tickets, then receipt)
    // through the shared Stage 3, instead of the notice below: one confirmation, not two.
    let ticketConfirmed = false;
    if (nonOrderResult.approved === true && transfer.booking_id) {
      const { data: bookedFlow, error: flowErr } = await service
        .from('bookings').select('flow_type').eq('id', transfer.booking_id).eq('business_id', business_id).maybeSingle();
      if (flowErr) logger.error('[PENDING_TRANSFERS] Booking flow lookup failed:', flowErr.message);
      ticketConfirmed = bookedFlow?.flow_type === 'ticketing';
    }
    if (ticketConfirmed) {
      await confirmDirectTicketPayment(service, nonOrderResult.payment_id as string, '[TRANSFER-TICKETS]');
    }

    // Notify customer via WhatsApp (with email fallback)
    if (transfer.customer_phone && !ticketConfirmed) {
      try {
        const resolver = new ChannelResolver(service);
        const resolved = await resolver.resolveByBusinessId(business_id);
        if (resolved) {
          const { data: biz } = await service
            .from('businesses')
            .select('name, country_code')
            .eq('id', business_id)
            .single();
          const cc = (biz?.country_code || 'NG') as CountryCode;
          const bizName = biz?.name || 'Business';
          const amountFormatted = formatCurrency(transfer.expected_amount / 100, cc);

          // #736: Accurate notification based on approval status
          const approved = nonOrderResult.approved;
          const statusText = approved
            ? 'Your booking is confirmed. Thank you!'
            : 'Your payment has been received. The merchant will review and confirm your booking shortly.';
          const titleText = approved ? 'Booking Confirmed' : 'Payment Received';
          const messageText = `✅ *${titleText}!*\n\n💰 ${amountFormatted}\n🔑 Ref: *${transfer.reference_code}*\n🏢 ${bizName}\n\n${statusText}`;

          const customerEmail = await findCustomerEmail(service, transfer.customer_phone, business_id);
          await sendOrEmail({
            supabase: service,
            sender: resolved.sender,
            to: transfer.customer_phone,
            text: messageText,
            // #1710: without a category the send guard refuses it (missing_message_category).
            // A payment receipt, as the approve route sends for the same payment.
            messageCategory: 'service',
            billingPurpose: 'payment_receipt',
            businessName: bizName,
            alwaysEmail: true,
            email: customerEmail ? {
              address: customerEmail,
              subject: `${titleText} - ${bizName}`,
              html: businessNotificationEmail({
                businessName: bizName,
                title: titleText,
                message: statusText,
                details: {
                  'Amount': amountFormatted,
                  'Reference': transfer.reference_code,
                },
              }).html,
            } : null,
          });
        }
      } catch (notifyErr) {
        logger.error('[PENDING_TRANSFERS] Customer notification error:', notifyErr);
      }
    }

    // #963: an approved service booking sends its after-booking intake form (if any).
    // Non-blocking; only for a confirmed booking, inside the client's 24-hour window.
    if (transfer.booking_id && nonOrderResult.approved) {
      try {
        const { deliverAfterBookingIntake } = await import('@/lib/intake/send');
        await deliverAfterBookingIntake(service, transfer.booking_id);
      } catch (intakeErr) {
        logger.warn('[PENDING_TRANSFERS] Intake form not sent (non-critical):', (intakeErr as Error).message);
      }
    }

    // In-app notification
    const notifBody = approve_fulfillment
      ? `Bank transfer of ${formatCurrency(transfer.expected_amount / 100, 'NG')} confirmed and approved. Ref: ${transfer.reference_code}`
      : `Bank transfer of ${formatCurrency(transfer.expected_amount / 100, 'NG')} payment verified (awaiting approval). Ref: ${transfer.reference_code}`;
    createNotification(service, {
      businessId: business_id,
      bookingId: transfer.booking_id || undefined,
      type: 'transfer_confirmed',
      channel: 'dashboard',
      body: notifBody,
    }).catch(err => logger.error('[PENDING_TRANSFERS] Notification error:', err));

    return NextResponse.json({
      success: true,
      status: 'confirmed',
      approved: approve_fulfillment,
      payment_id: nonOrderResult.payment_id,
    });
  } catch (err) {
    logger.error('[PENDING_TRANSFERS] PATCH error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
