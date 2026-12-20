import { requestNativeWhatsAppConsent } from './whatsapp-consent';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import { serviceWindowState } from '@/lib/forms/form-send';
import { captureNativeResponse, resolveNativeChannel, nativeReplyAllowed, sendNativeForm, NativePersistenceError } from './runtime';
import type { NfmReplyMessage } from './submission-handler';
import { nativeFormsEnabled } from './release-gate';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { logger } from '@/lib/logger';
import { classifyFriendlyEntry, parseNativeFormEntry } from '@/lib/whatsapp/prefill-messages';
import { installCustomerReplyGuard, pausedNotice, recordCustomerInbound } from '@/lib/messaging/customer-message-guard';
import { installReplyTurn } from '@/lib/messaging/reply-turn';
import { friendlyEntrySessionIdle } from '@/lib/bot/friendly-entry-session';
import { loadActiveSession } from '@/lib/bot/custom-flow/session';
import { viewOptionsPostback } from '@/lib/bot/flows/shared/navigation';

/** Form token from a customer's form-entry text: the friendly "Hi! I'd like to fill in … (Ref: token)"
 * link text, or the old "waaiio_form:token" links that were already shared. */
export const nativeFormEntryToken = (message: NativeInbound) => {
  const text = message.text?.body || '';
  if (classifyFriendlyEntry(text)?.kind === 'form' && message.type !== 'text') return null;
  return parseNativeFormEntry(text);
};
export type NativeInbound = NfmReplyMessage & { type?: string; text?: { body?: string }; timestamp?: string };
/** #536 pause and repeat check for a native inbound message (Owner decision 2026-11-12:
 * native form messages get the same per-customer protections as bot replies). A paused
 * customer is told once, for free; the message is otherwise ignored. */
async function customerInboundAllowed(db: SupabaseClient, sender: MessageSender, phone: string, message: NativeInbound): Promise<boolean> {
  const text = message.text?.body?.trim() || '';
  const inbound = await recordCustomerInbound(db, phone, text, text ? 'text' : 'interactive');
  if (!inbound.ignore) return true;
  if (inbound.pausedNoticeDue) {
    try {
      sender.enterPlatformDiscovery?.();
      await sender.sendPlatformText?.({ to: phone, text: pausedNotice(inbound.pausedMinutes) });
    } catch { /* the notice is best effort; the message stays ignored */ }
  }
  return false;
}

export function isNativeFormMessage(message: NativeInbound): boolean {
  return message.interactive?.type === 'nfm_reply' || nativeFormEntryToken(message) !== null;
}

/** Dedicated branch before the webhook's ordinary post-emission catch. Returns
 * retry only when no customer-visible effect has been attempted. */
export async function handleNativeFormWebhook(input: {
  db: SupabaseClient; message: NativeInbound; phone: string; channelId: string; phoneNumberId: string;
  guardSender: (sender: MessageSender) => MessageSender;
}): Promise<{ retry: boolean }> {
  if (!nativeFormsEnabled()) return { retry: false };
  const { db, message, phone, channelId, phoneNumberId, guardSender } = input;
  let emissionStarted = false;
  try {
    const entryToken = nativeFormEntryToken(message);
    if (entryToken) {
      // The user explicitly named this public form in a signed inbound message.
      const { data: form, error } = await db.from('forms').select('id,business_id,is_active').eq('token', entryToken).maybeSingle();
      if (error) throw new NativePersistenceError('Form lookup unavailable.');
      if (!form?.is_active) return { retry: false };
      const resolved = await resolveNativeChannel(db, form.business_id);
      if (!resolved || resolved.channel.id !== channelId || resolved.channel.phone_number_id !== phoneNumberId) return { retry: false };
      const timestamp = Number(message.timestamp) * 1000;
      if (!Number.isFinite(timestamp) || timestamp > Date.now() || timestamp <= Date.now() - 86400000) return { retry: false };
      const { data: receipt, error: receiptError } = await db.from('whatsapp_inbound_receipts').select('message_id')
        .eq('channel_id', channelId).eq('message_id', message.id || '').eq('sender_phone', phone.replace(/^\+/, '')).maybeSingle();
      if (receiptError || !receipt) throw new NativePersistenceError('Inbound receipt unavailable.');
      if (!await customerInboundAllowed(db, resolved.sender, phone, message)) return { retry: false };
      if (classifyFriendlyEntry(message.text?.body || '')?.kind === 'form') {
        const context = resolved.channel.channel_type === 'shared'
          ? await db.rpc('get_shared_conversation', { p_phone: phone, p_channel_id: channelId })
          : await db.rpc('get_bot_context', { p_phone: phone, p_business_id: form.business_id });
        if (context.error || !context.data || typeof context.data !== 'object') throw new NativePersistenceError('Conversation lookup unavailable.');
        const session = context.data?.session;
        let idle = friendlyEntrySessionIdle(session);
        if (idle) {
          // Custom flows own a separate session table and can be active even
          // when the ordinary bot session is absent. The current shared binding
          // and the form's merchant are both authoritative for this guard.
          const businessIds = new Set<string>([form.business_id, context.data.business_id, session?.business_id]
            .filter((id): id is string => typeof id === 'string' && id.length > 0));
          try {
            for (const businessId of businessIds) {
              if (await loadActiveSession(db, businessId, phone, true)) {
                idle = false;
                break;
              }
            }
          } catch {
            throw new NativePersistenceError('Custom flow lookup unavailable.');
          }
        }
        if (!idle) {
          resolved.sender.enterPlatformDiscovery?.();
          const sender = guardSender(resolved.sender);
          if (sender.sendPlatformText) {
            emissionStarted = true;
            await sender.sendPlatformText({ to: phone, text: 'Please finish your current conversation or return to the business menu, then reopen the form link.' });
          }
          return { retry: false };
        }
      }
      // The form send counts toward the customer's daily reply limit (#536).
      const replyGuard = installCustomerReplyGuard(resolved.sender, db, phone, { text: message.text?.body ?? null });
      const replyTurn = installReplyTurn(resolved.sender, db, phone);
      resolved.sender = guardSender(resolved.sender);
      // Once sending starts, ambiguous provider results must never be replayed.
      try {
        await sendNativeForm({ db, businessId: form.business_id, formId: form.id, phone, resolved, verifiedCustomerRequest: true,
          beforeEmission: async () => {
            if (!message.id) return false;
            const { data, error } = await db.from('whatsapp_inbound_receipts')
              .update({ native_form_send_claimed_at: new Date().toISOString() }).eq('channel_id', channelId)
              .eq('message_id', message.id).eq('sender_phone', phone.replace(/^\+/, ''))
              .is('native_form_send_claimed_at', null).select('message_id').maybeSingle();
            if (error) throw new NativePersistenceError('Native send claim unavailable.');
            if (!data) return false;
            emissionStarted = true;
            return true;
          } });
      } finally {
        await replyGuard.finish(form.business_id);
        await replyTurn.finish(form.business_id);
      }
      return { retry: false };
    }
    const captured = await captureNativeResponse(db, message, phone, { channelId, phoneNumberId });
    if (!captured) return { retry: false };
    if (!await nativeReplyAllowed(db, captured.businessId, phone)) return { retry: false };
    const window = await serviceWindowState(db, channelId, phone);
    if (window === 'unknown') throw new NativePersistenceError('Service window lookup unavailable.');
    if (window !== 'open') return { retry: false };
    // Durable once-only acknowledgement ownership; a saved response survives any
    // delivery failure. Duplicate nfm_reply events cannot send another receipt.
    const { data: claimed, error: claimError } = await db.from('form_responses')
      .update({ native_ack_claimed_at: new Date().toISOString() }).eq('id', captured.responseId)
      .eq('business_id', captured.businessId).is('native_ack_claimed_at', null).select('id').maybeSingle();
    if (claimError) throw new NativePersistenceError('Acknowledgement claim unavailable.');
    if (!claimed) return { retry: false };
    // A paused customer gets no receipt (the response is already saved), and the
    // receipt counts toward the daily reply limit (#536).
    if (!await customerInboundAllowed(db, captured.resolved.sender, phone, message)) return { retry: false };
    const replyGuard = installCustomerReplyGuard(captured.resolved.sender, db, phone);
    const replyTurn = installReplyTurn(captured.resolved.sender, db, phone);
    const sender = guardSender(captured.resolved.sender);
    sender.bindBusiness?.(captured.businessId);
    emissionStarted = true;
    try {
      if (captured.registrationId) {
        await sender.sendButtons({ to: phone, body: 'Your information has been received. Continue to choose tickets and complete registration. A booking is confirmed separately.',
          buttons: [{ id: `native_register:${captured.registrationId}`, title: 'Continue registration' }], noRetry: true, messageCategory: 'service' });
      } else {
        // Every finished form ends with a way back to the business's options (Owner 2026-12-19).
        await sender.sendButtons({ to: phone, body: 'Your information has been received. Thank you.',
          buttons: [{ id: viewOptionsPostback('menu', captured.businessId), title: '🏠 Main menu' }], noRetry: true, messageCategory: 'service' });
      }
      await requestNativeWhatsAppConsent(db, captured, sender);
    } finally {
      await replyGuard.finish(captured.businessId);
      await replyTurn.finish(captured.businessId);
    }
    return { retry: false };
  } catch (error) {
    // No raw answers, tokens, phone numbers or provider errors in logs.
    const numericCode = (value: unknown) => Number.isSafeInteger(value) ? value as number : undefined;
    logger.warn('[NATIVE-FORM] Webhook failure', {
      error_type: error instanceof MetaApiError ? 'meta_api' : error instanceof NativePersistenceError ? 'persistence' : 'other',
      emission_started: emissionStarted,
      ...(error instanceof MetaApiError ? {
        http_status: numericCode(error.httpStatus),
        meta_error_code: numericCode(error.metaErrorCode),
        meta_error_subcode: numericCode(error.metaErrorSubcode),
      } : {}),
    });
    if (!emissionStarted && error instanceof NativePersistenceError) return { retry: true };
    return { retry: false };
  }
}
