import { hasRecipientPermission, RECIPIENT_POLICY } from '@/lib/merchants/recipient-permission';
import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { sendRefusalReason } from '@/lib/channels/own-number-shop';
import { NOT_MESSAGED_YET, NOT_MESSAGED_YET_CODE, WINDOW_CLOSED, WINDOW_CLOSED_CODE, REPLY_LIMIT_CODE, REPLY_LIMIT_TOP_UP } from '@/lib/own-number-words';
import { isReplyLimitRefusal } from '@/lib/messaging/reply-fair-use';
import { authenticateRequest } from '@/lib/api-auth';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { isPrivateUploadPathFor, signPrivateUpload } from '@/lib/storage/private-uploads';

export async function POST(request: NextRequest) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'chat-send'), 20, 60_000);
    if (rateLimit) return rateLimit;

    const body = await request.json();
    const { businessId, customerPhone, messageText, audioPath } = body;
    if (!businessId || !customerPhone || (!messageText && !audioPath)) {
      return NextResponse.json({ error: 'businessId, customerPhone, and messageText (or audioPath) required' }, { status: 400 });
    }
    // A voice note is an object in this business's own private folder (M634), as
    // /api/chat/upload-audio stored it; never a URL or another business's path.
    if (audioPath && !isPrivateUploadPathFor(audioPath, String(businessId), 'chat-audio')) {
      return NextResponse.json({ error: 'Invalid voice message' }, { status: 400 });
    }

    // Auth: allow owner OR active team member
    const auth = await authenticateRequest(request, { requireBusinessOwnership: false, body });
    if (auth instanceof NextResponse) return auth;

    const supabase = createServiceClient();

    const { data: biz } = await supabase
      .from('businesses')
      .select('owner_id')
      .eq('id', businessId)
      .single();

    if (!biz) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    const isOwner = biz.owner_id === auth.user.id;
    let staffMemberId: string | null = null;

    if (!isOwner) {
      const { data: membership } = await supabase
        .from('business_members')
        .select('id, role')
        .eq('business_id', businessId)
        .eq('user_id', auth.user.id)
        .eq('status', 'active')
        .maybeSingle();

      if (!membership) {
        return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
      }
      staffMemberId = membership.id;
    } else {
      // Owner might also have a business_members record
      const { data: ownerMembership } = await supabase
        .from('business_members')
        .select('id')
        .eq('business_id', businessId)
        .eq('user_id', auth.user.id)
        .eq('status', 'active')
        .maybeSingle();
      staffMemberId = ownerMembership?.id || null;
    }

    if (!await hasRecipientPermission(supabase, businessId, customerPhone, 'utility')) {
      return NextResponse.json({ error: RECIPIENT_POLICY }, { status: 403 });
    }

    // Send WhatsApp message via channel resolver (dedicated first, fallback to shared)
    const resolver = new ChannelResolver(supabase);
    const resolved = await resolver.resolveByBusinessId(businessId);
    if (!resolved?.sender) {
      return NextResponse.json({ error: 'No messaging channel configured' }, { status: 400 });
    }
    const sender = resolved.sender;

    const phone = customerPhone.startsWith('+')
      ? customerPhone.slice(1)
      : customerPhone;

    // Meta fetches the voice note from a short-lived signed link; only the path is stored.
    let audioUrl: string | null = null;
    if (audioPath) {
      audioUrl = await signPrivateUpload(supabase, audioPath, 3600);
      if (!audioUrl) return NextResponse.json({ error: 'Invalid voice message' }, { status: 400 });
    }

    let delivery;
    try {
      delivery = audioUrl
        ? await sender.sendAudio({ to: phone, audioUrl, messageCategory: 'service', billingPurpose: 'staff_chat' })
        : await sender.sendText({ to: phone, text: messageText, messageCategory: 'service', billingPurpose: 'staff_chat' });
    } catch (error) {
      // Q14 / T-H9: past the free replies and the grace, with no credit: say so, never fail quietly.
      if (isReplyLimitRefusal(error)) return NextResponse.json({ code: REPLY_LIMIT_CODE, error: REPLY_LIMIT_TOP_UP }, { status: 402 });
      const reason = await sendRefusalReason(supabase, businessId, resolved.channel.id, phone, error);
      if (reason === 'not_messaged_yet') return NextResponse.json({ code: NOT_MESSAGED_YET_CODE, error: NOT_MESSAGED_YET }, { status: 409 });
      if (reason === 'window_closed') return NextResponse.json({ code: WINDOW_CLOSED_CODE, error: WINDOW_CLOSED }, { status: 409 });
      throw error;
    }
    if (delivery.success === false) {
      return NextResponse.json({ error: 'Message was not accepted. Please try again.' }, { status: 502 });
    }

    // Upsert conversation and get conversation_id
    await supabase.from('chat_conversations').upsert({
      business_id: businessId,
      customer_phone: customerPhone,
      status: 'open',
      last_message_at: new Date().toISOString(),
    }, { onConflict: 'business_id,customer_phone' });

    const { data: conv } = await supabase
      .from('chat_conversations')
      .select('id')
      .eq('business_id', businessId)
      .eq('customer_phone', customerPhone)
      .maybeSingle();

    // Auto-assign conversation to this sender if unassigned
    if (conv?.id && staffMemberId) {
      const { data: existingConv } = await supabase
        .from('chat_conversations')
        .select('assigned_to')
        .eq('id', conv.id)
        .single();

      if (existingConv && !existingConv.assigned_to) {
        await supabase
          .from('chat_conversations')
          .update({
            assigned_to: staffMemberId,
            assigned_at: new Date().toISOString(),
          })
          .eq('id', conv.id);
      }
    }

    // Insert outbound chat message linked to conversation
    const { data: inserted } = await supabase.from('chat_messages').insert({
      business_id: businessId,
      customer_phone: customerPhone,
      direction: 'outbound',
      message_text: audioPath ? '[Voice message]' : messageText,
      is_read: true,
      staff_id: staffMemberId,
      conversation_id: conv?.id || null,
      media_url: audioPath || null,
      media_type: audioPath ? 'audio' : null,
    }).select().single();

    return NextResponse.json({ success: true, message: inserted });
  } catch (error) {
    logger.error('[CHAT] Send error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
