import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { verifyCronAuth } from '@/lib/cron-auth';
import { logger } from '@/lib/logger';
import { ensurePlus } from '@/lib/utils/phone';
import { hasRecipientPermission } from '@/lib/merchants/recipient-permission';
import { resolveTemplateCategory } from '@/lib/bot/automation/sealed-rule-actions';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const supabase = createServiceClient();

  // Find broadcasts that are due
  const { data: due } = await supabase
    .from('business_broadcasts')
    .select('id, business_id, message, template_name, phones, recipient_count')
    .eq('status', 'scheduled')
    .lte('scheduled_at', new Date().toISOString())
    .order('scheduled_at', { ascending: true })
    .limit(5); // Process max 5 per cron tick to stay within 60s

  if (!due || due.length === 0) {
    return NextResponse.json({ processed: 0 });
  }

  let totalProcessed = 0;

  for (const broadcast of due) {
    // Mark as sending (prevents duplicate processing)
    const { data: locked, error: lockErr } = await supabase
      .from('business_broadcasts')
      .update({ status: 'sending' })
      .eq('id', broadcast.id)
      .eq('status', 'scheduled')
      .select('id');

    // Another instance grabbed it, or it was cancelled meanwhile (a shop leaving its own number, M596).
    if (lockErr || !locked?.length) continue;

    try {
      // Fetch business for sender resolution
      const { data: business } = await supabase
        .from('businesses')
        .select('id, name, country_code')
        .eq('id', broadcast.business_id)
        .single();

      if (!business) {
        await supabase.from('business_broadcasts').update({
          status: 'failed', error_message: 'Business not found',
        }).eq('id', broadcast.id);
        continue;
      }

      // Resolve sender
      const resolver = new ChannelResolver(supabase);
      const resolved = await resolver.resolveByBusinessId(broadcast.business_id);

      if (!resolved) {
        await supabase.from('business_broadcasts').update({
          status: 'failed', error_message: 'No active WhatsApp channel for this business',
        }).eq('id', broadcast.id);
        continue;
      }

      const sender = resolved.sender;

      let sentCount = 0;
      let failedCount = 0;
      let eligibleCount = 0;
      let templateCategory: Awaited<ReturnType<typeof resolveTemplateCategory>> = null;
      if (broadcast.template_name && sender.sendTemplate) {
        try {
          templateCategory = await resolveTemplateCategory(resolved.cloud, broadcast.template_name);
        } catch {
          logger.warn('[SCHEDULED-BROADCAST] Template category unavailable; using guarded text fallback.');
        }
      }

      const TEMPLATE_WRAPPERS: Record<string, (biz: string, msg: string) => string> = {
        business_update: (biz, msg) => `Hello! Here is an update from *${biz}*:\n\n${msg}\n\nReply to this message if you have any questions.`,
        business_reminder: (biz, msg) => `Hello! Here is a reminder from *${biz}*:\n\n${msg}\n\nWe look forward to seeing you. Reply if you need any help.`,
        business_event: (biz, msg) => `Hello! Here is an upcoming event from *${biz}*:\n\n${msg}\n\nWe hope to see you there. Reply for more details or to RSVP.`,
        business_promotion: (biz, msg) => `Hi there! *${biz}* has a special message for you:\n\n${msg}\n\nDon't miss out — reply to learn more or take action today!`,
      };
      const wrapper = broadcast.template_name ? TEMPLATE_WRAPPERS[broadcast.template_name] : null;
      const formattedText = wrapper ? wrapper(business.name, broadcast.message) : broadcast.message;

      // A shop that leaves its own number cancels its sending broadcasts (M596); stop before the next 25
      // recipients rather than go on sending from the number it left. An unreadable status also stops it.
      let stopped = false;
      let processed = 0;
      for (const phone of broadcast.phones) {
        if (processed % 25 === 0) {
          const { data: now, error: nowErr } = await supabase.from('business_broadcasts').select('status').eq('id', broadcast.id).maybeSingle();
          if (nowErr || now?.status !== 'sending') { stopped = true; break; }
        }
        processed++;
        try {
          if (!await hasRecipientPermission(supabase, broadcast.business_id, phone, 'marketing')) continue;
          eligibleCount++;
          // Check opt-out before sending promotional message (scoped to this business)
          const { count: optOutCount, error: optOutErr } = await supabase
            .from('messaging_opt_outs')
            .select('id', { count: 'exact', head: true })
            .eq('phone', ensurePlus(phone))
            .eq('business_id', broadcast.business_id)
            .eq('channel', 'whatsapp')
            .is('resubscribed_at', null);
          if (optOutErr || optOutCount === null) {
            logger.error('[SCHEDULED-BROADCAST] Opt-out check failed — suppressing send:', optOutErr?.message);
            continue;
          }
          if (optOutCount > 0) {
            // Skip — customer opted out of this business
            continue;
          }

          let messageSent = false;

          if (broadcast.template_name && sender.sendTemplate && templateCategory) {
            try {
              await sender.sendTemplate({
                to: phone,
                templateName: broadcast.template_name,
                templateParams: [business.name, broadcast.message],
                messageCategory: templateCategory,
              });
              messageSent = true;
            } catch {
              // Template not available — fall back to text
            }
          }

          if (!messageSent) {
            // Campaign text stays a paid (marketing) message (#1075).
            await sender.sendText({ to: phone, text: formattedText, messageCategory: 'marketing' });
          }

          await supabase.from('notifications').insert({
            business_id: broadcast.business_id,
            recipient_phone: phone,
            type: 'system',
            channel: 'whatsapp',
            status: 'sent',
            body: broadcast.message,
            sent_at: new Date().toISOString(),
          });

          sentCount++;
        } catch (err) {
          failedCount++;
          logger.error(`[SCHEDULED BROADCAST] Failed to send to ...${phone.slice(-4)}:`, (err as Error).message);
          await supabase.from('notifications').insert({
            business_id: broadcast.business_id,
            recipient_phone: phone,
            type: 'system',
            channel: 'whatsapp',
            status: 'failed',
            body: broadcast.message,
            failed_reason: (err as Error).message,
          });
        }
      }

      // Increment usage
      await supabase.rpc('increment_broadcast_usage', {
        p_business_id: broadcast.business_id,
        p_recipient_count: stopped ? processed : broadcast.phones.length,
      });

      if (stopped) {
        // It keeps the status and reason it was stopped with; only what went out is recorded.
        await supabase.from('business_broadcasts').update({ sent_count: sentCount, failed_count: failedCount }).eq('id', broadcast.id);
        logger.info(`[SCHEDULED BROADCAST] Stopped ${broadcast.id} after ${processed} recipients: ${sentCount} sent, ${failedCount} failed`);
        continue;
      }

      // "sent" means at least one provider dispatch was accepted, not merely processed.
      const closed = await supabase.from('business_broadcasts').update({
        status: sentCount > 0 ? 'sent' : 'failed',
        sent_at: sentCount > 0 ? new Date().toISOString() : null,
        sent_count: sentCount,
        failed_count: failedCount,
        error_message: sentCount > 0 ? null : eligibleCount === 0
          ? 'No eligible recipients at dispatch time'
          : 'No WhatsApp messages were accepted',
      }).eq('id', broadcast.id).eq('status', 'sending').select('id');
      if (!closed.error && closed.data?.length === 0) {
        // Cancelled after the last check (a leave, S7): it keeps that status; what went out is still recorded.
        await supabase.from('business_broadcasts').update({ sent_count: sentCount, failed_count: failedCount }).eq('id', broadcast.id);
      }

      totalProcessed++;
      logger.info(`[SCHEDULED BROADCAST] Processed ${broadcast.id}: ${sentCount} sent, ${failedCount} failed`);
    } catch (err) {
      logger.error(`[SCHEDULED BROADCAST] Error processing ${broadcast.id}:`, err);
      Sentry.captureException(err, { tags: { cron: 'scheduled-broadcasts' } });
      await supabase.from('business_broadcasts').update({
        status: 'failed',
        error_message: (err as Error).message,
      }).eq('id', broadcast.id).eq('status', 'sending');
    }
  }

  return NextResponse.json({ processed: totalProcessed, total_due: due.length });
}
