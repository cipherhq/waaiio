import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import type { FlowExecutor } from '../flows/executor';
import type { BotSession, BusinessRecord } from '../bot-types';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { handleTransactionDocument } from './transaction-docs';
import { routeToMyAccountMenu } from './my-account-menu';
import { formatDisplayDate } from '@/lib/bot/format-date';
import { bookingHistoryStatus, bookingHistoryPages, mergeBookingHistory } from '../booking-history-status';
import { clearPreBookingQuestionState } from '../flows/shared/capability-transition';
import { preBookingTypeFromBooking } from '@/lib/bookings/pre-booking-answers';
import { createAlert } from '@/lib/alerts/create-alert';
import { formatCurrency } from '@/lib/constants';

/**
 * Show and navigate the user's bookings, tickets, and reservations.
 */
export async function handleMyBookings(
  supabase: SupabaseClient,
  messageSender: MessageSender,
  sendText: (to: string, text: string) => Promise<void>,
  flowExecutor: FlowExecutor,
  session: BotSession,
  from: string,
  input: string,
): Promise<void> {
  if (!input) {
    // Fetch upcoming bookings
    const { data: activeBookings } = await supabase
      .from('bookings')
      .select('id, date, time, party_size, reference_code, status, flow_type, businesses (name, country_code)')
      .eq('user_id', session.user_id!)
      .in('status', ['confirmed', 'pending'])
      .gte('date', new Date().toISOString().split('T')[0])
      .order('date', { ascending: true })
      .limit(5);

    const { data: cancelledBookings } = await supabase
      .from('bookings')
      .select('id, date, time, party_size, reference_code, status, flow_type, businesses (name, country_code)')
      .eq('user_id', session.user_id!)
      .eq('status', 'cancelled')
      .gte('date', new Date().toISOString().split('T')[0])
      .order('date', { ascending: true })
      .limit(5);

    const upcoming = mergeBookingHistory(activeBookings || [], cancelledBookings || []).sort((a, b) => a.date.localeCompare(b.date));

    // Fetch event tickets (match both +234... and 234... phone formats)
    const phoneWithPlus = from.startsWith('+') ? from : `+${from}`;
    const phoneWithoutPlus = from.startsWith('+') ? from.slice(1) : from;
    const { data: tickets } = await supabase
      .from('event_tickets')
      .select('id, ticket_code, guest_name, status, created_at, event:events!event_id(name, date, time, venue, businesses:business_id(country_code))')
      .or(`guest_phone.eq.${sanitizeFilterValue(phoneWithPlus)},guest_phone.eq.${sanitizeFilterValue(phoneWithoutPlus)}`)
      .eq('status', 'valid')
      .order('created_at', { ascending: false })
      .limit(5);

    // Fetch upcoming reservations (stays)
    const phoneP = from.startsWith('+') ? from : `+${from}`;
    const phoneN = from.startsWith('+') ? from.slice(1) : from;
    const { data: activeReservations } = await supabase
      .from('reservations')
      .select('id, check_in, check_out, reference_code, guest_name, status, property_id, businesses:business_id(name, country_code)')
      .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .in('status', ['confirmed', 'pending', 'checked_in'])
      .gte('check_out', new Date().toISOString().split('T')[0])
      .order('check_in', { ascending: true })
      .limit(5);

    const { data: cancelledReservations } = await supabase
      .from('reservations')
      .select('id, check_in, check_out, reference_code, guest_name, status, property_id, businesses:business_id(name, country_code)')
      .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .eq('status', 'cancelled')
      .gte('check_out', new Date().toISOString().split('T')[0])
      .order('check_in', { ascending: true })
      .limit(5);

    const reservations = mergeBookingHistory(activeReservations || [], cancelledReservations || []).sort((a, b) => a.check_in.localeCompare(b.check_in));

    const items: { title: string; description: string; postbackText: string }[] = [];

    if (upcoming) {
      for (const r of upcoming) {
        const biz = r.businesses as unknown as { name: string; country_code?: string } | null;
        const dateLabel = formatDisplayDate(r.date, 'short', 'en', biz?.country_code || 'NG');
        items.push({
          title: biz?.name || 'Business',
          description: `${bookingHistoryStatus(r.status)} • ${dateLabel} at ${r.time} • ${r.party_size} guests`,
          postbackText: `booking_${r.id}`,
        });
      }
    }

    if (tickets) {
      for (const t of tickets) {
        const evt = t.event as unknown as { name: string; date: string; time?: string; venue?: string; businesses?: { country_code?: string } | null } | null;
        const evtCc = evt?.businesses?.country_code || 'NG';
        const dateLabel = evt?.date
          ? formatDisplayDate(evt.date, 'short', 'en', evtCc)
          : '';
        items.push({
          title: evt?.name || 'Event',
          description: `${dateLabel} • Ticket: ${t.ticket_code}`,
          postbackText: `ticket_${t.id}`,
        });
      }
    }

    if (reservations && reservations.length > 0) {
      for (const r of reservations) {
        const biz = r.businesses as unknown as { name: string; country_code?: string } | null;
        const cc = biz?.country_code || 'NG';
        const checkIn = formatDisplayDate(r.check_in, 'brief', 'en', cc);
        const checkOut = formatDisplayDate(r.check_out, 'brief', 'en', cc);
        items.push({
          title: biz?.name || 'Stay',
          description: `${bookingHistoryStatus(r.status)} • ${checkIn} → ${checkOut} • Ref: ${r.reference_code}`,
          postbackText: `reservation_${r.id}`,
        });
      }
    }

    if (items.length === 0) {
      await messageSender.sendButtons({
        to: from,
        body: "You don't have any upcoming bookings, tickets, or stays.",
        buttons: [{ id: 'back_to_account', title: '← Back' }],
      });
      return;
    }

    items.push({ title: '← Back to Menu', description: 'Return to main menu', postbackText: 'back_to_account' });

    for (const page of bookingHistoryPages(items)) {
      await messageSender.sendList({
        to: from,
        title: 'Bookings, Tickets & Stays',
        body: 'Select a booking, ticket, or stay to view:\n\nType *menu* to go back.',
        buttonLabel: 'View All',
        items: page,
      });
    }
    return;
  }

  if (input.startsWith('booking_')) {
    const bookingId = input.replace('booking_', '');
    // Ownership check BEFORE storing UUID in session_data
    const { data: ownedBooking } = await supabase
      .from('bookings')
      .select('id')
      .eq('id', bookingId)
      .eq('user_id', session.user_id!)
      .maybeSingle();
    if (!ownedBooking) {
      await sendText(from, '🔍 Booking not found.\n👉 Send *my bookings* to try again.');
      return;
    }
    session.session_data.selected_booking_id = bookingId;
    const { data: casBookingResult, error: casBookingError } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id,
      p_expected_version: session.version ?? 0,
      p_current_step: 'modify_booking',
      p_session_data: session.session_data,
    });
    if (casBookingError) {
      logger.error('[MY_BOOKINGS] booking-selection CAS RPC error:', casBookingError.message);
      throw casBookingError;
    }
    if (!casBookingResult?.success) {
      if (casBookingResult?.reason === 'version_conflict') return;
      logger.error('[MY_BOOKINGS] booking-selection CAS unexpected:', casBookingResult?.reason);
      throw new Error(`CAS failure: ${casBookingResult?.reason || 'unknown'}`);
    }
    session.version = casBookingResult.version;
    await handleModifyBooking(supabase, messageSender, sendText, flowExecutor, session, from, '');
    return;
  }

  if (input.startsWith('ticket_')) {
    const ticketId = input.replace('ticket_', '');
    // Ownership check BEFORE viewing — ticket belongs to sender's phone
    const phoneP = from.startsWith('+') ? from : `+${from}`;
    const phoneN = from.startsWith('+') ? from.slice(1) : from;
    const { data: ownedTicket } = await supabase
      .from('event_tickets')
      .select('id')
      .eq('id', ticketId)
      .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .maybeSingle();
    if (!ownedTicket) {
      await sendText(from, '🔍 Ticket not found.\n👉 Send *my bookings* to try again.');
      return;
    }
    await handleViewTicket(supabase, messageSender, sendText, session, from, ticketId);
    return;
  }

  if (input.startsWith('reservation_')) {
    const reservationId = input.replace('reservation_', '');
    // Ownership check BEFORE viewing — reservation belongs to sender's phone
    const phoneP = from.startsWith('+') ? from : `+${from}`;
    const phoneN = from.startsWith('+') ? from.slice(1) : from;
    const { data: ownedReservation } = await supabase
      .from('reservations')
      .select('id')
      .eq('id', reservationId)
      .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .maybeSingle();
    if (!ownedReservation) {
      await sendText(from, '🔍 Reservation not found.\n👉 Send *my bookings* to try again.');
      return;
    }
    await handleViewReservation(supabase, messageSender, sendText, session, from, reservationId);
    return;
  }

  // Back button from detail views — re-show bookings list
  if (input === 'back_bookings') {
    await handleMyBookings(supabase, messageSender, sendText, flowExecutor, session, from, '');
    return;
  }

  // Receipt button from detail views
  if (input === 'get_receipt') {
    await handleTransactionDocument(supabase, messageSender, sendText, from, session.user_id!, 'receipt');
    return;
  }

  // Back to My Account menu
  if (input === 'back_to_account') {
    await routeToMyAccountMenu(supabase, flowExecutor, session, from);
    return;
  }

  // Cancel reservation from detail view
  if (input === 'cancel_reservation') {
    const reservationId = session.session_data.selected_reservation_id as string;
    if (reservationId) {
      // Cancel the reservation — include phone ownership predicate in the UPDATE itself
      const phoneP = from.startsWith('+') ? from : `+${from}`;
      const phoneN = from.startsWith('+') ? from.slice(1) : from;
      const { data: updatedRows } = await supabase
        .from('reservations')
        .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), cancelled_by: 'guest' })
        .eq('id', reservationId)
        .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .in('status', ['pending', 'confirmed'])
        .select('id, deposit_status, business_id, reference_code, deposit_amount, total_amount, guest_name');

      // If zero rows matched, the reservation doesn't belong to this user or is not cancellable — bail out
      const cancelledRes = updatedRows?.[0];
      if (!cancelledRes) {
        await sendText(from, '❌ Reservation not found or cannot be cancelled.');
        await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
        return;
      }

      if (cancelledRes?.deposit_status === 'paid') {
        // #1569 F2–F6: the guest is told a refund is coming, so the shop must actually be told.
        // Notify on deposit_status alone; a missing payments row only drops payment_id metadata.
        let dashboardAlertOk = false;
        let whatsappQueued = 0;

        if (cancelledRes.business_id) {
          // Loaded here, not at module top: the notification graph (merchant-alert delivery,
          // owner email) is heavy and only this rare branch needs it.
          const [{ queueMerchantAlert }, { notifyOwnerGeneric }, { esc }, { getPoweredByHtml }] = await Promise.all([
            import('@/lib/merchant-notifications/alerts'),
            import('../flows/shared/notify-owner'),
            import('@/lib/email/templates'),
            import('@/lib/whitelabel'),
          ]);
          const amount = cancelledRes.deposit_amount || cancelledRes.total_amount || 0;
          const guestFirstName = (cancelledRes.guest_name || '').trim().split(/\s+/)[0] || 'A guest';

          const { data: business } = await supabase
            .from('businesses')
            .select('name, country_code, subscription_tier, is_whitelabel')
            .eq('id', cancelledRes.business_id)
            .maybeSingle();
          const amountDisplay = formatCurrency(amount, business?.country_code || 'NG');

          // Looked up only to carry payment_id in the dashboard alert metadata.
          const { data: relatedPayment } = await supabase
            .from('payments')
            .select('id')
            .eq('reservation_id', reservationId)
            .eq('status', 'success')
            .maybeSingle();

          const metadata: Record<string, unknown> = { reservation_id: reservationId, amount };
          if (relatedPayment?.id) metadata.payment_id = relatedPayment.id;

          const { error: alertError } = await createAlert(supabase, {
            businessId: cancelledRes.business_id,
            type: 'refund_request',
            severity: 'warning',
            title: `Refund needed — reservation ${cancelledRes.reference_code} cancelled`,
            message: `${guestFirstName} cancelled reservation ${cancelledRes.reference_code} after paying ${amountDisplay}. A refund is needed.`,
            metadata,
          });
          if (alertError) {
            logger.error('[MY-BOOKINGS] Cancel refund dashboard alert failed:', alertError.message);
          }
          dashboardAlertOk = !alertError;

          // Paid WhatsApp alert through the merchant-alerts queue; the every-minute dispatcher
          // sends it, so the guest's reply never waits on Meta. Idempotent per reservation.
          whatsappQueued = await queueMerchantAlert(supabase, {
            businessId: cancelledRes.business_id,
            kind: 'refund_request',
            eventKey: `resv-cancel:${reservationId}`,
            title: 'Booking cancelled — refund needed',
            reference: guestFirstName,
            detail: `${guestFirstName} cancelled ${cancelledRes.reference_code} after paying ${amountDisplay}. A refund is needed. Review it in your dashboard.`,
          }, { deliverNow: false });

          // Owner email only: the WhatsApp alert is already queued above (#1569 F4).
          notifyOwnerGeneric({
            supabase,
            businessId: cancelledRes.business_id,
            subject: 'Booking cancelled — refund needed',
            emailHtml: `<p><strong>${esc(guestFirstName)}</strong> cancelled reservation <strong>${esc(cancelledRes.reference_code || '')}</strong> after paying ${esc(amountDisplay)}. A refund is needed.</p><p>Review it in your dashboard.</p>${getPoweredByHtml(business?.subscription_tier, business?.is_whitelabel)}`,
            whatsappText: '',
          }).catch(err => logger.error('[MY-BOOKINGS] Cancel refund owner email failed:', err));
        } else {
          logger.error('[MY-BOOKINGS] Cancelled paid reservation has no business_id; owner not notified:', reservationId);
        }

        const notified = dashboardAlertOk || whatsappQueued > 0;
        await sendText(from, notified
          ? [
              '❌ *Reservation Cancelled*',
              '',
              'Your reservation has been cancelled.',
              'Since you had already paid, the business has been notified to process your refund.',
              '',
              'Send *Hi* to start over.',
            ].join('\n')
          : [
              '❌ *Reservation Cancelled*',
              '',
              'Your reservation has been cancelled.',
              'We could not notify the business automatically. Please contact them directly about your refund.',
              '',
              'Send *Hi* to start over.',
            ].join('\n'));
      } else {
        await sendText(from, [
          '❌ *Reservation Cancelled*',
          '',
          'Your reservation has been cancelled successfully.',
          '',
          'Send *Hi* to start over.',
        ].join('\n'));
      }

      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      return;
    }
  }

  // Unrecognized input — re-show the bookings list
  await handleMyBookings(supabase, messageSender, sendText, flowExecutor, session, from, '');
}

export async function handleViewTicket(
  supabase: SupabaseClient,
  messageSender: MessageSender,
  sendText: (to: string, text: string) => Promise<void>,
  session: BotSession,
  from: string,
  ticketId: string,
): Promise<void> {
  // Ownership predicate: ticket must belong to sender's phone
  const phoneP = from.startsWith('+') ? from : `+${from}`;
  const phoneN = from.startsWith('+') ? from.slice(1) : from;
  const { data: ticket } = await supabase
    .from('event_tickets')
    .select('id, ticket_code, guest_name, status, scanned_at, created_at, event:events!event_id(name, date, time, venue, businesses:business_id(country_code))')
    .eq('id', ticketId)
    .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
    .single();

  if (!ticket) {
    await sendText(from, '🔍 Ticket not found.\n👉 Send *my bookings* to try again.');
    return;
  }

  const evt = ticket.event as unknown as { name: string; date: string; time?: string; venue?: string; businesses?: { country_code?: string } | null } | null;
  const evtCc = evt?.businesses?.country_code || 'NG';
  const dateLabel = evt?.date
    ? formatDisplayDate(evt.date, 'long', 'en', evtCc)
    : 'TBD';

  const statusLabel = ticket.status === 'used' ? 'Used' : ticket.status === 'cancelled' ? 'Cancelled' : 'Valid';

  await sendText(from, [
    `🎫 *Event Ticket*`,
    '',
    `🎪 *${evt?.name || 'Event'}*`,
    `📅 ${dateLabel}${evt?.time ? ` at ${evt.time}` : ''}`,
    evt?.venue ? `📍 ${evt.venue}` : '',
    `🎟️ Ticket: *${ticket.ticket_code}*`,
    `👤 ${ticket.guest_name || 'Guest'}`,
    `Status: ${statusLabel}`,
  ].filter(Boolean).join('\n'));

  await messageSender.sendButtons({
    to: from,
    body: 'What would you like to do?',
    buttons: [
      { id: 'back_bookings', title: 'Back to Bookings' },
      { id: 'back_to_account', title: 'My Account' },
    ],
  });
}

export async function handleViewReservation(
  supabase: SupabaseClient,
  messageSender: MessageSender,
  sendText: (to: string, text: string) => Promise<void>,
  session: BotSession,
  from: string,
  reservationId: string,
): Promise<void> {
  // Ownership predicate: reservation must belong to sender's phone
  const phoneP = from.startsWith('+') ? from : `+${from}`;
  const phoneN = from.startsWith('+') ? from.slice(1) : from;
  const { data: reservation } = await supabase
    .from('reservations')
    .select('id, check_in, check_out, reference_code, guest_name, guests, total_amount, status, businesses:business_id(name, country_code)')
    .eq('id', reservationId)
    .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
    .single();

  if (!reservation) {
    await sendText(from, '🔍 Reservation not found.\n👉 Send *my bookings* to try again.');
    return;
  }

  const biz = reservation.businesses as unknown as { name: string; country_code?: string } | null;
  const cc = biz?.country_code || 'NG';
  const checkIn = formatDisplayDate(reservation.check_in, 'long', 'en', cc);
  const checkOut = formatDisplayDate(reservation.check_out, 'long', 'en', cc);
  const statusMap: Record<string, string> = {
    confirmed: '✅ Confirmed',
    pending: '⏳ Pending',
    checked_in: '🏠 Checked In',
    checked_out: '✅ Checked Out',
    cancelled: '❌ Cancelled',
  };
  const statusLabel = statusMap[reservation.status] || reservation.status;

  const currencySymbol = biz?.country_code === 'US' ? '$' : biz?.country_code === 'GB' ? '£' : '₦';

  await sendText(from, [
    `🏨 *Reservation Details*`,
    '',
    `🏠 *${biz?.name || 'Property'}*`,
    `📅 Check-in: ${checkIn}`,
    `📅 Check-out: ${checkOut}`,
    reservation.guests ? `👥 ${reservation.guests} guest(s)` : '',
    reservation.total_amount ? `💰 ${currencySymbol}${Number(reservation.total_amount).toLocaleString()}` : '',
    `👤 ${reservation.guest_name || 'Guest'}`,
    `🔑 Ref: *${reservation.reference_code}*`,
    `Status: ${statusLabel}`,
  ].filter(Boolean).join('\n'));

  // Store selected reservation ID for follow-up actions
  await supabase.from('bot_sessions')
    .update({ session_data: { ...session.session_data, selected_reservation_id: reservationId } })
    .eq('id', session.id);

  // Show cancel option only for cancellable reservations
  const canCancel = ['pending', 'confirmed'].includes(reservation.status);
  const buttons: Array<{ id: string; title: string }> = canCancel
    ? [
        { id: 'cancel_reservation', title: 'Cancel Reservation' },
        { id: 'back_bookings', title: 'Back to Bookings' },
      ]
    : [
        { id: 'back_bookings', title: 'Back to Bookings' },
        { id: 'back_to_account', title: 'My Account' },
      ];

  await messageSender.sendButtons({
    to: from,
    body: 'What would you like to do?',
    buttons,
  });
}

export async function handleModifyBooking(
  supabase: SupabaseClient,
  messageSender: MessageSender,
  sendText: (to: string, text: string) => Promise<void>,
  flowExecutor: FlowExecutor,
  session: BotSession,
  from: string,
  input: string,
): Promise<void> {
  const bookingId = session.session_data.selected_booking_id as string;

  if (!bookingId) {
    await sendText(from, '⚠️ Something went wrong.\n👉 Send *my bookings* to try again.');
    await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    return;
  }

  if (!input) {
    const { data: booking } = await supabase
      .from('bookings')
      .select('id, date, time, party_size, reference_code, status, business_id, flow_type, businesses (name, country_code)')
      .eq('id', bookingId)
      .eq('user_id', session.user_id!)
      .single();

    if (!booking) {
      await sendText(from, '🔍 Booking not found.\n👉 Send *my bookings* to try again.');
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      return;
    }

    const biz = booking.businesses as unknown as { name: string; country_code?: string } | null;
    const dateLabel = formatDisplayDate(booking.date, 'long', 'en', biz?.country_code || 'NG');

    await sendText(from, [
      `📋 *${biz?.name || 'Business'}*`,
      `📅 ${dateLabel} at ${booking.time}`,
      `👥 ${booking.party_size} guests`,
      `🔑 Ref: *${booking.reference_code}*`,
      `Status: ${bookingHistoryStatus(booking.status)}`,
    ].join('\n'));

    const isTableReservation = booking.flow_type === 'table_reservation';
    const canModify = ['pending', 'confirmed'].includes(booking.status);
    const actionButtons = [
      // Hide reschedule for table reservations — pending Owner decision on safe atomic reschedule
      ...(canModify && !isTableReservation ? [{ id: 'reschedule_booking', title: 'Reschedule' }] : []),
      ...(canModify ? [{ id: 'cancel_booking', title: 'Cancel Booking' }] : []),
      { id: 'back_bookings', title: 'Back' },
    ];
    await messageSender.sendButtons({
      to: from,
      body: 'What would you like to do?',
      buttons: actionButtons,
    });
    return;
  }

  const response = input.toLowerCase();

  if (response === 'cancel' || response === 'exit' || response === 'quit') {
    await sendText(from, 'Action cancelled. Send *Hi* to start over. 🙏');
    await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    return;
  }

  if (response === 'back_bookings') {
    await supabase.from('bot_sessions').update({ current_step: 'my_bookings' }).eq('id', session.id);
    await handleMyBookings(supabase, messageSender, sendText, flowExecutor, session, from, '');
    return;
  }

  if (response === 'cancel_booking') {
    // Fetch booking details before cancelling (for staff notification)
    const { data: cancelledBooking } = await supabase
      .from('bookings')
      .select('id, staff_id, guest_name, date, time, reference_code, business_id, service_id, status, total_amount, services:service_id(name)')
      .eq('id', bookingId)
      .eq('user_id', session.user_id!)
      .single();

    // Only allow cancelling bookings that are pending or confirmed
    if (cancelledBooking && !['pending', 'confirmed'].includes(cancelledBooking.status)) {
      await sendText(from, '❌ This booking can no longer be cancelled.');
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      return;
    }

    // Atomic cancellation + package session release in ONE transaction
    const { data: cancelResult, error: cancelError } = await supabase.rpc('cancel_booking_with_release', {
      p_booking_id: bookingId,
      p_cancelled_by: 'guest',
      p_expected_user_id: session.user_id!,
    });

    if (cancelError || !cancelResult?.cancelled) {
      // Cancellation failed — do NOT tell customer it succeeded, do NOT notify staff
      const reason = cancelResult?.reason || cancelError?.message || 'unknown';
      logger.error('[BOOKING] Atomic cancel failed', { op: 'my-bookings.cancel', bookingId, reason });
      await sendText(from, 'Sorry, we couldn\'t cancel this booking right now. Please try again or contact the business directly.');
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      return;
    }

    if (cancelResult.session_released) {
      logger.info(`[BOOKING] Package session released for cancelled booking ${bookingId}`);
    }

    // Only notify staff AFTER confirmed cancellation
    if (cancelledBooking?.staff_id && cancelledBooking.business_id) {
      import('../flows/shared/notify-staff').then(({ notifyStaffBookingCancelled }) => {
        // Staff-facing notification — always English
        const dateLabel = formatDisplayDate(cancelledBooking.date, 'long', 'en', 'NG');
        notifyStaffBookingCancelled({
          supabase,
          sender: messageSender,
          businessId: cancelledBooking.business_id,
          staffId: cancelledBooking.staff_id!,
          customerName: cancelledBooking.guest_name || 'Customer',
          serviceName: ((cancelledBooking as any).services as { name: string } | null)?.name || '',
          date: dateLabel,
          time: cancelledBooking.time || '',
          referenceCode: cancelledBooking.reference_code || '',
        }).catch(err => logger.withContext({ op: 'my-bookings.staff-cancel-notify', ...safeLogErrorContext(err) }).error('[BOT] Staff cancel notify error'));
      }).catch(err => logger.withContext({ op: 'my-bookings.notify-staff-import', ...safeLogErrorContext(err) }).error('[MY-BOOKINGS] Failed to import notify-staff module'));
    }

    await sendText(from, '❌ Booking cancelled.\n\nSend *Hi* to start over or *my bookings* to manage others.');
    await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });

    // Rules "Booking Cancelled" + Sequences "After Cancellation": once, after the atomic cancel succeeded.
    if (cancelledBooking?.business_id) {
      const { fireAutomationEvent } = await import('../automation/fire-event');
      // My Bookings lists bookings from every shop, but the inbound sender is bound to the
      // session's business. Rule messages go out on the booking's own shop channel, and
      // only inside that shop's 24-hour window and never after STOP (fail closed).
      const { proactiveRuleSender } = await import('../automation/proactive-sender');
      const sendMessage = proactiveRuleSender(supabase, cancelledBooking.business_id);
      await fireAutomationEvent({
        supabase,
        businessId: cancelledBooking.business_id,
        ruleEvent: 'booking_cancelled',
        sequenceEvent: 'after_cancellation',
        context: {
          customer_phone: from,
          customer_name: cancelledBooking.guest_name || '',
          service_name: ((cancelledBooking as any).services as { name: string } | null)?.name || '',
          reference_code: cancelledBooking.reference_code || '',
          reference_id: cancelledBooking.id,
          service_type: 'booking',
          date: cancelledBooking.date || '',
          time: cancelledBooking.time || '',
          total_amount: (cancelledBooking as any).total_amount || 0,
        },
        sendMessage,
      });
    }
    return;
  }

  if (response === 'reschedule_booking') {
    // Fetch booking details to populate session for rescheduling
    const { data: booking } = await supabase
      .from('bookings')
      .select('id, business_id, service_id, appointment_id, class_session_id, party_size, status, flow_type, services (id, name, price, deposit_amount, is_class)')
      .eq('id', bookingId)
      .eq('user_id', session.user_id!)
      .single();

    if (!booking || !booking.business_id) {
      await sendText(from, '⚠️ Could not load booking details.\n👉 Send *my bookings* to try again.');
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      return;
    }

    if (!['pending', 'confirmed'].includes(booking.status)) {
      await sendText(from, 'This booking can no longer be rescheduled.');
      return;
    }

    // Block table reservation reschedule — RPC lacks resource overlap check
    if (booking.flow_type === 'table_reservation') {
      await sendText(from, 'Table reservations cannot be rescheduled yet. You can cancel and make a new reservation.\n\nSend *my bookings* to manage.');
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      return;
    }

    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway')
      .eq('id', booking.business_id)
      .single();

    if (!biz) {
      await sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      return;
    }

    const svc = booking.services as unknown as { id: string; name: string; price: number; deposit_amount: number; is_class?: boolean | null } | null;

    // Update session to restart scheduling from date selection
    const sessionData: Record<string, unknown> = {
      ...session.session_data,
      _reschedule_booking_id: bookingId,
      active_capability: 'scheduling',
      party_size: booking.party_size || 1,
    };
    // #1180: the questions are asked again for this booking's own type, so any
    // question progress left in the session is cleared first.
    clearPreBookingQuestionState(sessionData);
    sessionData._pbq_booking_type = preBookingTypeFromBooking({
      appointment_id: (booking as { appointment_id?: string | null }).appointment_id,
      class_session_id: (booking as { class_session_id?: string | null }).class_session_id,
      is_class: svc?.is_class,
    });
    if (svc) {
      sessionData.service_id = svc.id;
      sessionData.service_name = svc.name;
      sessionData.service_price = svc.price || 0;
      sessionData.service_deposit = svc.deposit_amount || 0;
      sessionData.skip_service = true;
    }

    const { data: casRebookResult, error: casRebookError } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id,
      p_expected_version: session.version ?? 0,
      p_current_step: 'select_date',
      p_session_data: sessionData,
      p_business_id: biz.id,
    });
    if (casRebookError) {
      logger.error('[MY_BOOKINGS] rebook-after-cancel CAS RPC error:', casRebookError.message);
      throw casRebookError;
    }
    if (!casRebookResult?.success) {
      if (casRebookResult?.reason === 'version_conflict') return;
      logger.error('[MY_BOOKINGS] rebook CAS unexpected:', casRebookResult?.reason);
      throw new Error(`CAS failure: ${casRebookResult?.reason || 'unknown'}`);
    }
    session.version = casRebookResult.version;
    session.session_data = sessionData;
    session.current_step = 'select_date';
    session.business_id = biz.id;

    // Clean up old inactive sessions for this phone+business AFTER winning CAS.
    // Moved after CAS to ensure a stale loser performs no secondary mutation.
    await supabase.from('bot_sessions')
      .delete()
      .eq('whatsapp_number', from)
      .eq('business_id', biz.id)
      .eq('is_active', false);

    await sendText(from, "Let's pick a new date and time for your booking.");
    await flowExecutor.execute(from, '', session as unknown as BotSession, biz as BusinessRecord | null);
    return;
  }

  await sendText(from, 'Please tap one of the options above.');
}
