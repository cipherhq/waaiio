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
    // #1710: how many to tell is a whole number from 1 to 50; left out, the first 5 as before.
    if (count !== undefined && !(Number.isInteger(count) && count >= 1 && count <= 50)) {
      return NextResponse.json({ error: 'count must be a whole number from 1 to 50' }, { status: 400 });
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
    const PAGE = 1000;
    const MAX_WAITING_READ = 20000;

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
      const limit: number = count ?? 5;
      wanted = limit;
      // Owner 2026-12-31, "Try them last": customers never tried-and-failed go first, oldest first;
      // then those a send failed for, the longest-ago failure first. A failed send stamps updated_at
      // (and the M020 trigger stamps it on every update; nothing else updates a waiting entry), so
      // updated_at later than created_at marks a failure. PostgREST can't compare two columns, so the
      // list is read page by page (light columns), stopping once enough never-failed customers are found,
      // and ordered here; sends stay bounded by limit + EXTRA_CANDIDATES.
      type Waiting = { id: string; customer_phone: string; customer_name: string | null; created_at: string; updated_at: string | null };
      const failedAt = (e: Waiting) =>
        e.updated_at && Date.parse(e.updated_at) > Date.parse(e.created_at) ? Date.parse(e.updated_at) : null;
      const needed = limit + EXTRA_CANDIDATES;
      const data: Waiting[] = [];
      let freshSeen = 0;
      for (let from = 0; ; from += PAGE) {
        const { data: page, error: pageError } = await supabase
          .from('waitlist_entries')
          .select('id, customer_phone, customer_name, created_at, updated_at')
          .eq('business_id', businessId)
          .eq('status', 'waiting')
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, from + PAGE - 1);
        // A failed read must not look like a short or empty waiting list.
        if (pageError) throw new Error(`Waitlist read failed: ${pageError.message}`);
        const rows = (page as Waiting[] | null) || [];
        data.push(...rows);
        freshSeen += rows.filter(e => failedAt(e) === null).length;
        if (rows.length < PAGE) break;
        // Pages come oldest first, so once enough never-failed customers are found they are the
        // ones that go first; later pages cannot change the pick.
        if (freshSeen >= needed) break;
        if (data.length >= MAX_WAITING_READ) {
          logger.warn('[WAITLIST] Waiting list longer than the read cap; later entries not considered this time:', businessId);
          break;
        }
      }
      const fresh = data.filter(e => failedAt(e) === null);
      const failed = data.filter(e => failedAt(e) !== null)
        .sort((a, b) => (failedAt(a) as number) - (failedAt(b) as number));
      entries = [...fresh, ...failed].slice(0, needed);
    }

    if (!entries || entries.length === 0) {
      return NextResponse.json({ message: 'No waiting entries to notify' });
    }

    const notified: string[] = [];
    // #1710: the template goes only with its Meta category (the send guard refuses one without it).
    const bookingTemplateCategory = resolved.sender.sendTemplate
      ? await templateCategory(resolved.cloud, 'booking_confirmation') : null;

    // #1710: put a claimed entry back to waiting when nothing reached the customer. Tried twice;
    // if it still fails the entry stays marked notified with no message sent, so log it to fix by hand.
    // 'expired' too: a "no" typed while the send was in flight (bot.service.ts yes/no handler) declined
    // an invitation that never arrived, so the customer keeps their place.
    const release = async (id: string, claimedAt: string) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { error } = await supabase
          .from('waitlist_entries')
          .update({ status: 'waiting', notified_at: null, updated_at: new Date().toISOString() })
          .eq('id', id)
          .in('status', ['notified', 'expired'])
          .eq('notified_at', claimedAt);
        if (!error) return;
      }
      logger.error('[WAITLIST] Could not put back to waiting after a failed send; entry shows notified but nobody was told:', id);
    };

    for (const entry of entries) {
      if (notified.length >= wanted) break;
      let claimedAt: string | null = null;
      try {
        const phone = entry.customer_phone.startsWith('+')
          ? entry.customer_phone.slice(1)
          : entry.customer_phone;

        // #1710: claim the entry before sending, only while it is still waiting, so two Notify
        // requests at once can't both message the same customer. A send that reaches no one
        // puts it back below.
        const claimStamp = new Date().toISOString();
        const { data: claimed } = await supabase
          .from('waitlist_entries')
          .update({ status: 'notified', notified_at: claimStamp })
          .eq('id', entry.id)
          .eq('status', 'waiting')
          .select('id');
        if (!claimed || claimed.length === 0) continue;
        claimedAt = claimStamp;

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
        // #1710: nothing reached the customer; put the entry back to waiting so it can be notified again.
        if (!sent) {
          await release(entry.id, claimedAt);
          continue;
        }

        notified.push(entry.id);
      } catch (err) {
        logger.error('[WAITLIST] Notify error for entry:', entry.id, err);
        if (claimedAt) await release(entry.id, claimedAt).catch(() => undefined);
      }
    }

    return NextResponse.json({ success: true, notified_count: notified.length });
  } catch (error) {
    logger.error('[WAITLIST] Notify error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
