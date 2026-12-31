import { isNativeFormMessage, handleNativeFormWebhook } from '@/lib/whatsapp-forms/webhook';
import { handleMerchantAlertOptIn, sendMerchantAlertControlReply } from '@/lib/bot/merchant-alert-optin';
import { handleOptInConfirmation, isOptInPayload, sendOptInControlReply } from '@/lib/consent/optin-confirmation';
import { isRsvpButtonPayload } from '@/lib/parties/cold-invite';
import { NextResponse, type NextRequest } from 'next/server';
import { createHmac, timingSafeEqual } from 'crypto';
import { createServiceClient } from '@/lib/supabase/service';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { isOwnNumber } from '@/lib/channels/channel-key';
import { installCustomerReplyGuard } from '@/lib/messaging/customer-message-guard';
import { installReplyTurn } from '@/lib/messaging/reply-turn';
import { customerMessage, recordInboundReceipt } from '@/lib/channels/inbound-receipts';
import { isPickupCommand } from '@/lib/promotions/pickup-intent';
import type { PickupInbound } from '@/lib/promotions/customer-pickup';
import { recordNumberChangeMessage } from '@/lib/channels/number-change-proof';
import { handleLeftNumberMessages } from '@/lib/channels/own-number-left-inbound';
import { advanceDeliveryWait } from '@/lib/channels/delivery-wait';
import { BotService } from '@/lib/bot/bot.service';
import { BotIntelligenceService } from '@/lib/bot/bot-intelligence';
import { StandaloneService } from '@/lib/bot/standalone.service';
import { logger, generateRequestId } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { gateSuspendedCustomer } from '@/lib/customer-suspension';
import { prepareDedicatedVoice, prepareSharedVoice } from '@/lib/bot/dedicated-voice';
import { createWhatsAppUser } from '@/lib/bot/flows/shared/user';
import { getPaymentGateway, getPaymentGatewayByName } from '@/lib/payments/factory';
import { getCurrencyForCountry } from '@/lib/channels/catalog';
import { handleCatalogOrder } from '@/lib/channels/catalog-order-handler';
import { handleCustomFlowFile, inboundMedia } from '@/lib/bot/custom-flow/file-intake';
import { handlePoolRiderMessage } from '@/lib/waaiio-delivery/riders/whatsapp';
import { handlePoolCustomerTap, handlePoolJobMessage, isWdjCustomerPayload } from '@/lib/waaiio-delivery/jobs/inbound';
import { isRiderDispatchInbound } from '@/lib/rider-dispatch/inbound';
import { isDispatchTemplatePayload } from '@/lib/rider-dispatch/ids';
import { LOCATION_PIN_TEXT, UNSUPPORTED_MEDIA_TEXT, validLocationPin } from '@/lib/bot/handlers/directory-search';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ResolvedChannel } from '@/lib/channels/channel-resolver';
import type { CountryCode, PaymentGatewayName } from '@/lib/constants';
import { enterCaptureRunForInbound } from '@/lib/bot-capture/capture-context';

/**
 * POST /api/webhook/meta-cloud
 *
 * Receives incoming messages from Meta's WhatsApp Cloud API
 * for businesses using dedicated (transfer/coexist) numbers.
 *
 * Payload format: https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks
 */

// Allow up to 60s for bot processing on Vercel Pro
export const maxDuration = 60;

/** Side-effect deadline: 50s leaves 10s buffer before maxDuration. */
const SIDE_EFFECT_DEADLINE_MS = 50_000;

/**
 * Error thrown when a send is attempted past the side-effect deadline.
 * The worker must stop emitting customer-visible side effects.
 */
class DeadlineExceededError extends Error {
  constructor() { super('Side-effect deadline exceeded — send suppressed'); this.name = 'DeadlineExceededError'; }
}

/**
 * Wrap a MessageSender so every outbound send checks the request-scoped
 * deadline before attempting the provider call. This covers BotService sends,
 * direct route sends, and any retry attempts — no send can escape after the
 * deadline. markAsRead is excluded (not customer-visible content).
 */
function createDeadlineGuardedSender(
  inner: import('@/lib/channels/message-sender').MessageSender,
  startTime: number,
): import('@/lib/channels/message-sender').MessageSender {
  const deadlineCheck = () => {
    if (Date.now() - startTime >= SIDE_EFFECT_DEADLINE_MS) {
      throw new DeadlineExceededError();
    }
  };

  // Set the per-attempt guard on MetaCloudSender so every provider attempt
  // (including retries within withRetry) checks the deadline. This covers
  // ALL MessageSender methods — sendList, sendButtons, sendImage, etc.
  if ('beforeEachAttempt' in inner) {
    (inner as import('@/lib/channels/message-sender').MetaCloudSender).beforeEachAttempt = deadlineCheck;
  }

  // The outer wrapper also checks before entering the send method at all,
  // providing a fast-path rejection before any retry logic starts.
  function guardedCall<T>(fn: () => Promise<T>): Promise<T> {
    deadlineCheck();
    return fn();
  }

  // Customer-initiated inbound webhook replies are service messages.
  // Keep templates explicitly classified and platform sends unchanged.
  return {
    sendText: (msg) => guardedCall(() => inner.sendText({ ...msg, messageCategory: msg.messageCategory ?? 'service' })),
    sendList: (msg) => guardedCall(() => inner.sendList({ ...msg, messageCategory: msg.messageCategory ?? 'service' })),
    sendButtons: (msg) => guardedCall(() => inner.sendButtons({ ...msg, messageCategory: msg.messageCategory ?? 'service' })),
    sendImage: (msg) => guardedCall(() => inner.sendImage({ ...msg, messageCategory: msg.messageCategory ?? 'service' })),
    sendDocument: (msg) => guardedCall(() => inner.sendDocument({ ...msg, messageCategory: msg.messageCategory ?? 'service' })),
    sendAudio: (msg) => guardedCall(() => inner.sendAudio({ ...msg, messageCategory: msg.messageCategory ?? 'service' })),
    sendTemplate: inner.sendTemplate ? (msg) => guardedCall(() => inner.sendTemplate!(msg)) : undefined,
    sendFlow: inner.sendFlow ? (msg) => guardedCall(() => inner.sendFlow!({ ...msg, messageCategory: msg.messageCategory ?? 'service' })) : undefined,
    sendReaction: inner.sendReaction ? (msg) => guardedCall(() => inner.sendReaction!({ ...msg, messageCategory: msg.messageCategory ?? 'service' })) : undefined,
    sendLocation: inner.sendLocation ? (msg) => guardedCall(() => inner.sendLocation!({ ...msg, messageCategory: msg.messageCategory ?? 'service' })) : undefined,
    sendProduct: inner.sendProduct ? (msg) => guardedCall(() => inner.sendProduct!({ ...msg, messageCategory: msg.messageCategory ?? 'service' })) : undefined,
    sendProductList: inner.sendProductList ? (msg) => guardedCall(() => inner.sendProductList!({ ...msg, messageCategory: msg.messageCategory ?? 'service' })) : undefined,
    // S-1 (#256): Forward business identity + platform-scoped sends through deadline guard
    sendPlatformText: inner.sendPlatformText ? (msg) => guardedCall(() => inner.sendPlatformText!(msg)) : undefined,
    sendPlatformButtons: inner.sendPlatformButtons ? (msg) => guardedCall(() => inner.sendPlatformButtons!(msg)) : undefined,
    bindBusiness: inner.bindBusiness ? (id: string) => inner.bindBusiness!(id) : undefined,
    enterPlatformDiscovery: inner.enterPlatformDiscovery ? () => inner.enterPlatformDiscovery!() : undefined,
    get boundBusinessId() { return inner.boundBusinessId; },
    matchesTransport: inner.matchesTransport ? (channelId, businessId, credential) => inner.matchesTransport!(channelId, businessId, credential) : undefined,
  };
}


let intelligence: BotIntelligenceService;
let channelResolver: ChannelResolver;

function getIntelligence() {
  if (!intelligence) intelligence = new BotIntelligenceService();
  return intelligence;
}

function getChannelResolver() {
  if (!channelResolver) channelResolver = new ChannelResolver(createServiceClient());
  return channelResolver;
}

export async function POST(request: NextRequest) {
  const requestId = request.headers.get('x-request-id') || generateRequestId();
  const log = logger.withContext({ requestId });
  const t0 = Date.now();
  const timings: Record<string, number> = {};
  const mark = (label: string) => { timings[label] = Date.now() - t0; };

  try {
    // Read raw body for signature verification
    const rawBody = await request.text();

    // X-Hub-Signature-256 verification (mandatory in production)
    const signature = request.headers.get('x-hub-signature-256');
    const appSecret = process.env.META_APP_SECRET;

    if (!appSecret) {
      log.error('[META-WEBHOOK] META_APP_SECRET not configured — rejecting webhook');
      return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
    }

    if (!signature) {
      log.error('[META-WEBHOOK] Missing x-hub-signature-256 header — rejecting webhook');
      return NextResponse.json({ error: 'Missing signature' }, { status: 401 });
    }

    if (appSecret && signature) {
      const expectedSignature = 'sha256=' + createHmac('sha256', appSecret)
        .update(rawBody)
        .digest('hex');

      try {
        if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))) {
          console.warn('[META-WEBHOOK] Invalid signature');
          return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
        }
      } catch {
        console.warn('[META-WEBHOOK] Signature comparison failed');
        return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
      }
    }
    mark('sig_verified');

    const body = JSON.parse(rawBody);

    // Meta sends a wrapper with "object" and "entry" array
    if (body.object !== 'whatsapp_business_account') {
      return NextResponse.json({ status: 'ok' });
    }

    const entries = body.entry as Array<{
      id: string;
      changes: Array<{
        value: {
          messaging_product: string;
          metadata: { display_phone_number: string; phone_number_id: string };
          contacts?: Array<{ profile: { name: string }; wa_id: string }>;
          messages?: Array<{
            from: string;
            id: string;
            timestamp: string;
            type: string;
            text?: { body: string };
            interactive?: {
              type: string;
              nfm_reply?: { response_json?: string; body?: string; name?: string };
              button_reply?: { id: string; title: string };
              list_reply?: { id: string; title: string; description?: string };
            };
            /** Template quick-reply tap. */
            button?: { payload?: string; text?: string };
            audio?: { id: string; mime_type?: string };
            image?: { id: string; caption?: string };
            order?: {
              catalog_id: string;
              text?: string;
              product_items: Array<{
                product_retailer_id: string;
                quantity: number;
                item_price: number;
                currency: string;
              }>;
            };
            context?: {
              /** The message a button or list row was tapped in. */
              id?: string;
              referred_product?: {
                catalog_id: string;
                product_retailer_id: string;
              };
            };
          }>;
          statuses?: Array<{
            id: string;
            status: string;
            timestamp: string;
            errors?: Array<{ code: number; title: string; error_data?: { details: string } }>;
            /** M598: Meta's own pricing for this message; stored for the admin view, never used to settle. */
            pricing?: unknown;
          }>;
        };
        field: string;
      }>;
    }>;

    for (const entry of entries) {
      for (const change of entry.changes) {
        if (change.field !== 'messages') continue;

        const value = change.value;
        const phoneNumberId = value.metadata?.phone_number_id;
        const messages = value.messages || [];
        const statuses = value.statuses || [];

        // Process delivery/read status updates for contract tracking
        if (statuses.length > 0) {
          const supabase = createServiceClient();
          const statusOrder: Record<string, number> = { sent: 1, delivered: 2, read: 3, failed: 0 };

          for (const status of statuses) {
            const wamid = status.id;
            const newStatus = status.status; // 'sent' | 'delivered' | 'read' | 'failed'
            if (!wamid || !(newStatus in statusOrder)) continue;

            // #1070: wake a server waiting for this media message (existing rows only,
            // forward only, failed wins). Never throws; first so the waiter sees it soon.
            await advanceDeliveryWait(supabase, wamid, newStatus);

            // Check contracts and contract_signers in parallel
            const [{ data: contract }, { data: signer }] = await Promise.all([
              supabase.from('contracts').select('id, wa_delivery_status').eq('wa_message_id', wamid).maybeSingle(),
              supabase.from('contract_signers').select('id, wa_delivery_status').eq('wa_message_id', wamid).maybeSingle(),
            ]);

            // 'failed' always overwrites any status — it signals a delivery failure regardless of order.
            // For normal progression (sent → delivered → read) only advance forward.
            const isFailed = newStatus === 'failed';
            const lowerStatuses = isFailed
              ? Object.keys(statusOrder).filter(s => s !== 'failed')
              : Object.entries(statusOrder)
                  .filter(([, order]) => order < statusOrder[newStatus])
                  .map(([s]) => s);

            const updates: PromiseLike<unknown>[] = [];
            if (contract && (isFailed || lowerStatuses.length > 0)) {
              updates.push(
                supabase.from('contracts')
                  .update({ wa_delivery_status: newStatus, wa_status_updated_at: new Date().toISOString() })
                  .eq('id', contract.id)
                  .in('wa_delivery_status', isFailed ? [...lowerStatuses, null as unknown as string] : [...lowerStatuses, null as unknown as string])
              );
            }
            if (signer && (isFailed || lowerStatuses.length > 0)) {
              updates.push(
                supabase.from('contract_signers')
                  .update({ wa_delivery_status: newStatus, wa_status_updated_at: new Date().toISOString() })
                  .eq('id', signer.id)
                  .in('wa_delivery_status', isFailed ? [...lowerStatuses, null as unknown as string] : [...lowerStatuses, null as unknown as string])
              );
            }
            if (updates.length > 0) await Promise.all(updates);

            // OTP delivery status tracking (append-only, idempotent)
            const { data: otpAttempt, error: attemptLookupErr } = await supabase
              .from('otp_delivery_attempts')
              .select('id')
              .eq('wa_message_id', wamid)
              .maybeSingle();

            if (attemptLookupErr) {
              log.withContext({ op: 'delivery-status.lookup', errorCode: attemptLookupErr.code }).warn('[META-WEBHOOK] Delivery attempt lookup failed');
            } else if (otpAttempt) {
              // Parse timestamp safely — Meta sends Unix seconds as string
              const tsNum = Number(status.timestamp);
              const parsedTimestamp = new Date(tsNum * 1000);
              let eventTimestamp: string;
              if (!Number.isFinite(tsNum) || tsNum <= 0 || Number.isNaN(parsedTimestamp.getTime())) {
                eventTimestamp = new Date().toISOString();
                log.withContext({ op: 'delivery-status.timestamp' }).warn('[META-WEBHOOK] Invalid status timestamp, using received time');
              } else {
                eventTimestamp = parsedTimestamp.toISOString();
              }

              const insertData: Record<string, unknown> = {
                attempt_id: otpAttempt.id,
                status: newStatus,
                event_timestamp: eventTimestamp,
              };

              // For failed statuses, record sanitized error info (no PII)
              if (isFailed && status.errors?.[0]) {
                const err = status.errors[0];
                insertData.error_code = String(err.code);
                insertData.error_title = err.title;
                // Map common Meta error codes to categories
                const code = err.code;
                if (code === 131026 || code === 131047) insertData.error_category = 'message_undeliverable';
                else if (code === 131053) insertData.error_category = 'media_error';
                else if (code === 131031 || code === 131056) insertData.error_category = 'business_account_locked';
                else if (code === 131009) insertData.error_category = 'parameter_invalid';
                else insertData.error_category = 'other';
              }

              // Idempotent insert — unique constraint on (attempt_id, status) rejects duplicates
              const { error: statusErr } = await supabase
                .from('otp_delivery_status_events')
                .insert(insertData);
              // Duplicate key error (23505) is expected for repeated callbacks — silently ignore
              if (statusErr && statusErr.code !== '23505') {
                log.withContext({ op: 'delivery-status.insert', errorCode: statusErr.code }).warn('[META-WEBHOOK] Delivery status insert failed');
              }
            }

            // #197: Payment confirmation delivery status tracking
            // Uses advance_delivery_status RPC with advisory lock for WAMID race safety
            if (newStatus in statusOrder) {
              try {
                // Parse provider timestamp — NEVER fabricate with application NOW()
                // Invalid/missing timestamps are passed as null; the RPC handles null gracefully
                const pcdTsNum = Number(status.timestamp);
                const pcdParsed = new Date(pcdTsNum * 1000);
                let pcdTimestamp: string | null;
                if (!Number.isFinite(pcdTsNum) || pcdTsNum <= 0 || Number.isNaN(pcdParsed.getTime())) {
                  pcdTimestamp = null; // Do NOT substitute application time
                  log.withContext({ op: 'delivery-status.payment-timestamp' }).warn('[META-WEBHOOK] Invalid/missing payment delivery timestamp — passing null');
                } else {
                  pcdTimestamp = pcdParsed.toISOString();
                }

                const failedErr = isFailed && status.errors?.[0]
                  ? { code: String(status.errors[0].code), reason: status.errors[0].title || 'unknown' }
                  : { code: null, reason: null };

                const { data: advanceResult } = await supabase.rpc('advance_delivery_status', {
                  p_meta_message_id: wamid,
                  p_new_status: newStatus,
                  p_provider_timestamp: pcdTimestamp,
                  p_error_code: failedErr.code,
                  p_error_reason: failedErr.reason,
                });

                if (advanceResult?.advanced) {
                  log.debug(`[META-WEBHOOK] Payment delivery status advanced: ${advanceResult.previous} -> ${newStatus}`);
                }
                // wamid_not_found_recorded_unmatched is expected during normal race — not an error

                // Opportunistic cleanup of expired unmatched callbacks (cheap, bounded)
                // cleanup_expired_unmatched_statuses is defined in migration 343
                try {
                  await supabase.rpc('cleanup_expired_unmatched_statuses');
                } catch {
                  // Non-fatal — cleanup is best-effort
                }
              } catch (pcdErr) {
                // Non-fatal — delivery tracking should not block webhook processing
                log.withContext({ op: 'delivery-status.payment-advance' }).warn('[META-WEBHOOK] Payment delivery status advance failed (non-fatal)');
              }
            }

            // #203: Promo OTP delivery status correlation
            // Uses advance_promo_pickup_status RPC for monotonic state machine
            try {
              const promoTsNum = Number(status.timestamp);
              const promoParsed = new Date(promoTsNum * 1000);
              const promoTimestamp = (!Number.isFinite(promoTsNum) || promoTsNum <= 0 || Number.isNaN(promoParsed.getTime()))
                ? null
                : promoParsed.toISOString();

              const { data: promoPickup } = await supabase
                .from('promo_pickup_verifications')
                .select('id')
                .eq('provider_message_id', wamid)
                .maybeSingle();

              if (promoPickup) {
                const { data: promoResult } = await supabase.rpc('advance_promo_pickup_status', {
                  p_provider_message_id: wamid,
                  p_status: newStatus,
                  p_timestamp: promoTimestamp,
                });
                if (promoResult?.advanced) {
                  log.debug(`[META-WEBHOOK] Promo pickup delivery advanced -> ${newStatus}`);
                }
              }
            } catch {
              // Non-fatal — promo delivery tracking should not block webhook processing
            }

            // #203: Winner contact delivery status correlation
            try {
              const wcTsNum = Number(status.timestamp);
              const wcParsed = new Date(wcTsNum * 1000);
              const wcTimestamp = (!Number.isFinite(wcTsNum) || wcTsNum <= 0 || Number.isNaN(wcParsed.getTime()))
                ? null
                : wcParsed.toISOString();

              const { data: winnerContact } = await supabase
                .from('promo_winner_contacts')
                .select('id')
                .eq('provider_message_id', wamid)
                .maybeSingle();

              if (winnerContact) {
                const { data: wcResult } = await supabase.rpc('advance_promo_winner_contact_status', {
                  p_provider_message_id: wamid,
                  p_status: newStatus,
                  p_timestamp: wcTimestamp,
                });
                if (wcResult?.advanced) {
                  log.debug(`[META-WEBHOOK] Winner contact delivery advanced -> ${newStatus}`);
                }
              }
            } catch {
              // Non-fatal — winner contact tracking should not block webhook processing
            }

            // ACC-204: Fulfillment notification delivery status correlation
            try {
              const fnTsNum = Number(status.timestamp);
              const fnParsed = new Date(fnTsNum * 1000);
              const fnTimestamp = (!Number.isFinite(fnTsNum) || fnTsNum <= 0 || Number.isNaN(fnParsed.getTime()))
                ? null
                : fnParsed.toISOString();

              const { correlateFulfillmentNotificationStatus } = await import('@/lib/promotions/fulfillment-webhook-correlator');
              await correlateFulfillmentNotificationStatus(supabase, wamid, newStatus, fnTimestamp);
            } catch {
              // Non-fatal — fulfillment notification tracking should not block webhook processing
            }

            // #261: Financial settlement — correlate WAMID → attempt → settle
            // Every settlement call checks { data, error } — on failure marks needs_reconciliation.
            // Contradictory evidence stays in buffer (not reconciliation_log) per Blocker 6.
            if (wamid) {
              try {
                const { data: attempt } = await supabase
                  .from('message_send_attempts')
                  .select('id, financial_disposition')
                  .eq('meta_message_id', wamid)
                  .single();

                if (attempt) {
                  if (attempt.financial_disposition === 'reserved') {
                    if (newStatus === 'delivered' || newStatus === 'read') {
                      const { data: settleData, error: settleErr } = await supabase.rpc('settle_message_cost', { p_attempt_id: attempt.id, p_outcome: 'charged' });
                      if (settleErr) {
                        log.error('[META-WEBHOOK] settle_message_cost(charged) failed:', settleErr.message);
                        const { error: flagErr } = await supabase.from('message_send_attempts').update({ needs_reconciliation: true }).eq('id', attempt.id);
                        if (flagErr) log.error('[META-WEBHOOK] Failed to set needs_reconciliation:', flagErr.message);
                      }
                    } else if (newStatus === 'failed') {
                      const { data: settleData, error: settleErr } = await supabase.rpc('settle_message_cost', { p_attempt_id: attempt.id, p_outcome: 'released' });
                      if (settleErr) {
                        log.error('[META-WEBHOOK] settle_message_cost(released) failed:', settleErr.message);
                        const { error: flagErr } = await supabase.from('message_send_attempts').update({ needs_reconciliation: true }).eq('id', attempt.id);
                        if (flagErr) log.error('[META-WEBHOOK] Failed to set needs_reconciliation:', flagErr.message);
                      }
                    }
                    // 'sent' → no settlement, remains reserved
                  }
                  // M598 (R-C9): keep what Meta says it billed, for the admin view only. After settlement,
                  // never changes it; first value wins; a wrong number or bad shape records nothing.
                  if (status.pricing !== undefined && phoneNumberId) {
                    const { error: pricingErr } = await supabase.rpc('svc_record_message_pricing', {
                      p_attempt_id: attempt.id, p_phone_number_id: phoneNumberId, p_pricing: status.pricing,
                    });
                    if (pricingErr) log.warn('[META-WEBHOOK] svc_record_message_pricing failed:', pricingErr.message);
                  }
                  // Already terminal → contradiction: mark needs_reconciliation, buffer evidence
                  // Do NOT insert into message_cost_reconciliation_log (that's for admin resolution only)
                  if ((attempt.financial_disposition === 'released' && (newStatus === 'delivered' || newStatus === 'read'))
                      || (attempt.financial_disposition === 'charged' && newStatus === 'failed')) {
                    // Contradiction detected — mark for reconciliation
                    const { error: contradictionFlagErr } = await supabase
                      .from('message_send_attempts')
                      .update({ needs_reconciliation: true })
                      .eq('id', attempt.id);
                    if (contradictionFlagErr) {
                      log.error('[META-WEBHOOK] Failed to flag contradiction needs_reconciliation:', contradictionFlagErr.message);
                    }
                    // Buffer the contradictory evidence (row stays settled=false for admin review)
                    const contradictTsNum = Number(status.timestamp);
                    const contradictParsed = new Date(contradictTsNum * 1000);
                    const contradictTimestamp = (!Number.isFinite(contradictTsNum) || contradictTsNum <= 0 || Number.isNaN(contradictParsed.getTime()))
                      ? null
                      : contradictParsed.toISOString();
                    const contradictErr = isFailed && status.errors?.[0]
                      ? { code: String(status.errors[0].code), reason: status.errors[0].title || 'unknown' }
                      : { code: null, reason: null };
                    const { error: bufferContraErr } = await supabase
                      .from('unmatched_attempt_delivery_statuses')
                      .insert({
                        meta_message_id: wamid,
                        status: newStatus,
                        provider_timestamp: contradictTimestamp,
                        error_code: contradictErr.code,
                        error_reason: contradictErr.reason,
                      });
                    if (bufferContraErr && bufferContraErr.code !== '23505') {
                      log.warn('[META-WEBHOOK] Failed to buffer contradictory status:', bufferContraErr.message);
                    }
                  }
                } else {
                  // WAMID not found — buffer for later drain
                  const uadsTsNum = Number(status.timestamp);
                  const uadsParsed = new Date(uadsTsNum * 1000);
                  const uadsTimestamp = (!Number.isFinite(uadsTsNum) || uadsTsNum <= 0 || Number.isNaN(uadsParsed.getTime()))
                    ? null
                    : uadsParsed.toISOString();

                  const failedErrForBuffer = isFailed && status.errors?.[0]
                    ? { code: String(status.errors[0].code), reason: status.errors[0].title || 'unknown' }
                    : { code: null, reason: null };

                  // Insert buffered status — duplicate key (23505) is expected and ignored
                  const { error: bufferErr } = await supabase
                    .from('unmatched_attempt_delivery_statuses')
                    .insert({
                      meta_message_id: wamid,
                      status: newStatus,
                      provider_timestamp: uadsTimestamp,
                      error_code: failedErrForBuffer.code,
                      error_reason: failedErrForBuffer.reason,
                    });
                  if (bufferErr && bufferErr.code !== '23505') {
                    log.warn('[META-WEBHOOK] Failed to buffer unmatched delivery status:', bufferErr.message);
                  }
                }
              } catch (settlementErr) {
                // Non-fatal — settlement errors should not block webhook processing
                log.warn('[META-WEBHOOK] Financial settlement error (non-fatal):', settlementErr);
              }
            }
          }
        }

        if (messages.length === 0) continue;

        const supabase = createServiceClient(); // single instance for all messages in this change
        const intelligenceSvc = getIntelligence();
        // Fresh resolver each request to avoid stale cached credentials
        const resolver = new ChannelResolver(supabase);

        // Resolve channel by phone_number_id
        let resolved;
        try { resolved = await resolver.resolveByPhoneNumberId(phoneNumberId, messages.some(isNativeFormMessage)); }
        catch (error) {
          if (messages.some(isNativeFormMessage)) return NextResponse.json({ error: 'Native form channel lookup unavailable' }, { status: 503 });
          throw error;
        }
        mark('channel_resolved');
        log.debug('[META-WEBHOOK] Resolved channel:', resolved ? { channelId: resolved.channel.id, provider: resolved.channel.provider, phoneNumberId: resolved.channel.phone_number_id, hasToken: !!(resolved.channel.meta_access_token || process.env.META_CLOUD_ACCESS_TOKEN) } : 'NULL');
        if (!resolved) {
          log.debug('[META-WEBHOOK] No channel found for phone_number_id:', phoneNumberId);
          // A number that only waits to be changed to (r5 6.3): its time is noted, nothing else happens.
          await recordNumberChangeMessage(supabase, {
            wabaId: entry.id, phoneNumberId, displayPhone: value.metadata?.display_phone_number, messages,
          });
          // A number its shop left (S7): STOP and START are recorded; while its window is open, one short answer.
          // Also for the proof of a change back to that number: its sender gets "has moved" (amendment 30).
          await handleLeftNumberMessages(supabase, resolver, phoneNumberId, messages);
          continue;
        }

        const preResolvedBusinessId = resolved.channel.business_id || undefined;

        // Propagate businessId to the sender for send-guard checks (#256)
        if (preResolvedBusinessId && resolved.sender?.bindBusiness) {
          resolved.sender.bindBusiness(preResolvedBusinessId);
        }

        // Wrap the sender with a deadline guard — every outbound Meta send checks
        // the request-scoped deadline before attempting the provider call.
        const guardedSender = createDeadlineGuardedSender(resolved.sender, t0);

        for (const msg of messages) {
          // #1665 S5: a tester message's run id labels any staging capture this message causes.
          enterCaptureRunForInbound(msg.id);
          const source = msg.from;
          const msgLog = log.withContext({ from: source });

          // Transport evidence is independent of bot/handoff routing and claim replay.
          await recordInboundReceipt(supabase, resolved.channel, msg);

          // Durable inbound event — atomic claim via RPC (#271 Slice B)
          const metaMsgId = msg.id;
          if (metaMsgId) {
            const eventId = `meta-${metaMsgId}`;

            // Atomic claim: INSERT-or-reclaim with FOR UPDATE serialization
            const whMsgType: string = msg['type'] || 'message';
            const { data: claimResult, error: claimError } = await supabase.rpc('claim_webhook_event', {
              p_event_id: eventId,
              p_gateway: 'meta_cloud',
              p_event_type: whMsgType,
            });

            if (isNativeFormMessage(msg) && (claimError || claimResult?.reason === 'active_processing')) {
              return NextResponse.json({ error: 'Native form processing unavailable' }, { status: 503 });
            }
            if (claimError || !claimResult?.claimed) {
              msgLog.debug('[META-WEBHOOK] Event not claimed:', metaMsgId, claimResult?.reason || claimError?.message);
              continue;
            }

            const claimToken = claimResult.claim_token;
            mark('idempotency_claimed');
            // #1103: a suspended customer starts nothing at any business — no flow,
            // form, catalog order or payment. One neutral reply per 24 hours.
            if (await gateSuspendedCustomer(supabase, source, guardedSender)) {
              await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
              continue;
            }
            // Native persistence is retriable BEFORE the ordinary dispatch barrier.
            // Its handler owns a fresh tenant-bound sender, not guardedSender.
            if (isNativeFormMessage(msg)) {
              const native = await handleNativeFormWebhook({ db: supabase, message: msg, phone: source,
                channelId: resolved.channel.id, phoneNumberId,
                guardSender: sender => createDeadlineGuardedSender(sender, t0),
              });
              if (native.retry) {
                await supabase.rpc('fail_webhook_event', { p_event_id: eventId, p_claim_token: claimToken, p_error: 'native_persistence_unavailable' });
                return NextResponse.json({ error: 'Native form persistence unavailable' }, { status: 503 });
              }
              const { error: nativeCompletionError } = await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
              if (nativeCompletionError) return NextResponse.json({ error: 'Native form completion unavailable' }, { status: 503 });
              continue;
            }
            // Native form submissions are handled (and their claim completed) above and
            // `continue` before the reply guard is installed, so they are not limited and
            // the guard is never left installed without its finally().
            // #536: every business-paid reply to this inbound message (media and
            // voice replies as well as the bot) counts toward the customer's daily
            // limit; STOP/START commands and native catalog orders are never
            // limited (an accepted quote's payment link is exempted at its own
            // send). Cleared, and the notice sent, in finally.
            const guardText = msg.type === 'text' ? msg.text?.body : (msg.interactive?.button_reply?.id ?? msg.interactive?.list_reply?.id ?? msg.button?.payload ?? null);
            // Rider dispatch (S14, F19): messages the rider handler will claim are never limited.
            const riderDispatchOwned = await isRiderDispatchInbound(supabase, source, guardText,
              msg.type === 'interactive' || msg.type === 'button' ? 'button' : 'text', resolved.channel.id);
            const replyGuard = installCustomerReplyGuard(resolved.sender, supabase, source, {
              text: msg.type === 'text' ? msg.text?.body : (msg.interactive?.button_reply?.id ?? msg.button?.payload ?? null),
              isCatalogOrder: msg.type === 'order',
              isRiderDispatch: riderDispatchOwned,
            });
            // M598: paying / transaction-in-progress facts for every reply to this message, from one
            // session read per shop; a refused reply owes one free notice a day. Cleared in finally.
            const replyTurn = installReplyTurn(resolved.sender, supabase, source);
            // Process the message — wrap in try/catch for state updates
            try {
              // ── Handle WhatsApp Catalog order messages ──
              // When a customer adds items from the native WhatsApp catalog and submits,
              // Meta sends a message with type === 'order'. This is a parallel path to
              // the conversational ordering flow — both work independently.
              if (msg.type === 'order' && msg.order?.product_items?.length) {
                await handleCatalogOrder(supabase, resolved, msg, source, msgLog, guardedSender);
                // Fenced completion — only succeeds if we still hold the claim
                await supabase.rpc('complete_webhook_event', {
                  p_event_id: eventId,
                  p_claim_token: claimToken,
                });
                continue; // Skip normal bot processing for order messages
              }

              // Extract text based on message type
              let text = '';
              let msgType = msg.type || 'text';

              // Product inquiry: when customer taps "Message Business" on a catalog product,
              // Meta may include context.referred_product — convert to a text inquiry
              if (msg.context?.referred_product) {
                const refProduct = msg.context.referred_product;
                // Look up the product name for a nicer inquiry message
                const { data: inquiryProduct } = await supabase
                  .from('products')
                  .select('name')
                  .eq('id', refProduct.product_retailer_id)
                  .maybeSingle();
                text = inquiryProduct?.name
                  ? `I'm interested in ${inquiryProduct.name}`
                  : `I'm interested in product ${refProduct.product_retailer_id}`;
              }

              if (msg.type === 'text') {
                text = msg.text?.body || text; // Keep referred_product text if no body
              } else if (msg.type === 'interactive') {
                if (msg.interactive?.type === 'button_reply') {
                  text = msg.interactive.button_reply?.id || msg.interactive.button_reply?.title || '';
                  msgType = 'button';
                } else if (msg.interactive?.type === 'list_reply') {
                  text = msg.interactive.list_reply?.id || msg.interactive.list_reply?.title || '';
                  msgType = 'list';
                }
              } else if (msg.type === 'button' && (isOptInPayload(msg.button?.payload) || isRsvpButtonPayload(msg.button?.payload)
                || (isDispatchTemplatePayload(msg.button?.payload) && riderDispatchOwned)
                || isWdjCustomerPayload(msg.button?.payload))) {
                // Template quick-reply tap. Only opt-in confirmation (#591), party invite RSVP (#1005) and
                // rider dispatch template (rdr_inv:, rdr_cu: Track; T36) payloads are read; every other template button keeps being dropped below.
                // Dispatch payloads only while rider_dispatch_enabled is on (riderDispatchOwned reads the switch for a
                // template tap); while it is off they are dropped as before slice C.
                text = msg.button!.payload!;
                msgType = 'button';
              }

              // Location pin (#1072 step 2): the bot decides — directory "nearest to me" on a shared
              // number, the Waaiio Delivery drop-off step (PR-2, shared or business number), or the
              // usual reply. The coordinates go to this message's bot only; never logged or stored.
              let locationPin: { latitude: number; longitude: number } | null = null;
              if (msg.type === 'location' && !text) {
                locationPin = validLocationPin((msg as Record<string, unknown>).location);
                if (locationPin) text = LOCATION_PIN_TEXT;
              }

              // Waaiio Delivery pool jobs (M617, PR-5a): the customer's W-D20 answer (wdc:, any number), and a pool
              // rider's Accept / No thanks (wdj:) or delivery code on Waaiio's own numbers. The database decides (it
              // starts no new pool work while waaiio_delivery_enabled is off); anything that is not one of these goes
              // on unchanged. A 4-digit code is checked only with time left before the side-effect deadline.
              // M688: W-D31 [Report a problem] list rows arrive as list replies.
              if (source && (msgType === 'button' || msgType === 'list') && text.startsWith('wdc:')
                && await handlePoolCustomerTap(supabase, guardedSender, source, text)) {
                await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
                continue;
              }
              if (!preResolvedBusinessId && source
                && (text.startsWith('wdj:') || (/^\d{4}$/.test(text.trim()) && Date.now() - t0 < SIDE_EFFECT_DEADLINE_MS - 30_000))
                && await handlePoolJobMessage({ supabase, sender: guardedSender, from: source, text, tappedMessageId: msg.context?.id ?? null })) {
                await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
                continue;
              }

              // Waaiio Delivery pool riders (M605, PR-4): RIDER JOIN sign-up, its answers and photos (private bucket,
              // never chat storage), and the BANK change, on Waaiio's shared numbers only. Off — one cached settings
              // read, nothing else — while waaiio_delivery_enabled and the sign-up-only switch (M619) are both off.
              if (!preResolvedBusinessId && source && msg.type !== 'audio' && Date.now() - t0 < SIDE_EFFECT_DEADLINE_MS - 30_000) {
                const cloud = resolved.cloud;
                let riderHandled = false;
                try {
                  riderHandled = await handlePoolRiderMessage({
                    supabase, sender: guardedSender, from: source, text,
                    media: inboundMedia(msg as Parameters<typeof inboundMedia>[0]),
                    download: cloud ? (mediaId, maxBytes) => cloud.downloadMediaWithin(mediaId, maxBytes) : null,
                  });
                } catch (err) {
                  msgLog.error('[META-WEBHOOK] Pool rider message failed:', err);
                  reportFailure(err, { area: 'whatsapp_webhook', op: 'waaiio_delivery.pool_rider', requestId });
                }
                if (riderHandled) {
                  await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
                  continue;
                }
              }

              // Dedicated voice uses the verified channel and the original claim.
              // The BotService applies its existing inbound guards before downloading or admitting ASR.
              if (msg.type === 'audio' && resolved.channel.channel_type === 'dedicated' && preResolvedBusinessId) {
                const cloud = resolved.cloud;
                const mediaId = msg.audio?.id;
                // An own number without its own usable Meta key has no fallback transport.
                const ownKeyExpired = isOwnNumber(resolved.channel) && resolved.channel.meta_token_expires_at
                  && Date.parse(resolved.channel.meta_token_expires_at) <= Date.now();
                if (cloud && !ownKeyExpired && mediaId && source) {
                  cloud.markAsRead(metaMsgId).catch(() => {});
                  const bot = new BotService(supabase, guardedSender, new StandaloneService(supabase), intelligenceSvc,
                    sender => createDeadlineGuardedSender(sender, t0), resolved.channel, msg.context?.id);
                  bot.markSuspensionGated();
                  bot.setDedicatedVoiceLoader(() => prepareDedicatedVoice({
                    db: supabase, businessId: preResolvedBusinessId, channelId: resolved.channel.id,
                    from: source, messageId: metaMsgId, claimToken, requestStart: t0,
                    download: (maxBytes, remainingMs) => cloud.downloadMediaWithin(mediaId, maxBytes, remainingMs),
                  }));
                  await bot.handleMessage(source, '', 'audio', phoneNumberId, preResolvedBusinessId, undefined, metaMsgId);
                }
                await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
                continue;
              }

              // Shared audio stays unopened until BotService finds the exact current
              // explicit selection and M643 confirms the signed receipt and claim.
              if (msg.type === 'audio') {
                const cloud = resolved.cloud;
                const mediaId = msg.audio?.id;
                if (resolved.channel.channel_type === 'shared' && cloud && mediaId && source) {
                  cloud.markAsRead(metaMsgId).catch(() => {});
                  const bot = new BotService(supabase, guardedSender, new StandaloneService(supabase), intelligenceSvc,
                    sender => createDeadlineGuardedSender(sender, t0), resolved.channel, msg.context?.id);
                  bot.markSuspensionGated();
                  bot.setSharedVoiceLoader(selection => prepareSharedVoice({
                    db: supabase, channelId: resolved.channel.id, from: source,
                    messageId: metaMsgId, claimToken, requestStart: t0,
                    download: (maxBytes, remainingMs) => cloud.downloadMediaWithin(mediaId, maxBytes, remainingMs),
                  }, selection));
                  await bot.handleMessage(source, '', 'audio', phoneNumberId, undefined, undefined, metaMsgId);
                }
                await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
                continue;
              }

              const mediaUrl: string | undefined = undefined;

              // If the message is an unsupported media type (image/video/sticker/document/location)
              // with no text, reply with guidance instead of silently skipping
              const msgAny = msg as Record<string, unknown>;
              // Custom Flow Photo/PDF question (#1085): answered only when this
              // customer's active custom-flow step is waiting for a file; every
              // other image or document keeps the existing reply below.
              // Skipped when under 30s of the time budget is left: a download and
              // upload of up to 10 MB must not run past the deadline.
              const flowMedia = !text && !mediaUrl && source && resolved.cloud && Date.now() - t0 < SIDE_EFFECT_DEADLINE_MS - 30_000
                ? inboundMedia(msgAny as Parameters<typeof inboundMedia>[0]) : null;
              if (flowMedia && resolved.cloud) {
                const cloud = resolved.cloud;
                let fileHandled = false;
                try {
                  fileHandled = await handleCustomFlowFile({
                    supabase, sender: guardedSender, from: source, businessId: preResolvedBusinessId ?? null, media: flowMedia,
                    download: (mediaId, maxBytes) => cloud.downloadMediaWithin(mediaId, maxBytes),
                  });
                } catch (err) {
                  msgLog.error('[META-WEBHOOK] Custom flow file answer failed:', err);
                  reportFailure(err, { area: 'custom_flow', op: 'webhook_file_answer', businessId: preResolvedBusinessId, requestId });
                }
                if (fileHandled) {
                  await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
                  continue;
                }
              }
              if (!text && !mediaUrl && source && (msg.image || msgAny.video || msgAny.sticker || msgAny.document || msgAny.location)) {
                try {
                  await guardedSender.sendText({ to: source, text: UNSUPPORTED_MEDIA_TEXT });
                } catch { /* ignore send failure */ }
                // Fenced completion — we handled it (sent guidance reply)
                await supabase.rpc('complete_webhook_event', {
                  p_event_id: eventId,
                  p_claim_token: claimToken,
                });
                continue;
              }

              if (!source || (!text && !mediaUrl)) {
                // Fenced completion — nothing to process
                await supabase.rpc('complete_webhook_event', {
                  p_event_id: eventId,
                  p_claim_token: claimToken,
                });
                continue;
              }

              msgLog.debug('[META-WEBHOOK] source: ...', source.slice(-4), 'type:', msgType, 'textLen:', text.length, 'pnid:', phoneNumberId);

              // Mark message as read immediately (blue ticks — shows business is active)
              if (resolved.cloud && msg.id) {
                resolved.cloud.markAsRead(msg.id).catch(() => {});
              }

              // Fast-path deadline check: skip BotService creation if already past deadline.
              // The guardedSender enforces the deadline on every individual send attempt,
              // but this avoids unnecessary work when the deadline is already exceeded.
              if (Date.now() - t0 >= SIDE_EFFECT_DEADLINE_MS) {
                msgLog.warn('[META-WEBHOOK] Side-effect deadline exceeded before bot entry:', metaMsgId);
                await supabase.rpc('complete_webhook_event', {
                  p_event_id: eventId,
                  p_claim_token: claimToken,
                });
                continue;
              }

              // Merchant opt-in requires this verified transport's actual sender and channel.
              // STOP also continues into the existing customer consent handler.
              const merchantAlertHandled = await handleMerchantAlertOptIn({
                db: supabase, provenance: 'verified_meta_webhook', from: source, text, messageType: msg.type,
                channel: resolved.channel,
                sendReply: (reply) => sendMerchantAlertControlReply(guardedSender, source, reply),
              });
              if (merchantAlertHandled) {
                await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
                continue;
              }

              // Updates opt-in confirmation (#591): same verified sender and channel. The
              // business comes from the confirmed request, never from this channel.
              const optInHandled = await handleOptInConfirmation({
                db: supabase, provenance: 'verified_meta_webhook', from: source, text, messageType: msgType,
                messageId: metaMsgId, channel: resolved.channel,
                sendReply: (reply) => sendOptInControlReply(guardedSender, source, reply),
              });
              if (optInHandled) {
                await supabase.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claimToken });
                continue;
              }

              const standalone = new StandaloneService(supabase);
              const bot = new BotService(supabase, guardedSender, standalone, intelligenceSvc, sender => createDeadlineGuardedSender(sender, t0), resolved.channel, msg.context?.id);
              if (locationPin) bot.setInboundLocation(locationPin);
              // gateSuspendedCustomer already ran for this message above (#1103)
              bot.markSuspensionGated();

              mark('bot_enter');
              msgLog.debug('[META-WEBHOOK] Calling bot.handleMessage for ...', source.slice(-4), 'preResolvedBiz:', preResolvedBusinessId);
              const originalText = msg.type === 'text' ? msg.text?.body : undefined;
              const pickupReceipt = originalText && isPickupCommand(originalText) ? customerMessage(msg,resolved.channel.phone_number) : null;
              const pickupInbound: PickupInbound | undefined = pickupReceipt && originalText && claimToken && resolved.channel.waba_id
                ? { messageId: pickupReceipt.id, providerTimestamp: pickupReceipt.sentAt, claimToken, text: originalText,
                  phone: pickupReceipt.phone, channelId: resolved.channel.id, phoneNumberId, wabaId: resolved.channel.waba_id }
                : undefined;
              if (pickupInbound) {
                await bot.handleMessage(source, text, msgType, phoneNumberId, preResolvedBusinessId, mediaUrl, metaMsgId,
                  undefined,undefined,undefined,undefined,pickupInbound);
              } else {
                await bot.handleMessage(source, text, msgType, phoneNumberId, preResolvedBusinessId, mediaUrl, metaMsgId);
              }
              mark('bot_complete');
              msgLog.debug('[META-WEBHOOK] bot.handleMessage completed for ...', source.slice(-4));

              // Fenced completion — only succeeds if we still hold the claim
              await supabase.rpc('complete_webhook_event', {
                p_event_id: eventId,
                p_claim_token: claimToken,
              });
              mark('msg_complete');
              log.info('[META-WEBHOOK-PERF] timings_ms', timings);
            } catch (processingErr) {
              // After the dispatch barrier, bot.handleMessage() may have already sent
              // one or more outbound customer messages before throwing. Marking the event
              // 'failed' would allow retry/reclaim, which would replay those already-sent
              // messages — creating duplicate customer responses.
              //
              // Safe policy: terminalize the event as 'completed' (not 'failed') after any
              // processing attempt that crossed the dispatch barrier. The customer may have
              // received a partial response, but they will not receive duplicate responses
              // from a retry. The error is logged for operational visibility.
              msgLog.error('[META-WEBHOOK] Processing failed (event will be completed to prevent replay):', processingErr);
              reportFailure(processingErr, { area: 'whatsapp_webhook', op: 'process_message', businessId: preResolvedBusinessId, requestId });

              // Try to send error guidance BEFORE terminalizing, while we still hold the claim
              try {
                await guardedSender.sendText({
                  to: source,
                  text: 'Sorry, we encountered an error processing your message. Please try again.',
                });
              } catch (fallbackErr) {
                msgLog.error('[META-WEBHOOK] Fallback error message also failed:', fallbackErr);
                reportFailure(fallbackErr, { area: 'whatsapp_webhook', op: 'fallback_reply', businessId: preResolvedBusinessId, requestId });
              }

              // Terminalize as completed — prevents retry/replay of already-sent side effects
              await supabase.rpc('complete_webhook_event', {
                p_event_id: eventId,
                p_claim_token: claimToken,
              });
              // Don't rethrow — continue processing other messages in the batch
            } finally {
              await replyGuard.finish(preResolvedBusinessId);
              await replyTurn.finish(preResolvedBusinessId);
            }
            continue; // Move to next message
          }

        }
      }
    }

    return NextResponse.json({ status: 'ok' });
  } catch (error) {
    log.error('[META-WEBHOOK] Error:', error);
    reportFailure(error, { area: 'whatsapp_webhook', op: 'post', requestId });
    return NextResponse.json({ status: 'ok' }, { status: 200 });
  }
}

/**
 * GET /api/webhook/meta-cloud
 *
 * Meta sends a GET request to verify the webhook URL.
 * Must return the hub.challenge value if the verify token matches.
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  const verifyToken = process.env.META_WEBHOOK_VERIFY_TOKEN;
  if (!verifyToken) {
    logger.error('[META-WEBHOOK] META_WEBHOOK_VERIFY_TOKEN not configured');
    return new NextResponse('Configuration error', { status: 500 });
  }

  if (mode === 'subscribe' && token === verifyToken) {
    logger.debug('[META-WEBHOOK] Verification successful');
    return new NextResponse(challenge, { status: 200 });
  }

  return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
}
