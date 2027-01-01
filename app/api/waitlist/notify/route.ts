import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { authenticateRequest } from '@/lib/api-auth';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { sendOrEmail, findCustomerEmail } from '@/lib/channels/send-or-email';
import { templateCategory } from '@/lib/channels/send-with-template';
import { businessNotificationEmail } from '@/lib/email/templates';

export async function POST(request: NextRequest) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'waitlist-notify'), 20, 60_000);
    if (rateLimit) return rateLimit;

    const body = await request.json();
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
    if (auth instanceof NextResponse) return auth;

    const { businessId, entryId, count } = body;
    if (!businessId) {
      return NextResponse.json({ error: 'businessId required' }, { status: 400 });
    }

    const supabase = createServiceClient();

    // Get business name
    const { data: biz } = await supabase
      .from('businesses')
      .select('name')
      .eq('id', businessId)
      .single();

    const bizName = biz?.name || 'Business';

    // Get channel resolver for sending messages
    const resolver = new ChannelResolver(supabase);
    const resolved = await resolver.resolveByBusinessId(businessId);

    if (!resolved) {
      return NextResponse.json({ error: 'No messaging channel configured' }, { status: 400 });
    }

    let entries;
    // How many customers to tell. A customer who cannot be reached stays waiting and does not use
    // up a place, so the next ones in line are still told (#1710); the extra candidates keep one
    // request bounded.
    let wanted = 1;
    const EXTRA_CANDIDATES = 20;

    if (entryId) {
      // Notify a specific entry
      const { data } = await supabase
        .from('waitlist_entries')
        .select('id, customer_phone, customer_name')
        .eq('id', entryId)
        .eq('business_id', businessId)
        .eq('status', 'waiting')
        .limit(1);
      entries = data;
    } else {
      // Notify first N waiting entries
      const limit = count || 5;
      wanted = limit;
      const { data } = await supabase
        .from('waitlist_entries')
        .select('id, customer_phone, customer_name')
        .eq('business_id', businessId)
        .eq('status', 'waiting')
        .order('created_at', { ascending: true })
        .limit(limit + EXTRA_CANDIDATES);
      entries = data;
    }

    if (!entries || entries.length === 0) {
      return NextResponse.json({ message: 'No waiting entries to notify' });
    }

    const notified: string[] = [];
    // #1710: the template goes only with its Meta category (the send guard refuses one without it).
    const bookingTemplateCategory = resolved.sender.sendTemplate
      ? await templateCategory(resolved.cloud, 'booking_confirmation') : null;

    for (const entry of entries) {
      if (notified.length >= wanted) break;
      try {
        const phone = entry.customer_phone.startsWith('+')
          ? entry.customer_phone.slice(1)
          : entry.customer_phone;

        const name = entry.customer_name || 'there';
        const msg = `Hi ${name}! Great news — a spot has opened up at ${bizName}. Would you like to book? Reply *yes* to confirm or *no* to pass.`;
        // Try template first (waitlist notifications are often outside 24h)
        let sent = false;
        if (resolved.sender.sendTemplate && bookingTemplateCategory) {
          try {
            const r = await resolved.sender.sendTemplate({ messageCategory: bookingTemplateCategory, to: phone, templateName: 'booking_confirmation', templateParams: [bizName, 'Waitlist spot available'] });
            sent = r.success !== false;
          } catch { /* template failed */ }
        }
        if (!sent) {
          const customerEmail = await findCustomerEmail(supabase, phone, businessId);
          let emailOpt: { address: string; subject: string; html: string } | null = null;
          if (customerEmail) {
            const tmpl = businessNotificationEmail({
              businessName: bizName,
              title: 'A Spot Has Opened Up!',
              message: `Hi ${name}! Great news — a spot has opened up at ${bizName}. Would you like to book?`,
            });
            emailOpt = { address: customerEmail, subject: tmpl.subject, html: tmpl.html };
          }

          const delivery = await sendOrEmail({
            messageCategory: 'service',
            supabase,
            sender: resolved.sender,
            to: phone,
            text: msg,
            email: emailOpt,
            businessName: bizName,
            alwaysEmail: true,
            emailBlock: { send: 'waitlist_spot_opened', businessId },
          });
          sent = delivery.whatsapp === 'sent' || delivery.email === 'sent';
        }
        // #1710: nothing reached the customer; keep the entry waiting so it can be notified again.
        if (!sent) continue;

        await supabase
          .from('waitlist_entries')
          .update({ status: 'notified', notified_at: new Date().toISOString() })
          .eq('id', entry.id);

        notified.push(entry.id);
      } catch (err) {
        logger.error('[WAITLIST] Notify error for entry:', entry.id, err);
      }
    }

    return NextResponse.json({ success: true, notified_count: notified.length });
  } catch (error) {
    logger.error('[WAITLIST] Notify error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
