import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { sendWithTemplate } from '@/lib/channels/send-with-template';
import { rateLimitResponseAsync, checkRateLimitAsync, getRateLimitKey } from '@/lib/rate-limit';
import { formatDisplayDate, formatDisplayTime } from '@/lib/bot/format-date';
import { logger } from '@/lib/logger';
import { toInviteGuestPhone, inviteGuestPhoneVariants, adoptExistingInvite } from '@/lib/parties/invite-phone';
import { webCheckoutBlocked, customerBlockedResponse, businessCountryForBlock } from '@/lib/customer-block';
import { escText } from '@/lib/email/escape';
import { wrap } from '@/lib/email/layout';

/** Invite messages to one recipient for one event/party per day. Sends are billed to the business. */
const INVITE_SENDS_PER_RECIPIENT = 3;
const INVITE_SEND_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Shared (Redis when configured) cap on invite messages to one recipient for one target. */
async function inviteSendAllowed(targetId: string, recipient: string): Promise<boolean> {
  const { allowed } = await checkRateLimitAsync(
    `invite-send:${targetId}:${recipient.toLowerCase()}`, INVITE_SENDS_PER_RECIPIENT, INVITE_SEND_WINDOW_MS,
  );
  return allowed;
}

/**
 * POST /api/invite/optin
 * Public endpoint — guest opts in to receive a WhatsApp invite.
 * Creates an event_invite record and sends the invite via WhatsApp.
 * The RSVP link of an invite that already exists is only ever sent to that
 * invite's own phone, never returned in the response.
 */
export async function POST(request: NextRequest) {
  const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'invite-optin'), 5, 10 * 60_000);
  if (rateLimit) return rateLimit;

  try {
    const { eventId, partyId, name, phone, email: guestEmail } = await request.json();

    if ((!eventId && !partyId) || (!phone && !guestEmail)) {
      return NextResponse.json({ error: 'eventId or partyId, and phone or email are required' }, { status: 400 });
    }

    const rawDigits = phone ? String(phone).replace(/\D/g, '') : '';
    let cleanPhone = rawDigits;
    if (cleanPhone && cleanPhone.length < 7) {
      return NextResponse.json({ error: 'Invalid phone number' }, { status: 400 });
    }
    if (!cleanPhone && !guestEmail) {
      return NextResponse.json({ error: 'Please provide a phone number or email' }, { status: 400 });
    }

    const guestName = typeof name === 'string' ? name.trim().slice(0, 200) : null;
    const supabase = createServiceClient();

    // Fetch event/party details
    let target: { id: string; name: string; date: string; time: string | null; venue: string | null; business_id: string; invite_message: string | null; dress_code?: string | null } | null = null;

    if (partyId) {
      const { data } = await supabase
        .from('parties')
        .select('id, name, date, time, venue, business_id, invite_message, dress_code')
        .eq('id', partyId)
        .single();
      target = data;
    } else {
      const { data } = await supabase
        .from('events')
        .select('id, name, date, time, venue, business_id, invite_message')
        .eq('id', eventId)
        .eq('status', 'published')
        .single();
      if (data) target = { ...data, dress_code: null };
    }

    if (!target) {
      return NextResponse.json({ error: 'Event not found' }, { status: 404 });
    }

    // #1166 Q7 C: a blocked phone or email cannot ask to be invited.
    if (await webCheckoutBlocked(supabase, {
      route: 'invite-optin', businessId: target.business_id, phone: phone == null ? null : String(phone), email: guestEmail, countryCode: await businessCountryForBlock(supabase, target.business_id),
    })) {
      return customerBlockedResponse();
    }

    // Store international digits so the bot's RSVP lookup matches the WhatsApp sender
    if (cleanPhone) {
      const { data: phoneBiz } = await supabase.from('businesses').select('country_code').eq('id', target.business_id).single();
      cleanPhone = toInviteGuestPhone(cleanPhone, phoneBiz?.country_code);
    }

    // Check if already invited (only if we have a phone)
    if (cleanPhone) {
      const findQuery = supabase
        .from('event_invites')
        .select('id, invite_token, status, guest_phone')
        .in('guest_phone', inviteGuestPhoneVariants(cleanPhone, rawDigits))
        .eq('business_id', target.business_id);

      if (partyId) findQuery.eq('party_id', partyId);
      else findQuery.eq('event_id', eventId);

      const { data: existingRows } = await findQuery;
      const existing = await adoptExistingInvite(supabase, existingRows, cleanPhone);

      if (existing) {
        // The link goes only to the phone already on the list, whatever the RSVP status, so the
        // guest can reply or change their answer (Owner decision 2026-11-23). Never return it,
        // its token or the status: the caller has not proved they own that phone.
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
        const inviteLink = `${appUrl}/rsvp/${existing.invite_token}`;

        let whatsappSent = false;
        try {
          const resolver = new ChannelResolver(supabase);
          const resolved = await resolver.resolveByBusinessId(target.business_id);
          if (resolved && await inviteSendAllowed(target.id, cleanPhone)) {
            // Get host name
            const { data: biz } = await supabase.from('businesses').select('name, owner_id, subscription_tier, is_whitelabel, country_code').eq('id', target.business_id).single();
            let hostName = biz?.name || '';
            if (biz?.owner_id) {
              const { data: owner } = await supabase.from('profiles').select('first_name, last_name').eq('id', biz.owner_id).single();
              if (owner?.first_name) hostName = `${owner.first_name}${owner.last_name ? ` ${owner.last_name}` : ''}`;
            }

            const cc = biz?.country_code || 'NG';
            const dateLabel = formatDisplayDate(target.date, 'long-year', 'en', cc);
            const timeLabel = target.time ? formatDisplayTime(target.time, 'en', cc) : '';

            const message = [
              `🎉 *You're Invited!*`, '',
              hostName ? `*${hostName}* invites you to:` : '',
              `*${target.name}*`,
              `📅 ${dateLabel}${timeLabel ? ` at ${timeLabel}` : ''}`,
              target.venue ? `📍 ${target.venue}` : '',
              '', `RSVP: ${inviteLink}`,
            ].filter(Boolean).join('\n');

            try {
              await resolved.sender.sendButtons({
                messageCategory: 'service',
                to: cleanPhone,
                body: message,
                buttons: [
                  { id: `rsvp_yes_${existing.id}`, title: "Yes, I'll be there!" },
                  { id: `rsvp_maybe_${existing.id}`, title: 'Maybe' },
                  { id: `rsvp_no_${existing.id}`, title: "Can't make it" },
                ],
              });
              whatsappSent = true;
            } catch {
              // Buttons failed (cold number) — fall back to template
              const eventDetails = `${hostName ? `${hostName} invites you to ` : ''}${target.name} on ${dateLabel}${timeLabel ? ` at ${timeLabel}` : ''}${target.venue ? ` at ${target.venue}` : ''}`;
              const templateResult = await sendWithTemplate({
                sender: resolved.sender,
                cloud: resolved.cloud,
                to: cleanPhone,
                templateName: 'waaiio_event_invite',
                templateParams: [eventDetails, inviteLink],
                templateOnly: true,
              });
              whatsappSent = templateResult.sent;
            }
          }
        } catch (err) {
          logger.error('[INVITE-OPTIN] Re-send WhatsApp error:', err);
        }

        return NextResponse.json({
          success: true,
          already_invited: true,
          whatsapp_sent: whatsappSent,
        });
      }
    }

    // Create invite
    const insertPayload: Record<string, unknown> = {
      business_id: target.business_id,
      guest_phone: cleanPhone || `e${Date.now().toString(36)}`,
      ...(guestName ? { guest_name: guestName } : {}),
      ...(guestEmail ? { guest_email: guestEmail.trim() } : {}),
      ...(partyId ? { party_id: partyId, event_id: null } : { event_id: eventId, party_id: null }),
    };

    const { data: invite, error: insertErr } = await supabase
      .from('event_invites')
      .insert(insertPayload)
      .select('id, invite_token')
      .single();

    if (insertErr || !invite) {
      logger.error('[INVITE-OPTIN] Insert error:', insertErr);
      return NextResponse.json({ error: 'Failed to create invite' }, { status: 500 });
    }

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
    const inviteLink = `${appUrl}/rsvp/${invite.invite_token}`;

    // Get host name
    const { data: biz } = await supabase
      .from('businesses')
      .select('name, owner_id, subscription_tier, is_whitelabel, country_code')
      .eq('id', target.business_id)
      .single();

    let hostName = biz?.name || '';
    if (biz?.owner_id) {
      const { data: owner } = await supabase
        .from('profiles')
        .select('first_name, last_name')
        .eq('id', biz.owner_id)
        .single();
      if (owner?.first_name) {
        hostName = `${owner.first_name}${owner.last_name ? ` ${owner.last_name}` : ''}`;
      }
    }

    // Format date
    const bizCc = biz?.country_code || 'NG';
    const dateLabel = formatDisplayDate(target.date, 'long-year', 'en', bizCc);
    const timeLabel = target.time ? formatDisplayTime(target.time, 'en', bizCc) : '';

    // Send WhatsApp invite (opt-in — they submitted their number)
    let whatsappSent = false;
    try {
      const resolver = new ChannelResolver(supabase);
      const resolved = await resolver.resolveByBusinessId(target.business_id);

      if (resolved && (!cleanPhone || await inviteSendAllowed(target.id, cleanPhone))) {
        const messageParts = [
          `🎉 *You're Invited!*`,
          '',
          hostName ? `*${hostName}* invites you to:` : '',
          `*${target.name}*`,
          `📅 ${dateLabel}${timeLabel ? ` at ${timeLabel}` : ''}`,
          target.venue ? `📍 ${target.venue}` : '',
          target.dress_code ? `👔 Dress code: ${target.dress_code}` : '',
          target.invite_message ? `\n${target.invite_message}` : '',
          '',
          `RSVP: ${inviteLink}`,
        ];
        const message = messageParts.filter(Boolean).join('\n');

        try {
          await resolved.sender.sendButtons({
            messageCategory: 'service',
            to: cleanPhone,
            body: message,
            buttons: [
              { id: `rsvp_yes_${invite.id}`, title: "Yes, I'll be there!" },
              { id: `rsvp_maybe_${invite.id}`, title: 'Maybe' },
              { id: `rsvp_no_${invite.id}`, title: "Can't make it" },
            ],
          });
          whatsappSent = true;
        } catch {
          // Buttons failed (cold number) — fall back to template
          const hostPrefix = hostName ? `${hostName} invites you to ` : '';
          const eventDetails = `${hostPrefix}${target.name} on ${dateLabel}${timeLabel ? ` at ${timeLabel}` : ''}${target.venue ? ` at ${target.venue}` : ''}`;
          const templateResult = await sendWithTemplate({
            sender: resolved.sender,
            cloud: resolved.cloud,
            to: cleanPhone,
            templateName: 'waaiio_event_invite',
            templateParams: [eventDetails, inviteLink],
            templateOnly: true,
          });
          whatsappSent = templateResult.sent;
        }
      }
    } catch (err) {
      logger.error('[INVITE-OPTIN] WhatsApp send error:', err);
    }

    // Send email invite if email provided
    let emailSent = false;
    if (guestEmail && typeof guestEmail === 'string' && guestEmail.includes('@') && await inviteSendAllowed(target.id, guestEmail.trim())) {
      try {
        const { sendEmail } = await import('@/lib/email/client');
        await sendEmail({
          to: guestEmail.trim(),
          subject: `${hostName || 'You\'re'} invited: ${target.name}`,
          // E3: the shop's layout; same words. Same white-label rule as the body's "Powered by" line
          // (main): a business-tier shop's guests see no Waaiio branding.
          html: wrap(`
            <div style="font-family: sans-serif; max-width: 500px; margin: 0 auto;">
              <h2 style="color: #6C2BD9;">You're Invited! 🎉</h2>
              ${hostName ? `<p style="color: #555;"><strong>${escText(hostName)}</strong> invites you to:</p>` : ''}
              <h3>${escText(target.name)}</h3>
              <p>📅 ${dateLabel}${timeLabel ? ` at ${timeLabel}` : ''}</p>
              ${target.venue ? `<p>📍 ${escText(target.venue)}</p>` : ''}
              ${target.dress_code ? `<p>👔 Dress code: ${escText(target.dress_code)}</p>` : ''}
              ${target.invite_message ? `<p style="color: #666; font-style: italic;">"${escText(target.invite_message)}"</p>` : ''}
              <div style="margin: 24px 0;">
                <a href="${inviteLink}" style="background: #6C2BD9; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: bold;">RSVP Now</a>
              </div>
              ${biz?.is_whitelabel !== true && biz?.subscription_tier !== 'business' ? '<p style="color: #999; font-size: 12px;">Powered by Waaiio</p>' : ''}
            </div>
          `, { businessName: biz?.name || undefined, whitelabel: biz?.is_whitelabel === true || biz?.subscription_tier === 'business', shopEmail: true }),
        });
        emailSent = true;
      } catch (emailErr) {
        logger.error('[INVITE-OPTIN] Email error:', emailErr);
      }
    }

    // Get the WhatsApp number for Click-to-WhatsApp RSVP
    let waNumber = '';
    try {
      const resolver2 = new ChannelResolver(supabase);
      const resolved2 = await resolver2.resolveByBusinessId(target.business_id);
      if (resolved2?.channel?.phone_number) {
        waNumber = resolved2.channel.phone_number.replace(/\D/g, '');
      }
    } catch { /* non-critical */ }

    return NextResponse.json({
      success: true,
      whatsapp_sent: whatsappSent,
      email_sent: emailSent,
      rsvp_url: inviteLink,
      invite_token: invite.invite_token,
      wa_number: waNumber,
    });
  } catch (error) {
    logger.error('[INVITE-OPTIN] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
