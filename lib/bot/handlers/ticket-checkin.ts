import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { toInviteGuestPhone } from '@/lib/parties/invite-phone';

/**
 * Handle a ticket check-in via WhatsApp (TK-XXXXXX code).
 */
export async function handleTicketCheckin(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  from: string,
  ticketCode: string,
): Promise<void> {
  try {
    const { data: ticket } = await supabase
      .from('event_tickets')
      .select('id, status, scanned_at, scanned_by, guest_name, guest_phone, event:events!event_id(name, date, time, self_checkin_enabled, business_id, businesses(country_code))')
      .eq('ticket_code', ticketCode)
      .single();

    if (!ticket) {
      await sendText(from, `❌ Ticket *${ticketCode}* not found. Please check the code and try again.`);
      return;
    }

    const event = ticket.event as any;

    // Check self check-in is enabled
    if (!event?.self_checkin_enabled) {
      await sendText(from, `🎟️ Ticket *${ticketCode}* for *${event?.name || 'event'}* is valid.\n\nSelf check-in is not enabled for this event. Please check in at the entrance.`);
      return;
    }

    // Self check-in only from the ticket's own WhatsApp number (Owner decision 2026-11-18).
    // Both numbers are normalised to international digits; a local-format guest phone uses
    // the business's country. A ticket with no guest phone cannot be self-checked-in.
    // This runs before the used/cancelled messages, so another number cannot see who checked it in.
    const countryCode = (event?.businesses as { country_code?: string | null } | null)?.country_code;
    const sender = toInviteGuestPhone(`+${from.replace(/\D/g, '')}`);
    const owner = ticket.guest_phone ? toInviteGuestPhone(ticket.guest_phone, countryCode) : '';
    if (!owner || owner !== sender) {
      await sendText(from, `🎟️ Self check-in only works from the WhatsApp number the ticket was bought with. Please check in at the entrance.`);
      return;
    }

    // Already used
    if (ticket.status === 'used') {
      const scannedTime = ticket.scanned_at
        ? new Date(ticket.scanned_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
        : '';
      await sendText(from, `⚠️ Ticket *${ticketCode}* was already checked in${scannedTime ? ` at ${scannedTime}` : ''}${ticket.scanned_by && ticket.scanned_by !== 'self' ? ` by ${ticket.scanned_by}` : ''}.`);
      return;
    }

    if (ticket.status === 'cancelled') {
      await sendText(from, `❌ Ticket *${ticketCode}* has been cancelled.`);
      return;
    }

    // Event day check
    if (event?.date) {
      const eventDate = new Date(event.date + 'T00:00:00');
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const eventDay = new Date(eventDate.getFullYear(), eventDate.getMonth(), eventDate.getDate());
      const bufferMs = 60 * 60 * 1000;

      let earliestCheckin = eventDay;
      if (event.time) {
        const [h, m] = event.time.split(':').map(Number);
        earliestCheckin = new Date(eventDay.getTime() + h * 3600000 + m * 60000 - bufferMs);
      }

      const latestCheckin = new Date(eventDay.getTime() + 24 * 60 * 60 * 1000);

      if (now < earliestCheckin) {
        await sendText(from, `⏰ Check-in for *${event.name}* is not open yet.\n\nIt opens on ${eventDate.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long' })}.`);
        return;
      }

      if (now > latestCheckin) {
        await sendText(from, `⏰ Check-in for *${event.name}* has closed.`);
        return;
      }
    }

    // Atomic conditional update: only succeeds if ticket is still 'valid'.
    // Prevents race condition where two concurrent check-ins both read 'valid'.
    const { data: updated, error: updateError } = await supabase
      .from('event_tickets')
      .update({
        status: 'used',
        scanned_at: new Date().toISOString(),
        scanned_by: 'self',
      })
      .eq('id', ticket.id)
      .eq('status', 'valid')
      .select('id')
      .maybeSingle();

    if (updateError) {
      logger.error('[BOT] Ticket check-in UPDATE error:', updateError);
      await sendText(from, `⚠️ Something went wrong checking in ticket *${ticketCode}*.\n👉 Please try again.`);
      return;
    }

    if (!updated) {
      // Race lost: ticket status changed between our SELECT and UPDATE.
      // Re-read to determine whether it was checked in or cancelled.
      const { data: current, error: reReadError } = await supabase
        .from('event_tickets')
        .select('status, scanned_at, scanned_by')
        .eq('id', ticket.id)
        .single();

      if (reReadError || !current) {
        logger.error('[BOT] Ticket check-in re-read error:', reReadError);
        await sendText(from, `⚠️ Something went wrong checking in ticket *${ticketCode}*.\n👉 Please try again.`);
        return;
      }

      if (current.status === 'used') {
        const scannedTime = current.scanned_at
          ? new Date(current.scanned_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
          : '';
        await sendText(from, `⚠️ Ticket *${ticketCode}* was already checked in${scannedTime ? ` at ${scannedTime}` : ''}${current.scanned_by && current.scanned_by !== 'self' ? ` by ${current.scanned_by}` : ''}.`);
        return;
      }

      if (current.status === 'cancelled') {
        await sendText(from, `❌ Ticket *${ticketCode}* has been cancelled.`);
        return;
      }

      // Unexpected status — fail closed
      logger.error(`[BOT] Ticket check-in unexpected status after race loss: ${current.status}`, { ticketCode, ticketId: ticket.id });
      await sendText(from, `⚠️ Something went wrong checking in ticket *${ticketCode}*.\n👉 Please try again.`);
      return;
    }

    await sendText(from, [
      `✅ *Checked In!*`,
      '',
      `🎪 ${event?.name || 'Event'}`,
      `🎟️ Ticket: *${ticketCode}*`,
      `👤 ${ticket.guest_name || 'Guest'}`,
      '',
      `Welcome! Enjoy the event.`,
    ].join('\n'));
  } catch (err) {
    logger.error('[BOT] Ticket check-in error:', err);
    await sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
  }
}
