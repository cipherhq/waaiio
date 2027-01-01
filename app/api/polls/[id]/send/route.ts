import { NextResponse, type NextRequest } from 'next/server';
import { hasRecipientPermission } from '@/lib/merchants/recipient-permission';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

type Params = { params: Promise<{ id: string }> };

// Same per-request recipient cap as app/api/broadcasts/send (Owner decision 2026-11-06).
const MAX_PER_REQUEST = 500;

export async function POST(request: NextRequest, { params }: Params) {
  const { id: pollId } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { phones } = await request.json() as { phones: string[] };
  if (!Array.isArray(phones) || !phones.length) return NextResponse.json({ error: 'Missing phones' }, { status: 400 });
  if (phones.length > MAX_PER_REQUEST) {
    return NextResponse.json({ error: `Too many recipients. Maximum ${MAX_PER_REQUEST} per request.` }, { status: 400 });
  }

  const { data: poll } = await supabase.from('polls').select('*').eq('id', pollId).single();
  if (!poll) return NextResponse.json({ error: 'Poll not found' }, { status: 404 });

  const { data: biz } = await supabase
    .from('businesses').select('id, owner_id, name')
    .eq('id', poll.business_id).eq('owner_id', user.id).single();
  if (!biz) return NextResponse.json({ error: 'Not authorized' }, { status: 403 });

  // ── Capability enforcement: poll/create_new ──
  const serviceGuard = createServiceClient();
  const guard = await requireCapability(supabase, serviceGuard, {
    businessId: poll.business_id, userId: user.id, capability: 'poll', action: 'create_new',
  });
  if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

  const rateLimited = await rateLimitResponseAsync(`poll-send:${poll.business_id}`, 3, 60_000);
  if (rateLimited) return rateLimited;

  // Check conversation limit
  const { checkConversationLimit } = await import('@/lib/bot/conversation-guard');
  const service = createServiceClient();
  const convLimit = await checkConversationLimit(service, poll.business_id);
  if (!convLimit.allowed) {
    return NextResponse.json({ error: `Monthly conversation limit reached (${convLimit.used}/${convLimit.limit}).` }, { status: 403 });
  }

  if (poll.status !== 'active') {
    return NextResponse.json({ error: 'Poll must be active before sending' }, { status: 400 });
  }

  const resolver = new ChannelResolver(service);
  const resolved = await resolver.resolveByBusinessId(poll.business_id);
  if (!resolved) return NextResponse.json({ error: 'No WhatsApp channel configured' }, { status: 400 });

  const options = (poll.options as string[]) || [];
  let sent = 0;
  let failed = 0;
  let skippedNoPermission = 0;

  for (const phone of phones) {
    try {
      // Same consent rule as broadcasts: skip anyone without granted 'marketing'
      // permission or who opted out. Checked before any session is created.
      if (!await hasRecipientPermission(service, poll.business_id, phone, 'marketing')) {
        skippedNoPermission++;
        continue;
      }

      // Send poll — use template to open 24h window, then interactive message
      const { sendWithTemplate } = await import('@/lib/channels/send-with-template');
      const { pollSurveyOpeningTemplate } = await import('@/lib/channels/poll-survey-opening-template');
      const pollBody = `📊 *${poll.question}*\n\nTap your choice:`;

      const result = await sendWithTemplate({
        sender: resolved.sender,
        cloud: resolved.cloud,
        to: phone,
        templateName: pollSurveyOpeningTemplate(resolved.channel),
        templateParams: [biz.name, poll.question],
        followUpFn: async (s, p) => {
          if (options.length <= 3) {
            await s.sendButtons({
              messageCategory: 'service',
              to: p,
              body: pollBody,
              buttons: options.map((opt: string, i: number) => ({
                id: `poll_vote_${i}`,
                title: opt.slice(0, 20),
              })),
            });
          } else {
            await s.sendList({
              messageCategory: 'service',
              to: p,
              title: 'Poll',
              body: pollBody,
              buttonLabel: 'Vote',
              items: options.map((opt: string, i: number) => ({
                title: opt.slice(0, 24),
                postbackText: `poll_vote_${i}`,
              })),
            });
          }
        },
      });
      if (!result.sent) { failed++; continue; }

      // #1718: open the chat only once the send went out; a failed send leaves the customer's chat as it was.
      // Create bot session for poll
      const { data: existingSession } = await service
        .from('bot_sessions')
        .select('id')
        .eq('whatsapp_number', phone)
        .eq('business_id', poll.business_id)
        .eq('is_active', true)
        .maybeSingle();

      const sessionData = {
        poll_id: pollId,
        poll_question: poll.question,
        poll_options: options,
        poll_allow_change: poll.allow_change_vote,
        poll_show_results: poll.show_results,
        active_capability: 'poll',
      };

      if (existingSession) {
        await service.from('bot_sessions')
          .update({ current_step: 'poll_question', session_data: sessionData })
          .eq('id', existingSession.id);
      } else {
        await service.from('bot_sessions').insert({
          whatsapp_number: phone,
          business_id: poll.business_id,
          current_step: 'poll_question',
          session_data: sessionData,
          is_active: true,
        });
      }
      sent++;
    } catch (err) {
      logger.error(`[POLL-SEND] Failed for ${phone}:`, (err as Error).message);
      failed++;
    }
  }

  return NextResponse.json({ sent, failed, skipped_no_permission: skippedNoPermission, total: phones.length });
}
