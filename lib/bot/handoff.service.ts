import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { fillFlowCopy, getFlowCopy } from '@/lib/bot/flows/flow-localization';
import { logger } from '@/lib/logger';
import { dispatchWebhook } from '@/lib/webhooks/dispatcher';
import { queueMerchantAlert } from '@/lib/merchant-notifications/alerts';

interface EscalateParams {
  supabase: SupabaseClient;
  sender: MessageSender;
  from: string;
  businessId: string;
  businessName: string;
  sessionId: string;
  sessionData: Record<string, unknown>;
  currentStep: string;
  customerName: string | null;
  /** #267: Optional raw sender for owner/staff notifications (excluded from instrumentation counting) */
  notificationSender?: MessageSender;
  /** Present only for a verified accepted shared voice request. */
  sharedVoice?: {
    messageId: string;
    claimToken: string;
    sessionVersion: number;
    onCommitted: (version: number) => void;
    recheck: () => Promise<boolean>;
  };
}

export interface EscalateResult {
  success: boolean;
  reason?: 'already_active' | 'session_not_found' | 'transaction_failed' | 'cross_business' | 'phone_mismatch' | 'stale_voice';
}

interface ResolveParams {
  supabase: SupabaseClient;
  sender: MessageSender;
  businessId: string;
  customerPhone: string;
  resolvedBy?: string;
}

export async function escalateToHuman(params: EscalateParams): Promise<EscalateResult> {
  const {
    supabase, sender, from, businessId, businessName,
    sessionId, sessionData, currentStep, customerName, sharedVoice,
  } = params;

  // Resolve customer language for localized messages
  const l10n = await resolveProactiveLocalization(supabase, from, businessId);
  const copyLang = l10n.language;

  // Atomic handoff: session update + conversation upsert in one transaction
  const { data: rpcResult, error: rpcErr } = await supabase.rpc(sharedVoice ? 'escalate_shared_voice' : 'atomic_escalate_to_human', {
    p_session_id: sessionId,
    p_business_id: businessId,
    p_customer_phone: from,
    p_customer_name: customerName,
    p_session_data: sessionData as any,
    p_current_step: currentStep,
    ...(sharedVoice ? {p_message_id: sharedVoice.messageId,p_claim_token:sharedVoice.claimToken,p_session_version:sharedVoice.sessionVersion} : {}),
  });

  if (rpcErr) {
    logger.error('[HANDOFF] Atomic escalation RPC failed:', rpcErr);
    return { success: false, reason: 'transaction_failed' };
  }

  if (!rpcResult || !rpcResult.success) {
    const reason = rpcResult?.reason;
    if (sharedVoice && reason === 'stale_voice') return { success: false, reason: 'stale_voice' };
    if (reason === 'cross_business') {
      logger.error('[HANDOFF] Cross-business escalation blocked:', { sessionId, businessId });
      return { success: false, reason: 'cross_business' };
    }
    if (reason === 'session_not_found') {
      logger.error('[HANDOFF] Session not found:', sessionId);
      return { success: false, reason: 'session_not_found' };
    }
    if (reason === 'phone_mismatch') {
      logger.error('[HANDOFF] Phone mismatch:', { sessionId, businessId });
      return { success: false, reason: 'phone_mismatch' };
    }
    logger.error('[HANDOFF] Atomic escalation failed:', rpcResult);
    return { success: false, reason: 'transaction_failed' };
  }

  if (sharedVoice) {
    const version = Number(rpcResult.session_version);
    if (!Number.isSafeInteger(version) || version < sharedVoice.sessionVersion) return {success:false,reason:'stale_voice'};
    sharedVoice.onCommitted(version);
    if (!(await sharedVoice.recheck())) return {success:true};
  }
  const outcome = rpcResult.outcome as string;

  // Already-active: idempotent response, no duplicate state
  if (outcome === 'already_active') {
    await sender.sendText({
      to: from,
      text: fillFlowCopy(copyLang, 'handoff.already_connected', { businessName }),
    });
    return { success: true, reason: 'already_active' };
  }

  // Transaction succeeded (created or repaired) — now send customer confirmation
  await sender.sendText({
    to: from,
    text: fillFlowCopy(copyLang, 'handoff.connecting', { businessName }),
  });

  // Non-critical: insert system message in chat_messages
  if (sharedVoice && !(await sharedVoice.recheck())) return {success:true};
  try {
    const convId = rpcResult.conversation_id;
    await supabase.from('chat_messages').insert({
      business_id: businessId,
      customer_phone: from,
      customer_name: customerName,
      direction: 'inbound',
      message_text: `[Escalated from bot: ${currentStep.replace(/_/g, ' ')}]`,
      is_read: false,
      conversation_id: convId || null,
    });
  } catch (err) { logger.warn('[HANDOFF] System message insert failed (non-critical):', err); }

  // Non-critical: dispatch webhook
  if (sharedVoice && !(await sharedVoice.recheck())) return {success:true};
  try {
    await dispatchWebhook(supabase, businessId, 'chat.escalated', {
      customer_phone: from,
      customer_name: customerName,
      escalated_from_step: currentStep,
    });
  } catch (err) { logger.warn('[HANDOFF] Webhook dispatch failed (non-critical):', err); }

  // Non-critical: tell the business owner. #1193 Q17 = A (Owner 2026-11-29): a paid template
  // alert as a new inquiry, to the owner's confirmed number only, sent only if the owner switched
  // inquiries on for WhatsApp (default off). Never free text (F29).
  if (sharedVoice && !(await sharedVoice.recheck())) return {success:true};
  try {
    await queueMerchantAlert(supabase, {
      businessId, kind: 'new_inquiry', eventKey: `handoff:${sessionId}`,
      title: 'Live chat request', reference: customerName || 'A customer',
      detail: 'A customer wants to speak with someone. Check your dashboard, Chat, to respond.',
    });
  } catch (err) { logger.warn('[HANDOFF] Owner alert failed (non-critical):', err); }

  return { success: true };
}

export async function resolveConversation(params: ResolveParams): Promise<void> {
  const { supabase, sender, businessId, customerPhone, resolvedBy } = params;

  // 1. Update conversation status
  await supabase.from('chat_conversations').update({
    status: 'resolved',
    resolved_at: new Date().toISOString(),
    resolved_by: resolvedBy || null,
  })
    .eq('business_id', businessId)
    .eq('customer_phone', customerPhone);

  // 2. Deactivate any active bot session for this customer+business (chat_handoff or chat_start)
  await supabase.from('bot_sessions').update({
    is_active: false,
    handed_off: false,
  })
    .eq('whatsapp_number', customerPhone)
    .eq('business_id', businessId)
    .eq('is_active', true);

  // 3. Send resolution message to customer
  const phone = customerPhone.startsWith('+') ? customerPhone.slice(1) : customerPhone;
  const resolveLang = (await resolveProactiveLocalization(supabase, customerPhone, businessId)).language;
  await sender.sendText({
    to: phone,
    text: getFlowCopy(resolveLang, 'handoff.session_closed'),
  });
}
