import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireAnyCapability } from '@/lib/capabilities/api-guard';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { fillFlowCopy } from '@/lib/bot/flows/flow-localization';
import { logger } from '@/lib/logger';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { notifyWaitlistOnSlotOpen } from '@/lib/waitlist/auto-notify';
import type { CountryCode } from '@/lib/constants';
import { fireAutomationEvent } from '@/lib/bot/automation/fire-event';
import { proactiveRuleSender } from '@/lib/bot/automation/proactive-sender';

export const maxDuration = 30;

/**
 * PATCH /api/bookings/[id]/status
 * Actions: check_in, check_out, no_show
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const { action, notes, reason, staff_id, notify_customer } = body as {
      action: 'check_in' | 'check_out' | 'no_show' | 'cancel';
      notes?: string;
      reason?: string;
      staff_id?: string;
      notify_customer?: boolean;
    };

    if (!action || !['check_in', 'check_out', 'no_show', 'cancel'].includes(action)) {
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    }

    const service = createServiceClient();

    // Verify booking exists and user owns the business
    const { data: booking } = await service
      .from('bookings')
      .select('id, business_id, service_id, user_id, guest_phone, guest_name, reference_code, date, time, status, total_amount, checked_in_at, checked_out_at, no_show_at, businesses(name, country_code, owner_id, metadata), services:service_id(name)')
      .eq('id', id)
      .single();

    if (!booking) return NextResponse.json({ error: 'Booking not found' }, { status: 404 });

    const biz = booking.businesses as unknown as { name: string; country_code?: string; owner_id: string; metadata?: Record<string, unknown> } | null;
    if (!biz || biz.owner_id !== user.id) {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
    }

    // ── Capability enforcement: appointment OR scheduling / manage_existing ──
    // manage_existing is allowed even when paused (existing obligations)
    const guard = await requireAnyCapability(supabase, service, {
      businessId: booking.business_id, userId: user.id, capabilities: ['appointment', 'scheduling'], action: 'manage_existing',
    });
    if (!guard.allowed) {
      return NextResponse.json(guard.denial, { status: guard.status });
    }

    const now = new Date().toISOString();
    const updateData: Record<string, unknown> = {};
    let customerMessage: string | null = null;
    const cc = (biz.country_code || 'NG') as CountryCode;

    // Resolve customer language for localized notifications
    const l10n = booking.guest_phone
      ? await resolveProactiveLocalization(service, booking.guest_phone, booking.business_id)
      : { language: 'en' as const };

    if (action === 'check_in') {
      if (booking.checked_in_at) {
        return NextResponse.json({ error: 'Already checked in' }, { status: 400 });
      }
      updateData.checked_in_at = now;
      updateData.check_in_notes = notes || null;
      updateData.checked_in_by = staff_id || user.id;
      updateData.status = 'in_progress';

      if (notify_customer !== false) {
        customerMessage = fillFlowCopy(l10n.language, 'notification.checked_in', { businessName: biz.name, referenceCode: booking.reference_code });
      }
    } else if (action === 'check_out') {
      if (booking.checked_out_at) {
        return NextResponse.json({ error: 'Already checked out' }, { status: 400 });
      }
      updateData.checked_out_at = now;
      updateData.checkout_notes = notes || null;
      updateData.status = 'completed';

      // Trigger post-completion (loyalty, feedback, referral) on check-out
      try {
        const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
        const resolver = new ChannelResolver(service);
        const resolved = await resolver.resolveByBusinessId(booking.business_id);
        if (resolved) {
          await handlePostCompletion({
            supabase: service,
            businessId: booking.business_id,
            customerPhone: booking.guest_phone || '',
            customerName: booking.guest_name || null,
            serviceType: 'booking',
            referenceId: booking.id,
            sender: resolved.sender,
            referenceCode: booking.reference_code,
          });
        }
      } catch (err) {
        logger.error('[CHECK-OUT] Post-completion error:', err);
      }
    } else if (action === 'no_show') {
      if (booking.no_show_at) {
        return NextResponse.json({ error: 'Already marked as no-show' }, { status: 400 });
      }

      // Atomic no-show: status + slot release in a single transaction
      const { data: noShowResult, error: noShowError } = await service
        .rpc('mark_booking_no_show', {
          p_booking_id: id,
          p_reason: reason || null,
        });

      if (noShowError) {
        logger.error('[BOOKING-STATUS] Atomic no-show error:', noShowError);
        return NextResponse.json({ error: 'Failed to mark no-show' }, { status: 500 });
      }

      if (!noShowResult?.marked) {
        return NextResponse.json({ error: noShowResult?.reason || 'No-show failed' }, { status: 400 });
      }

      // Increment no-show count on customer profile (application-layer concern)
      if (booking.guest_phone) {
        const phone = booking.guest_phone.startsWith('+') ? booking.guest_phone : `+${booking.guest_phone}`;
        const { data: profile } = await service
          .from('profiles')
          .select('id, no_show_count')
          .eq('phone', phone)
          .maybeSingle();

        if (profile) {
          await service.from('profiles')
            .update({ no_show_count: (profile.no_show_count || 0) + 1 })
            .eq('id', profile.id);
        }
      }

      if (notify_customer !== false) {
        customerMessage = fillFlowCopy(l10n.language, 'notification.no_show', { businessName: biz.name, referenceCode: booking.reference_code, date: booking.date, time: booking.time });
        if (reason) {
          customerMessage += fillFlowCopy(l10n.language, 'notification.no_show_reason', { reason });
        }
      }

      // Auto-notify waitlisted customers when a no-show frees a slot
      if (biz?.metadata?.waitlist_auto_notify !== false) {
        try {
          await notifyWaitlistOnSlotOpen({
            supabase: service,
            businessId: booking.business_id,
            businessName: biz?.name || 'the business',
            date: booking.date,
            serviceId: booking.service_id,
          });
        } catch (err) {
          logger.error('[BOOKING-STATUS] Waitlist auto-notify error:', err);
        }
      }

      // Send WhatsApp notification (non-blocking)
      if (customerMessage && booking.guest_phone) {
        try {
          const resolver = new ChannelResolver(service);
          const resolved = await resolver.resolveByBusinessId(booking.business_id);
          if (resolved) {
            const phone = booking.guest_phone.startsWith('+')
              ? booking.guest_phone.slice(1)
              : booking.guest_phone;
            await resolved.sender.sendText({ messageCategory: 'service', to: phone, text: customerMessage });
          }
        } catch (err) {
          logger.error('[BOOKING-STATUS] No-show notification error:', err);
        }
      }

      // Rules "No-Show" + Sequences "After No-Show": once, after the atomic no-show succeeded.
      await fireBookingAutomation(service, booking, biz.name, 'booking_no_show', 'after_no_show');

      return NextResponse.json({ success: true, action, slot_released: noShowResult.slot_released });
    } else if (action === 'cancel') {
      // Atomic cancellation + package session release via RPC
      if (!['pending', 'confirmed'].includes(booking.status)) {
        return NextResponse.json({ error: 'Booking cannot be cancelled', status: booking.status }, { status: 400 });
      }

      const { data: cancelResult, error: cancelError } = await service
        .rpc('cancel_booking_with_release', {
          p_booking_id: id,
          p_cancelled_by: 'business',
          p_expected_user_id: (booking as any).user_id,
        });

      if (cancelError) {
        logger.error('[BOOKING-STATUS] Atomic cancel error:', cancelError);
        return NextResponse.json({ error: 'Failed to cancel booking' }, { status: 500 });
      }

      if (!cancelResult?.cancelled) {
        return NextResponse.json({ error: cancelResult?.reason || 'Cancel failed' }, { status: 400 });
      }

      // Notify customer about cancellation
      if (notify_customer !== false && booking.guest_phone) {
        customerMessage = fillFlowCopy(l10n.language, 'notification.booking_cancelled', { businessName: biz.name, date: booking.date });
      }

      // Auto-notify waitlisted customers when cancellation frees a slot
      if (biz?.metadata?.waitlist_auto_notify !== false) {
        try {
          await notifyWaitlistOnSlotOpen({
            supabase: service,
            businessId: booking.business_id,
            businessName: biz?.name || 'the business',
            date: booking.date,
            serviceId: booking.service_id,
          });
        } catch (err) {
          logger.error('[BOOKING-STATUS] Waitlist auto-notify error:', err);
        }
      }

      // Send WhatsApp notification (non-blocking)
      if (customerMessage && booking.guest_phone) {
        try {
          const resolver = new ChannelResolver(service);
          const resolved = await resolver.resolveByBusinessId(booking.business_id);
          if (resolved) {
            const phone = booking.guest_phone.startsWith('+')
              ? booking.guest_phone.slice(1)
              : booking.guest_phone;
            await resolved.sender.sendText({ messageCategory: 'service', to: phone, text: customerMessage });
          }
        } catch (err) {
          logger.error('[BOOKING-STATUS] Cancel notification error:', err);
        }
      }

      // Rules "Booking Cancelled" + Sequences "After Cancellation": once, after the atomic cancel succeeded.
      await fireBookingAutomation(service, booking, biz.name, 'booking_cancelled', 'after_cancellation');

      return NextResponse.json({ success: true, action, session_released: cancelResult.session_released });
    }

    // Update booking (for check_in/check_out only — cancel and no_show use atomic RPCs above)
    const { error: updateError } = await service
      .from('bookings')
      .update(updateData)
      .eq('id', id);

    if (updateError) {
      logger.error('[BOOKING-STATUS] Update error:', updateError);
      return NextResponse.json({ error: 'Failed to update booking' }, { status: 500 });
    }

    // Send WhatsApp notification to customer (non-blocking, check_in/check_out only)
    if (customerMessage && booking.guest_phone) {
      try {
        const resolver = new ChannelResolver(service);
        const resolved = await resolver.resolveByBusinessId(booking.business_id);
        if (resolved) {
          const phone = booking.guest_phone.startsWith('+')
            ? booking.guest_phone.slice(1)
            : booking.guest_phone;
          await resolved.sender.sendText({ messageCategory: 'service', to: phone, text: customerMessage });
        }
      } catch (err) {
        logger.error('[BOOKING-STATUS] Notification error:', err);
      }
    }

    return NextResponse.json({ success: true, action });
  } catch (error) {
    logger.error('[BOOKING-STATUS] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** Fire the merchant's Rules and Sequences for a booking event. Never throws. */
async function fireBookingAutomation(
  service: ReturnType<typeof createServiceClient>,
  booking: { id: string; business_id: string; guest_phone: string | null; guest_name: string | null; reference_code: string | null; date: string | null; time: string | null; total_amount?: number | null; services?: unknown },
  businessName: string,
  ruleEvent: string,
  sequenceEvent: string,
): Promise<void> {
  try {
    await fireAutomationEvent({
      supabase: service,
      businessId: booking.business_id,
      ruleEvent,
      sequenceEvent,
      context: {
        customer_phone: booking.guest_phone || undefined,
        customer_name: booking.guest_name || '',
        business_name: businessName,
        reference_code: booking.reference_code || '',
        reference_id: booking.id,
        service_type: 'booking',
        date: booking.date || '',
        time: booking.time || '',
        // Fields the Rules page suggests for conditions (service_name, total_amount).
        service_name: (booking.services as { name?: string } | null)?.name || '',
        total_amount: booking.total_amount || 0,
      },
      // Outside a chat: STOP opt-out and the 24-hour window apply (fail closed).
      sendMessage: proactiveRuleSender(service, booking.business_id),
    });
  } catch (err) {
    logger.error('[BOOKING-STATUS] Automation error:', err);
  }
}
