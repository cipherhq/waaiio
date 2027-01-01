import { loadReminderPreview, followupDate } from '@/lib/parties/reminder-preview';
import { deliverScheduledReminders } from '@/lib/parties/reminder-delivery';
import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { bookingReminderEmail } from '@/lib/email/templates';
import { resolveEmailLocalization, translateLabels, DEFAULT_REMINDER_LABELS, DEFAULT_WRAPPER_LABELS, type BookingReminderEmailLabels, type EmailWrapperLabels } from '@/lib/email/localize-email';
import { verifyCronAuth } from '@/lib/cron-auth';
import { formatDisplayDate } from '@/lib/bot/format-date';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { sendOrEmail, findCustomerEmail } from '@/lib/channels/send-or-email';
import { logger } from '@/lib/logger';
import { blocksReminder } from '@/lib/customer-suspension';
import { customerEmailSendBlocked } from '@/lib/customer-block';
import { escText } from '@/lib/email/escape';
import { wrap } from '@/lib/email/layout';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Slice 5B: resolve localized reminder email labels
async function resolveReminderLabels(
  supabase: ReturnType<typeof createServiceClient>,
  phone: string, bizId: string, protectedNames: string[],
): Promise<{ labels?: BookingReminderEmailLabels; wrapperLabels?: EmailWrapperLabels }> {
  try {
    const l10n = await resolveEmailLocalization(supabase as any, phone, bizId);
    if (l10n.language === 'en') return {};
    const labels = await translateLabels(DEFAULT_REMINDER_LABELS, l10n, protectedNames) as unknown as BookingReminderEmailLabels;
    const { localizeWrapperLabels } = await import('@/lib/email/localize-email');
    const wl = await localizeWrapperLabels(l10n);
    return { labels, wrapperLabels: wl };
  } catch { return {}; }
}

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const supabase = createServiceClient();
  const resolver = new ChannelResolver(supabase);
  let remindersSent = 0;
  let whatsappSent = 0;

  // Get all businesses with their reminder config and tier
  const { data: businesses } = await supabase
    .from('businesses')
    .select('id, metadata, subscription_tier')
    .limit(500);

  // Conversation limit imports
  const { checkConversationLimit, trackOutboundMessage } = await import('@/lib/bot/conversation-guard');

  // Build a set of all reminder hours across businesses (default [24, 2])
  const bizMap = new Map<string, number[]>();
  const allHours = new Set<number>();
  for (const biz of businesses || []) {
    const meta = (biz.metadata || {}) as Record<string, unknown>;
    const hours = (meta.reminder_hours as number[]) || [24, 2];
    bizMap.set(biz.id, hours);
    for (const h of hours) allHours.add(h);
  }

  const now = new Date();

  // ── BOOKING REMINDERS ──
  for (const hoursAhead of allHours) {
    const targetTime = new Date(now.getTime() + hoursAhead * 60 * 60 * 1000);
    const targetDate = targetTime.toISOString().split('T')[0];

    // Dedup: use reminder flag columns to skip already-sent reminders
    let bookingsQuery = supabase
      .from('bookings')
      .select(`
        id, date, time, guest_name, guest_phone, guest_email,
        reference_code, status, user_id, business_id,
        businesses!inner(name),
        services(name)
      `)
      .eq('date', targetDate)
      .in('status', ['confirmed', 'pending']);

    if (hoursAhead === 24) bookingsQuery = bookingsQuery.eq('reminder_24h_sent', false);
    else if (hoursAhead === 2) bookingsQuery = bookingsQuery.eq('reminder_2h_sent', false);

    const { data: bookings } = await bookingsQuery;

    for (const booking of bookings || []) {
      const bizHours = bizMap.get(booking.business_id) || [24, 2];
      if (!bizHours.includes(hoursAhead)) continue;

      // TIME CHECK: verify booking time is within ±30 min of target
      if (booking.time) {
        const bookingDateTime = new Date(`${booking.date}T${booking.time}`);
        const diffHours = (bookingDateTime.getTime() - now.getTime()) / (1000 * 60 * 60);
        if (Math.abs(diffHours - hoursAhead) > 0.5) continue;
      }

      // #1103: no reminder of any kind to a suspended customer (fails closed).
      if (booking.guest_phone && await blocksReminder(supabase, booking.guest_phone)) continue;

      const limit = await checkConversationLimit(supabase, booking.business_id);
      if (!limit.allowed) continue;

      let email = (booking as any).guest_email;
      if (!email && booking.user_id) {
        const { data: profile } = await supabase.from('profiles').select('email').eq('id', booking.user_id).single();
        email = profile?.email;
      }

      const businessName = (booking as any).businesses?.name || 'Your business';
      const serviceName = (booking as any).services?.name || 'your appointment';
      const customerName = booking.guest_name || 'there';

      // Send WhatsApp reminder + email (dual delivery)
      if (booking.guest_phone) {
        const timeLabel = booking.time || '';
        const hoursLabel = hoursAhead >= 24 ? 'tomorrow' : `in ${hoursAhead} hours`;
        const waMsg = `Hi ${customerName}! Just a reminder — your ${serviceName} at *${businessName}* is ${hoursLabel}${timeLabel ? ` at ${timeLabel}` : ''}.\n\nRef: *${booking.reference_code || ''}*\n\nSee you there! 🙏`;

        // Look up email if not already available
        if (!email) {
          email = await findCustomerEmail(supabase, booking.guest_phone, booking.business_id);
        }

        const resolved = await resolver.resolveByBusinessId(booking.business_id);
        if (resolved) {
          const emailPayload = email
            ? (await (async () => {
                const rl = await resolveReminderLabels(supabase, booking.guest_phone, booking.business_id, [businessName, serviceName]);
                const { subject, html } = bookingReminderEmail(businessName, customerName, serviceName, booking.date, booking.time || '', booking.reference_code || '', undefined, undefined, rl.labels, rl.wrapperLabels);
                return { address: email!, subject, html };
              })())
            : null;

          const result = await sendOrEmail({
            messageCategory: 'service',
            supabase,
            sender: resolved.sender,
            to: booking.guest_phone.replace(/^\+/, ''),
            text: waMsg,
            email: emailPayload,
            businessName,
            alwaysEmail: true,
            smsFallback: { businessId: booking.business_id, idempotencyKey: `booking-reminder:${booking.id}:${hoursAhead}h` },
            emailBlock: { send: 'booking_reminder', businessId: booking.business_id },
          });
          if (result.whatsapp === 'sent') whatsappSent++;
          if (result.email === 'sent') remindersSent++;

          // Mark reminder as sent to prevent duplicates
          const flagUpdate: Record<string, boolean> = {};
          if (hoursAhead === 24) flagUpdate.reminder_24h_sent = true;
          else if (hoursAhead === 2) flagUpdate.reminder_2h_sent = true;
          if (Object.keys(flagUpdate).length > 0) {
            await supabase.from('bookings').update(flagUpdate).eq('id', booking.id);
          }
        }
      } else if (email) {
        // No phone — email only
        // #1166 F15: a blocked email gets no reminder.
        if (await customerEmailSendBlocked(supabase, { send: 'booking_reminder', businessId: booking.business_id, email })) continue;
        const rl = await resolveReminderLabels(supabase, booking.guest_phone, booking.business_id, [businessName, serviceName]);
        const { subject, html } = bookingReminderEmail(businessName, customerName, serviceName, booking.date, booking.time || '', booking.reference_code || '', undefined, undefined, rl.labels, rl.wrapperLabels);
        await sendEmail({ to: email, subject, html }).catch(err => logger.error('[REMINDERS] Email error:', err));
        remindersSent++;
      }
    }
  }

  // ── RESERVATION REMINDERS (check-in tomorrow) ──
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const { data: reservations } = await supabase
    .from('reservations')
    .select('id, check_in, guest_name, guest_email, guest_phone, reference_code, business_id, businesses!inner(name)')
    .eq('check_in', tomorrow)
    .in('status', ['confirmed', 'pending']);

  for (const res of reservations || []) {
    if (res.guest_phone && await blocksReminder(supabase, res.guest_phone)) continue;
    let email = (res as any).guest_email;
    const bizName = (res as any).businesses?.name || 'Your stay';
    const guestName = res.guest_name || 'Guest';

    // Look up email if not already available
    if (!email && res.guest_phone) {
      email = await findCustomerEmail(supabase, res.guest_phone, res.business_id);
    }

    if (res.guest_phone) {
      const waMsg = `Hi ${guestName}! Just a reminder — your check-in at *${bizName}* is tomorrow.\n\nRef: *${res.reference_code || ''}*\n\nSee you there! 🙏`;

      const resolved = await resolver.resolveByBusinessId(res.business_id);
      if (resolved) {
        const emailPayload = email
          ? (await (async () => {
              const rl = await resolveReminderLabels(supabase, res.guest_phone, res.business_id, [bizName]);
              const { subject, html } = bookingReminderEmail(bizName, guestName, 'your stay', res.check_in, '', res.reference_code || '', undefined, undefined, rl.labels, rl.wrapperLabels);
              return { address: email!, subject, html };
            })())
          : null;

        const result = await sendOrEmail({
          messageCategory: 'service',
          supabase,
          sender: resolved.sender,
          to: res.guest_phone.replace(/^\+/, ''),
          text: waMsg,
          email: emailPayload,
          businessName: bizName,
          alwaysEmail: true,
          smsFallback: { businessId: res.business_id, idempotencyKey: `reservation-reminder:${res.id}:${res.check_in}` },
          emailBlock: { send: 'reservation_reminder', businessId: res.business_id },
        });
        if (result.whatsapp === 'sent') whatsappSent++;
        if (result.email === 'sent') remindersSent++;
      }
    } else if (email) {
      // No phone — email only
      // No phone for language resolution — fail closed to English
      // #1166 F15: a blocked email gets no reminder.
      if (await customerEmailSendBlocked(supabase, { send: 'reservation_reminder', businessId: res.business_id, email })) continue;
      const { subject, html } = bookingReminderEmail(bizName, guestName, 'your stay', res.check_in, '', res.reference_code || '');
      await sendEmail({ to: email, subject, html }).catch(() => {});
      remindersSent++;
    }
  }

  // ── EVENT REMINDERS (event tomorrow) ──
  const { data: tomorrowEvents } = await supabase
    .from('events')
    .select('id, name, date, time, venue, business_id, businesses!inner(name, country_code)')
    .eq('date', tomorrow)
    .eq('status', 'published');

  for (const event of tomorrowEvents || []) {
    const { data: tickets } = await supabase
      .from('event_tickets')
      .select('id, guest_name, guest_phone, guest_email, reminder_sent')
      .eq('event_id', event.id)
      .eq('status', 'valid')
      .eq('reminder_sent', false);

    const bizName = (event as any).businesses?.name || 'Events';
    const eventCc = (event as any).businesses?.country_code || 'NG';
    const timeLabel = event.time ? ` at ${event.time}` : '';
    const dateLabel = formatDisplayDate(event.date, 'long', 'en', eventCc);

    for (const ticket of tickets || []) {
      if (!ticket.guest_phone) continue;
      if (await blocksReminder(supabase, ticket.guest_phone)) continue;

      const limit = await checkConversationLimit(supabase, event.business_id);
      if (!limit.allowed) continue;

      const guestName = ticket.guest_name || 'there';
      const waMsg = `Hi ${guestName}! Just a reminder — *${event.name}* is tomorrow${timeLabel}${event.venue ? ` at ${event.venue}` : ''}.\n\nHosted by *${bizName}*\n\nSee you there! 🎉`;

      const resolved = await resolver.resolveByBusinessId(event.business_id);
      if (resolved) {
        const emailPayload = ticket.guest_email
          ? (await (async () => {
              const rl = await resolveReminderLabels(supabase, ticket.guest_phone, event.business_id, [bizName, event.name]);
              const { subject, html } = bookingReminderEmail(bizName, guestName, event.name, event.date, event.time || '', '', undefined, undefined, rl.labels, rl.wrapperLabels);
              return { address: ticket.guest_email!, subject, html };
            })())
          : null;

        const result = await sendOrEmail({
          messageCategory: 'service',
          supabase,
          sender: resolved.sender,
          to: ticket.guest_phone.replace(/^\+/, ''),
          text: waMsg,
          email: emailPayload,
          businessName: bizName,
          alwaysEmail: true,
          smsFallback: { businessId: event.business_id, idempotencyKey: `event-reminder:${ticket.id}` },
          emailBlock: { send: 'event_reminder', businessId: event.business_id, countryCode: eventCc },
        });
        if (result.whatsapp === 'sent') whatsappSent++;
        if (result.email === 'sent') remindersSent++;

        // Mark reminder as sent to prevent duplicates
        await supabase.from('event_tickets').update({ reminder_sent: true }).eq('id', ticket.id);
      }
    }
  }

  // ── OVERDUE INVOICE REMINDERS ──
  // ── Party followup reminders ──
  // Send followup_message to confirmed guests X days before party date
  const { data: parties } = await supabase
    .from('parties')
    .select('id, name, date, time, venue, followup_message, followup_days_before, business_id, businesses:business_id(country_code)')
    .not('followup_message', 'is', null)
    .gte('date', new Date().toISOString().split('T')[0]);

  for (const party of parties || []) {
    if (!party.followup_message) continue;
    const date = followupDate(party.date,party.followup_days_before ?? 1);
    if(date !== new Date().toISOString().slice(0,10)) continue;
    try {
      const {preview} = await loadReminderPreview(supabase,party.id,'followup');
      const result = await deliverScheduledReminders(supabase,preview);
      whatsappSent += result.whatsappAccepted;
      remindersSent += result.emailAccepted;
    } catch { logger.warn('[PARTY REMINDER] Dispatch unavailable; no automatic retry of ambiguous submissions.'); }
  }

  // ── Overdue invoice reminders ──
  const { data: overdueInvoices } = await supabase
    .from('invoices')
    .select('id, customer_email, customer_phone, customer_name, total_amount, due_date, business_id, businesses!inner(name, country_code, subscription_tier, is_whitelabel)')
    .eq('status', 'overdue');

  for (const inv of overdueInvoices || []) {
    // #1166 F15/F16: a blocked email, or the invoice's blocked phone, gets no overdue
    // reminder email (the invoice itself stays payable, Q4 A).
    if (inv.customer_email && !(await customerEmailSendBlocked(supabase, {
      send: 'invoice_overdue_reminder', businessId: inv.business_id, email: inv.customer_email,
      phone: (inv as { customer_phone?: string | null }).customer_phone ?? null,
      countryCode: (inv as { businesses?: { country_code?: string | null } }).businesses?.country_code ?? null,
    }))) {
      const bizName = (inv as any).businesses?.name || 'Business';
      await sendEmail({
        to: inv.customer_email,
        subject: `Reminder: Invoice overdue — ${bizName}`,
        html: wrap(`<p>Hi ${escText(inv.customer_name || 'there')},</p><p>Your invoice from <strong>${escText(bizName)}</strong> for <strong>${escText(inv.total_amount)}</strong> was due on ${escText(inv.due_date)}.</p><p>Please complete your payment at your earliest convenience.</p>`, { businessName: (inv as any).businesses?.name || undefined, whitelabel: (inv as { businesses?: { is_whitelabel?: boolean | null } }).businesses?.is_whitelabel === true || (inv as { businesses?: { subscription_tier?: string | null } }).businesses?.subscription_tier === 'business', shopEmail: true }),
      }).catch(() => {});
      remindersSent++;
    }
  }

  return NextResponse.json({ ok: true, emailsSent: remindersSent, whatsappSent });
}
