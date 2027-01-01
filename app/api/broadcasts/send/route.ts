import { hasEmailMarketingPermission } from '@/lib/whatsapp-forms/email-consent';
import { dispatchNativeFormEmails, existingNativeEmailBatch } from '@/lib/whatsapp-forms/email-broadcast';
import { hasRecipientPermission } from '@/lib/merchants/recipient-permission';
import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { type SubscriptionTier } from '@/lib/constants';
import { loadPlatformSettings } from '@/lib/platformSettings';
import { resolveLimitTier } from '@/lib/trial-status';
import { logger } from '@/lib/logger';
import { ensurePlus } from '@/lib/utils/phone';
import { sendOrEmail, findCustomerEmail } from '@/lib/channels/send-or-email';
import { resolveTemplateCategory } from '@/lib/bot/automation/sealed-rule-actions';
import { businessNotificationEmail } from '@/lib/email/templates';
import { customerEmailSendBlocked } from '@/lib/customer-block';
import { estimateSmsCampaign, sendSmsCampaign } from '@/lib/sms/campaign';
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    // Rate limit: max 10 broadcasts per IP per hour
    const broadcastLimit = await rateLimitResponseAsync('broadcast:' + (request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'), 10, 3600_000);
    if (broadcastLimit) return broadcastLimit;

    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { business_id, message, template_name } = body as {
      business_id: string;
      message: string;
      phones: string[];
      template_name?: string;
    };

    const emailMode = body.channel === 'email';
    const smsMode = body.channel === 'sms';
    const responseIds = emailMode && Array.isArray(body.response_ids) ? [...new Set(body.response_ids)] as string[] : [];
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
    if (emailMode && (!uuid.test(body.request_id) || !responseIds.length || responseIds.length > 100
      || responseIds.some(id => typeof id !== 'string' || !uuid.test(id)) || typeof message !== 'string' || !message.trim() || message.length > 5000)) {
      return NextResponse.json({ message: 'Select up to 100 form responses and enter a message of up to 5,000 characters.' }, { status: 400 });
    }
    const phones: string[] = emailMode ? responseIds : body.phones;
    if (smsMode && (!uuid.test(body.request_id) || typeof message !== 'string' || message.length > 5000)) {
      return NextResponse.json({ message: 'An SMS campaign needs a request id and a message of up to 5,000 characters.' }, { status: 400 });
    }

    if (!business_id || !message || !phones?.length) {
      return NextResponse.json(
        { message: 'Missing required fields: business_id, message, phones' },
        { status: 400 },
      );
    }

    // Cap per-request recipients to prevent abuse
    const MAX_PER_REQUEST = 500;
    if (phones.length > MAX_PER_REQUEST) {
      return NextResponse.json(
        { message: `Too many recipients. Maximum ${MAX_PER_REQUEST} per request.` },
        { status: 400 },
      );
    }

    // Rate limit: max 3 sends per minute per business
    const rateLimited = await rateLimitResponseAsync(`broadcast:${business_id}`, 3, 60_000);
    if (rateLimited) return rateLimited;

    // ── Capability enforcement: broadcast/create_new ──
    const service = createServiceClient();
    const guard = await requireCapability(supabase, service, {
      businessId: business_id, userId: user.id, capability: 'broadcast', action: 'create_new',
    });
    if (!guard.allowed) {
      return NextResponse.json(guard.denial, { status: guard.status });
    }

    // Fetch full business details for broadcast logic
    const { data: business } = await service
      .from('businesses')
      .select('id, owner_id, name, subscription_tier, is_whitelabel, country_code')
      .eq('id', business_id)
      .single();

    if (!business) {
      return NextResponse.json({ message: 'Business not found' }, { status: 404 });
    }

    if (emailMode) {
      const existing = await existingNativeEmailBatch(service, business_id, body.request_id, responseIds, message);
      if (existing) return NextResponse.json({ ...existing, channel: 'email', success: existing.accepted === existing.total });
    }

    const tier = (business.subscription_tier || 'free') as SubscriptionTier;
    const settings = await loadPlatformSettings({ useServiceClient: true });
    // Guard already authorized broadcast. A Starter business in its feature trial
    // uses Premium limits; a Starter business with an admin override uses Pro limits.
    const limitTier = await resolveLimitTier(service, business.id, tier);
    const effectiveLimitTier: SubscriptionTier = limitTier === 'free' ? 'growth' : limitTier;
    const limits = settings.broadcast_limits[effectiveLimitTier];

    // Check conversation limit
    const { checkConversationLimit } = await import('@/lib/bot/conversation-guard');
    const convLimit = await checkConversationLimit(service, business.id);
    if (!convLimit.allowed) {
      return NextResponse.json(
        { message: `Monthly conversation limit reached (${convLimit.used}/${convLimit.limit}). Upgrade your plan for more conversations.` },
        { status: 403 },
      );
    }

    // Usage check for current month
    const monthKey = new Date().toISOString().slice(0, 7); // 'YYYY-MM'
    const { data: usage } = await service
      .from('broadcast_usage')
      .select('broadcast_count, recipient_count')
      .eq('business_id', business_id)
      .eq('month_key', monthKey)
      .maybeSingle();

    const currentBroadcasts = usage?.broadcast_count ?? 0;
    const currentRecipients = usage?.recipient_count ?? 0;

    if (limits.maxBroadcasts !== Infinity && currentBroadcasts >= limits.maxBroadcasts) {
      return NextResponse.json(
        { message: `Monthly broadcast limit reached (${limits.maxBroadcasts} broadcasts). Upgrade your plan for more.` },
        { status: 429 },
      );
    }

    if (limits.maxRecipients !== Infinity && currentRecipients + phones.length > limits.maxRecipients) {
      const remaining = limits.maxRecipients - currentRecipients;
      return NextResponse.json(
        { message: `Recipient limit would be exceeded. You can send to ${remaining} more recipients this month (${limits.maxRecipients} total).` },
        { status: 429 },
      );
    }

    if (emailMode) {
      const result = await dispatchNativeFormEmails({ db: service, businessId: business_id, businessName: business.name, whitelabel: business.is_whitelabel === true || business.subscription_tier === 'business',
        responseIds, requestId: body.request_id, message });
      return NextResponse.json({ ...result, channel: 'email', success: result.accepted === result.total });
    }

    if (smsMode) {
      // SMS campaign (#1131): charged per page from messaging credit, NG/GH only.
      const estimate = await estimateSmsCampaign(service, { businessCountry: business.country_code, phones, message });
      if (!estimate.available) {
        const why = estimate.problem === 'not_configured' ? 'SMS is not switched on yet.'
          : estimate.problem === 'country_not_supported' ? 'SMS campaigns are available for businesses in Nigeria and Ghana only.'
          : 'SMS pricing is not set up for your country yet.';
        return NextResponse.json({ message: why }, { status: 400 });
      }
      if (estimate.tooLong) {
        return NextResponse.json({ message: 'This message is too long for SMS (more than 10 pages). Shorten it and try again.' }, { status: 400 });
      }
      if (estimate.quietHoursNow) {
        return NextResponse.json({ message: 'SMS campaigns are not sent between 8pm and 8am. Try again after 8am.' }, { status: 422 });
      }
      const result = await sendSmsCampaign(service, {
        businessId: business_id, businessCountry: business.country_code, requestId: body.request_id, phones, message,
      });
      if (result.sent > 0) {
        await service.rpc('increment_broadcast_usage', { p_business_id: business_id, p_recipient_count: result.sent });
      }
      return NextResponse.json({
        channel: 'sms',
        success: result.sent > 0 && result.sent === phones.length,
        ...result,
        total: phones.length,
        pages: estimate.pages,
        unicode: estimate.unicode,
        price_per_page_minor: estimate.pricePerPageMinor,
      });
    }

    // Resolve the sender for this business
    const resolver = new ChannelResolver(service);
    const resolved = await resolver.resolveByBusinessId(business_id);

    if (!resolved) {
      return NextResponse.json(
        { message: "WhatsApp isn't connected for this business yet. Please contact support." },
        { status: 400 },
      );
    }

    const sender = resolved.sender;

    let sentCount = 0;
    let emailOnlyCount = 0;
    let usedTemplate = false;
    // Resolve once from the actual sending WABA; UI labels are not categories.
    let templateCategory: Awaited<ReturnType<typeof resolveTemplateCategory>> = null;
    if (template_name && sender.sendTemplate) {
      try {
        templateCategory = await resolveTemplateCategory(resolved.cloud, template_name);
      } catch {
        logger.warn('[BROADCAST] Template category lookup unavailable; using guarded text fallback.');
      }
    }

    // Build the formatted fallback text (used when template isn't available)
    const TEMPLATE_WRAPPERS: Record<string, (biz: string, msg: string) => string> = {
      business_update: (biz, msg) => `Hello! Here is an update from *${biz}*:\n\n${msg}\n\nReply to this message if you have any questions.`,
      business_reminder: (biz, msg) => `Hello! Here is a reminder from *${biz}*:\n\n${msg}\n\nWe look forward to seeing you. Reply if you need any help.`,
      business_event: (biz, msg) => `Hello! Here is an upcoming event from *${biz}*:\n\n${msg}\n\nWe hope to see you there. Reply for more details or to RSVP.`,
      business_promotion: (biz, msg) => `Hi there! *${biz}* has a special message for you:\n\n${msg}\n\nDon't miss out — reply to learn more or take action today!`,
    };
    const wrapper = template_name ? TEMPLATE_WRAPPERS[template_name] : null;
    const formattedText = wrapper ? wrapper(business.name, message) : message;

    for (const phone of phones) {
      try {
        if (!await hasRecipientPermission(service, business_id, phone, 'marketing')) continue;
        // Check opt-out before sending promotional message (scoped to this business)
        // Normalize phone to +E.164 — STOP records are stored with ensurePlus (#721)
        const { count: optOutCount, error: optOutErr } = await service
          .from('messaging_opt_outs')
          .select('id', { count: 'exact', head: true })
          .eq('phone', ensurePlus(phone))
          .eq('business_id', business_id)
          .eq('channel', 'whatsapp')
          .is('resubscribed_at', null);
        if (optOutErr || optOutCount === null) {
          logger.error('[BROADCAST] Opt-out check failed — suppressing send:', optOutErr?.message);
          continue;
        }
        if (optOutCount > 0) {
          // Skip — customer opted out of this business
          continue;
        }

        let sent = false;
        let emailAccepted = false;

        // Try template first (works outside 24h window)
        if (template_name && sender.sendTemplate && templateCategory) {
          try {
            const templateResult = await sender.sendTemplate({
              to: phone,
              templateName: template_name,
              templateParams: [business.name, message],
              messageCategory: templateCategory,
            });
            sent = templateResult.success !== false;
            if (sent) usedTemplate = true;
          } catch (templateErr) {
            // Template failed (not approved, not provisioned, etc.) — fall back to text
            logger.warn(`[BROADCAST] Template "${template_name}" failed for ...${phone.slice(-4)}, falling back to text:`, (templateErr as Error).message);
          }
        }

        // Fallback: send via sendOrEmail (WhatsApp + email fallback/dual delivery)
        if (!sent) {
          const customerEmail = await findCustomerEmail(service, phone, business_id);
          let emailOpt: { address: string; subject: string; html: string } | null = null;
          // #1166 F15/F16/F22: a blocked email (or a blocked phone's email copy) is
          // left out exactly like an email without marketing permission.
          if (customerEmail && await hasEmailMarketingPermission(service, business_id, customerEmail, phone, true)
            && !(await customerEmailSendBlocked(service, { send: 'broadcast_email_copy', businessId: business_id, email: customerEmail, phone, countryCode: business.country_code }))) {
            const tmpl = businessNotificationEmail({
              businessName: business.name,
              title: 'Broadcast Message',
              message: formattedText,
            });
            emailOpt = { address: customerEmail, subject: tmpl.subject, html: tmpl.html };
          }

          const delivery = await sendOrEmail({
            supabase: service,
            sender,
            to: phone,
            text: formattedText,
            email: emailOpt,
            businessName: business.name,
            alwaysEmail: true,
            // Campaign text stays a paid (marketing) message (#1075).
            messageCategory: 'marketing',
          });
          sent = delivery.whatsapp === 'sent';
          emailAccepted = delivery.email === 'sent';
        }

        if (!sent) {
          if (emailAccepted) emailOnlyCount++;
          await service.from('notifications').insert({
            business_id, recipient_phone: phone, type: 'system',
            channel: 'whatsapp', status: 'failed', body: message,
            failed_reason: emailAccepted ? 'WhatsApp not accepted; email fallback accepted' : 'WhatsApp message not accepted',
          });
          continue;
        }

        await service.from('notifications').insert({
          business_id,
          recipient_phone: phone,
          type: 'system',
          channel: 'whatsapp',
          status: 'sent',
          body: message,
          sent_at: new Date().toISOString(),
        });

        sentCount++;
      } catch (err) {
        logger.error(`[BROADCAST] Failed to send to ...${phone.slice(-4)}:`, err);
        await service.from('notifications').insert({
          business_id,
          recipient_phone: phone,
          type: 'system',
          channel: 'whatsapp',
          status: 'failed',
          body: message,
          failed_reason: (err as Error).message,
        });
      }
    }

    // Increment usage via RPC
    await service.rpc('increment_broadcast_usage', {
      p_business_id: business_id,
      p_recipient_count: phones.length,
    });

    return NextResponse.json({
      success: sentCount === phones.length,
      sent: sentCount,
      not_sent: phones.length - sentCount,
      email_only: emailOnlyCount,
      total: phones.length,
      used_template: usedTemplate,
      usage: {
        broadcasts_used: currentBroadcasts + 1,
        recipients_used: currentRecipients + phones.length,
        broadcasts_limit: limits.maxBroadcasts,
        recipients_limit: limits.maxRecipients,
      },
    });
  } catch (error) {
    logger.error('Broadcast send error:', error);
    return NextResponse.json(
      { message: 'Something went wrong' },
      { status: 500 },
    );
  }
}
