import { getLegacyDefaultCapabilities, withLegacyPublicCapabilities } from '@/lib/capabilities/legacy-defaults';
import { LEGACY_BUSINESS_FIELDS } from '@/lib/supabase/business-projection';
import { isPromoDeclineCode, isPromoEntryPostback, resolvePromoEntryPostback } from './flows/shared/checkout-promo-navigation';
import { isMenuSelectionToken } from './flows/capability-selection.flow';
import { isSharedConversation, repeatSessionData, persistDirectoryEntry, parseViewOptionsPostback, isNextStepsNavigation, viewOptionsPostback, type HistoryKind } from './flows/shared/navigation';
import { matchBookForAnswer } from './flows/shared/book-for-answer';
import { completePartyRsvp } from '@/lib/parties/rsvp-completion';
import { currentAnswers } from '@/lib/parties/rsvp-questions';
import { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { truncTitle } from './utils/truncate';
import { checkRateLimitAsync } from '@/lib/rate-limit';
import type { MessageSender } from '@/lib/channels/message-sender';
import { StandaloneService } from './standalone.service';
import { BotIntelligenceService } from './bot-intelligence';
import { FlowExecutor } from './flows/executor';
import { handleLaunchOptIn } from './launch-optin';
import {
  handleUpdatesOptInTap, askUpdatesOptIn, handleUpdatesConfirmTap, isUpdatesKeyword,
  parseUpdatesConfirmPostback, UPDATES_DECLINE_POSTBACK,
} from './customer-updates-optin';
import { getFlowCopy } from './flows/flow-localization';
import { getLocale, formatCurrency, type BusinessCategoryKey, type FlowType, type CountryCode } from '@/lib/constants';
import { loadCountries } from '@/lib/countries';
import { getConfiguredCapabilities } from '@/lib/capabilities/service';
import { getEffectiveCapabilities as resolveEffectiveCaps } from '@/lib/capabilities/policy';
import { getResolvedTierRequirements } from '@/lib/capabilities/tier-requirements';
import { resolveFeatureTrialEndsAt } from '@/lib/trial-status';
import { trackInboundMessage } from '@/lib/bot/conversation-guard';
import { getCategoryLabels } from '@/lib/categoryConfig';
import type { CapabilityId } from '@/lib/capabilities/types';
import { parseSmartIntent, parseSmartIntentHybrid, matchServiceFromKeywords, buildAcknowledgment } from './smart-intent';
import { translateBotResponse, detectLanguage, getLanguageName, type TranslationContext, type TranslateOptions } from './translate';
import { CHANGE_LANGUAGE_POSTBACK, offeredLanguages, notOfferedNotice, saveBusinessLanguage, clearlyWrittenIn } from './language-offer';
import { getEffectiveLanguages } from './language-policy';
import { createAiConfigReader, type AiConfigReader } from './ai-config-reader';
import { loadPlatformSettings, getPlatformSettingsSync } from '@/lib/platformSettings';
import { checkAIFeature, isLanguageAllowed } from './ai-tier-guard';
import { getCustomerHistory, buildReturnGreeting, buildDefaultWelcomeLine } from './customer-intelligence';
import { claimConversationStart, fireVisitAutomation, shopUsesVisitAutomation, VISIT_AUTOMATION_EMBED } from './automation/visit-automation';
import { after } from 'next/server';
import { buildLastOrderGreeting, describeTableRebook } from './welcome-back-wording';
// fuzzy-match utils moved to handlers/bot-code-detection.ts
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { parseGivingCategoryPrefill, resolveGivingCategoryRef } from '@/lib/giving-category-link';
import { ensurePlus } from '@/lib/utils/phone';
import { getPoweredByFooter, getPoweredByHtml, getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { loadBotCustomConfig, matchQuickReply, loadUnifiedKeywords, matchUnifiedKeyword, parseKeywordPayload } from './keyword-service';
import type { UnifiedKeyword } from './keyword-service';
import { evaluateRules } from './automation/rules-engine';
import { isWithinBusinessHours, type BusinessHours } from './business-hours';
import type { BotSession, BusinessRecord, BotContext } from './bot-types';
import { isFinancialDenial } from './financial-denial';
import {
  isCustomerDailyLimitError, isPayingSession, pauseCustomer, pausedNotice, recordCustomerInbound,
} from '@/lib/messaging/customer-message-guard';
import { isReplyLimitRefusal, isBillingPurpose, type BillingPurpose } from '@/lib/messaging/reply-fair-use';
import { getActiveSession as _getActiveSession, deactivateSession as _deactivateSession, sendBotText, forwardToBusinessOwner as _forwardToBusinessOwner } from './bot-helpers';
import { getFirstStep as _getFirstStep, getFirstStepFromCapabilities as _getFirstStepFromCapabilities, capabilityToFirstStep as _capabilityToFirstStep } from './handlers/flow-routing';
import { handleQuoteResponse as _handleQuoteResponse } from './handlers/quote-response';
import { parseQuoteResponseButton } from '@/lib/tax/quote-acceptance';
import { handleTicketCheckin as _handleTicketCheckin } from './handlers/ticket-checkin';
import { handleTransactionDocument as _handleTransactionDocument } from './handlers/transaction-docs';
import { handleMyOrders as _handleMyOrders, handleOrderDetail as _handleOrderDetail, handleOrderDetailAction as _handleOrderDetailAction } from './handlers/my-orders';
import { routeToMyAccountMenu as _routeToMyAccountMenu } from './handlers/my-account-menu';
import { handleMyBookings as _handleMyBookings, handleViewTicket as _handleViewTicket, handleViewReservation as _handleViewReservation, handleModifyBooking as _handleModifyBooking } from './handlers/my-bookings';
import { detectBotCode as _detectBotCode, detectBotCodeWithSuggestions as _detectBotCodeWithSuggestions, rankSuggestions as _rankSuggestions, findReturningCustomerBusinesses as _findReturningCustomerBusinesses } from './handlers/bot-code-detection';
import { executeKeywordAction as _executeKeywordAction } from './handlers/keyword-actions';
import { handleChatHandoff as _handleChatHandoff, handleChatStart as _handleChatStart } from './handlers/chat-handoff';
import { handleCardPinStep as _handleCardPinStep } from './handlers/saved-cards';
import { STRIPE_PIN_NOT_NOW_PREFIX } from '@/lib/payments/stripe-pin-not-now';
import { cardPinChatRefused, isAwaitingCardPin, isPhoneBlockedByShop } from './card-pin-guard';
import { holdsMoneyInProgress } from './money-in-progress';
import { handleRefundRequest as _handleRefundRequest } from './handlers/refund-request';
import { deriveReentryProvenance } from './reentry-context';

import { HOME_PATTERN, handleEscapeHatch as _handleEscapeHatch } from './handlers/escape-hatches';
import { handlePromoVerification as _handlePromoVerification } from './handlers/promo-verification';
import type { PickupInbound } from '@/lib/promotions/customer-pickup';
import { handleGlobalQuery, isOrdersQuery } from './handlers/global-queries';
import { currentAccountChannel, currentMerchantSession, isLegacyUnboundAccountSession, retireLegacyUnboundAccountSession, sessionHasNoLinkedWork, type AccountChannelScope } from './handlers/account-session-rotation';
import { ConversationOrchestrator } from './conversation-orchestrator';
import { answerTemporaryQuestion } from './business-knowledge';
import { applyCorrection } from './correction-parser';
import { searchMarketplace, formatMarketplaceResults, loadDirectoryHiddenIds } from '@/lib/marketplace/search';
import { parseDirectoryQuery } from '@/lib/marketplace/query-parser';
import { loadBusinessOverrides, loadPlatformOverrides, runWithTranslationOverrides, createOverridesLoader } from '@/lib/bot/translations';
import { gateSuspendedCustomer } from '@/lib/customer-suspension';
import { movedShopReply, takeMovedShopReply, type MovedShop } from '@/lib/channels/own-number-moved';
import { friendlyEntrySessionIdle } from './friendly-entry-session';
import { classifyFriendlyEntry, parseRsvpPrefill } from '@/lib/whatsapp/prefill-messages';
import { esc } from '@/lib/email/templates';
import {
  sendDirectoryGreeting,
  sendReturningGreeting,
  sendPastBusinesses,
  closeMatchesHeader,
  bizPostback,
  handleDirectorySearch,
  handleDirectorySelection,
  handleConnectCommand,
  handleDirectoryCategorySearch,
  sendDirectoryCategories,
  directoryCategoryFromPostback,
  directoryLanguage,
  explicitDirectorySearch,
  isDirectoryPickPostback,
  sameBusinessName,
  exactNameMayEnter,
  exactNamePickAllowed,
  CONNECT_PATTERN,
  handleDirectoryNearby,
  LOCATION_PIN_TEXT,
  UNSUPPORTED_MEDIA_TEXT,
  type DirectorySessionData,
} from './handlers/directory-search';
import { WD_DROPOFF_STEP } from '@/lib/waaiio-delivery/checkout';
import { type DedicatedVoiceDelivery, type SharedVoiceSelection, type SharedVoiceDelivery, type SharedVoicePreparation, checkSharedVoiceDispatch, isSharedVoiceDelivery, isRestartGreeting, spokenStop, storeDedicatedVoiceAudio, voiceChatCapabilities, voiceNavigationRequiresTypedInput, voiceRequiresTypedInput, VOICE_CHAT_PLACEHOLDER, VOICE_PROTECTED_TEXT, VOICE_SELECTION_TEXT } from './dedicated-voice';

/** Waaiio's own directory, business pickers, STOP menu and account rows (of any shop): never one shop's, even in a message it sent. */
const PLATFORM_TAP = /^(dir_|biz_\d+$|stop_(merchant|platform)$|(booking|ticket|reservation|order)_[0-9a-f-]{36}$)/i;


import { randomUUID } from 'node:crypto';
import { parseVerifyPrefill } from '@/lib/genuine/links';
import { resolveVerifyPrefill } from '@/lib/genuine/prefill-routing';
import { hasDvaEntryDraft, isDvaEntryPostback } from './titan-dva/account-entry';
import { titanDvaEntryEnabled } from '@/lib/payments/titan-dva/config';
import { classifyVerifyInbound, isVerifyReportDraft, readVerifyState, verifyProtectedStep, type VerifySessionState } from '@/lib/genuine/bot-routing';
import { prepareVerifyCheck, runVerifyCheck } from '@/lib/genuine/check';
import { recognizeNavigationCommand } from './inbound-command-normalization';
import { openVerifyDraft, sealVerifyDraft, type VerifyDraft } from '@/lib/genuine/session-draft';
import type { VerifyBotReply, VerifyBotReplyInput } from '@/lib/genuine/bot-replies';
import { readVerifyReportStatus, renderVerifyReportPrompt, submitVerifyReport, verifyReportLocation, verifyReportPlace } from '@/lib/genuine/report';
import { verifyRolloutEnabled } from '@/lib/genuine/service';
import { resolveCustomerBotCapabilities } from '@/lib/genuine/bot-menu';
import { resolveFlowMenuSelection } from '@/lib/bot/custom-flow/menu';

const CARD_STEPS = ['save_card_pin', 'verify_card_pin', 'replace_card_pin'];

/** The recurring engine's own reply when setup cannot continue (lib/payments/recurring-setup.ts). */
/** Owner-approved wording (2027-01-01, #1799): a shop the shared number cannot open because of the customer's own unfinished chat with it. */
const UNFINISHED_CHAT_LINE = "You have an unfinished chat with this business. Please finish it on the business's own WhatsApp number, or try again later.";
const RECURRING_TAP_FAILED_TEXT = '⚠️ Something went wrong with the recurring setup.\n👉 Please try again.';

/**
 * The recurring-offer id in a recurring tap, or null. The same taps the #165 interceptor answers:
 * buttons for all four kinds, and the post-payment menu list row for recurring_setup.
 */
function recurringTapIntent(text: string, messageType: string): string | null {
  const isTap = messageType === 'button' || (messageType === 'list' && text.startsWith('recurring_setup:'));
  if (!isTap) return null;
  const parts = text.split(':');
  if (text.startsWith('recurring_decline:')) return parts[1] || null;
  if (text.startsWith('recurring_setup:') || text.startsWith('recurring_freq:') || text.startsWith('recurring_consent:')) {
    return parts[parts.length - 1] || null;
  }
  return null;
}

export class BotService {
  private readonly flowExecutor: FlowExecutor;
  /** #536: the shared pause/repeat check has run for this inbound message. */
  private inboundRecorded = false;
  /** #1072: a menu-typed search is re-dispatched to the directory at most once per message. */
  private directorySearchRedispatched = false;
  /** #1072: language of the business conversation a menu search was redirected from. */
  private redirectedDirectoryLang: string | undefined;
  /**
   * #1072 step 2: the location pin of this inbound message, set by the webhook.
   * Request-scoped (one BotService per message) and never persisted or logged.
   */
  private inboundLocation: { latitude: number; longitude: number } | null = null;
  /** The webhook already ran the #1103 suspension gate for this inbound message. */
  private suspensionGated = false;
  /** ai_conversation_config read at most once per business for this inbound message. */
  private readonly aiConfig: AiConfigReader;
  /** The customer's own words or tapped id. A re-entry passes the bot's words instead (a code, "Hi"). */
  private inboundText: string | undefined;
  private dedicatedVoiceLoader: (() => Promise<DedicatedVoiceDelivery | null>) | undefined;
  private dedicatedVoiceDelivery: DedicatedVoiceDelivery | undefined;
  private sharedVoiceSession: BotSession | undefined;
  private sharedVoiceLoader: ((selection: SharedVoiceSelection) => Promise<SharedVoicePreparation>) | undefined;
  /** wa_method of a shop this message already read, so a re-entry about a shared shop reads nothing more. */
  private readonly waMethods = new Map<string, string>();
  private readonly ctx: BotContext;

  constructor(
    private readonly supabase: SupabaseClient,
    private readonly messageSender: MessageSender,
    private readonly standaloneService: StandaloneService,
    private readonly intelligence: BotIntelligenceService,
    private readonly guardNativeSender: (sender: MessageSender) => MessageSender = sender => sender,
    /** The number this message arrived on, from the webhook's own channel lookup (own number, r5 section 4). */
    private readonly inboundChannel: { id: string; channel_type: string; business_id: string | null; phone_number_id?: string | null; waba_id?: string | null } | null = null,
    /** The message whose button or list row was tapped, as Meta names it in the signed webhook. */
    private readonly tappedMessageId: string | null = null,
  ) {
    this.aiConfig = createAiConfigReader(supabase);
    this.flowExecutor = new FlowExecutor(supabase, messageSender, standaloneService, intelligence, this.aiConfig);
    this.ctx = { supabase, messageSender, standaloneService, intelligence, flowExecutor: this.flowExecutor };
  }

  /** #1072 step 2: the webhook hands over a location pin before handleMessage(LOCATION_PIN_TEXT). */
  setInboundLocation(pin: { latitude: number; longitude: number }): void {
    this.inboundLocation = pin;
  }

  /** #1103: the webhook ran gateSuspendedCustomer for this inbound message, so handleMessage need not repeat it. */
  markSuspensionGated(): void {
    this.suspensionGated = true;
  }

  /** One request-scoped loader, installed only by the verified dedicated Meta audio route. */
  setDedicatedVoiceLoader(loader: () => Promise<DedicatedVoiceDelivery | null>): void {
    this.dedicatedVoiceLoader = loader;
  }

  /** The verified shared transport supplies a loader, never an inferred merchant. */
  setSharedVoiceLoader(loader: (selection: SharedVoiceSelection) => Promise<SharedVoicePreparation>): void {
    this.sharedVoiceLoader = loader;
  }

  private async guardSharedVoice(session: { id: string; business_id?: string | null; version: number }): Promise<boolean> {
    const voice = this.dedicatedVoiceDelivery;
    if (!voice || !isSharedVoiceDelivery(voice)) return true;
    return session.id === voice.sessionId && session.business_id === voice.businessId
      && await checkSharedVoiceDispatch(this.supabase, voice, session.version);
  }

  private async guardSharedVoiceSend(): Promise<boolean> {
    return !this.sharedVoiceSession || await this.guardSharedVoice(this.sharedVoiceSession);
  }

  async handleMessage(
    from: string,
    messageText: string,
    messageType: string,
    destinationPhone?: string,
    preResolvedBusinessId?: string,
    mediaUrl?: string,
    /** Provider inbound message ID (Meta wamid). Request-scoped, not persisted to session. */
    messageId?: string,
    /** ACC-204 Blocker 1 R4: Provenance from recursive/internal calls — prevents trust laundering.
     *  Only the webhook entry (no _internalProvenance) should assign 'pre_resolved'. */
    _internalProvenance?: string,
    _pickerSelection?: { id?: string; version?: number; conversationVersion: number; businessId: string },
    /** Issue #1013 'Hi' fix rework: separate restart signal for the
     *  custom-flow guard — deliberately NOT provenance. Only the platform's
     *  own restart re-entries pass this (waitlist acceptance, returning
     *  customer, go-back-to-business, cancel/menu restarts, bot-code
     *  redirects that fall back to 'Hi'). Redispatches of the customer's
     *  own text (language picker, chat handoff) never pass it. Nothing
     *  except the custom-flow guard reads it, so it changes no metering,
     *  trust, or picker behaviour. */
    _internalRestart?: boolean,
    /** Accounting only: a displayed menu number redispatched as its existing postback. */
    _menuPostbackRedispatch?: boolean,
    /** Exact original signed typed PICKUP context. Internal calls never forward it. */
    pickupInbound?: PickupInbound,
  ): Promise<void> {
    try {
    // Recursive intent handling cannot leave the authorized merchant while handling a voice note.
    if (this.dedicatedVoiceDelivery) {
      // A shared voice delivery cannot become an internal restart, picker or typed redispatch.
      if (isSharedVoiceDelivery(this.dedicatedVoiceDelivery)) return;
      if (preResolvedBusinessId && preResolvedBusinessId !== this.dedicatedVoiceDelivery.businessId) return;
      preResolvedBusinessId = this.dedicatedVoiceDelivery.businessId;
    }
    const friendlyEntry = classifyFriendlyEntry(messageText);
    const typedFriendly = !!messageId && messageType === 'text' && !this.dedicatedVoiceDelivery && !_internalProvenance && !_internalRestart && !_pickerSelection && !!this.inboundChannel;
    const merchantEntry = friendlyEntry?.kind === 'merchant' && typedFriendly ? friendlyEntry : null;
    const directFriendlyAction = merchantEntry?.capability != null;
    // Preserve the resolved physical sender from the signed inbound number.
    const accountChannelIdentity = {
      phoneNumberId: this.inboundChannel?.phone_number_id === destinationPhone ? destinationPhone ?? null : null,
      wabaId: this.inboundChannel?.waba_id ?? null,
    };
    let friendlyTarget: string | null = null;
    let friendlyIdle: BotSession | null = null;
    let legacyRecoveryScope: AccountChannelScope | null = null;
    const discardFriendly = !!friendlyEntry && (!typedFriendly || friendlyEntry.kind === 'invalid' || friendlyEntry.kind === 'form');
    const reservedVerifyPrefill = !discardFriendly && messageType === 'text' && !_internalProvenance && !_internalRestart && !_pickerSelection
      && parseVerifyPrefill(messageText) ? messageText.trim() : null;
    let text = reservedVerifyPrefill ? '__verify_prefill__' : merchantEntry || discardFriendly ? '__merchant_entry__' : messageText.trim();
    // Q22's unavailable-menu button is a separate, session-scoped authority.
    // Its namespace is consumed even for malformed/typed or internal inputs.
    const unavailableMenu = /^verify_unavailable_menu(?::|$)/i.test(text);
    const unavailableMenuTap = unavailableMenu
      ? /^verify_unavailable_menu:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([a-z0-9-]{1,80}):(\d{1,15}):(\d{1,15})$/i.exec(text) : null;
    if (unavailableMenu && (!unavailableMenuTap || messageType !== 'button' || !messageId || !this.tappedMessageId
      || _internalProvenance || _internalRestart || _pickerSelection || this.dedicatedVoiceDelivery)) return;
    this.inboundText ??= text;
    // "menu:<businessId>" / "pc_options:<businessId>" behave exactly like the bare ids;
    // the business is used only when no chat is open (see the stale next-steps branch).
    const viewOptionsTap = parseViewOptionsPostback(text);
    if (viewOptionsTap) text = viewOptionsTap.id;
    const _bt0 = Date.now();
    const _btimings: Record<string, number> = {};
    const _bmark = (l: string) => { _btimings[l] = Date.now() - _bt0; };
    logger.debug('[BOT] handleMessage from: ...', from.slice(-4), 'type:', messageType, 'textLen:', text.length);

    // Translation overrides — keyed by business id, loaded once per distinct biz per request
    const _overridesLoader = createOverridesLoader(this.supabase);
    const getOverrides = (bizId: string) => _overridesLoader.get(bizId);
    const emptyOverrides = _overridesLoader.empty;

    // Pre-check: Input length cap (prevents regex timeout, LLM token burn, DoS)
    if (messageText.length > 5000) {
      logger.warn(`[BOT] Message too long from ${from}: ${(reservedVerifyPrefill ?? text).length} chars`);
      return; // Silently drop — excessively long messages are never legitimate
    }

    // ── STOP/START compliance — BEFORE rate limit so opt-out is never throttled ──
    const STOP_WORDS = ['stop', 'unsubscribe', 'opt out', 'opt-out'];
    const START_WORDS = ['start', 'subscribe', 'opt in', 'opt-in'];
    const normalizedInput = text?.toLowerCase().trim() || '';

    if (STOP_WORDS.includes(normalizedInput)) {
      const stopHandled = await this._handleStopRequest(from, preResolvedBusinessId, destinationPhone);
      // Rider dispatch (F17, Q20): after the existing STOP reply, a rider's links here are handled. Off while
      // rider_dispatch_enabled is off; never changes the STOP flow above.
      if (!_internalProvenance && this.inboundChannel) {
        const { riderAfterStop } = await import('@/lib/rider-dispatch/inbound');
        await riderAfterStop({ supabase: this.supabase, sender: this.messageSender, from, channel: this.inboundChannel });
      }
      if (stopHandled) return;
    }

    if (START_WORDS.includes(normalizedInput)) {
      const startHandled = await this._handleStartRequest(from, preResolvedBusinessId, destinationPhone);
      if (startHandled) return;
    }

    // ── R6 fix: Pending STOP/Option-C selections must complete even during rate limit/maintenance ──
    // Check if input matches pending-STOP patterns AND a pending session exists.
    // If so, the full early dispatcher (after rate limit) will handle it.
    // Store the pre-resolved session so the dispatcher doesn't re-query.
    let _preResolvedPendingStop: Record<string, unknown> | null = null;
    // Bot latency 2026-11-19: the early dispatcher below reuses this read instead of
    // repeating the identical query (undefined = not read, or the read failed).
    let _prePendingStopRead: { data: Record<string, unknown> | null } | undefined;
    const _pendingStopInputsPre = /^(stop_merchant|stop_platform|biz_\d+|[1-9]|10)$/i;
    if (_pendingStopInputsPre.test(text)) {
      const { data: prePendingSession, error: prePendingError } = await this.supabase
        .from('bot_sessions')
        .select('id, session_data, version, whatsapp_number, current_step')
        .eq('whatsapp_number', from)
        .is('business_id', null)
        .eq('is_active', true)
        .eq('current_step', 'select_business_suggestion')
        .gte('expires_at', new Date().toISOString())
        .limit(1)
        .maybeSingle();
      if (!prePendingError) _prePendingStopRead = { data: prePendingSession ?? null };
      if (prePendingSession?.session_data &&
          (prePendingSession.session_data._pending_stop || prePendingSession.session_data._pending_stop_choice) &&
          !prePendingSession.session_data._claimed) {
        // R7 fix: verify channel provenance BEFORE granting rate-limit/maintenance bypass.
        // Only bypass gates when the pending session belongs to the SAME inbound channel.
        const storedChId = (prePendingSession.session_data._pending_stop_channel_id as string | undefined)
          || (prePendingSession.session_data._pending_stop_choice as { channelId?: string } | undefined)?.channelId;
        if (storedChId && destinationPhone) {
          const { data: preCh } = await this.supabase
            .from('whatsapp_channels').select('id')
            .eq('phone_number_id', destinationPhone).eq('is_active', true).maybeSingle();
          if (preCh && preCh.id === storedChId) {
            _preResolvedPendingStop = prePendingSession as Record<string, unknown>;
          }
          // Channel mismatch or lookup failure: _preResolvedPendingStop stays null →
          // normal rate-limit/maintenance gates apply. The later early dispatcher
          // will also fall through on mismatch, routing to normal flow.
        }
        // Missing stored channelId or destinationPhone: don't bypass gates.
      }
    }

    // Pre-checks: rate limit + maintenance mode + country cache (independent — run in parallel)
    const [botSettings, maintResult] = await Promise.all([
      loadPlatformSettings({ useServiceClient: true }),
      this.supabase.from('platform_settings').select('value').eq('key', 'maintenance_mode').single(),
      loadCountries().catch(() => []), // Best-effort country cache warm; authoritative helpers check cache
    ]);
    const phoneRateLimit = await checkRateLimitAsync(`bot:${from}`, botSettings.bot_rate_limit_per_minute, 60_000);
    if (!phoneRateLimit.allowed && !_preResolvedPendingStop) {
      // R6: pending STOP selections bypass rate limit (completing an approved consent action)
      logger.warn(`[BOT] Rate limited phone ${from} — ${phoneRateLimit.remaining} remaining`);
      return; // Silently drop — don't even send a response (saves WhatsApp outbound cost)
    }

    // S-1 (#256): If business is already known (dedicated channel or pre-resolved),
    // bind it to the sender immediately so ALL sends check the hard-stop guard.
    if (preResolvedBusinessId && this.messageSender.bindBusiness) {
      this.messageSender.bindBusiness(preResolvedBusinessId);
    }

    // #1103: platform-wide customer suspension. The webhook gates first; this
    // covers every other entry. Re-entries from this method already passed.
    if (!_internalProvenance && !this.suspensionGated && await gateSuspendedCustomer(this.supabase, from, this.messageSender)) {
      return;
    }

    if (maintResult.data?.value === true && !_preResolvedPendingStop) {
      // R6: pending STOP selections bypass maintenance (completing an approved consent action)
      await this.sendPlatformText(from, "We're currently undergoing maintenance and will be back shortly. Please try again in a few minutes. 🙏");
      return;
    }

    if (unavailableMenuTap) {
      await this.handleVerifyUnavailableMenu(from, destinationPhone, preResolvedBusinessId, unavailableMenuTap);
      return;
    }

    let maskedVerifyReport: string | null = null;
    let cachedVerifyContext: { channelId: string; kind: 'shared' | 'dedicated'; data: Awaited<ReturnType<SupabaseClient['rpc']>>['data'] } | null = null;
    const reportChannel = this.inboundChannel;
    if (!merchantEntry && !discardFriendly && reportChannel && messageId && !_internalProvenance && !_internalRestart && !_pickerSelection
      && (!['audio','voice'].includes(messageType) || titanDvaEntryEnabled())) {
      const reportRead = reportChannel.channel_type === 'shared' && !preResolvedBusinessId
        ? await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: reportChannel.id })
        : reportChannel.channel_type === 'dedicated' && !!preResolvedBusinessId && reportChannel.business_id === preResolvedBusinessId
          ? await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: preResolvedBusinessId }) : null;
      if (reportRead?.error) {
        // A context-read failure, even while Verify is off, cannot authorize forwarding
        // a potentially private report response to an unrelated command path.
        await this.sendPlatformText(from, 'Business selection is temporarily unavailable. Please try again shortly.');
        return;
      }
      const dvaSession = reportRead?.data?.session as BotSession | undefined;
      if (!_preResolvedPendingStop && !dvaSession?.session_data._pending_stop
        && !dvaSession?.session_data._pending_stop_choice && (isDvaEntryPostback(text) || hasDvaEntryDraft(dvaSession))) {
        // The private flow owns its replies before the general inbound
        // transcript/AI/keyword pipeline. A machine ID without its verified
        // channel/session is consumed, never interpreted as merchant input.
        if (!reportRead || !dvaSession || !dvaSession.business_id || !dvaSession.user_id || !dvaSession.is_active
          || dvaSession.whatsapp_number !== from || isVerifyReportDraft(readVerifyState(dvaSession))
          || verifyProtectedStep(dvaSession)
          || (reportChannel.channel_type === 'shared'
            ? reportRead?.data?.business_id !== dvaSession.business_id || !Number.isSafeInteger(reportRead.data?.version)
            : reportChannel.business_id !== dvaSession.business_id || preResolvedBusinessId !== dvaSession.business_id)) return;
        const businessId = dvaSession.business_id;
        const shopRead = await this.supabase.from('businesses')
          .select('id,name,slug,category,flow_type,subscription_tier,trial_ends_at,metadata,operating_hours,country_code,payment_gateway,status,messaging_suspended')
          .eq('id', businessId).maybeSingle();
        const shop = shopRead.data;
        if (shopRead.error || !shop || shop.status !== 'active' || shop.messaging_suspended
          || await this.isBlockedByShop(from, shop)) return;
        if (!this.inboundRecorded) {
          this.inboundRecorded = true;
          const inbound = await recordCustomerInbound(this.supabase, from, '__titan_dva_private__', messageType);
          if (inbound.ignore) {
            if (inbound.pausedNoticeDue) await this.sendPlatformText(from, pausedNotice(inbound.pausedMinutes));
            return;
          }
        }
        const timeout = this.intelligence.isTimedOut(from);
        if (timeout.timedOut) {
          await this.sendPlatformText(from, pausedNotice(timeout.remaining));
          return;
        }
        const { handleDvaAccountEntry } = await import('./titan-dva/account-entry');
        await handleDvaAccountEntry({
          db: this.supabase, sender: this.messageSender, session: dvaSession, from,
          text, messageType, messageId, tappedMessageId: this.tappedMessageId, channelId: reportChannel.id,
          sharedVersion: reportChannel.channel_type === 'shared' ? reportRead.data.version : null,
          shopName: shop.name,
          allowed: async () => {
            const live = await this.supabase.from('businesses').select('id,status,metadata,messaging_suspended')
              .eq('id', businessId).maybeSingle();
            return !live.error && live.data?.status === 'active' && !live.data.messaging_suspended
              && !await this.isBlockedByShop(from, live.data);
          },
          resumeMenu: async admitted => {
            this.messageSender.bindBusiness?.(businessId);
            await this.flowExecutor.execute(from, '', admitted, shop as BusinessRecord);
          },
          navigate: async (admitted, command) => {
            this.messageSender.bindBusiness?.(businessId);
            await _handleEscapeHatch(this.ctx, from, admitted, command, 'text', destinationPhone,
              admitted.current_step, this.sendText.bind(this), this.deactivateSession.bind(this),
              async (...args) => {
                if (reportChannel.channel_type === 'shared') {
                  const live = await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: reportChannel.id });
                  if (live.error || live.data?.business_id !== businessId || live.data?.version !== reportRead.data.version) return;
                }
                await this.handleMessage(...args);
              }, () => this.resolveHandlerCopyLang(admitted));
          },
        });
        return;
      }
      if (reportRead && reportRead.data?.session && isVerifyReportDraft(readVerifyState(reportRead.data.session))) {
        const pendingSession = reportRead.data.session as BotSession;
        if (pendingSession.whatsapp_number !== from || !pendingSession.business_id || !pendingSession.is_active
          || (reportChannel.channel_type === 'shared' ? reportRead.data.business_id !== pendingSession.business_id : reportChannel.business_id !== pendingSession.business_id)) return;
        const pendingIntent = classifyVerifyInbound(reservedVerifyPrefill ?? text, messageType, false, pendingSession);
        if (pendingIntent.kind.startsWith('report_')) {
          maskedVerifyReport = text;
          text = '__verify_report__';
          this.inboundText = text;
          cachedVerifyContext = { channelId: reportChannel.id, kind: reportChannel.channel_type === 'shared' ? 'shared' : 'dedicated', data: reportRead.data };
        } else if (pendingIntent.kind === 'ordinary') {
          // An ordinary control can leave the report through an earlier existing
          // action path without starting a normal bot flow. Drop its draft now.
          const binding = reportChannel.channel_type === 'shared' ? { channelId: reportChannel.id, version: reportRead.data.version } : undefined;
          if (!await this.discardVerifyReportDraft(from, pendingSession, binding)) return;
        }
      }
    }

    // A reserved DVA postback without a verified inbound channel never
    // reaches ordinary routing, including internal redispatches.
    if (isDvaEntryPostback(text)) return;

    // Launch opt-in (#395) — isolated from commerce/payment flows
    const launchHandled = await handleLaunchOptIn(
      this.supabase, from, text, destinationPhone,
      (phone, msg) => this.sendPlatformText(phone, msg),
    );
    if (launchHandled) return;

    // Transaction continuation IDs carry durable business/phone/channel authority.
    if (text.startsWith('txupdates_')) {
      const { handleTransactionFollowupTap } = await import('@/lib/bot/transaction-followups');
      if (await handleTransactionFollowupTap(this.supabase, {
        from, text, messageType, destinationPhone, channelBusinessId: preResolvedBusinessId,
      })) return;
    }

    if (/^(hi|hello|menu|directory)$/i.test(text.trim())) {
      const { dismissTransactionFollowups } = await import('@/lib/bot/transaction-followups');
      await dismissTransactionFollowups(this.supabase, { from, destinationPhone });
    }

    // Rider dispatch (S13): rider words, rdr:/rdr_inv:/rdr_cu: taps, RIDER JOIN, a delivery code and the
    // owner's ADD RIDER, claimed before the updates opt-in, the pause/repeat guard and shared routing.
    // Anything else falls through unchanged. Off while rider_dispatch_enabled is off.
    if (!_internalProvenance && this.inboundChannel) {
      const { handleRiderDispatchInbound } = await import('@/lib/rider-dispatch/inbound');
      if (await handleRiderDispatchInbound({
        supabase: this.supabase, sender: this.messageSender, from, text, messageType,
        channel: this.inboundChannel, tappedMessageId: this.tappedMessageId, inboundMessageId: messageId,
      })) return;
    }

    // Customer updates opt-in tap (Owner decision 2026-11-06). Handled here so the
    // tap works whatever state the chat is in; it never touches the session, so
    // the menu the customer is on keeps working.
    const updatesOptInHandled = await handleUpdatesOptInTap(this.supabase, {
      from, text, messageType, preResolvedBusinessId, destinationPhone,
      // Platform-scoped like the STOP and launch opt-in replies: a consent-control message.
      sendReply: (phone, msg) => this.sendPlatformText(phone, msg),
    });
    if (updatesOptInHandled) return;

    // Pre-check 1: Pause and repeated messages, shared by every instance (#536).
    // Exempt verified same-channel pending STOP selections. A paused customer
    // is told once; later messages and repeats get no reply.
    // Once per inbound message: handleMessage re-dispatches to itself.
    if (!_preResolvedPendingStop && !this.inboundRecorded) {
      this.inboundRecorded = true;
      const inbound = await recordCustomerInbound(this.supabase, from, reservedVerifyPrefill || maskedVerifyReport || (friendlyEntry ? messageText : text), messageType);
      if (inbound.ignore) {
        if (inbound.pausedNoticeDue) await this.sendPlatformText(from, pausedNotice(inbound.pausedMinutes));
        return;
      }
    }
    // This instance's own timeout still applies if the shared store is unavailable.
    const timeoutCheck = this.intelligence.isTimedOut(from);
    if (timeoutCheck.timedOut && !_preResolvedPendingStop) {
      await this.sendPlatformText(from, pausedNotice(timeoutCheck.remaining));
      return;
    }

    if (discardFriendly) {
      if (typedFriendly) await this.sendPlatformText(from, 'This link is unavailable. Please reopen the original link and tap Send.');
      return;
    }

    // Response-bound native registration has its own narrow session authority.
    // It never passes a form's business through the ordinary shared-number router.
    if (text.startsWith('native_register:')) {
      const { continueNativeRegistration } = await import('@/lib/whatsapp-forms/registration');
      await continueNativeRegistration({ db: this.supabase, from, text, messageType,
        phoneNumberId: destinationPhone, channelBusinessId: preResolvedBusinessId,
        standalone: this.standaloneService, intelligence: this.intelligence, guardSender: this.guardNativeSender });
      return;
    }

    // Pre-check 2b: Handle post-exit buttons (session was already deactivated)
    if (text === 'go_back_biz') {
      // Find the last business this user interacted with
      // ACC-204 R4: Also fetch session_data to carry forward original provenance
      const { data: lastSession } = await this.supabase
        .from('bot_sessions')
        .select('business_id, session_data')
        .eq('whatsapp_number', from)
        .eq('is_active', false)
        .not('business_id', 'is', null)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (lastSession?.business_id) {
        // ACC-204 R4: Carry forward the original provenance from the deactivated session
        const lastProvenance = deriveReentryProvenance((lastSession.session_data as Record<string, unknown>)?.biz_resolution as string | undefined);
        return this.handleMessage(from, 'Hi', messageType, destinationPhone, lastSession.business_id, undefined, undefined, lastProvenance, undefined, true);
      }
      // Fallback — no previous business found
      return this.handleMessage(from, 'Hi', messageType, destinationPhone);
    }

    if (text === 'nav_directory' || text === 'switch_biz' || text === 'acct_switch') {
      // A stale shared-menu button on a dedicated number must not escape its merchant.
      text = preResolvedBusinessId ? 'menu' : 'directory';
    }

    // ── "home" / "directory" / "search" — return to directory ──
    // "directory" and "search" only act as directory navigation on the shared number.
    // On a dedicated channel (preResolvedBusinessId set), they fall through to the
    // business flow so the business can handle them as keywords or flow input.
    // Dedicated-channel navigation stays with its owning merchant.
    // Detection: preResolvedBusinessId is set by the webhook from dedicated channel's
    // business_id (route.ts:540). Shared channels have business_id stripped to null
    // by stripSharedChannelBusinessAuthority (channel-resolver.ts:38-44).
    if (HOME_PATTERN.test(text.trim()) && !preResolvedBusinessId) {
      const navigationData = await this.navigationChannelData(from, destinationPhone, {});
      // #1072: keep the shared number's country scope and the customer's language.
      let homeCountry: string | null = null;
      let homeLang: string | undefined;
      // Do not deactivate a session belonging to another inbound number.
      if (navigationData._inbound_channel_id) {
        const { data: context, error } = await this.supabase.rpc('get_shared_conversation', {
          p_phone: from, p_channel_id: navigationData._inbound_channel_id,
        });
        if (error) throw error;
        if (context?.session?.id) await this.deactivateSession(context.session.id);
        homeLang = directoryLanguage(context?.session?.session_data);
        const { data: homeChannel } = await this.supabase.from('whatsapp_channels')
          .select('country_code').eq('id', navigationData._inbound_channel_id).maybeSingle();
        homeCountry = (homeChannel as { country_code?: string | null } | null)?.country_code || null;
      }
      // S-1 (#256): Explicitly transition to platform discovery
      if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();

      const dirSend = this.buildDirectorySend();
      const recentBiz = await this.findReturningCustomerBusinesses(from, null, null);
      const saved = await persistDirectoryEntry(this.supabase, from, {
        ...navigationData, _directory_mode: true, suggestions: recentBiz.slice(0, 2),
        _directory_country: homeCountry, ...(homeLang ? { _detected_language: homeLang } : {}),
      });
      if (!saved) {
        await this.sendPlatformText(from, 'I could not open directory search on this number. Please try again shortly, or browse https://www.waaiio.com/directory. Your existing bookings and payments have not been cancelled.');
        return;
      }
      // The greeting already says what to type (#1072: no second prompt).
      if (recentBiz.length > 0) await sendReturningGreeting(dirSend, from, recentBiz, null, homeLang);
      else await sendDirectoryGreeting(dirSend, from, homeLang);
      return;
    }

    // Pre-check 2: Profanity (only block on repeated offenses)
    if (this.intelligence.containsProfanity(text)) {
      const abuse = this.intelligence.recordProfanity(from);
      if (abuse.timeout) {
        const existingSession = await this.getActiveSession(from);
        if (existingSession) await this.deactivateSession(existingSession.id);
        // Store the pause first: the warning send can be refused (daily limit).
        await pauseCustomer(this.supabase, from, getPlatformSettingsSync().abuse_cooldown_hard_minutes, true);
        await this.sendPlatformText(from, abuse.message);
        return;
      }
      if (abuse.warn && abuse.message) {
        await this.sendPlatformText(from, abuse.message);
        return;
      }
      // First 1-2 offenses: let the message through (could be false positive on free-text input)
    }

    // Handle quote response button postbacks (accept_quote_{id} / reject_quote_{id})
    const quoteResponseMatch = parseQuoteResponseButton(text);
    if (quoteResponseMatch) {
      const { action: qAction, quoteId, digest } = quoteResponseMatch;
      const existingSession = await this.getActiveSession(from);
      if (existingSession) await this.deactivateSession(existingSession.id);
      await this.handleQuoteResponse(from, quoteId, qAction, digest);
      return;
    }

    // Handle ticket check-in (ticket code sent via WhatsApp). Older tickets use TK- plus 6
    // characters; tickets issued since migration 481 use TK- plus 9 (converge_event_ticket_booking).
    const ticketMatch = text.match(/^TK-([A-Z0-9]{6,9})$/i);
    if (ticketMatch) {
      const ticketCode = `TK-${ticketMatch[1].toUpperCase()}`;
      await this.handleTicketCheckin(from, ticketCode);
      return;
    }

    // Handle RSVP button taps from invite messages
    let partyButtonToken: string | undefined;
    let partyButtonSaved = false;
    const rsvpButtonMatch = text.match(/^rsvp_(yes|maybe|no)_([a-f0-9-]+)$/i);
    if (rsvpButtonMatch) {
      const rsvpChoice = rsvpButtonMatch[1] as 'yes' | 'maybe' | 'no';
      const rsvpStatus = rsvpChoice === 'yes' ? 'accepted' : rsvpChoice === 'maybe' ? 'maybe' : 'declined';
      const inviteId = rsvpButtonMatch[2];
      const { data: boundInvite, error: boundError } = await this.supabase.from('event_invites')
        .select('party_id, business_id, invite_token, guest_phone, plus_ones, parties(question_definitions, question_revision)')
        .eq('id', inviteId).single();
      if (boundError || !boundInvite) { await this.sendText(from, 'Invitation unavailable.'); return; }
      if (boundInvite.party_id) {
        if (!from.replace(/\D/g, '') || from.replace(/\D/g, '') !== String(boundInvite.guest_phone || '').replace(/\D/g, '')) {
          await this.sendText(from, 'Invitation unavailable.'); return;
        }
        const details = (Array.isArray(boundInvite.parties) ? boundInvite.parties[0] : boundInvite.parties) as unknown as { question_definitions: unknown[]; question_revision: number };
        if (rsvpStatus === 'accepted' && details?.question_definitions?.length) {
          // #1005 PR 3a (Owner decision 2026-11-13): send one link to the RSVP page, which asks guest
          // count, dietary needs and every question at once. If the link cannot be sent, fall back to
          // today's one-by-one questions in the bot.
          if (await this.sendPartyRsvpLink(from, boundInvite.business_id, boundInvite.invite_token)) return;
          partyButtonToken = boundInvite.invite_token;
        } else {
          const saved = await completePartyRsvp(this.supabase, boundInvite.invite_token,
            { status: rsvpStatus, plus_ones: boundInvite.plus_ones, answers: {}, revision: details?.question_revision },
            { sender: from, businessId: boundInvite.business_id });
          if (!saved.ok) { await this.sendText(from, saved.error); return; }
          partyButtonSaved = true;
        }
      }
      if (!partyButtonToken) {
      const defaultEmoji: Record<string, string> = { accepted: '🎉', maybe: '🤔', declined: '🙏' };
      const defaultLabel: Record<string, string> = {
        accepted: "You're in! Can't wait to see you there! 🥳🔥",
        maybe: "No pressure! We'll keep a spot warm for you 😊",
        declined: "We'll miss you! Maybe next time 💛",
      };

      if (!partyButtonSaved) await this.supabase
        .from('event_invites')
        .update({ status: rsvpStatus, responded_at: new Date().toISOString() })
        .eq('id', inviteId);

      // Check for custom response messages from the party
      let responseMsg = `${defaultEmoji[rsvpStatus]} ${defaultLabel[rsvpStatus]}`;
      let rsvpTier: string | null = null;
      let rsvpWhitelabel: boolean | null = null;
      try {
        const { data: inv } = await this.supabase
          .from('event_invites')
          .select('party_id, business_id, businesses:business_id(subscription_tier, is_whitelabel)')
          .eq('id', inviteId)
          .single();
        const rsvpBiz = inv?.businesses as unknown as { subscription_tier: string; is_whitelabel?: boolean | null } | null;
        rsvpTier = rsvpBiz?.subscription_tier || null;
        rsvpWhitelabel = rsvpBiz?.is_whitelabel ?? null;
        if (inv?.party_id) {
          const { data: party } = await this.supabase
            .from('parties')
            .select('rsvp_yes_message, rsvp_maybe_message, rsvp_no_message')
            .eq('id', inv.party_id)
            .single();
          const customMsg = rsvpChoice === 'yes' ? party?.rsvp_yes_message
            : rsvpChoice === 'maybe' ? party?.rsvp_maybe_message
            : party?.rsvp_no_message;
          if (customMsg) responseMsg = customMsg;
        }
      } catch (err) { logger.warn('[BOT] Custom RSVP message lookup failed (using default):', err); }

      await this.sendText(from, `${responseMsg}${getPoweredByFooter(rsvpTier, rsvpWhitelabel)}`);

      // Notify host via email + WhatsApp (non-blocking)
      try {
        const { data: invite } = await this.supabase
          .from('event_invites')
          .select('guest_name, guest_phone, business_id, party_id, event_id')
          .eq('id', inviteId)
          .single();

        if (invite?.business_id) {
          // Get event/party name
          let eventName = 'your event';
          if (invite.party_id) {
            const { data: p } = await this.supabase.from('parties').select('name').eq('id', invite.party_id).single();
            if (p?.name) eventName = p.name;
          } else if (invite.event_id) {
            const { data: e } = await this.supabase.from('events').select('name').eq('id', invite.event_id).single();
            if (e?.name) eventName = e.name;
          }

          const guestName = invite.guest_name || invite.guest_phone || 'A guest';
          const statusLabel = rsvpStatus === 'accepted' ? 'accepted ✅' : rsvpStatus === 'maybe' ? 'said maybe 🤔' : 'declined ❌';

          const { notifyOwnerGeneric } = await import('./flows/shared/notify-owner');
          notifyOwnerGeneric({
            supabase: this.supabase,
            sender: this.messageSender,
            businessId: invite.business_id,
            subject: `RSVP: ${guestName} ${statusLabel} — ${eventName}`,
            // The guest name is typed by the guest: escaped, so it shows as text in the email.
            emailHtml: `<div style="font-family:sans-serif;max-width:500px;margin:0 auto"><h2 style="color:#6C2BD9">New RSVP Response</h2><p>${esc(guestName)} has ${statusLabel} your invitation to <strong>${esc(eventName)}</strong>.</p>${getPoweredByHtml(rsvpTier, rsvpWhitelabel)}</div>`,
            whatsappText: `📋 *RSVP Update*\n\n${guestName} has ${statusLabel} your invitation to *${eventName}*.${getPoweredByFooter(rsvpTier, rsvpWhitelabel)}`,
          }).catch(err => logger.error('[BOT] Failed to notify owner of RSVP response:', err));
        }
      } catch (err) { logger.warn('[BOT] RSVP handling failed (non-critical):', err); }

      return;
      }
    }

    // Handle RSVP keyword or token — check for pending invites
    const isRsvpKeyword = /^(rsvp|invite|yes\s*i'?m?\s*coming|i'?ll?\s*be\s*there)$/i.test(text);
    // Friendly "Hi! I'd like to RSVP to … (Ref: token)" link text, or the old "RSVP <token>".
    const rsvpToken = partyButtonToken ?? parseRsvpPrefill(text);
    const rsvpTokenMatch = rsvpToken ? ['', rsvpToken] : null;
    let newRsvpContext: { channelId: string; sharedVersion: number | null; businessId: string | null; session: BotSession | null } | null = null;
    if (friendlyEntry?.kind === 'rsvp' && !discardFriendly) {
      const channel = this.inboundChannel!;
      const context = channel.channel_type === 'shared' && !preResolvedBusinessId
        ? await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: channel.id })
        : channel.channel_type === 'dedicated' && channel.business_id === preResolvedBusinessId
          ? await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: preResolvedBusinessId }) : null;
      if (!context || context.error || !context.data || typeof context.data !== 'object') return;
      const current = context.data.session as BotSession | null;
      if (!friendlyEntrySessionIdle(current)) {
        await this.sendPlatformText(from, 'Please finish your current conversation or return to the business menu, then reopen the invitation.');
        return;
      }
      newRsvpContext = {
        channelId: channel.id,
        sharedVersion: channel.channel_type === 'shared' ? context.data.version ?? 0 : null,
        businessId: typeof context.data.business_id === 'string' ? context.data.business_id : null,
        session: current,
      };
    }
    if (isRsvpKeyword || rsvpTokenMatch) {
      const phoneP2 = from.startsWith('+') ? from : `+${from}`;
      const phoneN2 = from.startsWith('+') ? from.slice(1) : from;

      // Try event-linked invites first, then party-linked invites
      let pendingInvite: Record<string, unknown> | null = null;
      let inviteSource: 'event' | 'party' = 'event';

      // Query for event-linked invites
      let eventInviteQuery = this.supabase
        .from('event_invites')
        .select('id, event_id, party_id, guest_name, invite_token, status, events!inner(id, name, date, time, venue, invite_message, allow_plus_ones, max_plus_ones, ask_dietary, business_id, businesses!inner(id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, country_code))')
        .or(`guest_phone.eq.${sanitizeFilterValue(phoneP2)},guest_phone.eq.${sanitizeFilterValue(phoneN2)}`)
        .not('event_id', 'is', null)
        .in('status', ['pending', 'maybe']);

      if (rsvpTokenMatch) {
        eventInviteQuery = eventInviteQuery.eq('invite_token', rsvpTokenMatch[1]);
      }

      const { data: eventInvite } = await eventInviteQuery
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (eventInvite) {
        pendingInvite = eventInvite as unknown as Record<string, unknown>;
        inviteSource = 'event';
      } else {
        // Try party-linked invites
        let partyInviteQuery = this.supabase
          .from('event_invites')
          .select('id, event_id, party_id, guest_name, invite_token, status, custom_answers, plus_ones, dietary_notes, parties!inner(id, name, date, time, venue, invite_message, allow_plus_ones, max_plus_ones, ask_dietary, dress_code, question_definitions, question_revision, business_id, businesses!inner(id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, country_code))')
          .or(`guest_phone.eq.${sanitizeFilterValue(phoneP2)},guest_phone.eq.${sanitizeFilterValue(phoneN2)}`)
          .not('party_id', 'is', null);
        if (!rsvpTokenMatch) partyInviteQuery = partyInviteQuery.in('status', ['pending', 'maybe']);

        if (rsvpTokenMatch) {
          partyInviteQuery = partyInviteQuery.eq('invite_token', rsvpTokenMatch[1]);
        }

        const { data: partyInvite } = await partyInviteQuery
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (partyInvite) {
          pendingInvite = partyInvite as unknown as Record<string, unknown>;
          inviteSource = 'party';
        }
      }

      if (pendingInvite) {
        const sourceData = inviteSource === 'event' ? pendingInvite.events : pendingInvite.parties;
        const ev = (Array.isArray(sourceData) ? (sourceData as unknown[])[0] : sourceData) as unknown as Record<string, unknown>;
        const biz = (Array.isArray(ev.businesses) ? (ev.businesses as unknown[])[0] : ev.businesses) as Record<string, unknown>;

        let rsvpCandidate: BotSession | null = null;
        if (newRsvpContext) {
          const channel = this.inboundChannel!;
          const { data: shop, error } = await this.supabase.from('businesses')
            .select('id,status,messaging_suspended,wa_method,assigned_channel_id,whatsapp_channel_id,metadata')
            .eq('id', biz.id).maybeSingle();
          if (error || !shop || shop.status !== 'active' || shop.messaging_suspended
              || (channel.channel_type === 'dedicated' && channel.business_id !== shop.id)
              || (channel.channel_type === 'shared' && (shop.wa_method !== 'shared' || shop.assigned_channel_id !== channel.id))
              || (shop.assigned_channel_id || shop.whatsapp_channel_id) !== channel.id
              || await this.isBlockedByShop(from, shop) || await cardPinChatRefused(this.supabase, from, shop.id)) return;
          const targetContext = await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: shop.id });
          if (targetContext.error || !targetContext.data || typeof targetContext.data !== 'object') return;
          rsvpCandidate = targetContext.data.session as BotSession | null;
          if (rsvpCandidate && (rsvpCandidate.business_id !== shop.id || rsvpCandidate.whatsapp_number !== from
            || rsvpCandidate.session_data._inbound_channel_id !== channel.id || !friendlyEntrySessionIdle(rsvpCandidate))) {
            await this.sendPlatformText(from, 'Please finish your current conversation, then reopen the invitation.');
            return;
          }
          // The persisted shared binding can outlive its ordinary bot session.
          for (const id of new Set([newRsvpContext.businessId, newRsvpContext.session?.business_id, shop.id].filter(Boolean))) {
            const { data: active, error: flowError } = await this.supabase.from('custom_flow_sessions').select('id')
              .eq('business_id', id).eq('whatsapp_number', from).eq('is_active', true).maybeSingle();
            if (flowError) return;
            if (active) {
              await this.sendPlatformText(from, 'Please finish your current conversation, then reopen the invitation.');
              return;
            }
          }
          this.messageSender.bindBusiness?.(shop.id);
        } else {
          // Preserve the earlier invitation path for old links and direct RSVP buttons.
          const existingSession2 = await this.getActiveSession(from);
          if (existingSession2) await this.deactivateSession(existingSession2.id);
        }

        // Build session data — use party_ prefix for party invites, event_ prefix for event invites
        const sessionData: Record<string, unknown> = {
          rsvp_invite_id: pendingInvite.id,
          rsvp_invite_message: ev.invite_message,
          rsvp_allow_plus_ones: ev.allow_plus_ones,
          rsvp_max_plus_ones: ev.max_plus_ones,
          rsvp_ask_dietary: ev.ask_dietary,
        };

        if (inviteSource === 'party') {
          sessionData.rsvp_party_id = pendingInvite.party_id;
          sessionData.rsvp_token = pendingInvite.invite_token;
          sessionData.rsvp_questions = ev.question_definitions || [];
          sessionData.rsvp_revision = ev.question_revision;
          sessionData.rsvp_answers = currentAnswers(ev.question_definitions as never || [], pendingInvite.custom_answers as never || {});
          sessionData.rsvp_question_index = 0;
          if (partyButtonToken) sessionData.rsvp_response = 'accepted';
          sessionData.rsvp_party_name = ev.name;
          sessionData.rsvp_party_date = ev.date;
          sessionData.rsvp_party_time = ev.time;
          sessionData.rsvp_party_venue = ev.venue;
          sessionData.rsvp_dress_code = ev.dress_code;
        } else {
          sessionData.rsvp_event_id = pendingInvite.event_id;
          sessionData.rsvp_event_name = ev.name;
          sessionData.rsvp_event_date = ev.date;
          sessionData.rsvp_event_time = ev.time;
          sessionData.rsvp_event_venue = ev.venue;
        }

        // Reuse the normal session CAS and shared binding for a new friendly invitation.
        const rsvpStep = partyButtonToken ? 'rsvp_plus_ones' : 'rsvp_welcome';
        if (newRsvpContext) sessionData._inbound_channel_id = newRsvpContext.channelId;
        const bindShared = newRsvpContext?.sharedVersion != null;
        const inserted = rsvpCandidate ? { data: rsvpCandidate, error: null } : await this.supabase.from('bot_sessions').insert({
          whatsapp_number: from,
          user_id: null,
          business_id: biz.id as string,
          current_step: bindShared ? 'select_capability' : rsvpStep,
          session_data: bindShared ? { _inbound_channel_id: newRsvpContext!.channelId } : sessionData,
          is_active: true,
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        }).select().single();
        let newSession = inserted.data;
        if (newRsvpContext && inserted.error) return;
        if (newRsvpContext && newSession) {
          if (bindShared) {
            const selected = await this.supabase.rpc('select_shared_conversation', {
              p_phone: from, p_channel_id: newRsvpContext.channelId, p_session_id: newSession.id,
              p_expected_version: newRsvpContext.sharedVersion, p_picker_id: null, p_picker_version: null,
            });
            if (selected.error || selected.data !== true) return;
          }
          if (bindShared || rsvpCandidate) {
            const changed = await this.supabase.rpc('update_session_cas', {
              p_session_id: newSession.id, p_expected_version: newSession.version, p_current_step: rsvpStep, p_session_data: sessionData,
            });
            if (changed.error || !changed.data?.success) return;
            newSession = { ...newSession, current_step: rsvpStep, session_data: sessionData, version: changed.data.version };
          }
          const live = bindShared
            ? await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: newRsvpContext.channelId })
            : await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: biz.id });
          if (live.error || live.data?.session?.id !== newSession.id || live.data?.session?.version !== newSession.version
            || (bindShared && (live.data?.version !== newRsvpContext.sharedVersion! + 1 || live.data?.business_id !== biz.id))) return;
        }

        if (newSession) {
          // Build the business context and execute the rsvp flow prompt
          const _rsvpOv = await getOverrides(biz.id as string);
          await runWithTranslationOverrides(_rsvpOv, () =>
            this.flowExecutor.execute(
              from,
              '', // empty input = send prompt
              {
                id: newSession.id,
                user_id: null,
                business_id: biz.id as string,
                current_step: partyButtonToken ? 'rsvp_plus_ones' : 'rsvp_welcome',
                session_data: newSession.session_data as Record<string, unknown>,
                version: (newSession as Record<string, unknown>).version as number ?? 0,
              },
              {
                id: biz.id as string,
                name: biz.name as string,
                slug: biz.slug as string,
                category: biz.category as BusinessCategoryKey,
                flow_type: biz.flow_type as FlowType,
                subscription_tier: biz.subscription_tier as string,
                trial_ends_at: biz.trial_ends_at as string,
                metadata: (biz.metadata || {}) as Record<string, unknown>,
                country_code: biz.country_code as CountryCode | undefined,
              },
            )
          );
          return;
        }
      }
    }

    if (friendlyEntry?.kind === 'rsvp' && !discardFriendly) {
      await this.sendPlatformText(from, 'This invitation is unavailable. Please reopen the original link or contact the organizer.');
      return;
    }

    // Handle waitlist notification responses (yes/no after "a spot has opened up")
    // ONLY check if user is NOT in an active mid-flow session — never hijack an active booking
    const isWaitlistReply = /^(yes|no|yep|nah|nope|yeah)$/i.test(text);
    if (isWaitlistReply) {
      const activeFlowSession = await this.getActiveSession(from);
      const isInActiveFlow = activeFlowSession?.business_id && activeFlowSession.is_active
        && activeFlowSession.current_step !== 'select_capability' && activeFlowSession.current_step !== 'greeting';
      if (isInActiveFlow) {
        // User is mid-flow — don't hijack. Let the message reach the flow executor.
      } else {
      const phoneP = from.startsWith('+') ? from : `+${from}`;
      const phoneN = from.startsWith('+') ? from.slice(1) : from;
      const { data: notifiedEntry } = await this.supabase
        .from('waitlist_entries')
        .select('id, business_id, customer_name, service_id')
        .or(`customer_phone.eq.${sanitizeFilterValue(phoneP)},customer_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .eq('status', 'notified')
        .order('notified_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (notifiedEntry) {
        const accepted = /^(yes|yep|yeah)$/i.test(text);
        if (accepted) {
          // #1766: the entry stays `notified`. The status CHECK (M020) has no "confirmed"; the old
          // update to it always failed. markWaitlistConverted (lib/waitlist/auto-notify.ts) looks for
          // the `notified` entry and marks it `converted` when the booking is paid.
          // Fetch the business name and find any active session in parallel.
          const [{ data: biz }, existingSession] = await Promise.all([
            this.supabase
              .from('businesses')
              .select('name, wa_method')
              .eq('id', notifiedEntry.business_id)
              .single(),
            this.getActiveSession(from),
          ]);

          if (biz?.wa_method) this.waMethods.set(notifiedEntry.business_id, biz.wa_method);
          await this.sendText(from, `Great! Let's get you booked at *${biz?.name || 'the business'}*.`);

          // Deactivate any existing session and start a new booking flow
          if (existingSession) await this.deactivateSession(existingSession.id);
          // 'Hi' fix rework: the re-entry carries the separate restart
          // flag, NOT provenance — exactly as on main otherwise, so usage
          // counting, promo trust and the language picker are unchanged.
          return this.handleMessage(from, 'Hi', messageType, destinationPhone, notifiedEntry.business_id, undefined, undefined, undefined, undefined, true);
        } else {
          // Declined — mark as expired so next person can be notified
          await this.supabase
            .from('waitlist_entries')
            .update({ status: 'expired' })
            .eq('id', notifiedEntry.id);

          await this.sendText(from, "👍 No problem! We've released the spot. Send *Hi* if you'd like to do anything else.");
          return;
        }
      }
      } // end isInActiveFlow else
    }

    // ── Early profile lookup (cached for reuse across all query paths) ──
    const phoneP = from.startsWith('+') ? from : `+${from}`;
    const phoneN = from.startsWith('+') ? from.slice(1) : from;
    let _cachedProfile: { id: string } | null | undefined = undefined; // undefined = not fetched yet
    const getProfile = async () => {
      if (_cachedProfile !== undefined) return _cachedProfile;
      const { data } = await this.supabase.from('profiles').select('id').or(`phone.eq.${sanitizeFilterValue(phoneP)},phone.eq.${sanitizeFilterValue(phoneN)}`).limit(1).maybeSingle();
      _cachedProfile = data;
      return _cachedProfile;
    };

    // ── #721 P1 CONSENT-ROUTING: Early pending-STOP dispatcher ──
    // Runs BEFORE get_bot_context. Directly queries bot_sessions for pending-STOP
    // picker/Option-C sessions. On match: execute opt-out with CAS + channel verification.
    // On no match: fall through to normal get_bot_context flow.
    const _pendingStopInputs = /^(stop_merchant|stop_platform|biz_\d+|[1-9]|10)$/i;
    // R6 fix: use labeled block so channel-mismatch falls through to normal flow
    // instead of dropping the message (which would block legitimate ordering input "1" etc)
    pendingStopDispatch: if (_pendingStopInputs.test(text)) {
      // Use pre-resolved session from before rate limit if available (avoids redundant query)
      let pendingSession = _preResolvedPendingStop as typeof _preResolvedPendingStop & { id: string; session_data: Record<string, unknown>; version: number; whatsapp_number: string; current_step: string } | null;
      let pendingErr: { message: string } | null = null;
      if (!pendingSession && _prePendingStopRead) {
        pendingSession = _prePendingStopRead.data as typeof pendingSession;
      } else if (!pendingSession) {
        const result = await this.supabase
          .from('bot_sessions')
          .select('id, session_data, version, whatsapp_number, current_step')
          .eq('whatsapp_number', from)
          .is('business_id', null)
          .eq('is_active', true)
          .eq('current_step', 'select_business_suggestion')
          .gte('expires_at', new Date().toISOString())
          .limit(1)
          .maybeSingle();
        pendingSession = result.data as typeof pendingSession;
        pendingErr = result.error;
      }
      if (pendingErr) {
        logger.warn('[STOP] Early dispatcher: session query error', { err: pendingErr.message });
        // Fall through to normal flow — don't silently swallow
      }

      if (pendingSession?.session_data &&
          (pendingSession.session_data._pending_stop || pendingSession.session_data._pending_stop_choice) &&
          !pendingSession.session_data._claimed) { // Reject already-claimed sessions (concurrent winner)
        // ── Channel provenance: resolve current channelId and verify match ──
        let currentChannelId: string | null = null;
        if (destinationPhone) {
          const { data: ch, error: chErr } = await this.supabase
            .from('whatsapp_channels').select('id')
            .eq('phone_number_id', destinationPhone).eq('is_active', true).maybeSingle();
          if (chErr || !ch) {
            logger.warn('[STOP] Early dispatcher: channel lookup failed, rejecting', { destinationPhone, err: chErr?.message });
            return; // Fail closed: no active channel → reject
          }
          currentChannelId = ch.id;
        }
        if (!currentChannelId) {
          logger.warn('[STOP] Early dispatcher: no channel resolved — fall through to normal flow');
          break pendingStopDispatch; // Let normal bot flow handle this input
        }
        const storedChannelId = (pendingSession.session_data._pending_stop_channel_id as string | undefined)
          || (pendingSession.session_data._pending_stop_choice as { channelId?: string } | undefined)?.channelId;
        // Channel mismatch: fall through to normal flow (input may be an order quantity etc on different channel)
        if (!storedChannelId || storedChannelId !== currentChannelId) {
          logger.warn('[STOP] Early dispatcher: channel mismatch — fall through to normal flow', { stored: storedChannelId, current: currentChannelId });
          break pendingStopDispatch;
        }

        // Helper: CAS atomic intent claim — bumps version to prevent concurrent double-write.
        // Called BEFORE opt-out persistence. If claim fails, concurrent reply already won.
        const _casClaim = async (): Promise<boolean> => {
          const { data: casResult, error: casErr } = await this.supabase.rpc('update_session_cas', {
            p_session_id: pendingSession.id,
            p_expected_version: pendingSession.version ?? 0,
            p_current_step: pendingSession.current_step,
            p_session_data: { ...pendingSession.session_data, _claimed: true },
          });
          if (casErr || !casResult?.success) {
            if (casResult?.reason === 'version_conflict') return false;
            logger.warn('[STOP] Early dispatcher CAS claim failed:', casResult?.reason || casErr?.message);
            return false;
          }
          pendingSession.version = casResult.version; // Update for subsequent operations
          return true;
        };

        // Helper: CAS release claim on failed persistence — allows customer retry.
        // Returns true if claim was successfully released, false if release failed.
        const _casReleaseClaim = async (): Promise<boolean> => {
          const releaseData = { ...pendingSession.session_data };
          delete (releaseData as Record<string, unknown>)._claimed;
          try {
            const { data } = await this.supabase.rpc('update_session_cas', {
              p_session_id: pendingSession.id,
              p_expected_version: pendingSession.version ?? 0,
              p_current_step: pendingSession.current_step,
              p_session_data: releaseData,
            });
            if (data?.success) { pendingSession.version = data.version; return true; }
            logger.warn('[STOP] CAS release failed:', data?.reason);
            return false;
          } catch (err) {
            logger.warn('[STOP] CAS release error:', err);
            return false;
          }
        };

        // Helper: CAS-deactivate session after successful persistence
        const _casDeactivate = async () => {
          const { data: casResult, error: casErr } = await this.supabase.rpc('update_session_cas', {
            p_session_id: pendingSession.id,
            p_expected_version: pendingSession.version ?? 0,
            p_current_step: 'complete',
            p_session_data: { ...pendingSession.session_data, is_active: false, _claimed: true },
          });
          if (casErr || !casResult?.success) {
            if (casResult?.reason === 'version_conflict') return false;
            logger.warn('[STOP] Early dispatcher CAS deactivate failed:', casResult?.reason || casErr?.message);
            return false;
          }
          await this.deactivateSession(pendingSession.id);
          return true;
        };

        // ── Option C: stop_merchant / stop_platform ──
        if (pendingSession.session_data._pending_stop_choice) {
          const choiceData = pendingSession.session_data._pending_stop_choice as {
            merchantId?: string; merchantName?: string; candidates?: Array<{ id: string; name: string; bot_code: string }>;
          };
          if (text === 'stop_merchant') {
            if (choiceData.candidates && choiceData.candidates.length >= 1) {
              // Merchant(s) + platform: user chose merchant → show picker for explicit selection (no auto-select)
              const casClaimed = await _casDeactivate();
              if (!casClaimed) return;
              const sugSess = await this.createNullBizSuggestionSession(from, null, {
                suggestions: choiceData.candidates,
                _pending_stop: true,
                _pending_stop_channel_id: currentChannelId || storedChannelId,
              });
              if (sugSess) {
                if (choiceData.candidates.length <= 3) {
                  await this.sendPlatformButtons(from, 'Which business would you like to unsubscribe from?',
                    choiceData.candidates.slice(0, 3).map((s, i) => ({ id: `biz_${i}`, title: truncTitle(s.name) })));
                } else {
                  const list = choiceData.candidates.slice(0, 10).map((s, i) => `${i + 1}. *${s.name}*`).join('\n');
                  await this.sendPlatformText(from, `Which business would you like to unsubscribe from?\n\n${list}\n\nReply with the number to select, or send *cancel* to abort.`);
                }
              } else {
                await this.sendPlatformText(from, 'Something went wrong. Please try sending STOP again.');
              }
              return;
            }
            // Single merchant Option C: CAS-claim first (prevents concurrent double-write), then persist
            if (choiceData.merchantId) {
              const claimed = await _casClaim();
              if (!claimed) return; // Concurrent reply already won
              const persisted = await this._recordMerchantOptOut(from, choiceData.merchantId);
              if (persisted) {
                await _casDeactivate(); // Session cleanup — opt-out already safe
                const noticeLimit = await checkRateLimitAsync(`bot_stop_confirm:${from}`, 1, 60_000);
                if (noticeLimit.allowed) {
                  await this.sendPlatformText(from, `You have been unsubscribed from *${choiceData.merchantName || 'this business'}*. You will no longer receive their messages. Send START to resubscribe.`);
                }
              } else {
                // Persistence failed — release claim so customer can retry
                const released = await _casReleaseClaim();
                await this.sendPlatformText(from, released
                  ? 'Something went wrong recording your unsubscribe. Please try again.'
                  : 'Something went wrong. Please send STOP again to restart.');
              }
              return;
            }
          }
          if (text === 'stop_platform') {
            // CAS-claim first (prevents concurrent double-write), then persist
            const claimed = await _casClaim();
            if (!claimed) return; // Concurrent reply already won
            const persisted = await this._recordPlatformOptOut(from);
            if (persisted) {
              await _casDeactivate(); // Session cleanup — opt-out already safe
              const noticeLimit = await checkRateLimitAsync(`bot_stop_confirm:${from}`, 1, 60_000);
              if (noticeLimit.allowed) {
                await this.sendPlatformText(from, 'You have been unsubscribed from Waaiio launch updates.');
              }
            } else {
              // Persistence failed — release claim so customer can retry
              await _casReleaseClaim();
              await this.sendPlatformText(from, 'Something went wrong recording your unsubscribe. Please try again.');
            }
            return;
          }
          // Unrecognized reply to Option C — reprompt (re-create session)
          const repromptData: Record<string, unknown> = {
            suggestions: [],
            _pending_stop_choice: { ...choiceData, channelId: currentChannelId || storedChannelId },
          };
          const sugSess = await this.createNullBizSuggestionSession(from, null, repromptData);
          if (sugSess) {
            await this.sendPlatformButtons(from, 'Which would you like to unsubscribe from?', [
              { id: 'stop_merchant', title: truncTitle(choiceData.merchantName || 'Business') },
              { id: 'stop_platform', title: 'Waaiio updates' },
            ]);
          }
          return;
        }

        // ── Merchant picker: biz_N or numeric reply ──
        if (pendingSession.session_data._pending_stop) {
          const suggestions = (pendingSession.session_data.suggestions || []) as Array<{ id: string; name: string; bot_code: string }>;
          let selectedBiz: { id: string; name: string; bot_code: string } | null = null;
          const btnMatch = text.match(/^biz_(\d+)$/i);
          if (btnMatch) {
            const idx = parseInt(btnMatch[1], 10);
            selectedBiz = suggestions[idx] || null;
          }
          if (!selectedBiz) {
            const numMatch = text.match(/^(\d+)$/);
            if (numMatch) {
              const idx = parseInt(numMatch[1], 10) - 1;
              selectedBiz = suggestions[idx] || null;
            }
          }
          if (selectedBiz) {
            // Verify selected business is in stored candidates
            const candidateIds = new Set(suggestions.map(s => s.id));
            if (!candidateIds.has(selectedBiz.id)) {
              logger.warn('[STOP] Early dispatcher: selected biz not in candidates:', selectedBiz.id);
              return;
            }
            // CAS-claim first (prevents concurrent double-write), then persist
            const claimed = await _casClaim();
            if (!claimed) return; // Concurrent reply already won
            const persisted = await this._recordMerchantOptOut(from, selectedBiz.id);
            if (persisted) {
              await _casDeactivate(); // Session cleanup — opt-out already safe
              const noticeLimit = await checkRateLimitAsync(`bot_stop_confirm:${from}`, 1, 60_000);
              if (noticeLimit.allowed) {
                await this.sendPlatformText(from, `You have been unsubscribed from *${selectedBiz.name}*. You will no longer receive their messages. Send START to resubscribe.`);
              }
            } else {
              // Persistence failed — release claim so customer can retry
              await _casReleaseClaim();
              await this.sendPlatformText(from, 'Something went wrong recording your unsubscribe. Please try again.');
            }
            return;
          }
          // No match in picker — fall through to normal flow (cancel/unrecognized handled by session handler)
        }
      }
    }

    // Voice is admitted after all existing inbound suspension, rate, maintenance,
    // pause and early verified-control gates. Earlier code sees an empty audio input.
    let processingDedicatedVoice = false;
    if (this.dedicatedVoiceLoader) {
      const load = this.dedicatedVoiceLoader;
      this.dedicatedVoiceLoader = undefined;
      if (!preResolvedBusinessId || this.inboundChannel?.channel_type !== 'dedicated'
          || this.inboundChannel.business_id !== preResolvedBusinessId || messageType !== 'audio') return;
      const voice = await load();
      if (!voice || voice.businessId !== preResolvedBusinessId) return;
      this.dedicatedVoiceDelivery = voice;
      processingDedicatedVoice = true;
      if (voice.text && spokenStop(voice.text)) {
        await this._handleStopRequest(from, preResolvedBusinessId, destinationPhone);
        return;
      }
      // A first note to a chat-only merchant is human chat content. Keep the
      // original in the voice envelope, and initialize chat without interpreting it.
      if (voice.text && classifyFriendlyEntry(voice.text)) {
        await this.sendPlatformText(from, 'Please reopen the original link and tap Send in WhatsApp.');
        return;
      }
      text = voice.chatOnly ? '' : voice.text ?? '';
      this.inboundText = text;
    }

    // ── BOT-PERF: Single round-trip context bootstrap ──
    // When preResolvedBusinessId is available (inbound webhook with trusted channel),
    // use get_bot_context RPC to collapse session + business + capabilities + overrides
    // into ONE database call instead of 4 sequential queries.
    // When preResolvedBusinessId is unavailable (marketplace/business-selection entry),
    // fall back to the existing phone-only session lookup.
    let session: BotSession | null = null;
    let _cachedBusiness: BusinessRecord | null = null;
    let _rpcCapabilities: Array<{ capability: string; is_enabled: boolean; sort_order: number }> | null = null;
    let _rpcOverrides: string[] | null = null;

    // Shared-channel continuity comes only from a persisted explicit selection.
    // Keep this after STOP handling and before the phone-wide ambiguity lookup.
    let sharedConversation: { channelId: string; version: number; businessId: string | null; session: BotSession | null; moved: boolean } | null = null;
    if ((!preResolvedBusinessId || _internalProvenance) && destinationPhone) {
      const { data: channel } = await this.supabase.from('whatsapp_channels')
        .select('id, channel_type').eq('phone_number_id', destinationPhone)
        .eq('is_active', true).maybeSingle();
      if (channel?.channel_type === 'shared') {
        const { data: conversation, error } = cachedVerifyContext?.kind === 'shared' && cachedVerifyContext.channelId === channel.id
          ? { data: cachedVerifyContext.data, error: null }
          : await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: channel.id });
        if (error) {
          await this.sendPlatformText(from, 'Business selection is temporarily unavailable. Please try again shortly.');
          return;
        }
        sharedConversation = { channelId: channel.id, version: conversation?.version ?? 0, businessId: conversation?.business_id || null,
          session: conversation?.session || null, moved: conversation?.moved === true };
      }
    }

    if (sharedConversation && !preResolvedBusinessId) {
      // Internal picker re-entry must validate and consume the original choice atomically.
      session = _pickerSelection ? null : sharedConversation.session;
      // Own number: in the moved shop's 24-hour chat, a next-steps button that names another shop is that shop's,
      // but not while that chat is at a card step: then it goes on as in any open chat.
      if (sharedConversation.moved && session?.business_id && viewOptionsTap && viewOptionsTap.businessId !== session.business_id
        && !CARD_STEPS.includes(session.current_step) && !session.session_data?._awaiting_card_pin) session = null;
      if (this.sharedVoiceLoader) {
        const load = this.sharedVoiceLoader;
        this.sharedVoiceLoader = undefined;
        if (messageType !== 'audio' || _internalProvenance || _pickerSelection
          || this.inboundChannel?.channel_type !== 'shared' || this.inboundChannel.id !== sharedConversation.channelId) return;
        if (!session?.business_id || session.business_id !== sharedConversation.businessId
            || !Number.isSafeInteger(sharedConversation.version) || sharedConversation.version <= 0
            || !Number.isSafeInteger(session.version)) {
          await this.sendPlatformText(from, 'Please choose a business first, then send your voice note again.');
          return;
        }
        const voice = await load({ businessId: session.business_id, sessionId: session.id,
          sessionVersion: session.version, bindingVersion: sharedConversation.version });
        if (voice === 'selection_required') {
          await this.sendPlatformLocalizedText(from, VOICE_SELECTION_TEXT, session);
          return;
        }
        if (!voice || voice.channelId !== sharedConversation.channelId || voice.bindingVersion !== sharedConversation.version
            || voice.sessionVersion !== session.version || voice.sessionId !== session.id || voice.businessId !== session.business_id) return;
        this.dedicatedVoiceDelivery = voice;
        this.sharedVoiceSession = session;
        if (!(await this.guardSharedVoice(session))) return;
        this.messageSender.bindBusiness?.(voice.businessId);
        this.flowExecutor.setSharedVoiceGuard(candidate => this.guardSharedVoice(candidate), {messageId:voice.messageId,claimToken:voice.claimToken});
        if (voice.text && spokenStop(voice.text)) {
          await this._handleStopRequest(from, undefined, destinationPhone, { voice, session });
          return;
        }
        if (voice.text && classifyFriendlyEntry(voice.text)) {
          await this.sendPlatformText(from, 'Please reopen the original link and tap Send in WhatsApp.');
          return;
        }
        if (session.current_step === 'chat_start' || session.current_step === 'chat_handoff') {
          await this.handleDedicatedVoiceChat(from, session, voice);
          return;
        }
        if (!voice.text || voiceRequiresTypedInput(voice.text, voice.currentStep)
            || isRestartGreeting(voice.text.trim().replace(/[.!?,]+$/, '')) || session.session_data._restart_pending
            || session.session_data._pending_language || session.session_data._pending_language_switch) {
          await this.sendSessionLocalizedText(from, voice.text ? VOICE_PROTECTED_TEXT : voice.guidance, session);
          return;
        }
        text = voice.text;
        this.inboundText = text;
      }
    } else if (this.sharedVoiceLoader) {
      this.sharedVoiceLoader = undefined;
      if (messageType === 'audio') await this.sendPlatformText(from, 'Please choose a business first, then send your voice note again.');
      return;
    } else if (preResolvedBusinessId) {
      // BOT-PERF fast path: tenant-scoped single RPC
      const { data: ctx, error: contextError } = cachedVerifyContext?.kind === 'dedicated' && cachedVerifyContext.channelId === this.inboundChannel?.id
        ? { data: cachedVerifyContext.data, error: null }
        : await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: preResolvedBusinessId });
      if ((merchantEntry || processingDedicatedVoice) && (contextError || !ctx)) return;
      _bmark('rpc_get_bot_context');

      if (ctx?.has_session && ctx.session) {
        session = {
          id: ctx.session.id,
          whatsapp_number: ctx.session.whatsapp_number,
          user_id: ctx.session.user_id,
          business_id: ctx.session.business_id,
          current_step: ctx.session.current_step,
          session_data: ctx.session.session_data || {},
          is_active: ctx.session.is_active,
          expires_at: ctx.session.expires_at,
          version: ctx.session.version ?? 0,
        };
        // Bot latency 2026-11-19: start the (memoised) wording-override read now so it
        // overlaps the work before the flow runs. Its result is awaited where it is used.
        if (session.business_id) getOverrides(session.business_id).catch(() => {});

        if (ctx.business) {
          // Build business record with all fields from RPC
          // operating_hours and status are used downstream but not in BusinessRecord type
          const bizFromRpc = {
            id: ctx.business.id,
            name: ctx.business.name,
            slug: ctx.business.slug,
            category: ctx.business.category,
            flow_type: ctx.business.flow_type,
            subscription_tier: ctx.business.subscription_tier || 'free',
            trial_ends_at: ctx.business.trial_ends_at,
            metadata: ctx.business.metadata || {},
            country_code: ctx.business.country_code,
            is_whitelabel: ctx.business.is_whitelabel,
            payment_gateway: ctx.business.payment_gateway,
            operating_hours: ctx.business.operating_hours,
            status: ctx.business.status,
          };
          _cachedBusiness = bizFromRpc as unknown as BusinessRecord;
        }

        // Capabilities and overrides from RPC — used in revalidation below
        _rpcCapabilities = Array.isArray(ctx.capabilities) ? ctx.capabilities : null;
        _rpcOverrides = Array.isArray(ctx.capability_overrides) ? ctx.capability_overrides : null;
      }
      if (processingDedicatedVoice && this.dedicatedVoiceDelivery) {
        const voice = this.dedicatedVoiceDelivery;
        // The acceptance transaction pinned the session. A concurrent session
        // change must not change which chat/step receives the voice input.
        if ((session?.id ?? null) !== voice.sessionId || (session?.version ?? null) !== voice.sessionVersion) return;
        if (session?.business_id === voice.businessId && (session.current_step === 'chat_start' || session.current_step === 'chat_handoff')) {
          await this.handleDedicatedVoiceChat(from, session, voice);
          return;
        }
        if (voice.text && !voice.chatOnly && voiceRequiresTypedInput(voice.text, voice.currentStep)) {
          if (session) await this.sendSessionLocalizedText(from, VOICE_PROTECTED_TEXT, session);
          else await this.sendText(from, VOICE_PROTECTED_TEXT);
          return;
        }
        if (!voice.text && !voice.chatOnly) {
          if (session) await this.sendSessionLocalizedText(from, voice.guidance, session);
          else await this.sendText(from, voice.guidance);
          return;
        }
      }

      // If no session found for this business, session remains null — normal new-session flow

      // Own number: a chat that started on another number is not continued on the shop's own number.
      // There is one session per customer and shop, so end it; this message starts a new one here.
      const own = this.inboundChannel;
      const startedOn = session?.session_data._inbound_channel_id;
      if (!merchantEntry && !reservedVerifyPrefill && session && own?.channel_type === 'dedicated' && own.business_id === preResolvedBusinessId
        && typeof startedOn === 'string' && startedOn && startedOn !== own.id) {
        await this.deactivateSession(session.id);
        session = null; _cachedBusiness = null; _rpcCapabilities = null; _rpcOverrides = null;
      }
    } else {
      // #266 R3: Use get_bot_context(phone, NULL) for ambiguity detection
      // instead of the legacy phone-only getActiveSession which newest-wins.
      const { data: unresolvedCtx } = await this.supabase.rpc('get_bot_context', {
        p_phone: from, p_business_id: null,
      });
      if (unresolvedCtx && (unresolvedCtx as any).ambiguous) {
        // Multiple businesses have active sessions — force disambiguation
        // Session stays null → new-session flow → picker
        session = null;
      } else if (unresolvedCtx && (unresolvedCtx as any).has_session && (unresolvedCtx as any).session) {
        // Single session or null-business session — safe to resume
        const s = (unresolvedCtx as any).session;
        session = { ...s, session_data: s.session_data || {} } as BotSession;
        if (s.business_id && (unresolvedCtx as any).business) {
          _cachedBusiness = (unresolvedCtx as any).business as BusinessRecord;
          _rpcCapabilities = (unresolvedCtx as any).capabilities;
          _rpcOverrides = (unresolvedCtx as any).capability_overrides;
        }
      }
      _bmark('unresolved_get_bot_context');
    }

    // Own number: a re-entry that names a shop, on a shared number, may have loaded the customer's chat on
    // the shop's own number. Only the chat the database allows here may go on. A shop that is named with no
    // chat loaded is checked below, where the shop is read.
    if (preResolvedBusinessId && session && session.id !== sharedConversation?.session?.id
      && (sharedConversation || this.inboundChannel?.channel_type === 'shared')
      && this.waMethods.get(preResolvedBusinessId) !== 'shared'
      && await this.answerIfShopMoved(from, preResolvedBusinessId)) return;

    // Checkout promo actions are bound to a single displayed entry, so a
    // replay cannot navigate a later checkout or start a new session/business.
    if (isPromoEntryPostback(text, messageType) && !resolvePromoEntryPostback(session, text, messageType)) {
      if (session) await this.sendSessionLocalizedText(from, 'That option is not available. Tap one of the choices above.', session);
      return;
    }

    if (merchantEntry) {
      const channel = this.inboundChannel!;
      const dedicated = channel.channel_type === 'dedicated' && !!preResolvedBusinessId && channel.business_id === preResolvedBusinessId;
      const shared = channel.channel_type === 'shared' && sharedConversation?.channelId === channel.id && !preResolvedBusinessId;
      if (!dedicated && !shared) return;
      const notice = () => this.sendPlatformText(from, 'This link is unavailable in this chat. Please reopen the original link and tap Send.');
      const finishCurrent = () => this.sendPlatformText(from, 'Please finish your current conversation or return to your business menu, then reopen the link and tap Send.');
      if (!friendlyEntrySessionIdle(session) && !(isLegacyUnboundAccountSession(session) && !directFriendlyAction)) {
        if (session?.business_id && await cardPinChatRefused(this.supabase, from, session.business_id)) return;
        await finishCurrent();
        return;
      }
      if (dedicated && await cardPinChatRefused(this.supabase, from, preResolvedBusinessId!)) return;
      if (shared && merchantEntry.dedicatedBusinessId) { await notice(); return; }
      const query = this.supabase.from('businesses').select('id, bot_code, status, messaging_suspended, wa_method, assigned_channel_id, whatsapp_channel_id, metadata');
      const { data: shop, error } = await (dedicated ? query.eq('id', preResolvedBusinessId!) : query.ilike('bot_code', merchantEntry.botCode!)).maybeSingle();
      if (error || !shop || shop.status !== 'active') { await notice(); return; }
      if (await this.isBlockedByShop(from, shop)) return;
      if (shop.messaging_suspended) { if (shared) await notice(); return; }
      if (dedicated && (merchantEntry.dedicatedBusinessId ? merchantEntry.dedicatedBusinessId !== shop.id.toLowerCase()
        : shop.bot_code?.toUpperCase() !== merchantEntry.botCode)) { await notice(); return; }
      if (shared && await this.answerMovedShop(from, shop as unknown as MovedShop)) return;
      if (shared && (shop.wa_method !== 'shared' || shop.assigned_channel_id !== channel.id)) { await notice(); return; }
      if (dedicated && (shop.assigned_channel_id || shop.whatsapp_channel_id) !== channel.id) { await notice(); return; }
      const target = session?.business_id === shop.id ? session : null;
      let candidate = target;
      if (!candidate) {
        const { data: ctx, error: ctxError } = await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: shop.id });
        if (ctxError || !ctx) return;
        candidate = ctx.has_session ? ctx.session as BotSession : null;
      }
      const legacyCandidate = isLegacyUnboundAccountSession(candidate) && !directFriendlyAction;
      if (candidate && !legacyCandidate && (candidate.business_id !== shop.id || candidate.whatsapp_number !== from || (shared && candidate.session_data?._inbound_channel_id !== channel.id) || !friendlyEntrySessionIdle(candidate))) { await finishCurrent(); return; }
      // A link is not consent to discard a custom flow. The shared binding
      // can outlive its ordinary bot session, so check it as well as the target.
      for (const id of new Set([sharedConversation?.businessId, session?.business_id, shop.id].filter(Boolean))) {
        const { data: active, error: flowError } = await this.supabase.from('custom_flow_sessions').select('id')
          .eq('business_id', id).eq('whatsapp_number', from).eq('is_active', true).maybeSingle();
        if (flowError) return;
        if (active) { await finishCurrent(); return; }
      }
      if (legacyCandidate && candidate) {
        const profile = await getProfile();
        const scope: AccountChannelScope = { ...accountChannelIdentity, channelId: channel.id, businessId: shop.id,
          kind: shared ? 'shared' : 'dedicated', sharedVersion: shared ? sharedConversation!.version : null };
        if (!profile?.id || !await retireLegacyUnboundAccountSession(this.supabase, from, profile.id, scope, candidate)) { await finishCurrent(); return; }
        legacyRecoveryScope = scope;
        candidate = null;
      }
      friendlyTarget = shop.id;
      friendlyIdle = candidate;
      session = null;
      _cachedBusiness = null;
    }

    const verifyRoute = merchantEntry || this.dedicatedVoiceDelivery ? false : await this.tryVerifyInbound({
      from, text: reservedVerifyPrefill ?? maskedVerifyReport ?? text, messageType, messageId,
      internal: !!_internalProvenance || !!_internalRestart || !!_pickerSelection,
      session, shared: sharedConversation, dedicatedBusinessId: preResolvedBusinessId, getProfile,
    });
    if (verifyRoute === true) return;
    if (verifyRoute === 'menu') text = 'menu';
    if (reservedVerifyPrefill || maskedVerifyReport !== null) return; // Verify-only input cannot fall through.

    // ── Saved-card PIN questions on the shared number (Owner 2026-12-01) ──
    // Before anything else reads the message: while a shop's card PIN question is unanswered
    // and its PIN chat is not the open chat, four digits get Waaiio's reply and are not kept.
    if (sharedConversation && !preResolvedBusinessId && !_internalProvenance && !_pickerSelection && !this.dedicatedVoiceDelivery) {
      const { handleCardPinChat } = await import('./handlers/card-pin-chat');
      if (await handleCardPinChat({
        db: this.supabase, from, text, messageType,
        channelId: sharedConversation.channelId, conversationVersion: sharedConversation.version,
        session,
        sendPlatformButtons: (to, body, buttons) => this.sendPlatformButtons(to, body, buttons),
        sendPlatformText: (to, msg) => this.sendPlatformText(to, msg),
        bindBusiness: businessId => this.messageSender.bindBusiness?.(businessId),
        sendShopText: (to, msg) => this.sendText(to, msg),
        sendShopButtons: async msg => { await this.messageSender.sendButtons(msg); },
        answerIfShopMoved: businessId => this.answerIfShopMoved(from, businessId),
        blockedByShop: businessId => cardPinChatRefused(this.supabase, from, businessId),
      })) return;
    }

    // A directory tap belongs to an active directory picker. An old tap must
    // not become input to the merchant's current step or a new directory search.
    if (sharedConversation && !preResolvedBusinessId && (messageType === 'button' || messageType === 'list')
      && isDirectoryPickPostback(text)
      && (session?.business_id || (session?.current_step !== 'directory_search' && session?.current_step !== 'directory_results'))) {
      if (session?.business_id && text.toLowerCase() === bizPostback(session.business_id)) return;
      await this.sendPlatformText(from, getFlowCopy(directoryLanguage(session?.session_data), 'directory.stale_selection'));
      return;
    }

    // ── Location pin (#1072 step 2) ──
    // On the shared directory number, outside any business, a pin lists the
    // nearest businesses. Everywhere else it gets the reply it always had.
    // The coordinates are used once and never stored.
    // Waaiio Delivery (PR-2, WD-S7): a pin answering "Where should we deliver?" goes on to the ordering flow, on
    // shared and dedicated numbers alike, as "[Location]" with the pin handed to the executor for that one step.
    if (this.inboundLocation && text === LOCATION_PIN_TEXT && !_internalProvenance
        && session?.business_id && session.current_step === WD_DROPOFF_STEP) {
      this.flowExecutor.setInboundLocationPin({ lat: this.inboundLocation.latitude, lng: this.inboundLocation.longitude });
      this.inboundLocation = null;
    } else if (this.inboundLocation && text === LOCATION_PIN_TEXT && !_internalProvenance) {
      const pin = this.inboundLocation;
      this.inboundLocation = null;
      const inDirectory = session
        ? !session.business_id && (session.current_step === 'directory_search' || session.current_step === 'directory_results')
        : !sharedConversation?.businessId;
      if (sharedConversation && !preResolvedBusinessId && inDirectory) {
        await this.handleDirectoryPin(from, destinationPhone, session, sharedConversation.channelId, pin, getProfile);
        return;
      }
      await this.messageSender.sendText({ to: from, text: UNSUPPORTED_MEDIA_TEXT });
      return;
    }

    // ── Read-only pre-verification for ALL saved-card button payloads ──
    // Runs BEFORE CAP-001 revalidation. All 6 payload types carry a
    // user-controllable paymentId. Verify ownership with SELECTs only
    // before any session mutation (CAS, deactivation, send, RPC).
    // Unverified → return immediately with zero side effects.
    const _scPreMatch = text.trim().match(
      /^(savedcard_menu|savedcard_done|save_card_accept|save_card_decline|replace_card_accept|replace_card_decline):(.+)$/
    );
    let _scVerifiedBizId: string | null = null;
    if (_scPreMatch) {
      const _scPayloadId = _scPreMatch[2];
      const { canonicalSavedCardPhone } = await import('@/lib/payments/saved-card-compat');
      const _scCanonPhone = canonicalSavedCardPhone(from);
      let _scPreVerified = false;

      if (_scCanonPhone) {
        // (a) Payment row loads without error
        const { data: _scPayment, error: _scPayErr } = await this.supabase.from('payments')
          .select('id, business_id, booking_id, reservation_id, invoice_id, order_id, campaign_id, user_id')
          .eq('id', _scPayloadId).single();
        if (!_scPayErr && _scPayment) {
          // (b) payment.business_id is non-null
          if (_scPayment.business_id) {
            // (c) Payment customer phone matches sender
            const { verifyPaymentCustomerPhone } = await import('@/lib/payments/saved-card-offer');
            const paymentPhone = await verifyPaymentCustomerPhone(this.supabase, _scPayment);
            if (paymentPhone === _scCanonPhone) {
              // (d) Authoritative business check: preResolvedBusinessId (dedicated channel)
              //     if present, else session.business_id. Must equal payment.business_id.
              // Own number: in the moved shop's 24-hour chat, another shop's card menu and "Done" are that shop's.
              // The other card buttons, and these two at a card step of that chat, are refused as in any open chat.
              if (sharedConversation?.moved && !preResolvedBusinessId && session?.business_id
                && session.business_id !== _scPayment.business_id
                && (_scPreMatch[1] === 'savedcard_menu' || _scPreMatch[1] === 'savedcard_done')
                && !CARD_STEPS.includes(session.current_step) && !session.session_data?._awaiting_card_pin) session = null;
              const authBiz = preResolvedBusinessId || session?.business_id || null;
              if (!authBiz || authBiz === _scPayment.business_id) {
                _scVerifiedBizId = _scPayment.business_id;
                _scPreVerified = true;
              } else {
                logger.warn('[SAVED-CARD-PRE] Business mismatch', { paymentId: _scPayloadId });
              }
            } else {
              logger.warn('[SAVED-CARD-PRE] Customer phone mismatch', { paymentId: _scPayloadId });
            }
          } else {
            logger.warn('[SAVED-CARD-PRE] Payment has null business_id', { paymentId: _scPayloadId });
          }
        }
      }
      if (!_scPreVerified) return;
    }

    // #1737: a recurring-offer button tapped while the chat has no business. On the shared number the
    // session goes back to the directory after a payment, so the tap would otherwise be searched as a
    // business name. The business comes from the offer itself, and only the customer the offer was made
    // to may use it; any other tap is dropped with no reply and no change.
    const recurringTapIntentId = !preResolvedBusinessId && !session?.business_id
      ? recurringTapIntent(text, messageType) : null;
    if (recurringTapIntentId) {
      const { data: tapIntent } = await this.supabase.from('recurring_setup_intents')
        .select('business_id, user_id').eq('id', recurringTapIntentId).maybeSingle();
      const tapUserId = session?.user_id || (await getProfile())?.id || null;
      if (!tapIntent?.business_id || !tapUserId || tapIntent.user_id !== tapUserId) {
        logger.warn('[BOT] Recurring tap without a verified offer for this customer', { intentId: recurringTapIntentId.slice(0, 8) });
        return;
      }
      // The same shop checks as every other business-scoped path: an inactive or messaging-suspended
      // shop, or one that blocked this customer, gets no recurring setup, silently. A shop that moved
      // to its own number gets the one fixed moved-shop reply instead, as on every shared-number path.
      const tapShopRead = await this.supabase.from('businesses')
        .select('id, name, bot_code, status, messaging_suspended, metadata, wa_method, assigned_channel_id, whatsapp_channel_id')
        .eq('id', tapIntent.business_id).maybeSingle();
      const tapShop = tapShopRead.data;
      if (tapShopRead.error || !tapShop || tapShop.status !== 'active' || tapShop.messaging_suspended
        || await this.isBlockedByShop(from, tapShop)) return;
      if (await this.answerMovedShop(from, tapShop as unknown as MovedShop)) return;
      this.messageSender.bindBusiness?.(tapIntent.business_id);
      const tapHandled = await this.handleRecurringTap(from, text, tapIntent.business_id, tapUserId,
        { session_data: session?.session_data ?? {}, business_id: tapIntent.business_id });
      // The offer is this customer's, so never leave the tap unanswered. Same reply the recurring
      // engine gives on its own errors (lib/payments/recurring-setup.ts).
      if (!tapHandled) await this.sendText(from, RECURRING_TAP_FAILED_TEXT);
      return;
    }

    const sharedVoice = this.dedicatedVoiceDelivery && isSharedVoiceDelivery(this.dedicatedVoiceDelivery)
      ? this.dedicatedVoiceDelivery : undefined;
    if (sharedVoice && (!session || !(await this.guardSharedVoice(session)))) return;

    // ── CAP-001 Point A: Session resume capability revalidation ──
    // When an existing business-associated session is found, refresh capabilities
    // and verify business status using the canonical policy resolver.
    // This ensures stale sessions cannot bypass entitlement changes (trial expiry,
    // capability disabled, business suspended, etc.).
    // Request-scoped business cache — avoid refetching the same business row
    if (session?.business_id) {
      // S-1 (#256): Bind resumed session's business to sender for hard-stop guard
      if (this.messageSender.bindBusiness) this.messageSender.bindBusiness(session.business_id);

      // #682: Track inbound message with new-conversation detection (non-blocking).
      // session.updated_at reflects the last interaction — if >24h ago, it's a new conversation.
      // Skip for internal redispatches (pc_options, pc_again, etc.) to avoid double-counting.
      if (!_internalProvenance && !_menuPostbackRedispatch && session.session_data._verify_created_by_check !== true) {
        trackInboundMessage(this.supabase, session.business_id, (session as any).updated_at ?? null)
          .catch(err => logger.warn('[BOT] Inbound tracking failed (non-critical):', err));
      }

      try {
        // BOT-PERF: Use RPC-provided business if available, otherwise fetch
        let currentBiz = _cachedBusiness as Record<string, unknown> | null;
        if (!currentBiz) {
          const { data: bizData } = await this.supabase
            .from('businesses')
            .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway, status, is_whitelabel')
            .eq('id', session.business_id)
            .single();
          currentBiz = bizData as Record<string, unknown> | null;
          _cachedBusiness = currentBiz as BusinessRecord | null;
        }

        if (!currentBiz || currentBiz.status !== 'active') {
          if (sharedVoice) return;
          // Business no longer active — deactivate session with recoverable message
          await this.deactivateSession(session.id);
          await this.sendPlatformText(from, 'This business is currently unavailable. Send *Hi* to start over.');
          return;
        }

        // BOT-PERF: Use RPC-provided capabilities/overrides if available, otherwise fetch
        let capResultOk = true;
        let configuredRows: Array<{ capability: string; is_enabled: boolean; sort_order: number }>;
        let overrides: string[];

        if (_rpcCapabilities !== null && _rpcOverrides !== null) {
          // Fast path: capabilities + overrides already loaded from RPC
          configuredRows = _rpcCapabilities;
          overrides = _rpcOverrides;
          _bmark('caps_from_rpc');
        } else {
          // Fallback: fetch separately (marketplace/legacy path)
          const [capResult, overrideRows] = await Promise.all([
            getConfiguredCapabilities(this.supabase, currentBiz.id as string),
            this.supabase.from('capability_overrides').select('capability').eq('business_id', currentBiz.id as string),
          ]);

          if (!capResult.ok) {
            capResultOk = false;
            configuredRows = [];
            overrides = [];
          } else {
            configuredRows = capResult.rows;
            overrides = overrideRows.error
              ? []
              : (overrideRows.data || []).map((r: { capability: string }) => r.capability);
          }
        }

        if (capResultOk) {
          configuredRows = withLegacyPublicCapabilities(configuredRows, getLegacyDefaultCapabilities(currentBiz.category as string));

          // Feature-trial clock (set at sign-up, M525); independent of the messaging credit
          const featureTrialEndsAt = await resolveFeatureTrialEndsAt(this.supabase, currentBiz.id as string);
          // S10: per-country tier map (inert until plan_features is set; else the built-in constant).
          // Authoritative: this drives the session's refreshed capability set and CAS-007 revocation.
          const tierRequirements = await getResolvedTierRequirements(currentBiz.country_code as string | null, { useServiceClient: true });
          const policyResult = resolveEffectiveCaps({
            configuredCapabilities: configuredRows,
            overrides,
            tier: (currentBiz.subscription_tier as string) || 'free',
            trialEndsAt: featureTrialEndsAt,
            tierRequirements,
          });

          // Refresh the session's capabilities array with CURRENT effective set
          const customerCapabilities = await resolveCustomerBotCapabilities(this.supabase, policyResult.effective);
          session.session_data.capabilities = customerCapabilities;

          // CAS-007: Check if active_capability is still in the effective set.
          // If revoked, clear transactional state and redirect to capability selection.
          // Only applies to CREATE_NEW transactional flows, not MANAGE_EXISTING.
          const activeCap = session.session_data.active_capability as string | undefined;
          const MANAGE_EXISTING_STEPS = new Set([
            'my_bookings', 'modify_booking', 'my_orders', 'order_detail',
            'list_subscriptions', 'loyalty_menu', 'invoice_list', 'my_account_menu',
            'refund_select', 'refund_confirm', 'chat_handoff',
            'post_completion',
          ]);
          const isManageExisting = !activeCap || MANAGE_EXISTING_STEPS.has(session.current_step);

          if (activeCap && (activeCap === 'genuine_check' || (!isManageExisting && !policyResult.effective.includes(activeCap as CapabilityId)))) {
            // Active CREATE_NEW capability revoked — use CAS-005 recovery
            const { clearRejectedTransactionalState, buildCapabilityRecoveryMessage } = await import('./capability-recovery');
            const { getUserFacingCapabilities } = await import('./handlers/flow-routing');
            clearRejectedTransactionalState(session.session_data);
            session.session_data.capabilities = customerCapabilities;
            session.current_step = 'select_capability';
            const ufCaps = getUserFacingCapabilities(policyResult.effective);
            const recoveryMsg = buildCapabilityRecoveryMessage(activeCap, ufCaps, (currentBiz.category as string) || 'other');

            // Persist via CAS (BLOCKER 4: version-gated write)
            if (sharedVoice && !(await this.guardSharedVoice(session))) return;
            const { data: casCapResult, error: casCapError } = await this.supabase.rpc('update_session_cas', {
              p_session_id: session.id,
              p_expected_version: session.version ?? 0,
              p_current_step: 'select_capability',
              p_session_data: session.session_data,
            });
            if (casCapError) { logger.error('[CAP_REFRESH] CAS RPC error:', casCapError.message); throw casCapError; }
            if (!casCapResult?.success) {
              if (casCapResult?.reason === 'version_conflict') return;
              logger.error('[CAP_REFRESH] CAS unexpected:', casCapResult?.reason);
              throw new Error(`CAS failure: ${casCapResult?.reason || 'unknown'}`);
            }
            session.version = casCapResult.version;

            await this.sendSessionLocalizedText(from, recoveryMsg, session);
            return;
          }

          // BLOCKER 4: Use CAS for capability refresh persistence (not direct update)
          if (sharedVoice && !(await this.guardSharedVoice(session))) return;
          const { data: refreshCas, error: refreshCasError } = await this.supabase.rpc('update_session_cas', {
            p_session_id: session.id,
            p_expected_version: session.version ?? 0,
            p_current_step: session.current_step,
            p_session_data: session.session_data,
          });
          if (refreshCasError) { logger.error('[CAP_REFRESH] refresh CAS RPC error:', refreshCasError.message); throw refreshCasError; }
          if (!refreshCas?.success) {
            if (refreshCas?.reason === 'version_conflict') return;
            logger.error('[CAP_REFRESH] refresh CAS unexpected:', refreshCas?.reason);
            throw new Error(`CAS failure: ${refreshCas?.reason || 'unknown'}`);
          }
          session.version = refreshCas.version;
        } else {
          // CAS-007: Capability read failure — fail closed for ALL non-MANAGE_EXISTING.
          // Cannot verify authorization → block routing. This covers both:
          // - sessions with active_capability (mid-flow CREATE_NEW)
          // - sessions without active_capability (select_capability, greeting — where
          //   a customer could START a capability using stale session caps)
          const MANAGE_EXISTING_STEPS = new Set([
            'my_bookings', 'modify_booking', 'my_orders', 'order_detail',
            'list_subscriptions', 'loyalty_menu', 'invoice_list', 'my_account_menu',
            'refund_select', 'refund_confirm', 'chat_handoff', 'post_completion',
          ]);
          if (!MANAGE_EXISTING_STEPS.has(session.current_step)) {
            await this.sendSessionLocalizedText(from, "We're having trouble verifying what's available right now. Please try again in a moment.", session);
            return;
          }
        }
      } catch (err) {
        logger.warn('[BOT] Session resume revalidation error:', err);
        // CAS-007: On exception, fail closed for ALL non-MANAGE_EXISTING
        const MANAGE_EXISTING_STEPS = new Set([
          'my_bookings', 'modify_booking', 'my_orders', 'order_detail',
          'list_subscriptions', 'loyalty_menu', 'invoice_list', 'my_account_menu',
          'refund_select', 'refund_confirm', 'chat_handoff', 'post_completion',
        ]);
        if (!MANAGE_EXISTING_STEPS.has(session.current_step)) {
          await this.sendSessionLocalizedText(from, "We're having trouble verifying what's available right now. Please try again in a moment.", session);
          return;
        }
      }
    }
    _bmark('session_revalidated');

    if (session?.business_id && !this.dedicatedVoiceDelivery && !_internalProvenance && !_internalRestart && !_pickerSelection
      && !await this.releaseVerifyFirstContact(from, session, sharedConversation, { kind: 'ordinary', text, messageType })) return;
    if (sharedVoice && (!session || !(await this.guardSharedVoice(session)))) return;

    // ── Custom Flow (Issue #1013, Phase 1) ──
    // Data-driven flows run in their own engine with their own session
    // table. This branch runs after STOP only, and before the "my X"
    // handlers, keyword matching, and the code-flow executor. It yields to
    // the platform's own routing: card-PIN steps never reach the engine
    // (the input would be consumed and logged), and business codes win over
    // a custom session or entry keyword. Internal restart re-entries
    // ('Hi'/'start'/'restart' with the separate _internalRestart signal)
    // close the custom session and fall through to the normal bot. It
    // returns early only when the engine handled the message (active
    // session, or the text matches a published flow's entry keyword for
    // this business); everything else falls through untouched.
    if (!sharedVoice && !merchantEntry) {
      const customBusinessId = session?.business_id || preResolvedBusinessId || _cachedBusiness?.id || null;
      // Internal restart re-entries (Issue #1013, 'Hi' fix): when the
      // platform deliberately restarts the customer — waitlist acceptance,
      // a returning customer, go-back-to-business, cancel/menu restarts,
      // bot-code redirects that fall back to 'Hi' — the re-entered
      // restart signal ('Hi'/'start'/'restart') must reach the normal bot,
      // not the custom engine. Close any active custom session first: a
      // deliberate restart ends it, the same as a typed restart word.
      // The signal is _internalRestart, separate from _internalProvenance:
      // provenance carries trust (metering, promo, language picker), so
      // reusing it as the restart signal changed waitlist behaviour for
      // every acceptance. The flag is read only by this guard. The guard
      // is deliberately narrow — internal re-entries that redispatch the
      // customer's own text (language-picker 'lang_pick_redispatch', chat
      // handoff/start) never pass the flag, so they still reach the engine.
      const isInternalRestart =
        !!_internalRestart && /^(hi|start|restart)$/i.test(text);
      if (isInternalRestart && customBusinessId) {
        const { loadActiveSession, closeSession } = await import('@/lib/bot/custom-flow/session');
        const activeCustom = await loadActiveSession(this.supabase, customBusinessId, from);
        if (activeCustom) await closeSession(this.supabase, activeCustom.id, activeCustom.business_id);
      }
      if (customBusinessId && !isInternalRestart) {
        const { tryHandleCustomFlow } = await import('@/lib/bot/custom-flow/engine');
        // F4 PIN-step precedence: a customer typing a card PIN must never
        // have the input consumed or logged by the custom engine.
        // Also a payment step waiting for a saved card's PIN.
        const isPinStep = isAwaitingCardPin(session);
        // Exact business-code match (same query as the restart logic below):
        // a code that is also an entry keyword belongs to the platform.
        const isBusinessCode = async (candidate: string): Promise<boolean> => {
          // A scanned giving-category link ("CODE:giving:ref") counts as its business code.
          const trimmed = (parseGivingCategoryPrefill(candidate)?.botCode ?? candidate).trim();
          if (!/^[a-z0-9-]{2,30}$/i.test(trimmed)) return false;
          const { data } = await this.supabase
            .from('businesses')
            .select('id')
            .ilike('bot_code', trimmed.toLowerCase())
            .eq('status', 'active')
            .maybeSingle();
          return !!data;
        };
        // "Use what you already have" steps (#1086): the existing capability
        // flow takes over through the quick-rebook re-entry pattern.
        const { startCapabilityHandoff } = await import('@/lib/bot/custom-flow/handoff');
        const handOff = async (request: import('@/lib/bot/custom-flow/handoff').CapabilityHandoffRequest) => startCapabilityHandoff({
          supabase: this.supabase, from, businessId: customBusinessId, destinationPhone,
          botSession: session, userId: (await getProfile())?.id ?? null, request,
          execute: async (prepared, input, business) => {
            const overrides = await getOverrides(customBusinessId);
            await runWithTranslationOverrides(overrides, () =>
              this.flowExecutor.execute(from, input, prepared as unknown as BotSession, business as unknown as BusinessRecord));
          },
        });
        const { handleCustomFlowMenu } = await import('@/lib/bot/custom-flow/menu-entry');
        const menuEntry = await handleCustomFlowMenu({
          supabase: this.supabase, sender: this.messageSender, businessId: customBusinessId,
          from, text, session, isPinStep, isBusinessCode, handOff,
        });
        if (menuEntry.kind === 'started') return;
        if (menuEntry.kind === 'unavailable') {
          await this.sendSessionLocalizedText(from, getFlowCopy('en', 'error.capability_unavailable'), session ?? { business_id: customBusinessId, session_data: {} });
          return;
        }
        if (menuEntry.kind === 'mapped' && menuEntry.text === 'nav_directory') {
          const provenance = _internalProvenance ?? deriveReentryProvenance(session?.session_data.biz_resolution as string | undefined);
          return this.handleMessage(from, menuEntry.text, messageType, destinationPhone, preResolvedBusinessId,
            mediaUrl, messageId, provenance, undefined, undefined, true);
        }
        // A resolved ordinary choice is not a custom entry keyword.
        if (menuEntry.kind === 'mapped') text = menuEntry.text;
        const customHandled = menuEntry.kind !== 'mapped' && await tryHandleCustomFlow({
          supabase: this.supabase,
          sender: this.messageSender,
          businessId: customBusinessId,
          from,
          text,
          messageType,
          isPinStep,
          isBusinessCode,
          allowEntryKeyword: !(session?.current_step === 'enter_promo_code' ||
            (session?.current_step === 'apply_promo' && isPromoDeclineCode(text.trim().toUpperCase()))),
          handOff,
        });
        if (customHandled) return;
      }
    }

    // Shared number with no shop chat open: the shop's PIN chat is chosen before its PIN
    // question is asked, so the PIN reaches it (Owner 2026-12-01). Save card taps and typed "save card".
    const _scChooseChat = sharedConversation && !preResolvedBusinessId && !session?.business_id
      ? { channelId: sharedConversation.channelId,
        refused: (businessId: string) => cardPinChatRefused(this.supabase, from, businessId),
        bind: async (pinSessionId: string) => {
        const { data, error } = await this.supabase.rpc('select_shared_conversation', {
          p_phone: from, p_channel_id: sharedConversation!.channelId, p_session_id: pinSessionId,
          p_expected_version: sharedConversation!.version,
        });
        return !error && data === true;
      }, sendButtons: async (msg: { to: string; body: string; buttons: Array<{ id: string; title: string }> }) => {
        await this.sendPlatformButtons(msg.to, msg.body, msg.buttons);
      } }
      : undefined;

    // ── Global "my X" query handlers (location, orders, bookings, receipts, etc.) ──
    const globalResult = merchantEntry || this.dedicatedVoiceDelivery ? { handled: false, session } : await handleGlobalQuery({
      supabase: this.supabase,
      messageSender: this.messageSender,
      flowExecutor: this.flowExecutor,
      sendText: this.sendText.bind(this),
      from,
      session,
      text,
      messageType,
      destinationPhone,
      getProfile,
      handleMessage: this.handleMessage.bind(this),
      shopMoved: async shop => !!shop.wa_method && shop.wa_method !== 'shared'
        && (!!sharedConversation || this.inboundChannel?.channel_type === 'shared') && this.answerIfShopMoved(from, shop.id),
      // Typed "save card" uses only a payment at the shop whose chat is open (Owner 2026-12-01).
      saveCard: { openBusinessId: session?.business_id || preResolvedBusinessId || null, chooseChat: _scChooseChat },
      accountChannel: messageType !== 'text' || !messageId || _internalProvenance || _internalRestart || _pickerSelection
        ? undefined
        : session?.business_id && this.inboundChannel?.channel_type === 'shared'
        && sharedConversation?.session?.id === session.id && sharedConversation.businessId === session.business_id
        && sharedConversation.channelId === this.inboundChannel.id
        ? { ...accountChannelIdentity, kind: 'shared', channelId: this.inboundChannel.id, businessId: session.business_id, sharedVersion: sharedConversation.version }
        : session?.business_id && this.inboundChannel?.channel_type === 'dedicated'
          && this.inboundChannel.business_id === session.business_id && preResolvedBusinessId === session.business_id
        ? { ...accountChannelIdentity, kind: 'dedicated', channelId: this.inboundChannel.id, businessId: session.business_id, sharedVersion: null }
        : undefined,
    });
    if (globalResult.handled) {
      return;
    }
    // Update session in case handleGlobalQuery modified it (e.g. reference code fall-through)
    session = globalResult.session;

    // Customer updates confirmation taps (typed "updates" / My Account, #591 Q6).
    // Recorded only for the business of the chat the customer is in now; the
    // #942 hook above never matches these ids. Leaves the chat session as it is.
    if (text.trim() === UPDATES_DECLINE_POSTBACK || parseUpdatesConfirmPostback(text)) {
      const lang = session ? await this.resolveHandlerCopyLang(session) : 'en';
      const reply = await handleUpdatesConfirmTap(this.supabase, {
        from, text, messageType, lang, sessionBusinessId: session?.business_id,
        channelBusinessId: preResolvedBusinessId, destinationPhone,
      });
      if (reply) {
        await this.sendUpdatesOptInReply(from, session, lang, reply);
        return;
      }
    }

    // Own number: a button or list row of a message the moved shop itself sent, when it is the shop this
    // customer last chose here. Meta says which message was tapped (a card button names its payment instead).
    // Without that proof nothing is assumed: the tap is handled as any other, below.
    const lastChosen = sharedConversation?.moved && !preResolvedBusinessId && !session?.business_id ? sharedConversation.businessId : null;
    if (lastChosen && (messageType === 'button' || messageType === 'list') && text === this.inboundText
      && !isNextStepsNavigation(text) && !PLATFORM_TAP.test(text) && !text.startsWith(STRIPE_PIN_NOT_NOW_PREFIX)
      && (_scVerifiedBizId ? _scVerifiedBizId === lastChosen : await this.tappedMessageIsFrom(lastChosen))
      && await this.answerIfShopMoved(from, lastChosen)) return;

    // Check for "connect <name>" / "switch <keyword>" command — lets users swap between businesses.
    // Owner rule: message must START with the keyword; look up first; only deactivate
    // the current session on a match or suggestions. Inside an active business flow
    // with no match: fall through so the flow handles the text normally.
    const switchMatch = this.dedicatedVoiceDelivery ? null : text.match(/^(?:switch|connect)\s+(.+)$/i);
    if (switchMatch) {
      const keyword = switchMatch[1].trim().toLowerCase();

      // Look up BEFORE deactivating — preserve the current session until we know
      // "switch to french" is a language request (#1194), handled later by the flow:
      // never turn it into partial business-name suggestions ("French Bakery").
      const { parseLanguagePreferenceIntent } = await import('./language-preference');
      const isLanguageRequest = parseLanguagePreferenceIntent(text) !== null;
      const detection = await this.detectBotCodeWithSuggestions(keyword, from, undefined, { partialNameFallback: !isLanguageRequest });

      if (detection.authority === 'exact' && detection.businessId) {
        if (sharedConversation) {
          return this.handleMessage(from, keyword, messageType, destinationPhone,
            undefined, undefined, undefined, 'fuzzy', {
              conversationVersion: sharedConversation.version, businessId: detection.businessId,
            });
        }
        // Exact/confident match — deactivate current session, then route
        if (session) await this.deactivateSession(session.id);
        if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
        const { data: biz } = await this.supabase
          .from('businesses')
          .select('id, bot_code')
          .eq('id', detection.businessId)
          .single();
        if (biz) {
          await this.handleMessage(from, biz.bot_code || 'Hi', messageType, destinationPhone, biz.id, undefined, undefined, 'fuzzy', undefined, true);
          return;
        }
      }

      if (detection.suggestions && detection.suggestions.length > 0) {
        if (session && !sharedConversation) await this.deactivateSession(session.id);
        if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
        const picker = await this.createNullBizSuggestionSession(from, null,
          await this.navigationChannelData(from, destinationPhone, { suggestions: detection.suggestions }));
        if (!picker) {
          await this.sendPlatformText(from, 'Business selection could not be saved. Please try again.');
          return;
        }
        const choices = picker.session_data.suggestions as { id: string; name: string; bot_code: string }[];
        if (choices.length <= 3) {
          await this.sendPlatformButtons(from, 'Which business did you mean?',
            choices.map((s, i) => ({ id: `biz_${i}`, title: truncTitle(s.name) })));
        } else {
          const list = choices.map((s, i) => `${i + 1}. *${s.name}*`).join('\n');
          await this.sendPlatformText(from, `Which business did you mean?\n\n${list}\n\nReply with the number to select.`);
        }
        return;
      }

      // No match. Inside an active business flow (including free-text steps): fall through
      // so the flow handles "connect/switch <text>" as normal input.
      if (session?.business_id) {
        // Do NOT deactivate, do NOT reply — let the flow process the full text.
        // Fall through to restart/escape-hatch/flow-executor handling below.
      } else {
        // Outside a business flow (e.g., directory_search or no session at all):
        // run a directory search with the keyword, then persist via CAS-safe helper.
        if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
        const dirSend = this.buildDirectorySend();
        const searchData = await handleDirectorySearch(
          this.supabase, dirSend, from, keyword,
          sharedConversation ? await this.sharedChannelCountry(sharedConversation.channelId) : null,
          directoryLanguage(session?.session_data),
        );
        if (!searchData) return; // rate-limited or unavailable — reply already sent, preserve existing session
        if (searchData._directory_enter) {
          return this.enterExactDirectoryMatch(from, messageType, destinationPhone, searchData._directory_enter, session, sharedConversation);
        }
        // CAS-safe session persist: UPDATE existing active null-biz session or INSERT fresh.
        // On 23505 retry via CAS-UPDATE. Never silent on collision.
        const connectProfile = await getProfile();
        const connectDirSess = await this.createDirectorySession(
          from, connectProfile?.id || null, 'directory_results',
          await this.navigationChannelData(from, destinationPhone, { ...searchData }),
        );
        if (!connectDirSess) {
          logger.warn('[BOT] createDirectorySession(connect-fallback) failed — session not persisted after search');
          Sentry.captureException(new Error('createDirectorySession failed in connect/switch fallback'));
        }
        return;
      }
    }

    // #1072: an explicit search ("search …", "find …", "salons in Lekki") typed on a
    // shared-number business menu goes to the directory, not to menu matching.
    // Dedicated numbers never leave their business; real menu choices are unchanged.
    if (!sharedVoice && session?.business_id && session.current_step === 'select_capability' && sharedConversation
      && !preResolvedBusinessId && !this.directorySearchRedispatched
      && messageType !== 'button' && messageType !== 'list') {
      const directoryText = explicitDirectorySearch(text);
      if (directoryText) {
        this.directorySearchRedispatched = true;
        this.redirectedDirectoryLang = directoryLanguage(session.session_data);
        await this.deactivateSession(session.id);
        return this.handleMessage(from, directoryText, messageType, destinationPhone);
      }
    }

    // Check for restart keywords (skip on free-text steps)
    const currentStep = session?.current_step || '';
    const isChatStep = currentStep === 'chat_handoff' || currentStep === 'chat_start';
    const isFreeTextStep = isChatStep || ['collect_name', 'collect_other_name', 'collect_email', 'special_requests', 'review_text', 'enter_amount', 'collect_address', 'select_business_suggestion', 'directory_search', 'directory_results', 'enter_referral_code', 'collect_pickup_address', 'collect_dropoff_address', 'collect_package_description', 'collect_venue', 'enter_promo_code'].includes(currentStep);

    // Detect greetings and booking intent for restart detection (without detectIntent)
    const normalizedForRestart = text.toLowerCase().trim();
    const isGreetingText = isRestartGreeting(normalizedForRestart);
    const isBookingText = /\b(book|reserve|table|reservation|appointment|order|buy|ticket|pay|donate)\b/i.test(normalizedForRestart);

    // Also treat bot codes as restarts so users can switch businesses mid-session
    let isBotCodeRestart = false;
    let explicitRestartBusinessId: string | null = null;
    // A scanned giving-category link ("CODE:giving:ref") restarts like its bot code,
    // also from a free-text step such as the amount prompt (not from live chat).
    const givingLinkText = merchantEntry?.givingRef && merchantEntry.botCode ? { botCode: merchantEntry.botCode, ref: merchantEntry.givingRef } : this.dedicatedVoiceDelivery ? null : parseGivingCategoryPrefill(text);
    const restartCodeText = givingLinkText ? givingLinkText.botCode : text.trim();
    if (!this.dedicatedVoiceDelivery && (!isFreeTextStep || (givingLinkText && !isChatStep)) && session && !isAwaitingCardPin(session) && /^[a-z0-9-]{2,30}$/i.test(restartCodeText)) {
      const potentialCode = restartCodeText.toLowerCase();
      const { data: codeMatch } = await this.supabase
        .from('businesses')
        .select('id')
        .ilike('bot_code', potentialCode)
        .eq('status', 'active')
        .maybeSingle();
      if (codeMatch) { isBotCodeRestart = true; explicitRestartBusinessId = codeMatch.id; }
    }

    // Don't treat booking intent as a restart when user is already mid-flow
    // (e.g. typing "Haircut" at select_service step — they're already booking)
    // Also don't restart from select_capability when the text has rich booking intent
    // (e.g. "book appointment for friday at 2pm" should fast-track, not restart)
    const isAtCapabilitySelect = !!session?.business_id && currentStep === 'select_capability';
    const hasRichBookingIntent = isBookingText && /\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}\s*(am|pm)|morning|afternoon|evening|next\s+week)\b/i.test(normalizedForRestart);
    const hasRichPaymentIntent = /\b(pay\s*tithe|pay\s*offering|give\s*tithe|give\s*offering|donate|sadaqah|zakat|sow\s*seed)\b/i.test(normalizedForRestart)
      || (/\b(pay|tithe|offering|donate|give|sow)\b/i.test(normalizedForRestart) && /\d{3,}/.test(normalizedForRestart));
    const hasRichOrderIntent = /\b(order|buy)\b/i.test(normalizedForRestart) && /\b(\d+\s+\w|reorder|same\s+again|\w+\s+\w+)\b/i.test(normalizedForRestart)
      || /\b(reorder|same\s+again)\b/i.test(normalizedForRestart)
      || (/\b(order|buy)\b/i.test(normalizedForRestart) && normalizedForRestart.split(/\s+/).length >= 2 && !isOrdersQuery(text));
    const hasRichIntent = hasRichBookingIntent || hasRichPaymentIntent || hasRichOrderIntent;
    const isMidFlow = !!session?.business_id && !!currentStep && currentStep !== 'greeting' && currentStep !== 'select_capability'
      || (isAtCapabilitySelect && hasRichIntent);
    // Bare action words ("pay", "order", "book") should NOT restart — they should route to capability selection
    const isBareActionWord = /^(pay|order|buy|book|ticket|donate|give|reserve)$/i.test(text);
    const isRestart = !sharedVoice && (!isFreeTextStep && (
      /^(start|restart)$/i.test(text) ||
      isGreetingText ||
      (!isMidFlow && isBookingText && !isBareActionWord) ||
      isBotCodeRestart
    )
    // Allow greetings to trigger restart even at free-text steps (not chat) — prevents "Hi" being saved as a name
    || (isFreeTextStep && !isChatStep && (isGreetingText || (!!givingLinkText && isBotCodeRestart))));

    // Mid-flow greeting: ask for confirmation before resetting
    if (session && isMidFlow && isRestart && isGreetingText && !isBotCodeRestart) {
      // Check if user already confirmed restart
      if (session.session_data._restart_pending) {
        // They confirmed — fall through to restart logic below
      } else {
        // First time — ask for confirmation
        await this.supabase.from('bot_sessions')
          .update({ session_data: { ...session.session_data, _restart_pending: true } })
          .eq('id', session.id);
        await this.messageSender.sendButtons({
          to: from,
          body: 'You have an active session. Do you want to start over?',
          buttons: [
            { id: 'restart_yes', title: 'Yes, start over' },
            { id: 'restart_no', title: 'No, continue' },
          ],
        });
        return;
      }
    }

    // Handle restart confirmation response
    if (!sharedVoice && session && session.session_data._restart_pending) {
      if (text === 'restart_no') {
        delete session.session_data._restart_pending;
        await this.supabase.from('bot_sessions')
          .update({ session_data: session.session_data })
          .eq('id', session.id);
        // Re-show the current step prompt with business context
        let biz = null;
        if (session.business_id) {
          const { data } = await this.supabase.from('businesses')
            .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, country_code, is_whitelabel, payment_gateway')
            .eq('id', session.business_id).single();
          biz = data;
        }
        const _restartNoOv = session.business_id ? await getOverrides(session.business_id) : emptyOverrides;
        await runWithTranslationOverrides(_restartNoOv, () =>
          this.flowExecutor.execute(from, '', session as unknown as BotSession, biz, mediaUrl, messageType)
        );
        return;
      }
      if (text === 'restart_yes') {
        // Confirmed restart — deactivate current session and restart fresh
        delete session.session_data._restart_pending;
        // ACC-204 R4: Read provenance BEFORE deactivating (session still available)
        const restartProvenance = deriveReentryProvenance(session.session_data?.biz_resolution as string | undefined);
        await this.deactivateSession(session.id);
        // Restart with the same business context
        const restartBizId = session.business_id || null;
        if (restartBizId) {
          const { data: restartBiz } = await this.supabase
            .from('businesses')
            .select('bot_code')
            .eq('id', restartBizId)
            .single();
          // ACC-204 R4: Carry forward original provenance — prevents fuzzy->restart trust laundering
          await this.handleMessage(from, restartBiz?.bot_code || 'Hi', messageType, destinationPhone, restartBizId, undefined, undefined, restartProvenance, undefined, true);
        } else {
          await this.handleMessage(from, 'Hi', messageType, destinationPhone);
        }
        return;
      } else {
        // Unrecognized response to restart prompt — clear flag, continue current flow
        delete session.session_data._restart_pending;
        await this.supabase.from('bot_sessions')
          .update({ session_data: session.session_data })
          .eq('id', session.id);
        // Re-execute current step with the user's input
        let biz = null;
        if (session.business_id) {
          const { data } = await this.supabase.from('businesses')
            .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, country_code, is_whitelabel, payment_gateway')
            .eq('id', session.business_id).single();
          biz = data;
        }
        const _restartElseOv = session.business_id ? await getOverrides(session.business_id) : emptyOverrides;
        await runWithTranslationOverrides(_restartElseOv, () => {
          if (messageType === 'audio' && text.length > 0 && this.dedicatedVoiceDelivery?.text === text
              && this.dedicatedVoiceDelivery.businessId === session?.business_id && biz?.id === session?.business_id) {
            return this.flowExecutor.execute(from, text, session as unknown as BotSession, biz, mediaUrl, messageType, undefined, undefined, true);
          }
          return this.flowExecutor.execute(from, text, session as unknown as BotSession, biz, mediaUrl, messageType);
        });
        return;
      }
    }

    // ── F4: PIN step precedence — must run BEFORE save card command interceptor ──
    // If the customer is currently in a security-sensitive PIN step, route there
    // BEFORE evaluating global save/remove commands to prevent hijacking.
    const _pinStep = session?.current_step;
    if (_pinStep === 'save_card_pin' || _pinStep === 'verify_card_pin') {
      await _handleCardPinStep(this.supabase, this.sendText.bind(this), from, session!, text,
        async (msg) => { await this.messageSender.sendButtons(msg); });
      return;
    }
    if (_pinStep === 'replace_card_pin') {
      const { handleReplacementPinStep } = await import('./handlers/saved-cards');
      await handleReplacementPinStep(this.supabase, this.sendText.bind(this), from, session!, text);
      return;
    }
    // #1065: a Stripe activation "Not now" tap that arrives after its PIN step has
    // ended (already cancelled, saved, expired, or another step) is a no-op.
    if (text.trim().startsWith(STRIPE_PIN_NOT_NOW_PREFIX)) return;

    // ── Button-based saved-card offer actions ──
    // Intercept save_card_accept/decline and replace_card_accept/decline button taps.
    const _scTrimmed = text.trim();
    const _scButtonMatch = _scTrimmed.match(/^(save_card_accept|save_card_decline|replace_card_accept|replace_card_decline):(.+)$/);
    if (_scButtonMatch) {
      const actionMap: Record<string, 'save_accept' | 'save_decline' | 'replace_accept' | 'replace_decline'> = {
        save_card_accept: 'save_accept', save_card_decline: 'save_decline',
        replace_card_accept: 'replace_accept', replace_card_decline: 'replace_decline',
      };
      const action = actionMap[_scButtonMatch[1]];
      const paymentId = _scButtonMatch[2];
      if (action && paymentId) {
        const { handleSavedCardOfferAction } = await import('@/lib/payments/saved-card-offer');
        await handleSavedCardOfferAction(
          this.supabase,
          this.sendText.bind(this),
          from,
          session,
          action,
          paymentId,
          (businessId) => this.messageSender.bindBusiness?.(businessId),
          async (msg) => { await this.messageSender.sendButtons(msg); },
          _scChooseChat,
        );
        return;
      }
    }

    // ── Post-decline saved-card navigation buttons ──
    // Pre-verification already passed if we reach here with a nav match.
    const _scNavMatch = text.trim().match(/^(savedcard_menu|savedcard_done):(.+)$/);
    if (_scNavMatch) {
      const navAction = _scNavMatch[1];
      const navPaymentId = _scNavMatch[2];
      const _scNavBizId = _scVerifiedBizId!;

      if (navAction === 'savedcard_done') {
        // Bind the verified business before sending — required for S-1 guard
        if (!_scNavBizId) return; // No business known — cannot send business-scoped message
        if (this.messageSender.boundBusinessId !== _scNavBizId) {
          this.messageSender.bindBusiness?.(_scNavBizId);
        }
        if (session) await this.deactivateSession(session.id);
        const lang = (session?.session_data as Record<string, unknown> | undefined)?._detected_language as string || 'en';
        const { getFlowCopy } = await import('@/lib/bot/flows/flow-localization');
        try {
          await this.sendText(from, getFlowCopy(lang, 'savedcard.session_done'));
        } catch {
          // Business send failed (suspended, ambiguous, etc.) — log and stop. Never retry or switch scope.
          logger.warn('[SAVED-CARD-NAV] Done goodbye send failed', { paymentId: navPaymentId });
        }
        return;
      }

      if (navAction === 'savedcard_menu') {
        // FIX #3: Show the business's capability menu
        const bizId = _scNavBizId || session?.business_id;
        if (!bizId) return; // No business — silently consume
        // Only bind if not already bound to this business
        if (this.messageSender.boundBusinessId !== bizId) {
          this.messageSender.bindBusiness?.(bizId);
        }
        const { data: biz } = await this.supabase.from('businesses')
          .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, country_code, is_whitelabel, payment_gateway, wa_method, bot_code, status, messaging_suspended, assigned_channel_id')
          .eq('id', bizId).single();
        if (!biz) return; // Business not found — silently consume
        if (biz.wa_method) this.waMethods.set(bizId, biz.wa_method);

        // FIX #3: Only execute if session exists AND CAS succeeds. No null→BotSession cast.
        // Own number: opened like "View Options" of that shop, so a moved shop's 24-hour chat does not get its taps.
        // Only a shop that can be chosen here, and not at a card step. Any other, as always, below; but not a
        // menu while the 24-hour chat is open, which would get its taps: refused as in any open chat.
        if (!session && sharedConversation?.moved) {
          if (biz.bot_code && biz.status === 'active' && !biz.messaging_suspended && biz.wa_method === 'shared'
            && biz.assigned_channel_id === sharedConversation.channelId && !(await this.atCardStep(from, bizId))) {
            return this.enterExactDirectoryMatch(from, messageType, destinationPhone,
              { businessId: bizId, botCode: biz.bot_code }, null, sharedConversation, 'returning_customer');
          }
          if (sharedConversation.session && biz.status === 'active') {
            if (biz.wa_method !== 'shared') await this.answerIfShopMoved(from, bizId);
            return;
          }
        }
        if (!session) {
          // No session — redirect to normal session-creation path via handleMessage('Hi').
          // Pass 'returning_customer' provenance: the customer verified payment ownership for
          // this business but has no active session. 'returning_customer' is NOT in
          // TRUSTED_PROVENANCES so promo-only branches are correctly denied.
          return this.handleMessage(from, 'Hi', messageType, destinationPhone, bizId, undefined, undefined, 'returning_customer', undefined, true);
        }
        const newData = { ...session.session_data, active_capability: undefined };
        // The earlier booking's question answers stay with that booking
        const { clearPreBookingQuestionState } = await import('./flows/shared/capability-transition');
        clearPreBookingQuestionState(newData);
        const casParams: Record<string, unknown> = {
          p_session_id: session.id,
          p_expected_version: session.version ?? 0,
          p_current_step: 'select_capability',
          p_session_data: newData,
        };
        if (session.business_id !== bizId) {
          casParams.p_business_id = bizId;
        }
        const { data: casResult } = await this.supabase.rpc('update_session_cas', casParams);
        if (!casResult?.success) {
          logger.warn('[SAVED-CARD-NAV] Menu CAS failed', { paymentId: navPaymentId, reason: casResult?.reason });
          return;
        }
        session.current_step = 'select_capability';
        session.session_data = newData;
        session.version = casResult.version;

        const _menuOv = await getOverrides(bizId);
        await runWithTranslationOverrides(_menuOv, () =>
          this.flowExecutor.execute(from, '', session as BotSession, biz)
        );
        return;
      }
    }

    // ── First-class saved-card commands (manual fallback) ──
    // Must run BEFORE no-session/new-session greeting path and before keyword routing.
    // Works with session === null (handleSaveCard derives business from recent payment).
    // PIN steps handled above and take precedence.
    if (/^save\s+(my\s+)?card$/i.test(_scTrimmed)) {
      const { handleSaveCard } = await import('./handlers/saved-cards');
      const { phonePair } = await import('@/lib/utils/phone');
      const { withPlus, withoutPlus } = phonePair(from);
      await handleSaveCard(
        this.supabase,
        this.sendText.bind(this),
        from,
        session,
        async () => {
          const { data: profile } = await this.supabase.from('profiles').select('id')
            .or(`phone.eq.${withPlus},phone.eq.${withoutPlus}`).limit(1).maybeSingle();
          return profile || null;
        },
        (businessId) => this.messageSender.bindBusiness?.(businessId),
        // Only a payment at the shop whose chat is open (Owner 2026-12-01).
        session?.business_id || preResolvedBusinessId || null,
        _scChooseChat,
      );
      return;
    }
    if (/^(remove|delete)\s+(my\s+)?card$/i.test(_scTrimmed)) {
      const { handleRemoveCard } = await import('./handlers/saved-cards');
      await handleRemoveCard(this.supabase, this.sendText.bind(this), from, session);
      return;
    }

    // Typed "updates" before any business is chosen (shared number): ask the
    // customer to choose one first (#591 Q6). A business whose code is
    // "updates" still wins, as it does for a customer already in a chat.
    if (isUpdatesKeyword(text) && !session?.business_id && !preResolvedBusinessId && !isFreeTextStep && !isRestart) {
      const isBusinessCode = !session && /^[a-z0-9-]{2,30}$/i.test(text.trim())
        && !!(await this.supabase.from('businesses').select('id')
          .ilike('bot_code', text.trim().toLowerCase()).eq('status', 'active').maybeSingle()).data;
      if (!isBusinessCode) {
        const lang = (session?.session_data?._detected_language as string | undefined) || undefined;
        await this.sendPlatformText(from, getFlowCopy(lang, 'updates.choose_business'));
        return;
      }
    }

    if (!session || isRestart) {
      logger.debug('[BOT] New/restart session. hasSession:', !!session, 'isRestart:', isRestart);
      // Remember the business from the session being restarted — prevents country
      // filter from dropping it (e.g. NG business accessed via US shared number)
      const switchingBusiness = !!sharedConversation && !!explicitRestartBusinessId && explicitRestartBusinessId !== session?.business_id;
      const restartBusinessId = isRestart && !switchingBusiness && session?.business_id ? session.business_id : null;
      if (session && !switchingBusiness) {
        await this.deactivateSession(session.id);
      }
      if (switchingBusiness) session = null;

      _bmark('session_resolved');
      // Determine standalone business
      let businessId: string | null = friendlyTarget || preResolvedBusinessId || restartBusinessId || null;
      // ACC-180: Track HOW business was resolved — trusted sources only authorize first-message promo
      type BizResolution = 'pre_resolved' | 'dedicated_number' | 'bot_code' | 'fuzzy' | 'returning_customer' | null;
      // ACC-204 Blocker 1 R4: Provenance derivation — three sources in priority order:
      // 1. _internalProvenance: Recursive call carrying forward original provenance (prevents laundering)
      // 2. preResolvedBusinessId WITHOUT _internalProvenance: Webhook entry = authoritative 'pre_resolved'
      // 3. restartProvenance: Restart path carries forward persisted biz_resolution from session
      const restartProvenance = restartBusinessId
        ? deriveReentryProvenance(session?.session_data?.biz_resolution as string | undefined) || null
        : null;
      let bizResolution: BizResolution = merchantEntry ? 'fuzzy' : _internalProvenance
        ? _internalProvenance as BizResolution  // Carry forward from recursive call — prevents laundering
        : preResolvedBusinessId ? 'pre_resolved'  // Webhook-supplied = authoritative
        : (restartProvenance as BizResolution) || null;
      logger.debug('[BOT] preResolvedBusinessId:', preResolvedBusinessId, '_internalProvenance:', _internalProvenance);

      // ── #219 Block A: ALWAYS resolve inbound channel identity from destinationPhone ──
      // Channel identity (which WhatsApp number the customer messaged) is independent of
      // business routing. This must run even when businessId is already known from a
      // restart/returning-customer path, so post-payment confirmation can use the exact
      // originating channel instead of falling back to business-country resolution.
      let sharedNumberCountry: string | null = null;
      let inboundChannelId: string | null = null;
      let onSharedNumber = false;
      if (destinationPhone) {
        const { data: inboundChannel } = await this.supabase
          .from('whatsapp_channels')
          .select('id, country_code, channel_type, business_id')
          .eq('phone_number_id', destinationPhone)
          .eq('is_active', true)
          .maybeSingle();
        if (inboundChannel) {
          inboundChannelId = inboundChannel.id;
          if (inboundChannel.channel_type === 'shared') {
            onSharedNumber = true;
            sharedNumberCountry = inboundChannel.country_code;
            logger.debug('[BOT] Shared number country:', sharedNumberCountry, 'channel:', inboundChannelId);
          } else if (inboundChannel.channel_type === 'dedicated' && inboundChannel.business_id) {
            // Source-aware dedicated-channel conflict resolution (#219)
            if (businessId && businessId !== inboundChannel.business_id) {
              if (bizResolution === 'pre_resolved') {
                // preResolvedBusinessId conflicts with dedicated channel — system integrity error.
                // Both come from the same webhook channel resolution; this should never happen.
                // Fail closed: terminate without creating any session or customer interaction.
                logger.error('[BOT] INTEGRITY: preResolved/dedicated channel business conflict — terminating', {
                  preResolved: businessId, channelBiz: inboundChannel.business_id, channelId: inboundChannel.id,
                });
                return;
              }
              // Stale restart business vs current dedicated channel — dedicated channel is stronger authority.
              // Discard the stale restart binding and route to the dedicated channel's business.
              logger.info('[BOT] Restart/dedicated channel conflict — dedicated channel wins', {
                staleRestart: businessId, channelBiz: inboundChannel.business_id, channelId: inboundChannel.id,
              });
              businessId = inboundChannel.business_id;
              bizResolution = 'dedicated_number';
            }
          }
        }
      }

      // ── #219 Block B: Resolve business from destinationPhone only if not already known ──
      if (!businessId && destinationPhone) {
        // Dedicated numbers resolve through whatsapp_channels (Block A above).
        // businesses has no whatsapp_phone_number_id column, so the old lookup
        // here always failed and found nothing; it was removed (bot latency 2026-11-19).
        // Shared channel: already resolved in Block A — just need country for scoping
        if (!sharedNumberCountry) {
          const { data: channel } = await this.supabase
            .from('whatsapp_channels')
            .select('country_code')
            .eq('phone_number_id', destinationPhone)
            .eq('channel_type', 'shared')
            .eq('is_active', true)
            .maybeSingle();
          if (channel) sharedNumberCountry = channel.country_code;
        }
      }

      // A next-steps button tapped after its chat expired (Owner bug 2026-11-18) is
      // navigation, never a business search for its own label. Go back to the business
      // the button names when it is one of this customer's businesses; otherwise offer
      // the businesses they used before (the "home" picker).
      if (!businessId && isNextStepsNavigation(text)) {
        return this.resumeStaleNextSteps(text, from, messageType, destinationPhone, viewOptionsTap?.businessId,
          (await getProfile())?.id || null, null, sharedConversation, viewOptionsTap?.historyKind);
      }

      // Bot code routing + profile lookup in parallel (independent queries)
      let pendingSuggestions: { id: string; name: string; bot_code: string }[] | undefined;
      let isCategoryMatch = false;
      const detectionPromise = !businessId
        ? this.detectBotCodeWithSuggestions(text, from, sharedNumberCountry)
        : Promise.resolve(null);
      const profilePromise = getProfile();

      const [detection, profile] = await Promise.all([detectionPromise, profilePromise]);

      let deepLinkCapability: string | undefined = merchantEntry?.capability ?? undefined;
      // The whole message is the business code ("TESTBIZ"): a selection, nothing for the AI to read.
      let textIsBareBotCode = false;
      if (detection) {
        // #266 R1/R2: Only exact bot_code match may bind directly
        if (detection.authority === 'exact' && detection.businessId) {
          businessId = detection.businessId;
          textIsBareBotCode = !detection.deepLinkCapability && /^[a-z0-9-]{2,30}$/i.test(text.trim());
          if (!bizResolution) bizResolution = 'fuzzy'; // ACC-180: still not trusted for first-message promo
        } else {
          // Suggestion-only: do NOT bind businessId — feed to picker instead
          businessId = null;
        }
        pendingSuggestions = detection.suggestions;
        isCategoryMatch = detection.isCategory || false;
        deepLinkCapability = detection.deepLinkCapability;
        logger.debug('[BOT] detectBotCode("' + text + '") → authority:', detection.authority, 'biz:', businessId, 'suggestions:', pendingSuggestions?.length || 0, 'category:', isCategoryMatch);
      }

      // A category or area search ("salon in Lekki") is answered by the directory search
      // below as labelled results, not by the close-name picker (Owner decision 2026-11-13).
      if (!businessId && pendingSuggestions && pendingSuggestions.length > 0
        && (isCategoryMatch || parseDirectoryQuery(text, sharedNumberCountry).locationText)) {
        pendingSuggestions = undefined;
      }

      // #1072: one directory-eligible business's exact name (case/space-insensitive)
      // opens it directly instead of "No exact match … this name is close".
      if (!businessId && pendingSuggestions && pendingSuggestions.length > 0 && !isCategoryMatch) {
        const exactNames = exactNameMayEnter(text, sharedNumberCountry)
          ? pendingSuggestions.filter(s => s.bot_code && sameBusinessName(s.name, text)) : [];
        if (exactNames.length === 1 && await exactNamePickAllowed(this.supabase, exactNames[0].id, sharedNumberCountry)) {
          return this.enterExactDirectoryMatch(from, messageType, destinationPhone,
            { businessId: exactNames[0].id, botCode: exactNames[0].bot_code }, session, sharedConversation);
        }
      }

      // Close name matches — search results come first; businesses the
      // customer used before follow in a separate message labelled as past (Owner
      // decision 2026-11-13). #266 R1: history is a labelled pick list, never tenant authority.
      if (!businessId && pendingSuggestions && pendingSuggestions.length > 0) {
        const matchIds = new Set(pendingSuggestions.map(s => s.id));
        const pastBusinesses = (await this.findReturningCustomerBusinesses(from, profile?.id || null, sharedNumberCountry))
          .filter(b => !matchIds.has(b.id)).slice(0, 3);
        const sugSession = await this.createNullBizSuggestionSession(
          from, profile?.id || null,
          { suggestions: [...pendingSuggestions, ...pastBusinesses], isCategory: isCategoryMatch,
            _search_match_count: pendingSuggestions.length, _search_query: text,
            ...(inboundChannelId ? { _inbound_channel_id: inboundChannelId } : {}),
            ...(sharedConversation ? { _conversation_version: sharedConversation.version } : {}),
          },
        );

        if (sugSession) {
          // Always use the session's persisted suggestions for button payloads.
          // The helper may return a recovered/renewed session whose persisted
          // session_data.suggestions differs from the locally-generated array;
          // using persisted data ensures biz_0 resolves to the button the user saw.
          const persisted = (sugSession.session_data?.suggestions as Array<{ id: string; name: string; bot_code: string }>) || [];
          const persistedIsCategory = sugSession.session_data?.isCategory as boolean | undefined;
          if (persisted.length === 0) {
            if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
            await this.sendPlatformText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
            return;
          }
          // Stored list = search matches first, then past businesses. A session without the
          // count (recovered from before this change) is all matches.
          const storedCount = sugSession.session_data?._search_match_count;
          const matchCount = typeof storedCount === 'number' && storedCount > 0 && storedCount <= persisted.length
            ? storedCount : persisted.length;
          const matches = persisted.slice(0, matchCount);
          const headerText = persistedIsCategory
            ? `Here are some businesses that might help:`
            : closeMatchesHeader(String(sugSession.session_data?._search_query ?? text), matches.length);

          if (matches.length <= 3) {
            // Use buttons (platform-scoped: pre-business discovery)
            await this.sendPlatformButtons(from, headerText,
              matches.map((s, i) => ({ id: `biz_${i}`, title: truncTitle(s.name) })));
          } else {
            // Fallback to numbered list as text (platform-scoped: pre-business discovery)
            const list = matches.map((s, i) => `${i + 1}. *${s.name}*`).join('\n');
            await this.sendPlatformText(from, `${headerText}\n\n${list}\n\nReply with the number to select.`);
          }
          await sendPastBusinesses(this.buildDirectorySend(), from, persisted.slice(matchCount), matchCount);
          return;
        } else {
          // Helper failed — send platform error and stop; never fall through to generic session creation
          if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
          await this.sendPlatformText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
          return;
        }
      }

      // Load business info
      let business: BusinessRecord | null = null;
      let usesVisitAutomation = false;
      if (businessId) {
        const { data: biz } = await this.supabase
          .from('businesses')
          // VISIT_AUTOMATION_EMBED: the shop's rule and sequence triggers, read in this same call
          // so the visit triggers below cost no extra database read (Owner Q1, 2026-12-14).
          .select(`id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway, is_whitelabel, status, messaging_suspended, bot_code, wa_method, assigned_channel_id, whatsapp_channel_id, ${VISIT_AUTOMATION_EMBED}`)
          .eq('id', businessId)
          .single();
        usesVisitAutomation = shopUsesVisitAutomation(biz as Parameters<typeof shopUsesVisitAutomation>[0]);
        if (merchantEntry && (!biz || this.inboundChannel?.id !== inboundChannelId
          || (onSharedNumber ? biz.wa_method !== 'shared' || biz.assigned_channel_id !== inboundChannelId
            : this.inboundChannel?.business_id !== biz.id || (biz.assigned_channel_id || biz.whatsapp_channel_id) !== inboundChannelId))) return;
        // Reject suspended/deactivated businesses
        if (biz && (biz as Record<string, unknown>).status !== 'active') {
          await this.sendPlatformText(from, 'This business is currently unavailable. Please try again later.');
          return;
        }
        // Check if phone is blocked by admin (table-based + legacy metadata fallback)
        if (biz && await this.isBlockedByShop(from, biz)) {
          return; // Silently drop — blocked users get no response
        }
        // #1083: a messaging-suspended business gets the same plain reply (blocked
        // phones above stay silent), but only from a tenantless shared Waaiio sender.
        // On the business's own number (bound sender or dedicated-number lookup) the
        // S-1 hard stop stays silent.
        if (biz && (biz as Record<string, unknown>).messaging_suspended === true) {
          if (!this.messageSender.boundBusinessId && bizResolution !== 'dedicated_number') {
            await this.sendPlatformText(from, 'This business is currently unavailable. Please try again later.');
          }
          return;
        }
        // Own number: before any session exists and before the shop is bound to the sender.
        if (biz && onSharedNumber && await this.answerMovedShop(from, biz as unknown as MovedShop)) return;
        business = biz as BusinessRecord | null;
      }

      // S-1 (#256): Bind resolved business to sender for hard-stop guard.
      // After this point, ALL sends (including platform-scoped) check the guard.
      if (businessId && this.messageSender.bindBusiness) {
        this.messageSender.bindBusiness(businessId);
      }

      // Load capabilities + WhatsApp config + tier limits in parallel (all only need businessId)
      let capabilities: CapabilityId[] = [];
      let waConfig: import('./standalone.service').WhatsAppConfigBundle | null = null;
      let tierInfo: import('./standalone.service').TierCheckResult | null = null;
      if (business) {
        const [capResult, overrideRows, config, tier] = await Promise.all([
          getConfiguredCapabilities(this.supabase, business.id),
          this.supabase.from('capability_overrides').select('capability').eq('business_id', business.id),
          this.standaloneService.loadWhatsAppConfigBundle(business.id),
          this.standaloneService.checkTierLimitsFromBusiness(business.id, business.subscription_tier, business.is_whitelabel),
        ]);

        if (!capResult.ok || (merchantEntry && overrideRows.error)) {
          // DB read error — fail closed, do not expose any capabilities
          await this.sendText(from, 'We\'re experiencing a temporary issue. Please try again shortly.');
          return;
        }

        const overrides = overrideRows.error
          ? [] // fail closed on override read error
          : (overrideRows.data || []).map((r: { capability: string }) => r.capability);

        // Feature-trial clock (set at sign-up, M525); independent of the messaging credit
        const featureTrialEndsAt = await resolveFeatureTrialEndsAt(this.supabase, business.id);
        // S10: per-country tier map (inert until plan_features is set; else the built-in constant).
        // Authoritative: this drives the new-conversation bot menu/routing capability set.
        const tierRequirements = await getResolvedTierRequirements(business.country_code, { useServiceClient: true });
        const policyResult = resolveEffectiveCaps({
          configuredCapabilities: withLegacyPublicCapabilities(capResult.rows, getLegacyDefaultCapabilities(business.category)),
          overrides,
          tier: business.subscription_tier,
          trialEndsAt: featureTrialEndsAt,
          tierRequirements,
        });
        // Verify application routing is introduced only in the later approved PR.
        capabilities = await resolveCustomerBotCapabilities(this.supabase, policyResult.effective);
        waConfig = config;
        tierInfo = tier;
      }

      // Giving-category link ("CODE:giving:ref") for THIS business — the code must be
      // this business's own bot code, so a link never selects another business's
      // category. A valid active category is preselected below; an unknown, inactive
      // or deleted one leaves the normal giving menu.
      let givingLinkApplies = false;
      let givingLinkCategory: { id: string; name: string } | null = null;
      const businessBotCode = String((business as unknown as { bot_code?: string | null } | null)?.bot_code || '');
      if (business && givingLinkText && businessBotCode
          && givingLinkText.botCode.toLowerCase() === businessBotCode.toLowerCase()
          && capabilities.includes('giving')) {
        givingLinkApplies = true;
        if (!deepLinkCapability) deepLinkCapability = 'giving';
        givingLinkCategory = await resolveGivingCategoryRef(this.supabase, business.id, givingLinkText.ref);
      }

      // #524: A customer-wide response preference is presentation state only.
      // Read it after #266 has authoritatively bound the business, then re-check it
      // against this business's live entitlement and the production certification
      // boundary. It must never participate in tenant resolution above.
      let rememberedLanguageOffer: string | null = null;
      let hasRememberedLanguage = false;
      // Owner 2026-11-29: the language this customer last chose AT THIS
      // business (picker, menu row or a confirmed switch) wins over the
      // customer-wide preference, so a switch sticks on the next visit.
      let businessSavedLanguage: string | null = null;
      if (business) {
        const savedPhone = from.startsWith('+') ? from : '+' + from;
        const { data: savedRow } = await this.supabase
          .from('customer_profiles')
          .select('preferred_language')
          .eq('business_id', business.id)
          .eq('phone', savedPhone)
          .maybeSingle();
        const saved = savedRow?.preferred_language as string | null | undefined;
        if (saved) {
          const savedOffered = offeredLanguages(getEffectiveLanguages(
            business.subscription_tier,
            await this.aiConfig.languages(business.id),
          ));
          if (savedOffered.includes(saved)) {
            businessSavedLanguage = saved;
            hasRememberedLanguage = true;
          }
        }
      }
      if (business && profile?.id && !businessSavedLanguage) {
        const {
          readPreferredResponseLanguage,
          resolveEffectiveResponseLanguage,
        } = await import('./language-preference');
        // The preference helper accepts only its narrow profiles-query surface;
        // the runtime Supabase client implements that surface.
        const rememberedLanguage = await readPreferredResponseLanguage(this.supabase as never, profile.id);
        if (rememberedLanguage) {
          hasRememberedLanguage = true;
          const configuredLanguages = await this.aiConfig.languages(business.id);
          const rememberedEntitlement = getEffectiveLanguages(
            business.subscription_tier,
            configuredLanguages,
          );
          const { CERTIFIED_LANGUAGES } = await import('./language-policy');
          const rememberedResolution = resolveEffectiveResponseLanguage({
            rememberedLanguage,
            entitlement: rememberedEntitlement,
            certifiedLanguages: CERTIFIED_LANGUAGES,
          });
          // English is already the fail-closed response language and needs no offer.
          // A non-English remembered value is offered once; it is not activated here.
          if (rememberedResolution.shouldOfferRemembered
              && rememberedResolution.language !== 'en') {
            rememberedLanguageOffer = rememberedResolution.language;
          }
        }
      }

      // ACC-180: First-message promo verification for trusted business context.
      // Evaluated AFTER business/block/capability/tier checks, BEFORE canonical semantic routing.
      // Only trusted resolution sources (pre_resolved, dedicated_number, restart) may claim.
      // If handled, sets flag to skip CAS-004 and greeting/flow — but the SAME canonical
      // session creation path runs to preserve all lifecycle invariants.
      // ACC-204 Blocker 1: 'restart' removed — restart now carries original provenance.
      const PROMO_TRUSTED_SOURCES: ReadonlySet<string> = new Set(['pre_resolved', 'dedicated_number']);
      let promoHandledFirstMessage = false;
      if (!merchantEntry && !this.dedicatedVoiceDelivery && business && tierInfo?.allowed && bizResolution && PROMO_TRUSTED_SOURCES.has(bizResolution)
          && capabilities.includes('promo_verification' as CapabilityId) && text.length >= 4) {
        const promoResult = await _handlePromoVerification(
          this.supabase, this.sendText.bind(this), from, text,
          business.id, messageId, capabilities as string[],
          bizResolution, // ACC-204: trusted provenance for CLAIM/STATUS self-service
          messageType, // Interactive button/list replies are never promo codes
        );
        if (promoResult.handled) {
          promoHandledFirstMessage = true;
          // Continue to canonical session creation below — do NOT return here.
          // The flag skips CAS-004 semantic understanding and greeting/flow executor,
          // but the session is created through the same canonical path as normal messages.
        }
        // handled:false → continue normal flow unchanged
      }

      // Auto-reply: away message (outside hours) and instant reply (during hours)
      // Both gated on effective auto_reply capability entitlement (canonical resolver)
      // Both only fire on first contact (no active session) to avoid spam
      let friendlyAutoReply: string | null = null;
      if (!directFriendlyAction && business && capabilities.includes('auto_reply') && waConfig?.auto_reply_enabled && waConfig.business_hours
          && (!merchantEntry || !friendlyIdle)) {
        const isOpen = isWithinBusinessHours(
          waConfig.business_hours as BusinessHours,
          (waConfig.business_hours as BusinessHours).timezone,
        );
        if (!isOpen && !session) {
          // Outside business hours: send away message once, then continue the flow
          const _awayOv = business ? await getOverrides(business.id) : emptyOverrides;
          const { getFlowCopy: getFlowCopyAway } = await import('@/lib/bot/flows/flow-localization');
          const awayText = waConfig.away_message || runWithTranslationOverrides(_awayOv, () => getFlowCopyAway('en', 'greeting.away'));
          if (merchantEntry) friendlyAutoReply = awayText;
          else await this.sendText(from, awayText);
        } else if (isOpen && !session && waConfig.instant_reply_enabled && waConfig.instant_reply_message) {
          // P1-AUTO-1: During business hours, send instant acknowledgment on first contact
          if (merchantEntry) friendlyAutoReply = waConfig.instant_reply_message;
          else await this.sendText(from, waConfig.instant_reply_message);
        }
      }

      // ═══════════════════════════════════════════════════════════
      // CAS-004: Canonical first-message understanding pipeline.
      // language entitlement → canonical understanding (hybrid for paid tiers)
      // → confidence check → action routing → capability resolution → execute/clarify
      // ═══════════════════════════════════════════════════════════
      let canonicalResult: import('./canonical-understanding').CanonicalUnderstanding | null = null;
      let directCanonicalCap: string | null = null; // High-confidence direct routing target
      let canonicalActivatedLanguage: string | null = null; // Seamlessly activated language
      let forceCapabilityMenu = false; // CAS-004: confidence/semantic forces menu
      // Exact legacy action links already carry a validated capability; semantic inference must not override it.
      const hasExactDeepLink = detection?.authority === 'exact' && detection.businessId === business?.id && !!detection.deepLinkCapability;
      if (!merchantEntry && !hasExactDeepLink && business && text && text.length > 2 && !isRestart && !promoHandledFirstMessage && !givingLinkApplies) {
        try {
          const { understandCanonicalMessage } = await import('./canonical-understanding');
          canonicalResult = await understandCanonicalMessage({
            text, businessId: business.id, businessCategory: business.category,
            subscriptionTier: business.subscription_tier, supabase: this.supabase,
            loadConfiguredLanguages: bizId => this.aiConfig.languages(bizId),
            timezone: (waConfig?.business_hours as BusinessHours | undefined)?.timezone,
            skipLLM: textIsBareBotCode,
            verifiedVoiceTranscript: Boolean(this.dedicatedVoiceDelivery?.text),
          });

          if (this.dedicatedVoiceDelivery && (canonicalResult.requestedAction === 'manage_existing' || canonicalResult.requestedAction === 'read_history')) {
            await this.sendText(from, VOICE_PROTECTED_TEXT);
            return;
          }
          // Language blocked → accurate recovery and return
          if (canonicalResult.languageBlocked) {
            const langNames = canonicalResult.allowedLanguageNames || ['English'];
            await this.sendText(from, `This business currently supports ${langNames.join(' and ')}. Please send your message in ${langNames.length === 1 ? langNames[0] : 'one of those languages'}.`);
            return;
          }

          // Confidence check BEFORE any semantic action
          const convConfig = await this.aiConfig.conversationConfig(business.id);
          if (canonicalResult.confidence > 0 && canonicalResult.confidence < convConfig.clarificationThreshold) {
            // Below clarification threshold → force menu, no auto-route
            forceCapabilityMenu = true;
          } else if (canonicalResult.confidence >= convConfig.clarificationThreshold && canonicalResult.confidence < convConfig.autoRouteThreshold) {
            // Clarification band → force menu, no auto-route
            forceCapabilityMenu = true;
          } else if (canonicalResult.confidence >= convConfig.autoRouteThreshold) {
            // High confidence — eligible for action/capability routing

            // Non-CREATE_NEW action → dispatch to existing handlers
            if (canonicalResult.requestedAction && canonicalResult.requestedAction !== 'create_new' && canonicalResult.requestedAction !== 'navigation') {
              const { dispatchAction, sendActionRecovery } = await import('./action-dispatcher');
              const actionResult = await dispatchAction({
                supabase: this.supabase, messageSender: this.messageSender,
                flowExecutor: this.flowExecutor, from, businessId: business.id,
                businessName: business.name,
                sessionData: { business_id: businessId, business_name: business.name, business_category: business.category, capabilities },
                semanticFamily: canonicalResult.semanticFamily,
                requestedAction: canonicalResult.requestedAction,
                originalText: text,
              });
              if (actionResult.handled) return;
              await sendActionRecovery(this.messageSender, from, canonicalResult.requestedAction, actionResult.reason || 'no_handler');
              return;
            }

            // High-confidence CREATE_NEW → try direct canonical routing
            if (canonicalResult.requestedAction === 'create_new') {
              const { getUserFacingCapabilities } = await import('./handlers/flow-routing');
              const { resolveSemanticCapability, disambiguateByCategory } = await import('./semantic-resolver');
              const ufCaps = getUserFacingCapabilities(capabilities);

              let routeFamily = canonicalResult.semanticFamily;
              if (!routeFamily && canonicalResult.broadIntent === 'booking') {
                routeFamily = disambiguateByCategory(business.category, ufCaps);
              }

              if (routeFamily) {
                const resolution = resolveSemanticCapability(routeFamily, 'create_new', ufCaps);
                if (resolution.canRoute && resolution.matchedCapability) {
                  directCanonicalCap = resolution.matchedCapability;
                } else {
                  // Family unavailable — force menu regardless of confidence
                  forceCapabilityMenu = true;
                }
              } else if (canonicalResult.broadIntent === 'booking') {
                // Generic booking, category disambiguation returned null (unavailable)
                // → force menu regardless of confidence (zero silent substitution)
                forceCapabilityMenu = true;
              }
            }
          }

          // Seamless language activation: high confidence + entitled + certified → auto-activate
          const { CERTIFIED_LANGUAGES } = await import('./language-policy');
          if (canonicalResult.language && canonicalResult.language !== 'en'
              && canonicalResult.confidence >= convConfig.autoRouteThreshold
              && canonicalResult.languageEntitlement.allowedLanguages.includes(canonicalResult.language)
              && CERTIFIED_LANGUAGES.includes(canonicalResult.language)) {
            // Store for auto-activation — legacy detector will see this and skip confirmation
            canonicalActivatedLanguage = canonicalResult.language;
          }
        } catch (err) { logger.warn('[BOT] CAS-004 canonical understanding error (non-fatal):', this.dedicatedVoiceDelivery ? 'Voice understanding failed' : err); }
      }

      // Deep-link / firstStep determination
      let firstStep: string;
      const unavailableExplicitAction = (directFriendlyAction || hasExactDeepLink) && (!deepLinkCapability || !capabilities.includes(deepLinkCapability as CapabilityId));
      if (unavailableExplicitAction) {
        firstStep = 'select_capability';
        forceCapabilityMenu = true;
      } else if (forceCapabilityMenu) {
        // CAS-004: Confidence/semantic forced menu — override all auto-selection
        firstStep = business ? 'select_capability' : 'greeting';
      } else if (business && deepLinkCapability && capabilities.includes(deepLinkCapability as CapabilityId)) {
        firstStep = this.capabilityToFirstStep(deepLinkCapability as CapabilityId);
      } else if (directCanonicalCap) {
        // CAS-004: High-confidence direct canonical routing
        firstStep = this.capabilityToFirstStep(directCanonicalCap as CapabilityId);
      } else {
        firstStep = business
          ? this.getFirstStepFromCapabilities(capabilities, business.flow_type)
          : 'greeting';

        // First contact has no existing menu/session to expose published flows.
        // Keep explicit deep-link and canonical routes in their branches above.
        if (business && firstStep !== 'select_capability' && capabilities.includes('custom_flow')) {
          const { publishedFlowChoices } = await import('./custom-flow/menu');
          if ((await publishedFlowChoices(this.supabase, business.id)).length > 0) firstStep = 'select_capability';
        }

        // CAS-004: Semantic mismatch for auto-skip (when not directly routed)
        if (business && firstStep !== 'select_capability' && firstStep !== 'greeting' && canonicalResult) {
          const { getUserFacingCapabilities } = await import('./handlers/flow-routing');
          const { resolveSemanticCapability, disambiguateByCategory } = await import('./semantic-resolver');
          const ufCaps = getUserFacingCapabilities(capabilities);

          let routeFamily = canonicalResult.semanticFamily;
          if (!routeFamily && canonicalResult.broadIntent === 'booking') {
            routeFamily = disambiguateByCategory(business.category, ufCaps);
          }

          if (routeFamily && canonicalResult.requestedAction === 'create_new') {
            const resolution = resolveSemanticCapability(routeFamily, 'create_new', ufCaps);
            if (!resolution.canRoute) {
              firstStep = 'select_capability';
              forceCapabilityMenu = true;
            }
          } else if (!routeFamily && canonicalResult.broadIntent === 'booking' && canonicalResult.confidence < 0.85) {
            // Generic booking, no category match, low confidence → menu
            firstStep = 'select_capability';
            forceCapabilityMenu = true;
          }
        }
      }

      // Greetings must expose navigation even for a one-capability merchant.
      // Explicit product/booking intents still take the fast path above.
      if (business && !directCanonicalCap && !deepLinkCapability && (sharedConversation || profile?.id)) {
        firstStep = 'select_capability';
      }

      if (processingDedicatedVoice && this.dedicatedVoiceDelivery?.chatOnly) {
        const { getUserFacingCapabilities } = await import('./handlers/flow-routing');
        const userFacing = getUserFacingCapabilities(capabilities);
        if (userFacing.length === 1 && userFacing[0] === 'chat') firstStep = 'chat_start';
        else {
          await this.sendText(from, this.dedicatedVoiceDelivery.guidance);
          return;
        }
      }

      const sessionData: Record<string, unknown> = businessId && business
        ? {
            business_id: businessId, business_name: business.name, business_category: business.category, capabilities,
            ...(directCanonicalCap ? { active_capability: directCanonicalCap } : {}),
            ...(deepLinkCapability ? { _deep_link_capability: deepLinkCapability, ...(!directCanonicalCap && capabilities.includes(deepLinkCapability as CapabilityId) ? { active_capability: deepLinkCapability } : {}) } : {}),
            // select_category re-checks this id is still an active giving category of this business.
            ...(givingLinkCategory ? { _repeat_selection_id: givingLinkCategory.id } : {}),
            ...(inboundChannelId ? { _inbound_channel_id: inboundChannelId } : {}),
            ...(forceCapabilityMenu ? { _force_capability_menu: true } : {}),
            ...(canonicalActivatedLanguage ? { _detected_language: canonicalActivatedLanguage }
              : businessSavedLanguage ? { _detected_language: businessSavedLanguage } : {}),
            ...(!canonicalActivatedLanguage && rememberedLanguageOffer ? {
              _pending_language: rememberedLanguageOffer,
              _pending_language_source: 'remembered',
              _remembered_language_offered: true,
            } : {}),
            // ACC-204 Blocker 1: Persist authoritative provenance so active-session path
            // can read it back instead of trusting a hardcoded literal.
            ...(bizResolution ? { biz_resolution: bizResolution } : {}),
            // CAS-004: No _canonical_result in persisted session data.
            // Semantic meaning must NOT cross inbound message boundaries.
            // Each new message gets its own canonical understanding.
          }
        : { ...(inboundChannelId ? { _inbound_channel_id: inboundChannelId } : {}) };

      // A previously broken typed My Account shortcut can leave a known
      // account-only row without a selected session. Recover only on a fresh
      // authenticated explicit selection of the same merchant, before the
      // normal unique-session insert; M493 remains the binding authority.
      if (!merchantEntry && businessId && profile?.id && sharedConversation
        && sharedConversation.businessId === businessId && inboundChannelId === sharedConversation.channelId
        && !sharedConversation.session?.business_id && _pickerSelection?.businessId === businessId) {
        const { data: oldContext, error: oldError } = await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: businessId });
        if (oldError || !oldContext) return;
        const old = oldContext.has_session ? oldContext.session as BotSession : null;
        if (isLegacyUnboundAccountSession(old)) {
          const scope: AccountChannelScope = { ...accountChannelIdentity, kind: 'shared', channelId: sharedConversation.channelId, businessId,
            sharedVersion: sharedConversation.version };
          if (_pickerSelection && _pickerSelection.conversationVersion !== scope.sharedVersion) return;
          if (await cardPinChatRefused(this.supabase, from, businessId)
              || !await retireLegacyUnboundAccountSession(this.supabase, from, profile.id, scope, old, _pickerSelection)) return;
          legacyRecoveryScope = scope;
        }
      }

      // #BIZ-SESSION: Delete expired-but-active business-scoped sessions.
      // The unique index idx_bot_sessions_phone_business covers ALL rows where
      // business_id IS NOT NULL (no is_active filter), so deactivating alone does
      // NOT free the slot — the row must be DELETED.
      // Null-biz sessions use a different index with is_active=true filter, so
      // their deactivation path (handled elsewhere) is correct.
      // CTO-review: read candidate first, then version+expiration+state conditional
      // DELETE to prevent deleting a concurrently renewed session.
      if (businessId && !friendlyIdle) {
        const nowIso = new Date().toISOString();
        const { data: staleCandidate, error: staleFetchError } = await this.supabase.from('bot_sessions')
          .select('id, version, is_active, expires_at')
          .eq('whatsapp_number', from)
          .eq('business_id', businessId)
          .eq('is_active', true)
          .lt('expires_at', nowIso)
          .maybeSingle();
        if (staleFetchError) {
          logger.error('[BOT] #BIZ-SESSION: Pre-insert stale candidate SELECT failed:', staleFetchError.message);
          // Continue — INSERT will fail with 23505 if stale row survives, which is handled below
        }
        if (staleCandidate) {
          const staleVersion = (staleCandidate as unknown as { version: number | null }).version ?? 0;
          const { error: staleDeleteError } = await this.supabase.from('bot_sessions')
            .delete()
            .eq('id', staleCandidate.id)
            .eq('business_id', businessId)
            .eq('is_active', true)
            .lt('expires_at', nowIso)
            .eq('version', staleVersion);
          if (staleDeleteError) {
            logger.error('[BOT] #BIZ-SESSION: Pre-insert stale candidate DELETE failed:', staleDeleteError.message);
            // Continue — INSERT will fail with 23505 if stale row survives, which is handled below
          }
        }
      }

      // Remove old inactive sessions for this phone+business to avoid unique constraint violation
      if (!friendlyIdle) {
        const cleanupQuery = this.supabase.from('bot_sessions')
          .delete()
          .eq('whatsapp_number', from)
          .eq('is_active', false);
        if (businessId) {
          const { error: inactiveCleanupError } = await cleanupQuery.eq('business_id', businessId);
          if (inactiveCleanupError) {
            logger.error('[BOT] #BIZ-SESSION: Inactive session cleanup failed:', inactiveCleanupError.message);
          }
        } else {
          const { error: inactiveCleanupError } = await cleanupQuery.is('business_id', null);
          if (inactiveCleanupError) {
            logger.error('[BOT] #BIZ-SESSION: Inactive session cleanup failed:', inactiveCleanupError.message);
          }
        }
      }

      let friendlyBoundVersion: number | null = null;
      if (friendlyIdle && sharedConversation) {
        const { data: selected, error } = await this.supabase.rpc('select_shared_conversation', {
          p_phone: from, p_channel_id: sharedConversation.channelId, p_session_id: friendlyIdle.id,
          p_expected_version: sharedConversation.version, p_picker_id: null, p_picker_version: null,
        });
        if (error || selected !== true) return;
        friendlyBoundVersion = sharedConversation.version + 1;
      }
      if (friendlyIdle) {
        const { data: changed, error } = await this.supabase.rpc('update_session_cas', { p_session_id: friendlyIdle.id, p_expected_version: friendlyIdle.version, p_current_step: firstStep, p_session_data: sessionData });
        if (error || !changed?.success) return;
        session = { ...friendlyIdle, current_step: firstStep, version: changed.version, session_data: sessionData };
      }
      const { data: newSession, error: sessionError } = friendlyIdle ? { data: session, error: null } : await this.supabase
        .from('bot_sessions')
        .insert({
          whatsapp_number: from,
          user_id: profile?.id || null,
          business_id: businessId,
          current_step: merchantEntry && sharedConversation ? 'select_capability' : firstStep,
          session_data: merchantEntry && sharedConversation ? { _inbound_channel_id: inboundChannelId } : sessionData,
          is_active: true,
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        })
        .select()
        .single();

      if (sessionError || !newSession) {
        if (merchantEntry || legacyRecoveryScope) return; // Never resume a concurrent winner after explicit entry/legacy rotation.
        // #266 R4: 23505 NULL-session collision — provenance-safe recovery
        if (sessionError?.code === '23505' && !businessId) {
          // Unique constraint on null-biz session. Try to resume the existing disambiguation session.
          const { data: existingNullSession } = await this.supabase
            .from('bot_sessions')
            .select('*')
            .eq('whatsapp_number', from)
            .is('business_id', null)
            .eq('is_active', true)
            .single();
          if (existingNullSession && !existingNullSession.business_id) {
            // Check if the recovered session is expired — CAS-conditional deactivation, no retry insert
            if (existingNullSession.expires_at && new Date(existingNullSession.expires_at) < new Date()) {
              logger.info('[BOT] #266 R4: Stale expired null-biz session detected, deactivating:', existingNullSession.id);
              // CAS deactivation — conditional on version + is_active + expires_at to prevent
              // deactivating a session that was concurrently renewed between our read and this update.
              const casNowIso = new Date().toISOString();
              const { data: casDeactivated } = await this.supabase.from('bot_sessions')
                .update({ is_active: false, version: (existingNullSession.version ?? 0) + 1 })
                .eq('id', existingNullSession.id)
                .is('business_id', null)
                .eq('is_active', true)
                .lt('expires_at', casNowIso)
                .eq('version', existingNullSession.version ?? 0)
                .select('id');
              if (!casDeactivated || (casDeactivated as unknown[]).length === 0) {
                // CAS got 0 rows — session was renewed concurrently between our read and update.
                // Re-read to check its current state: do NOT retry the insert.
                logger.info('[BOT] #266 R4: CAS deactivation got 0 rows (concurrent renewal?) — re-reading:', existingNullSession.id);
                const { data: reReadSession } = await this.supabase.from('bot_sessions')
                  .select('*').eq('id', existingNullSession.id).single();
                const reRead = reReadSession as unknown as BotSession | null;
                if (reRead && reRead.is_active && reRead.expires_at && new Date(reRead.expires_at) > new Date()) {
                  // Session is now active and not expired — resume it instead of retrying insert
                  session = reRead;
                  logger.info('[BOT] #266 R4: Resumed renewed session after CAS race:', reRead.id);
                } else {
                  // Not recoverable — fail closed
                  logger.error('[BOT] #266 R4: CAS race: session not renewable, failing closed:', existingNullSession.id);
                  if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
                  await this.sendPlatformText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
                  return;
                }
              } else {
                // CAS succeeded — stale session cleared. Retry the insert exactly once.
                // If the retry also fails for any reason (incl. another 23505) fail closed.
                // No loop, no second retry.
                logger.info('[BOT] #266 R4: CAS deactivation succeeded, retrying insert once:', existingNullSession.id);
                const { data: retriedSession, error: retryInsertErr } = await this.supabase
                  .from('bot_sessions')
                  .insert({
                    whatsapp_number: from,
                    user_id: profile?.id || null,
                    business_id: businessId,
                    current_step: firstStep,
                    session_data: sessionData,
                    is_active: true,
                    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
                  })
                  .select()
                  .single();
                if (!retryInsertErr && retriedSession) {
                  session = retriedSession as BotSession;
                  logger.info('[BOT] #266 R4: Retry insert succeeded after CAS deactivation:', (retriedSession as BotSession).id);
                  // Fall through: directory flow runs for this message (session now valid)
                } else {
                  logger.error('[BOT] #266 R4: Retry insert failed after CAS deactivation:', retryInsertErr?.message, retryInsertErr?.code);
                  if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
                  await this.sendPlatformText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
                  return;
                }
              }
            } else {
              // Safe: non-expired platform/disambiguation session with no business authority
              session = existingNullSession as BotSession;
              logger.info('[BOT] #266 R4: Recovered existing null-biz disambiguation session:', existingNullSession.id);
              // Continue with the recovered session — do NOT auto-bind any business
            }
          } else {
            // Unsafe: cannot recover a business-scoped session. Fail closed.
            logger.error('[BOT] #266 R4: 23505 recovery failed — no safe null-biz session to resume');
            if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
            await this.sendPlatformText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
            return;
          }
        } else if (sessionError?.code === '23505' && businessId) {
          // #BIZ-SESSION: Business-scoped 23505 collision — the pre-insert cleanup
          // may have raced with a concurrent message, or an expired-but-active row
          // survived. The business-scoped unique index covers ALL rows (no is_active
          // filter), so we must DELETE or reuse the existing row.
          logger.warn('[BOT] #BIZ-SESSION: 23505 collision for business-scoped session, attempting recovery:', businessId);
          const { data: existingBizSession, error: existingBizError } = await this.supabase
            .from('bot_sessions')
            .select('*')
            .eq('whatsapp_number', from)
            .eq('business_id', businessId)
            .single();
          if (existingBizError) {
            logger.error('[BOT] #BIZ-SESSION: 23505 recovery SELECT failed — failing closed:', existingBizError.message);
            try {
              await this.sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
            } catch (sendErr) {
              logger.error('[BOT] #BIZ-SESSION: Fallback send failed:', sendErr);
            }
            return;
          }
          if (existingBizSession) {
            const existingBiz = existingBizSession as unknown as BotSession;
            const existingLive = !!existingBiz.is_active && !!existingBiz.expires_at && new Date(existingBiz.expires_at) > new Date();
            // #1790: on the shared number, select_shared_conversation binds only a session stamped with
            // this channel. A live row with no channel stamp at all (written by a path that does not stamp
            // it) can never be selected, so resuming it leaves the customer stuck: free it instead, but only
            // when no order, booking, reservation or active custom flow is linked to it (the same check
            // that retires legacy account sessions), and no unresolved staff chat holds it. A row with linked
            // work or an open staff chat is resumed as before, and so is a row stamped with another number:
            // that is a real chat there, and it is never ended here.
            const noOpenStaffChat = async () => {
              const { count, error } = await this.supabase.from('chat_conversations')
                .select('id', { count: 'exact', head: true })
                .eq('bot_session_id', existingBiz.id).in('status', ['open', 'pending']);
              return !error && count === 0;
            };
            // Money in progress held only in the session (a cart, a card PIN, a payment or transfer awaiting
            // proof, a deposit, a refund or a saved-card charge; see lib/bot/money-in-progress.ts) keeps the
            // row too, so it gets the guidance reply, as before.
            const unbindableShared = existingLive && !!sharedConversation
              && existingBiz.session_data?._inbound_channel_id == null
              && !holdsMoneyInProgress(existingBiz)
              && await sessionHasNoLinkedWork(this.supabase, existingBiz.id, businessId, from)
              && await noOpenStaffChat();
            if (existingLive && !unbindableShared) {
              // Active and not expired — concurrently created. Resume it.
              session = existingBiz;
              logger.info('[BOT] #BIZ-SESSION: Resumed concurrently-created active session:', existingBiz.id);
            } else {
              // Expired or inactive — CAS-conditional DELETE to free the unique index slot,
              // then retry INSERT once.
              // CTO-review: version + state + expiration predicates — prevents deleting
              // a session that was concurrently renewed (even if version alone matched).
              const casVersion = existingBiz.version ?? 0;
              const casNowIso = new Date().toISOString();
              const casDeleteQuery = this.supabase.from('bot_sessions')
                .delete()
                .eq('id', existingBiz.id)
                .eq('business_id', businessId)
                .eq('version', casVersion);
              // Add state/expiration predicates matching the branch condition:
              // either inactive OR expired (the row we read was one of these).
              if (!existingBiz.is_active) {
                casDeleteQuery.eq('is_active', false);
              } else if (unbindableShared) {
                // #1790: still live, and still without any channel stamp at DELETE time
                casDeleteQuery.eq('is_active', true).gt('expires_at', casNowIso)
                  .or('session_data->>_inbound_channel_id.is.null');
              } else {
                // Active but expired — require it still be expired at DELETE time
                casDeleteQuery.eq('is_active', true).lt('expires_at', casNowIso);
              }
              const { data: casDeleted, error: casDeleteError } = await casDeleteQuery.select('id');
              if (casDeleteError) {
                // DB/permission/connection failure — fail closed, do NOT enter re-read path
                logger.error('[BOT] #BIZ-SESSION: CAS DELETE query failed — failing closed:', casDeleteError.message, casDeleteError.code);
                try {
                  await this.sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
                } catch (sendErr) {
                  logger.error('[BOT] #BIZ-SESSION: Fallback send failed:', sendErr);
                }
                return;
              }
              if (casDeleted && (casDeleted as unknown[]).length > 0) {
                // CAS DELETE succeeded — retry INSERT exactly once
                logger.info('[BOT] #BIZ-SESSION: CAS DELETE succeeded, retrying insert once:', existingBiz.id);
                const { data: retriedSession, error: retryErr } = await this.supabase
                  .from('bot_sessions')
                  .insert({
                    whatsapp_number: from,
                    user_id: profile?.id || null,
                    business_id: businessId,
                    current_step: firstStep,
                    session_data: sessionData,
                    is_active: true,
                    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
                  })
                  .select()
                  .single();
                if (!retryErr && retriedSession) {
                  session = retriedSession as BotSession;
                  logger.info('[BOT] #BIZ-SESSION: Retry insert succeeded:', (retriedSession as BotSession).id);
                } else {
                  logger.error('[BOT] #BIZ-SESSION: Retry insert failed after CAS DELETE:', retryErr?.message, retryErr?.code);
                  try {
                    await this.sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
                  } catch (sendErr) {
                    logger.error('[BOT] #BIZ-SESSION: Fallback send failed:', sendErr);
                  }
                  return;
                }
              } else {
                // CAS DELETE got 0 rows — version, state, or expiration changed
                // (concurrent renewal or another worker intervened). Re-read to distinguish.
                logger.info('[BOT] #BIZ-SESSION: CAS DELETE got 0 rows — re-reading to distinguish renewal from error:', existingBiz.id);
                const { data: reReadData, error: reReadError } = await this.supabase.from('bot_sessions')
                  .select('*').eq('id', existingBiz.id).single();
                if (reReadError) {
                  logger.error('[BOT] #BIZ-SESSION: CAS re-read failed — failing closed:', reReadError.message);
                  try {
                    await this.sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
                  } catch (sendErr) {
                    logger.error('[BOT] #BIZ-SESSION: Fallback send failed:', sendErr);
                  }
                  return;
                }
                const reRead = reReadData as unknown as BotSession | null;
                if (reRead && reRead.is_active && reRead.expires_at && new Date(reRead.expires_at) > new Date()) {
                  session = reRead;
                  logger.info('[BOT] #BIZ-SESSION: Resumed renewed session after CAS race:', reRead.id);
                } else {
                  logger.error('[BOT] #BIZ-SESSION: CAS race: session not renewable, failing closed:', existingBiz.id);
                  try {
                    await this.sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
                  } catch (sendErr) {
                    logger.error('[BOT] #BIZ-SESSION: Fallback send failed:', sendErr);
                  }
                  return;
                }
              }
            }
          } else {
            // No existing row found despite 23505 — transient race. Fail closed.
            logger.error('[BOT] #BIZ-SESSION: 23505 but no existing row found — transient race');
            try {
              await this.sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
            } catch (sendErr) {
              logger.error('[BOT] #BIZ-SESSION: Fallback send failed:', sendErr);
            }
            return;
          }
        } else {
          logger.error('[BOT] Session insert failed:', sessionError?.message, sessionError?.code, sessionError?.details);
          if (businessId) {
            // Business is resolved — send fallback business-scoped (S-1 guard applies).
            // If the business is suspended the guard blocks the send; catch so it doesn't crash.
            try {
              await this.sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
            } catch (sendErr) {
              logger.error('[BOT] Session insert fallback send failed (business-scoped, guard may have blocked):', sendErr);
            }
          } else {
            if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
            await this.sendPlatformText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
          }
          return;
        }
      }

      // Use the effective session: newSession from insert, or recovered/retried from 23505 path
      session = (newSession || session) as BotSession;
      if (!session) {
        logger.error('[BOT] No session obtained after insert/recovery — cannot continue');
        if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
        await this.sendPlatformText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
        return;
      }

      if (sharedConversation && businessId && friendlyBoundVersion === null && (merchantEntry || detection?.authority === 'exact'
        || (restartBusinessId === businessId && sharedConversation.session?.business_id === businessId)
        || (!!_internalProvenance && preResolvedBusinessId === businessId && sharedConversation.businessId === businessId))) {
        if (_pickerSelection && _pickerSelection.businessId !== businessId) return;
        const { data: selected, error } = await this.supabase.rpc('select_shared_conversation', {
          p_phone: from, p_channel_id: sharedConversation.channelId, p_session_id: session.id,
          p_expected_version: _pickerSelection?.conversationVersion ?? sharedConversation.version,
          p_picker_id: _pickerSelection?.id ?? null, p_picker_version: _pickerSelection?.version ?? null,
        });
        if (error || !selected) {
          if (merchantEntry) return;
          // The shop connected its own number while this message was being handled.
          if (await this.answerIfShopMoved(from, businessId)) {
            if (newSession) await this.deactivateSession(newSession.id);
            return;
          }
          const scope: AccountChannelScope = { ...accountChannelIdentity, kind: 'shared', channelId: sharedConversation.channelId, businessId,
            sharedVersion: sharedConversation.version };
          if (!await currentAccountChannel(this.supabase, scope)) return;
          const current = await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: sharedConversation.channelId });
          if (current.error || !current.data) return;
          const actual = current.data.session as BotSession | null;
          const guidance = 'Your business selection changed. Please send the business code again.';
          scope.sharedVersion = current.data.version;
          if (actual?.business_id === businessId && profile?.id
            && await currentMerchantSession(this.supabase, from, profile.id, scope, actual)) {
            await this.messageSender.sendText({ to: from, text: guidance, messageCategory: 'service' });
          } else if (actual === null && current.data.business_id === null && current.data.version === 0
            && current.data.moved === false && !sharedConversation.businessId && !sharedConversation.session
            && sharedConversation.version === 0 && this.messageSender.enterPlatformDiscovery) {
            // Existing neutral guidance for a fresh platform entry with no selected shop. When the refusal came only
            // from this customer's own unfinished chat with the shop, the Owner's line instead (#1811, decision on #1799).
            const unfinished = await this.unfinishedChatBlocksSelection(from, businessId, sharedConversation.channelId, session.id);
            this.messageSender.enterPlatformDiscovery();
            await this.sendPlatformText(from, unfinished ? UNFINISHED_CHAT_LINE : guidance);
          } else if (actual && !actual.business_id && actual.whatsapp_number === from && actual.is_active
            && Date.parse(actual.expires_at) > Date.now() && actual.session_data._inbound_channel_id === scope.channelId
            && !actual.session_data._pending_stop && !actual.session_data._pending_stop_choice
            && ['directory_search', 'directory_results', 'select_business_suggestion'].includes(actual.current_step)
            && actual.id === (_pickerSelection?.id ?? sharedConversation.session?.id)
            && actual.version === (_pickerSelection?.version ?? sharedConversation.session?.version)
            && this.messageSender.enterPlatformDiscovery) {
            this.messageSender.enterPlatformDiscovery();
            await this.sendPlatformText(from, guidance);
          } else if (current.data.version === (_pickerSelection?.conversationVersion ?? sharedConversation.version)
            && this.messageSender.enterPlatformDiscovery
            && await this.unfinishedChatBlocksSelection(from, businessId, sharedConversation.channelId, session.id)) {
            // #1790, Owner wording 2027-01-01: the selection did not move, and the refusal came only from this
            // customer's own live chat with the shop, which the shared number cannot select (kept because it
            // holds work, money or a staff chat, or because it belongs to another number). Any other cause of
            // the refusal stays silent, as on main. English only, like the other replies on this path.
            this.messageSender.enterPlatformDiscovery();
            await this.sendPlatformText(from, UNFINISHED_CHAT_LINE);
          }
          return;
        }
        if (legacyRecoveryScope) {
          if (legacyRecoveryScope.sharedVersion === null) return;
          legacyRecoveryScope = { ...legacyRecoveryScope, sharedVersion: legacyRecoveryScope.sharedVersion + 1 };
        }
      }

      if (merchantEntry && sharedConversation && !friendlyIdle) {
        const { data: changed, error } = await this.supabase.rpc('update_session_cas', {
          p_session_id: session.id, p_expected_version: session.version, p_current_step: firstStep, p_session_data: sessionData,
        });
        if (error || !changed?.success) return;
        session = { ...session, current_step: firstStep, session_data: sessionData, version: changed.version };
      }
      const recoveredScope = legacyRecoveryScope;
      const recoveredGuard = recoveredScope && profile?.id
        ? (candidate: { id: string; version: number }) => currentMerchantSession(this.supabase, from, profile.id, recoveredScope, candidate)
        : undefined;
      if (legacyRecoveryScope) {
        if (!recoveredGuard || !await recoveredGuard(session)) return;
        // Recovery is an explicit request to re-open the merchant menu, not
        // another visit/transaction. Render the existing capability menu
        // under the same execution-local guard used by the account shortcut.
        const recoveredData = { ...session.session_data };
        delete recoveredData.active_capability;
        const changed = await this.supabase.rpc('update_session_cas', {
          p_session_id: session.id, p_expected_version: session.version,
          p_current_step: 'select_capability', p_session_data: recoveredData,
        });
        if (changed.error || !changed.data?.success) return;
        session = { ...session, current_step: 'select_capability', session_data: recoveredData, version: changed.data.version };
        const overrides = business ? await getOverrides(business.id) : emptyOverrides;
        await runWithTranslationOverrides(overrides, () =>
          this.flowExecutor.execute(from, '', session!, business, undefined, undefined, undefined, undefined, false, recoveredGuard));
        return;
      }
      if (merchantEntry) {
        const check = sharedConversation
          ? await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: sharedConversation.channelId })
          : await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: businessId });
        if (check.error || check.data?.session?.id !== session.id || check.data?.session?.version !== session.version
          || (sharedConversation && (check.data?.version !== (friendlyBoundVersion ?? sharedConversation.version + 1) || check.data.business_id !== businessId))) return;
        // For generic entry, acknowledge business hours only after the authenticated
        // conversation and session claim is won. Direct actions use their first step.
        if (friendlyAutoReply) await this.sendText(from, friendlyAutoReply);
        if (merchantEntry.givingRef && givingLinkApplies && !givingLinkCategory) {
          await this.sendSessionLocalizedText(from, 'That giving category is unavailable. Please choose another category.', session);
        }
      }

      if (processingDedicatedVoice && this.dedicatedVoiceDelivery && session.business_id === this.dedicatedVoiceDelivery.businessId
          && (session.current_step === 'chat_start' || session.current_step === 'chat_handoff')) {
        await this.handleDedicatedVoiceChat(from, session, this.dedicatedVoiceDelivery);
        return;
      }

      // CAS-004: Language activation uses canonical policy only.
      // If canonical understanding detected + activated a language, it's already
      // stored in sessionData._detected_language. No separate detection needed.
      // For uncertain language where canonical result was null:
      // only prompt confirmation if canonical language policy allows it AND
      // the language is production-certified.
      if (text.length >= 3 && !canonicalActivatedLanguage && canonicalResult?.language
          && !rememberedLanguageOffer
          && canonicalResult.language !== 'en'
          && canonicalResult.languageEntitlement.allowedLanguages.includes(canonicalResult.language)) {
        // Language was detected but not high-confidence-activated.
        // Check if it's certified before offering confirmation.
        const { CERTIFIED_LANGUAGES: certLangs } = await import('./language-policy');
        if (certLangs.includes(canonicalResult.language)) {
          const updatedSd = { ...sessionData, _pending_language: canonicalResult.language };
          const effectiveId = newSession?.id || session?.id;
          if (effectiveId) {
            await this.supabase.from('bot_sessions')
              .update({ session_data: updatedSd })
              .eq('id', effectiveId);
          }

          const langName = getLanguageName(canonicalResult.language);
          try {
            await this.messageSender.sendButtons({
              to: from,
              body: `I noticed you might prefer ${langName}. Would you like me to respond in ${langName}?`,
              buttons: [
                { id: 'lang_yes', title: `Yes, ${langName}` },
                { id: 'lang_no', title: 'English is fine' },
              ],
            });
          } catch (err) {
            logger.error('[BOT] Language confirm send error:', err);
          }
        }
      }

      if (!canonicalActivatedLanguage && rememberedLanguageOffer) {
        const langName = getLanguageName(rememberedLanguageOffer);
        try {
          await this.messageSender.sendButtons({
            to: from,
            body: `You previously chose ${langName}. Would you like me to respond in ${langName} here?`,
            buttons: [
              { id: 'lang_yes', title: `Yes, ${langName}` },
              { id: 'lang_no', title: 'English is fine' },
            ],
          });
        } catch (err) {
          logger.error('[BOT] Remembered language offer send error:', err);
        }
      }

      // #682: Track inbound for new sessions (session just created → null updated_at → new conversation).
      // Skip for internal redispatches (pc_options, pc_again, etc.) to avoid double-counting.
      if (businessId && !_internalProvenance && !_menuPostbackRedispatch) {
        trackInboundMessage(this.supabase, businessId, null)
          .catch(err => logger.warn('[BOT] Inbound tracking failed (non-critical):', err));
      }

      // Rules "Customer First/Return Visit" and Sequences "After Signup" (Owner Q1, 2026-12-14),
      // once per conversation start:
      //  - only when THIS request inserted the session (a concurrent first message that
      //    recovered via 23505 has no newSession and does not fire again);
      //  - including directory picks and "connect" (internal calls that start a shop chat);
      //  - fireVisitAutomation skips a re-greet inside an ongoing conversation ("hi" again,
      //    restart, cancel, menu, start over): a new session with this shop in the 24 hours
      //    before, recorded in bot_visit_starts (M625), which survives the session deletes;
      //  - only for a shop that uses one of these triggers, so other shops pay no extra read.
      // Not awaited (the reply is not delayed); kept alive after the webhook responds via
      // after(). Never throws.
      if (businessId && newSession && !friendlyIdle && usesVisitAutomation) {
        const visitSender = this.messageSender;
        const visit = fireVisitAutomation({
          supabase: this.supabase, businessId, businessName: business?.name || '', customerPhone: from,
          sendMessage: async (to, txt) => { await visitSender.sendText({ to, text: txt }); },
        });
        try { after(visit); } catch { /* outside a request (tests, scripts): the work runs on its own */ }
      }

      // ACC-180: If promo was handled on first message, the canonical session has been created
      // through the normal path above. Promo response was already sent. Return without
      // running greeting/flow executor — the next inbound message will find this session
      // and can continue eligibility YES/NO or start fresh.
      if (promoHandledFirstMessage) {
        return;
      }

      // First-contact language picker: if no saved language preference and
      // business offers multiple certified languages, show a picker instead
      // of proceeding with the default English greeting.
      if (business && !hasRememberedLanguage && !canonicalActivatedLanguage) {
        // Check if this contact already picked a language for this business
        const phoneWithPlusRead = from.startsWith('+') ? from : '+' + from;
        const { data: custProfile } = await this.supabase
          .from('customer_profiles')
          .select('preferred_language')
          .eq('business_id', business.id)
          .eq('phone', phoneWithPlusRead)
          .maybeSingle();
        if (custProfile?.preferred_language) {
          // Verify the saved language is still allowed by the business
          const savedLang = custProfile.preferred_language;
          const savedLangConfigured = await this.aiConfig.languages(business.id);
          const savedLangEntitlement = getEffectiveLanguages(
            business.subscription_tier,
            savedLangConfigured,
          );
          const { CERTIFIED_LANGUAGES: savedLangCert } = await import('./language-policy');
          const savedLangAllowed = savedLangEntitlement.allowedLanguages.filter(
            (code: string) => savedLangCert.includes(code),
          );
          if (savedLangAllowed.includes(savedLang)) {
            // Language still allowed — activate it on the session
            hasRememberedLanguage = true;
            session.session_data._detected_language = savedLang;
            // Persist the activation so greeting and flows use it
            const savedLangCas = await this.supabase.rpc('update_session_cas', {
              p_session_id: session.id,
              p_expected_version: session.version,
              p_current_step: session.current_step,
              p_session_data: session.session_data,
            });
            if (savedLangCas.data?.success) {
              session.version = savedLangCas.data.version;
            } else {
              // CAS failed — keep in-memory language for this message but warn
              logger.warn(`[BOT] CAS conflict persisting saved language — session ${session.id}`);
              Sentry.captureMessage('Saved-language CAS conflict', {
                level: 'warning',
                extra: { sessionId: session.id, savedLang },
              });
            }
          }
          // If not allowed: fall through to picker (hasRememberedLanguage stays false)
        }

        if (!hasRememberedLanguage && !_internalProvenance && !processingDedicatedVoice) {
          const pickerConfiguredLangs = await this.aiConfig.languages(business.id);
          const pickerEntitlement = getEffectiveLanguages(
            business.subscription_tier,
            pickerConfiguredLangs,
          );
          const { CERTIFIED_LANGUAGES: pickerCertLangs } = await import('./language-policy');
          const pickerAllowed = pickerEntitlement.allowedLanguages.filter(
            (code: string) => pickerCertLangs.includes(code),
          );
          if (pickerAllowed.length > 1) {
            // Store the original message for processing after picker selection (CAS)
            session.session_data._pending_first_message = merchantEntry ? 'Hi' : text;
            const pickerCas = await this.supabase.rpc('update_session_cas', {
              p_session_id: session.id,
              p_expected_version: session.version,
              p_current_step: session.current_step,
              p_session_data: session.session_data,
            });
            if (!pickerCas.data?.success) {
              if (merchantEntry) return;
              // CAS conflict — session changed concurrently. Reload and continue
              // with normal handling (don't show the picker, don't lose the message).
              logger.warn('[BOT] CAS conflict storing _pending_first_message — skipping picker');
              const { data: reloaded } = await this.supabase
                .from('bot_sessions')
                .select('*')
                .eq('id', session.id)
                .single();
              if (reloaded) {
                Object.assign(session, reloaded);
              }
              // Fall through to normal greeting/flow handling below
            } else {
              session.version = pickerCas.data.version;
              const _pickerOv = await getOverrides(business.id);
              await runWithTranslationOverrides(_pickerOv, () =>
                this.sendLanguagePicker(from, business!, pickerAllowed, this.messageSender)
              );
              return; // Wait for picker selection before proceeding
            }
          }
        }
      }

      if (business && waConfig && tierInfo) {
        // Effective language — same authority as flows (session_data._detected_language)
        const greetLang = (session.session_data._detected_language as string) || 'en';

        // Standalone bot greeting — use pre-fetched config (no extra queries)
        // All greeting keys render through the translation resolver (ALS overrides)
        const _greetOv = await getOverrides(business.id);
        const greeting = this.buildBusinessGreeting(business, waConfig, tierInfo, greetLang, _greetOv);

        // Store greeting in session for capability selection to merge into one message
        session.session_data._greeting = greeting;

        if (!tierInfo.allowed) {
          const { getFlowCopy: getFlowCopyTier } = await import('@/lib/bot/flows/flow-localization');
          await this.messageSender.sendButtons({
            to: from,
            body: `Thank you for contacting ${business.name}! We're currently unavailable on WhatsApp. Please try again later.`,
            buttons: [
              { id: 'cap_chat', title: runWithTranslationOverrides(_greetOv, () => getFlowCopyTier(greetLang, 'greeting.chat_with_us')) },
            ],
          });
          await this.deactivateSession(session.id);
          return;
        }

        // Greeting is merged into the capability selection message (stored in _greeting)
        // Only send as separate text if capability selection is skipped (single-capability businesses)

        // ── Returning customer: personalized greeting + repeat suggestion ──
        try {
          // Fetch customer history and profile name in parallel — both are independent of each other
          const profileNamePromise = profile?.id
            ? this.supabase.from('profiles').select('first_name').eq('id', profile.id).maybeSingle()
            : Promise.resolve({ data: null });
          const [custHistory, { data: fullProfile }] = await Promise.all([
            getCustomerHistory(this.supabase, from, business.id),
            profileNamePromise,
          ]);

          if (custHistory.isReturning && !directCanonicalCap && !givingLinkApplies && !directFriendlyAction && !hasExactDeepLink) {
            session.session_data._customer_history = {
              totalVisits: custHistory.totalVisits,
              ltvTier: custHistory.ltvTier,
              lastServiceId: custHistory.lastServiceId,
              lastServiceName: custHistory.lastServiceName,
              lastFlowType: custHistory.lastFlowType,
              favoriteServiceId: custHistory.favoriteServiceId,
              favoriteServiceName: custHistory.favoriteServiceName,
            };

            // Use pre-fetched profile name for personalized greeting
            const customerName = (fullProfile as { first_name?: string } | null)?.first_name || null;

            const latestOrder = custHistory.lastOrder;
            if (latestOrder && (!custHistory.lastTransactionAt || latestOrder.created_at > custHistory.lastTransactionAt)
                && capabilities.includes('ordering')) {
              await this.messageSender.sendButtons({
                to: from,
                body: buildLastOrderGreeting(business.name, latestOrder),
                buttons: [{ id: 'repeat_last_order', title: 'Review last order' }, { id: 'browse_menu', title: 'Business menu' },
                  ...(await isSharedConversation(this.supabase, session.session_data) ? [{ id: 'nav_directory', title: 'Search directory' }] : [])],
              });
              return;
            }

            // Quick rebook: if we know their last/favorite service, show a contextual "again" button
            const rebookServiceName = custHistory.lastServiceName;
            const rebookServiceId = custHistory.lastServiceId;

            if (rebookServiceName && rebookServiceId && (!latestOrder || !custHistory.lastTransactionAt || latestOrder.created_at <= custHistory.lastTransactionAt)) {
              const rebookLang = (session.session_data._detected_language as string) || 'en';
              const { getFlowCopy: getFlowCopyRebook, fillFlowCopy: fillFlowCopyRebook } = await import('@/lib/bot/flows/flow-localization');
              const _rebookGreetOv = await getOverrides(business.id);
              const isVip = custHistory.ltvTier === 'vip';
              const rebookMsg = runWithTranslationOverrides(_rebookGreetOv, () => {
                const base = customerName
                  ? fillFlowCopyRebook(rebookLang, 'greeting.welcome_back_named', { name: customerName })
                  : getFlowCopyRebook(rebookLang, 'greeting.welcome_back');
                return isVip ? base.replace('👋', 'Great to see you again. 👋') : base;
              });

              // Determine giving vs booking by checking service_type on the actual service
              // This is more reliable than lastFlowType which can be wrong for giving categories
              const catLabels = getCategoryLabels(business.category);
              const GIVING_CATS = ['church', 'mosque', 'school', 'ngo', 'crowdfunding_org'];
              let isGivingRebook = false;
              const { data: svcCheck } = await this.supabase
                .from('services')
                .select('service_type')
                .eq('id', rebookServiceId).eq('business_id', business.id)
                .single();
              if (svcCheck?.service_type === 'giving') {
                isGivingRebook = true;
              }
              // No fallback — only explicit service_type='giving' triggers giving rebook
              // Churches can have both giving AND scheduling services
              const actionWord = isGivingRebook ? 'Give' : catLabels.actionVerb || 'Book';
              const promptText = isGivingRebook
                ? `${rebookMsg}\n\nGive again?\n🙏 ${rebookServiceName}`
                : `${rebookMsg}\n\n${actionWord} again at ${business.name}?\n📋 ${describeTableRebook(custHistory) ?? rebookServiceName}\nYou will review current availability and details before confirming.`;
              // WhatsApp button max 20 chars — use short label if name is long
              const maxNameLen = 20 - actionWord.length - 1; // "Give " = 5 chars
              const buttonLabel = rebookServiceName.length <= maxNameLen
                ? `${actionWord} ${rebookServiceName}`
                : isGivingRebook ? 'Give Again' : `${actionWord} Again`;

              const lang = session.session_data._detected_language as string | undefined;
              // Build translation context from canonical result or business tier
              const newSessionTCtx: TranslationContext = {
                entitlement: canonicalResult?.languageEntitlement || getEffectiveLanguages(business!.subscription_tier),
                businessId: businessId!,
                supabase: this.supabase,
              };
              const translatedBody = lang ? await translateBotResponse(promptText, lang, newSessionTCtx) : promptText;

              await this.messageSender.sendButtons({
                to: from,
                body: translatedBody,
                buttons: [
                  { id: 'quick_rebook', title: truncTitle(buttonLabel) },
                  { id: 'browse_menu', title: 'Business menu' },
                  ...(await isSharedConversation(this.supabase, session.session_data) ? [{ id: 'nav_directory', title: 'Search directory' }] : []),
                ],
              });

              // Store rebook data in session for handling the button tap
              session.session_data._quick_rebook_service_id = rebookServiceId;
              session.session_data._quick_rebook_service_name = rebookServiceName;
              session.session_data._quick_rebook_location_id = custHistory.lastLocationId ?? null;
              session.session_data._rebook_flow_type = custHistory.lastEntityType === 'appointment' ? 'appointment' : custHistory.lastFlowType;
              session.session_data._rebook_is_giving = isGivingRebook;
              session.session_data._quick_rebook_sent = true;
              await this.supabase.from('bot_sessions').update({ session_data: session.session_data }).eq('id', session.id);
              // Stop here — don't show the full greeting/menu on top of the rebook prompt
              return;
            } else {
              // No rebookable service — send return greeting with override-aware welcome line
              const effectiveLang = (session.session_data._detected_language as string) || 'en';
              const { getFlowCopy: getFlowCopyReturn, fillFlowCopy: fillFlowCopyReturn } = await import('@/lib/bot/flows/flow-localization');
              const _returnOv = await getOverrides(business.id);
              const welcomeLine = runWithTranslationOverrides(_returnOv, () =>
                customerName
                  ? fillFlowCopyReturn(effectiveLang, 'greeting.welcome_back_named', { name: customerName })
                  : getFlowCopyReturn(effectiveLang, 'greeting.welcome_back')
              );
              // If the resolver returned the default EN text, use buildDefaultWelcomeLine
              // to get the bold/VIP exact text; otherwise use the override
              const defaultEn = customerName
                ? fillFlowCopyReturn('en', 'greeting.welcome_back_named', { name: customerName })
                : getFlowCopyReturn('en', 'greeting.welcome_back');
              const isOverridden = welcomeLine !== defaultEn;
              const returnMsg = buildReturnGreeting(
                customerName, custHistory, business.name,
                isOverridden ? welcomeLine : undefined, // undefined → buildDefaultWelcomeLine (exact old text)
              );
              if (returnMsg) {
                const lang = session.session_data._detected_language as string | undefined;
                const returnTCtx: TranslationContext = {
                  entitlement: canonicalResult?.languageEntitlement || getEffectiveLanguages(business!.subscription_tier),
                  businessId: businessId!,
                  supabase: this.supabase,
                };
                await this.sendText(from, lang && lang !== 'en' ? await translateBotResponse(returnMsg, lang, returnTCtx) : returnMsg);
              }
            }
          }
        } catch (err) {
          logger.error('[BOT] Customer history lookup error (non-fatal):', err);
        }

        // ── Welcome Buttons: send interactive menu after greeting ──
        // Show welcome buttons when business goes directly to a flow (no capability selection)
        try {
          const nonUF = new Set(['reminders', 'feedback', 'loyalty', 'referral', 'reports', 'staff', 'whatsapp_sign', 'survey', 'poll', 'broadcast', 'recurring', 'auto_reply', 'membership', 'delivery']);
          if (capabilities.includes('scheduling')) { nonUF.add('payment'); nonUF.add('invoice'); }
          const ufCount = capabilities.filter(c => !nonUF.has(c)).length;
          if (waConfig.welcome_buttons.length > 0 && ufCount <= 1 && !givingLinkApplies && !directFriendlyAction && !hasExactDeepLink && !capabilities.includes('genuine_check')) {
            const buttons = waConfig.welcome_buttons.slice(0, 3).map((btn, i) => ({
              id: `wb_${i}`,
              title: truncTitle(btn.label),
            }));
            await this.messageSender.sendButtons({
              to: from,
              body: 'How can I help you today?',
              buttons,
            });
          }
        } catch (err) {
          logger.error('[BOT] Welcome buttons error (non-fatal):', err);
        }

        // ── CAS-004: Entity prefill from canonical result (NO second classification) ──
        // Uses canonicalResult.entities from understandCanonicalMessage().
        // Does NOT call parseSmartIntentHybrid again.
        // IMPORTANT: Do NOT prefill if forced to menu (rejected request) — stale
        // entities from a rejected semantic request must not leak into a later choice.
        if (canonicalResult && business && !forceCapabilityMenu) {
          try {
            const ents = canonicalResult.entities;

            // Match service keywords against business services
            if (ents.serviceKeywords.length > 0) {
              const matched = await matchServiceFromKeywords(this.supabase, business.id, ents.serviceKeywords);
              if (matched) {
                session.session_data.service_id = matched.id;
                session.session_data.service_name = matched.name;
                session.session_data.service_price = matched.price;
                session.session_data.service_duration = matched.duration_minutes;
                session.session_data.service_deposit = matched.deposit_amount || 0;
                session.session_data.service_billing_type = matched.billing_type || 'one_time';
                session.session_data.service_recurring_interval = matched.recurring_interval || null;
                session.session_data.skip_service = true;
              }
            }

            // Pre-fill date (validate: future, max 90 days)
            if (ents.date) {
              const selected = new Date(ents.date + 'T00:00');
              const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate()); tomorrow.setHours(0, 0, 0, 0);
              const maxDate = new Date(); maxDate.setDate(maxDate.getDate() + 90);
              if (selected >= tomorrow && selected <= maxDate) {
                session.session_data.date = ents.date;
              }
            }
            if (ents.specificTime) session.session_data.time = ents.specificTime;
            if (ents.timePreference) session.session_data._time_preference = ents.timePreference;
            if (ents.quantity && ents.quantity >= 1 && ents.quantity <= 20) {
              session.session_data.party_size = ents.quantity;
              session.session_data.ticket_quantity = ents.quantity; // ticketing also uses this
            }
            if (ents.amount && ents.amount >= 1) {
              session.session_data.amount = ents.amount;
            }

            // Ordering-specific: product matching with cart
            if (directCanonicalCap === 'ordering' && ents.serviceKeywords.length > 0) {
              const { matchProductsFromKeywords } = await import('./smart-intent');
              const { classifySmartIntentMatch } = await import('./flows/shared/product-availability');
              const productMatches = await matchProductsFromKeywords(this.supabase, business.id, ents.serviceKeywords);
              const action = classifySmartIntentMatch(productMatches);

              switch (action) {
                case 'auto_add': {
                  const p = productMatches[0];
                  const qty = ents.quantity || 1;
                  session.session_data.cart = [{ product_id: p.id, name: p.name, price: p.price, quantity: qty, variant: null, variant_label: null }];
                  session.session_data._auto_added_to_cart = true;
                  session.session_data._skip_browse = true;
                  break;
                }
                case 'variant_picker': {
                  session.session_data._matched_product_ids = [productMatches[0].id];
                  // Clear stale auto-add flags from previous session state
                  delete session.session_data._auto_added_to_cart;
                  delete session.session_data._skip_browse;
                  break;
                }
                case 'narrow_catalog': {
                  session.session_data._matched_product_ids = productMatches.map(m => m.id);
                  delete session.session_data._auto_added_to_cart;
                  delete session.session_data._skip_browse;
                  break;
                }
                // no_match: no product prefill
              }
            }

            // Favorite service suggestion
            if (!session.session_data.service_id) {
              const hist = session.session_data._customer_history as { favoriteServiceId?: string; favoriteServiceName?: string } | undefined;
              if (hist?.favoriteServiceId) {
                const { data: favService } = await this.supabase
                  .from('services')
                  .select('id, name, price, duration_minutes, deposit_amount, billing_type, recurring_interval')
                  .eq('id', hist.favoriteServiceId).eq('is_active', true).maybeSingle();
                if (favService) {
                  session.session_data._suggested_service_id = favService.id;
                  session.session_data._suggested_service_name = favService.name;
                }
              }
            }

            // Persist pre-filled data
            await this.supabase.from('bot_sessions').update({ session_data: session.session_data }).eq('id', session.id);

            // Send smart acknowledgment using canonical entities
            if (canonicalResult.broadIntent || ents.serviceKeywords.length > 0 || ents.date) {
              const locale = getLocale((business.country_code || 'NG') as CountryCode);
              const ack = buildAcknowledgment(
                { understood: true, intent: canonicalResult.broadIntent as any, serviceKeywords: ents.serviceKeywords, date: ents.date, specificTime: ents.specificTime, timePreference: ents.timePreference as any, quantity: ents.quantity, amount: ents.amount, variantKeywords: ents.variantKeywords },
                session.session_data.service_name as string | null,
                locale,
              );
              if (ack) {
                const lang = session.session_data._detected_language as string | undefined;
                const ackTCtx: TranslationContext = {
                  entitlement: canonicalResult.languageEntitlement,
                  businessId: businessId!,
                  supabase: this.supabase,
                };
                const translatedAck = lang ? await translateBotResponse(ack, lang, ackTCtx) : ack;
                await this.sendText(from, translatedAck);
              }
            }
          } catch (err) {
            logger.error('[BOT] Entity prefill error (non-fatal):', err);
          }
        }

        // Owner 2026-11-29: an opening message clearly written in a language
        // this business does not offer gets the not-offered notice once, then
        // the usual first step. (The executor's own check only sees later
        // messages: it is called here with the step's input, not the text.)
        if (!merchantEntry && business && session && text && !session.session_data._lang_not_offered_notice) {
          const openingLang = clearlyWrittenIn(text);
          if (openingLang && openingLang !== 'en') {
            const openingOffered = offeredLanguages(getEffectiveLanguages(
              business.subscription_tier,
              await this.aiConfig.languages(business.id),
            ));
            if (!openingOffered.includes(openingLang)) {
              session.session_data._lang_not_offered_notice = true;
              const noticeCas = await this.supabase.rpc('update_session_cas', {
                p_session_id: session.id,
                p_expected_version: session.version,
                p_current_step: session.current_step,
                p_session_data: session.session_data,
              });
              if (noticeCas.data?.success) session.version = noticeCas.data.version;
              const sessionLang = session.session_data._detected_language as string | undefined;
              await this.sendText(from, notOfferedNotice({
                copyLang: sessionLang && openingOffered.includes(sessionLang) ? sessionLang : 'en',
                requested: openingLang, businessName: business.name, offered: openingOffered,
              }));
            }
          }
        }

        // Delegate to flow executor for the first step prompt
        // CAS-004: pass canonical result ephemerally — NOT persisted to session
        const _newSessionOv = business ? await getOverrides(business.id) : emptyOverrides;
        // A preselected giving category is answered as the select_category choice,
        // so the donor goes straight to the amount (as a quick rebook does).
        await runWithTranslationOverrides(_newSessionOv, () =>
          this.flowExecutor.execute(from, givingLinkCategory?.id ?? '', session as unknown as BotSession, business, undefined, undefined, canonicalResult || undefined)
        );
        return;
      }

      // ── Directory flow: no business found from bot code or past history ──
      // S-1 (#256): Transition to platform discovery for directory sends
      if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
      const dirSend = this.buildDirectorySend();

      // Check if this is a returning user with past businesses for quick-pick
      const recentBusinesses = await this.findReturningCustomerBusinesses(from, profile?.id || null, sharedNumberCountry);

      // ── Business registration via WhatsApp Flow (before directory) ──
      const onboardingKeywords = /\b(register|sign\s*up|onboard|create\s*(my\s*)?business|start\s*(my\s*)?business|set\s*up)\b/i;
      if (onboardingKeywords.test(text)) {
        const flowId = process.env.WHATSAPP_ONBOARDING_FLOW_ID;
        if (flowId && this.messageSender.sendFlow) {
          await this.messageSender.sendFlow({
            to: from,
            bodyText: 'Set up your business on Waaiio in 2 minutes! Tap below to get started.',
            flowId,
            flowCta: 'Get Started',
            screen: 'WELCOME',
            flowToken: `onboarding:${from}`,
          });
        } else {
          // Fallback: direct to web registration (platform-scoped: no business bound)
          await this.sendPlatformText(from, [
            '*Register your business on Waaiio!*',
            '',
            'Set up your business in under 2 minutes:',
            '👉 *https://www.waaiio.com/get-started*',
            '',
            'Once registered, you can manage bookings, payments, and customers — all from WhatsApp.',
          ].join('\n'));
        }
        return;
      }

      const isGreeting = /^(hi|hello|hey|yo|start|help)$/i.test(text.trim());

      // ── Returning user says hi — greeting with past businesses labelled as past ──
      // Any other text is a search: results first, past businesses after (below).
      if (recentBusinesses.length >= 1 && isGreeting) {
        const { data: returningProfile } = profile ? await this.supabase
          .from('profiles').select('first_name').eq('id', profile.id).single()
          : { data: null };

        const name = (returningProfile as { first_name?: string } | null)?.first_name;

        await sendReturningGreeting(dirSend, from, recentBusinesses, name || null);

        // CAS-safe session persist with channel provenance, same as the first-time greeting.
        const returningSess = await this.createDirectorySession(
          from, profile?.id || null, 'directory_search',
          await this.navigationChannelData(from, destinationPhone, {
            _directory_mode: true, suggestions: recentBusinesses.slice(0, 2), _directory_country: sharedNumberCountry,
          }),
        );
        if (!returningSess) {
          logger.warn('[BOT] createDirectorySession(returning greeting) failed — session not persisted after greeting');
        }
        return;
      }

      // ── First-time user — directory greeting ──
      if (isGreeting) {
        await sendDirectoryGreeting(dirSend, from);
        // CAS-safe session persist: UPDATE existing active null-biz session or INSERT fresh.
        // On 23505 retry via CAS-UPDATE. Never silent on collision.
        const dirGreetSess = await this.createDirectorySession(
          from, profile?.id || null, 'directory_search',
          await this.navigationChannelData(from, destinationPhone, { _directory_mode: true, _directory_country: sharedNumberCountry }),
        );
        if (!dirGreetSess) {
          logger.warn('[BOT] createDirectorySession(directory_search) failed — session not persisted after greeting');
        }
        return;
      }

      // ── Unrecognized text — run a directory search immediately ──
      {
        const searchLang = directoryLanguage(session?.session_data) ?? this.redirectedDirectoryLang;
        const searchData = await handleDirectorySearch(
          this.supabase, dirSend, from, text, sharedNumberCountry, searchLang,
        );
        if (searchData?._directory_enter) {
          return this.enterExactDirectoryMatch(from, messageType, destinationPhone, searchData._directory_enter, session, sharedConversation);
        }
        // Returning customer: past businesses after the results, labelled as past
        // (buttons carry the business id, #1072).
        // Not when the search was refused (rate limit / unavailable): one reply per message.
        const shownIds = new Set([
          ...(searchData?._directory_results || []).map(r => r.businessId),
          ...(searchData?._directory_suggestions || []).map(s => s.id),
        ]);
        const pastBusinesses = searchData && !searchData._directory_near
          ? recentBusinesses.filter(b => !shownIds.has(b.id)).slice(0, 3) : [];
        await sendPastBusinesses(dirSend, from, pastBusinesses, 'id', searchLang);
        // CAS-safe session persist: UPDATE existing active null-biz session or INSERT fresh.
        const dirSearchSess = await this.createDirectorySession(
          from, profile?.id || null, 'directory_results',
          await this.navigationChannelData(from, destinationPhone, {
            _directory_mode: true, _directory_country: sharedNumberCountry, ...(searchData || {}),
            ...(pastBusinesses.length > 0 ? { suggestions: pastBusinesses } : {}),
            ...(searchLang ? { _detected_language: searchLang } : {}),
          }),
        );
        if (!dirSearchSess) {
          logger.warn('[BOT] createDirectorySession(directory_results) failed — session not persisted after search');
        }
      }
      return;
    }

    // Check session expiry — clean up and let user start fresh with context
    if (session.expires_at && new Date(session.expires_at) < new Date()) {
      if (sharedVoice) return;
      await this.deactivateSession(session.id);
      // Personalize the expired message with business name if available
      let expiredMsg = '⏰ Your session has expired.';
      const protectedVals: string[] = [];
      if (session.business_id) {
        const { data: biz } = await this.supabase.from('businesses').select('name').eq('id', session.business_id).single();
        if (biz?.name) {
          expiredMsg = `⏰ Your session with *${biz.name}* has expired.`;
          protectedVals.push(biz.name);
        }
      }
      await this.sendSessionLocalizedText(from, `${expiredMsg} Send *Hi* to start over. 🙏`, session,
        protectedVals.length ? { protectedValues: protectedVals } : undefined);
      return;
    }

    // ── Language confirmation handler ──
    const pendingLang = session.session_data._pending_language as string | undefined;
    if (pendingLang && (text === 'lang_yes' || text === 'lang_no')) {
      const updatedData = { ...session.session_data };
      delete updatedData._pending_language;
      delete updatedData._pending_language_source;

      if (text === 'lang_yes') {
        // Re-validate entitlement + certification before persisting — policy may have
        // changed since the confirmation was offered (tier downgrade, config change, etc.)
        let langConfirmTier = 'free';
        if (session.business_id) {
          const { data: langBiz } = await this.supabase.from('businesses').select('subscription_tier').eq('id', session.business_id).single();
          langConfirmTier = langBiz?.subscription_tier || 'free';
        }
        const confirmEntitlement = await this.buildTranslationContext(session.business_id, langConfirmTier);
        const { CERTIFIED_LANGUAGES: certLangsConfirm } = await import('./language-policy');

        if (!confirmEntitlement.entitlement.translationAllowed
            || !confirmEntitlement.entitlement.allowedLanguages.includes(pendingLang)
            || !certLangsConfirm.includes(pendingLang)) {
          // Language no longer entitled/certified — reject without persisting
          const langName = getLanguageName(pendingLang);
          await this.supabase.from('bot_sessions')
            .update({ session_data: updatedData })
            .eq('id', session.id);
          await this.sendText(from, `${langName} is no longer available for this business.`);
          return;
        }

        updatedData._detected_language = pendingLang;
        const langName = getLanguageName(pendingLang);
        await this.supabase.from('bot_sessions')
          .update({ session_data: updatedData })
          .eq('id', session.id);
        // Owner 2026-11-29: accepting the offer is a switch, so it sticks here.
        await saveBusinessLanguage(this.supabase as never, session.business_id, from, pendingLang);
        const confirmMsg = await translateBotResponse(`Great! I'll respond in ${langName} from now on.`, pendingLang, confirmEntitlement);
        await this.sendText(from, confirmMsg);
      } else {
        // User explicitly chose English — persist as session response language
        // so the canonical resolver sees sessionLanguage='en' and does not
        // fall through to the remembered preference (#561-C).
        updatedData._detected_language = 'en';
        await this.supabase.from('bot_sessions')
          .update({ session_data: updatedData })
          .eq('id', session.id);
        await saveBusinessLanguage(this.supabase as never, session.business_id, from, 'en');
        await this.sendText(from, '👍 No problem! I\'ll keep responding in English.');
      }
      return;
    }

    // ── "Change language" menu row (Owner 2026-11-29) ──
    // Opens the same picker as the first visit; the lang_pick_ handler below
    // saves the choice for this business and shows the menu again.
    if (text === CHANGE_LANGUAGE_POSTBACK && session.business_id) {
      const { data: langBiz } = await this.supabase.from('businesses')
        .select('id, name, subscription_tier').eq('id', session.business_id).single();
      if (langBiz) {
        const langCtx = await this.buildTranslationContext(langBiz.id, langBiz.subscription_tier || 'free');
        const offered = offeredLanguages(langCtx.entitlement);
        if (offered.length >= 2) {
          const _langOv = await getOverrides(langBiz.id);
          await runWithTranslationOverrides(_langOv, () =>
            this.sendLanguagePicker(from, langBiz, offered, this.messageSender)
          );
        } else {
          // The business stopped offering other languages since the menu was sent.
          const copyLang = (session.session_data._detected_language as string) || 'en';
          await this.sendText(from, notOfferedNotice({
            copyLang: offered.includes(copyLang) ? copyLang : 'en', requested: copyLang,
            businessName: langBiz.name, offered,
          }));
        }
        return;
      }
    }

    // ── Language picker selection (first-contact picker) ──
    if (text.startsWith('lang_pick_')) {
      const langCode = text.replace('lang_pick_', '');
      const { isSupportedLanguage, CERTIFIED_LANGUAGES: pickCertLangs } = await import('@/lib/bot/languages');
      const langName = getLanguageName(langCode);

      if (!isSupportedLanguage(langCode)) {
        await this.sendText(from, '⚠️ Invalid selection.\n👉 Send *Hi* to start over.');
        return;
      }

      if (!pickCertLangs.includes(langCode)) {
        await this.sendText(from, 'This language is not yet available. Send *Hi* to start over.');
        return;
      }

      // Re-check entitlement against live business tier + language config
      const pickTier = session.business_id
        ? (await this.supabase.from('businesses').select('subscription_tier').eq('id', session.business_id).single()).data?.subscription_tier || 'free'
        : 'free';
      const pickEntitlement = await this.buildTranslationContext(session.business_id, pickTier);
      const mayActivate = pickCertLangs.includes(langCode)
        && pickEntitlement.entitlement.allowedLanguages.includes(langCode)
        && (langCode === 'en' || (pickEntitlement.entitlement.translationAllowed && pickEntitlement.entitlement.llmAllowed));
      if (!mayActivate) {
        const pickBizName = session.business_id
          ? (await this.supabase.from('businesses').select('name').eq('id', session.business_id).single()).data?.name || ''
          : '';
        await this.sendText(from, notOfferedNotice({
          copyLang: 'en', requested: langCode, businessName: pickBizName,
          offered: offeredLanguages(pickEntitlement.entitlement),
        }));
        return;
      }

      // Guard: no session (should not happen — picker is shown after session creation)
      if (!session) {
        await this.sendText(from, `Send *Hi* to continue in ${langName}.`);
        return;
      }

      // CAS update session language. The picker choice replaces any language
      // confirmation still waiting (a typed "switch to X" or an offer), so the
      // next tap is not caught by it.
      session.session_data._detected_language = langCode;
      delete session.session_data._pending_language_switch;
      delete session.session_data._pending_language;
      delete session.session_data._pending_language_source;
      const langCasResult = await this.supabase.rpc('update_session_cas', {
        p_session_id: session.id,
        p_expected_version: session.version,
        p_current_step: session.current_step,
        p_session_data: session.session_data,
      });
      if (!langCasResult.data?.success) {
        logger.warn('[BOT] CAS conflict in lang_pick handler (language set)');
        return; // Don't send duplicate messages
      }
      session.version = langCasResult.data.version;

      // Save to profile for future sessions
      if (session.user_id) {
        const { writePreferredResponseLanguage } = await import('@/lib/bot/language-preference');
        await writePreferredResponseLanguage(this.supabase as never, session.user_id, langCode);
      }

      // Save to customer_profiles for per-business preference
      // (preferred_language column added by migration 445 — graceful if not yet applied)
      if (session.business_id) {
        try {
          const phoneWithPlus = from.startsWith('+') ? from : '+' + from;
          const { error: cpError } = await this.supabase.from('customer_profiles').upsert({
            business_id: session.business_id,
            phone: phoneWithPlus,
            preferred_language: langCode,
          }, { onConflict: 'business_id,phone' });
          if (cpError) {
            logger.warn('[BOT] customer_profiles preferred_language upsert failed:', cpError.message);
            Sentry.captureMessage(`customer_profiles preferred_language upsert failed: ${cpError.message}`, 'error');
          }
        } catch {
          // Column may not exist yet — non-fatal
        }
      }

      // Send confirmation in the chosen language (inside override context)
      const { fillFlowCopy } = await import('@/lib/bot/flows/flow-localization');
      const _confirmOv = session.business_id ? await getOverrides(session.business_id) : emptyOverrides;
      const confirmMsg = runWithTranslationOverrides(_confirmOv, () =>
        fillFlowCopy(langCode, 'lang.picker_confirmed', { langName })
      );
      await this.sendText(from, confirmMsg);

      // Process any pending first message stored before the picker was shown
      const pendingFirstMsg = session.session_data._pending_first_message as string | undefined;
      const deferredVerifyWelcome = session.session_data._verify_deferred_welcome === true;
      delete session.session_data._verify_deferred_welcome;
      delete session.session_data._pending_first_message; // Clear it (saved in CAS write below)

      // Is the pending message a greeting? If so, treat as empty input (show menu).
      const greetingPattern = /^(hi|hello|hey|menu|start|eku|bawo|sannu|kedu|maakye|bonjour|hola|abeg|wetin)$/i;
      const pendingTrimmed = pendingFirstMsg?.trim() ?? '';
      const isPickerGreeting = !pendingFirstMsg || greetingPattern.test(pendingTrimmed);
      const executeInput = isPickerGreeting ? '' : pendingFirstMsg!.trim();

      // CAS write to clear _pending_first_message
      const pendingCasResult = await this.supabase.rpc('update_session_cas', {
        p_session_id: session.id,
        p_expected_version: session.version,
        p_current_step: session.current_step,
        p_session_data: session.session_data,
      });
      if (!pendingCasResult.data?.success) {
        logger.warn('[BOT] CAS conflict clearing _pending_first_message');
        return; // Don't send duplicate messages
      }
      session.version = pendingCasResult.data.version;

      // Now proceed in the chosen language
      if (session.business_id) {
        if (!isPickerGreeting && executeInput) {
          // Non-greeting pending message → re-dispatch through full routing
          // (intent detection, canonical understanding, flow start).
          // _internalProvenance prevents the picker from re-triggering.
          if (deferredVerifyWelcome) {
            const { data: pickBiz } = await this.supabase.from('businesses').select(LEGACY_BUSINESS_FIELDS).eq('id', session.business_id).single();
            if (pickBiz) {
              const [config, tier, overrides] = await Promise.all([
                this.standaloneService.loadWhatsAppConfigBundle(session.business_id),
                this.standaloneService.checkTierLimitsFromBusiness(session.business_id, pickBiz.subscription_tier, pickBiz.is_whitelabel),
                getOverrides(session.business_id),
              ]);
              if (config && tier?.allowed) await this.sendSessionLocalizedText(from, this.buildBusinessGreeting(pickBiz, config, tier, langCode, overrides), session);
            }
          }
          await this.handleMessage(from, executeInput, 'text', destinationPhone, session.business_id, undefined, undefined, 'lang_pick_redispatch');
        } else {
          // Greeting or no pending message → show the menu
          const { data: pickBiz } = await this.supabase
            .from('businesses')
            .select(LEGACY_BUSINESS_FIELDS)
            .eq('id', session.business_id)
            .single();
          if (pickBiz) {
            const _pickOv = await getOverrides(session.business_id);
            // On Verify's first greeting, the language picker precedes the
            // brand's welcome. Reuse the ordinary greeting builder once the
            // customer's language is known, before presenting the choices.
            if (pendingFirstMsg && !session.session_data._greeting && (deferredVerifyWelcome || (session.session_data.capabilities as string[] | undefined)?.includes('genuine_check'))) {
              const [config, tier] = await Promise.all([
                this.standaloneService.loadWhatsAppConfigBundle(session.business_id),
                this.standaloneService.checkTierLimitsFromBusiness(session.business_id, pickBiz.subscription_tier, pickBiz.is_whitelabel),
              ]);
              if (config && tier?.allowed) session.session_data._greeting = this.buildBusinessGreeting(pickBiz, config, tier, langCode, _pickOv);
            }
            await runWithTranslationOverrides(_pickOv, () =>
              this.flowExecutor.execute(from, session!.session_data._deep_link_capability === 'giving' ? String(session!.session_data._repeat_selection_id || '') : '', session!, pickBiz)
            );
          }
        }
      }
      return;
    }

    // ── Help command (works in any session) ──
    if (/^help$/i.test(text.trim())) {
      const bizName = session.business_id
        ? (await this.supabase.from('businesses').select('name').eq('id', session.business_id).single()).data?.name
        : null;

      const helpLines = [
        '*How can I help?* 💡',
        '',
        bizName ? `You're currently with *${bizName}*.` : '',
        '',
        '*Commands you can use:*',
        '• *Hi* — start over',
        '• *my account* — bookings, orders & receipts',
        '• *my bookings* — upcoming appointments',
        '• *receipt* — get your last receipt',
        '• *switch <name>* — visit another business',
        '• *cancel* — cancel current action',
        '',
        '_Need human help? Type *chat* to reach the business owner._',
      ].filter(Boolean);

      await this.sendSessionLocalizedText(from, helpLines.join('\n'), session);
      return;
    }

    // ── Escape hatches (hardcoded, never overridable) ──
    const step = session.current_step;

    if (text === 'upgrade_now') {
      await this.sendText(from, 'Upgrade your plan here 👇\nhttps://www.waaiio.com/dashboard/settings?tab=account');
      return;
    }

    // Handle quick rebook button tap — pre-fill service and jump to date picker
    if (text === 'quick_rebook' && session.session_data._quick_rebook_service_id) {
      // CAP-001 Point B: Verify target capability is currently effective before rebook
      const isGivingRebook = session.session_data._rebook_is_giving === true;
      const isAppointmentRebook = session.session_data._rebook_flow_type === 'appointment';
      const rebookCap = isGivingRebook ? 'giving' : isAppointmentRebook ? 'appointment' : 'scheduling';
      const currentCaps = (session.session_data.capabilities as CapabilityId[]) || [];
      if (!currentCaps.includes(rebookCap as CapabilityId)) {
        // CAS-005: Capability unavailable — use shared recovery
        const { clearRejectedTransactionalState, buildCapabilityRecoveryMessage } = await import('./capability-recovery');
        const { getUserFacingCapabilities } = await import('./handlers/flow-routing');
        clearRejectedTransactionalState(session.session_data);
        const ufCaps = getUserFacingCapabilities(currentCaps);
        const recoveryMsg = buildCapabilityRecoveryMessage(rebookCap, ufCaps, (session.session_data.business_category as string) || 'other');
        const { data: cas1aResult, error: cas1aError } = await this.supabase.rpc('update_session_cas', {
          p_session_id: session.id,
          p_expected_version: session.version ?? 0,
          p_current_step: session.current_step,
          p_session_data: session.session_data,
        });
        if (cas1aError) {
          logger.error('[QUICK_REBOOK_1A] CAS RPC error:', cas1aError.message);
          throw cas1aError;
        }
        if (!cas1aResult?.success) {
          if (cas1aResult?.reason === 'version_conflict') return;
          logger.error('[QUICK_REBOOK_1A] CAS unexpected:', cas1aResult?.reason);
          throw new Error(`CAS failure: ${cas1aResult?.reason || 'unknown'}`);
        }
        session.version = cas1aResult.version;
        await this.sendText(from, recoveryMsg);
        return;
      }

      // Re-enter the normal selector with the saved entity ID: its validator reloads
      // current merchant-scoped price, availability and approval rules.
      const rebookServiceId = session.session_data._quick_rebook_service_id as string;
      const savedLocationId = session.session_data._quick_rebook_location_id;
      session.session_data = { ...repeatSessionData(session.session_data), active_capability: rebookCap, _repeat_selection_id: rebookServiceId };

      // Clean up rebook data
      delete session.session_data._quick_rebook_service_id;
      delete session.session_data._quick_rebook_service_name;
      delete session.session_data._quick_rebook_location_id;
      delete session.session_data._rebook_flow_type;
      delete session.session_data._rebook_is_giving;
      delete session.session_data._quick_rebook_sent;

      // Set the correct first step for the capability (skip capability selection)
      let firstStep = isGivingRebook ? 'select_category' : isAppointmentRebook ? 'select_appointment' : 'select_service';
      // Scheduling starts at select_location. The saved branch is only a hint: it is used only
      // if it is one of this business's active branches (same query and order as select_location).
      // A shop with one branch gets it, as select_location's skipIf does; with several and no
      // usable saved branch, the customer chooses it first.
      if (rebookCap === 'scheduling' && session.business_id) {
        const { data: locations, error: locationsError } = await this.supabase
          .from('business_locations').select('id, name')
          .eq('business_id', session.business_id).eq('is_active', true)
          .order('is_primary', { ascending: false })
          .order('name', { ascending: true })
          .order('id', { ascending: true });
        const location = locationsError ? null
          : (locations || []).find(l => l.id === savedLocationId) ?? (locations?.length === 1 ? locations[0] : null);
        if (location) {
          session.session_data.location_id = location.id;
          session.session_data._location_name = location.name;
        } else if (locationsError || (locations?.length ?? 0) > 1) {
          firstStep = 'select_location';
        }
      }
      session.current_step = firstStep;

      // Initialize step history so "back"/"cancel" works correctly
      session.session_data._step_history = ['select_capability', firstStep];

      const { data: casResult, error: casResultError } = await this.supabase.rpc('update_session_cas', {
        p_session_id: session.id,
        p_expected_version: session.version ?? 0,
        p_current_step: firstStep,
        p_session_data: session.session_data,
      });
      if (casResultError) {
        logger.error('[QUICK_REBOOK] CAS RPC error:', casResultError.message);
        throw casResultError;
      }
      if (!casResult?.success) {
        if (casResult?.reason === 'version_conflict') return; // expected race loser — silent exit
        logger.error('[QUICK_REBOOK] CAS unexpected failure:', casResult?.reason);
        throw new Error(`CAS failure: ${casResult?.reason || 'unknown'}`);
      }
      session.version = casResult.version;

      const business = session.business_id
        ? (await this.supabase.from('businesses').select(LEGACY_BUSINESS_FIELDS).eq('id', session.business_id).single()).data
        : null;
      if (business) {
        const _rebookOv = session.business_id ? await getOverrides(session.business_id) : emptyOverrides;
        await runWithTranslationOverrides(_rebookOv, () =>
          // The location list is shown first; the service is then picked from the normal list.
          this.flowExecutor.execute(from, firstStep === 'select_location' ? '' : rebookServiceId, session as unknown as BotSession, business)
        );
      }
      return;
    }

    // Handle "Something Else" button — clean up rebook data and continue to normal flow
    if (text === 'browse_menu') {
      delete session.session_data._quick_rebook_service_id;
      delete session.session_data._quick_rebook_service_name;
      delete session.session_data._quick_rebook_location_id;
      delete session.session_data._rebook_flow_type;
      delete session.session_data._rebook_is_giving;
      delete session.session_data._quick_rebook_sent;
      // Store greeting so the capability menu includes it
      if (session.session_data._greeting) {
        // Greeting already stored — will be used by capability selection
      }
      session.current_step = 'select_capability';
      const { data: casMenuResult, error: casMenuError } = await this.supabase.rpc('update_session_cas', {
        p_session_id: session.id,
        p_expected_version: session.version ?? 0,
        p_current_step: 'select_capability',
        p_session_data: session.session_data,
      });
      if (casMenuError) {
        logger.error('[BROWSE_MENU] CAS RPC error:', casMenuError.message);
        throw casMenuError;
      }
      if (!casMenuResult?.success) {
        if (casMenuResult?.reason === 'version_conflict') return;
        logger.error('[BROWSE_MENU] CAS unexpected failure:', casMenuResult?.reason);
        throw new Error(`CAS failure: ${casMenuResult?.reason || 'unknown'}`);
      }
      session.version = casMenuResult.version;
      // Execute the flow to show the capability menu
      const bizForMenu = session.business_id
        ? (await this.supabase.from('businesses').select(LEGACY_BUSINESS_FIELDS).eq('id', session.business_id).single()).data
        : null;
      if (bizForMenu) {
        const _menuOv = session.business_id ? await getOverrides(session.business_id) : emptyOverrides;
        await runWithTranslationOverrides(_menuOv, () =>
          this.flowExecutor.execute(from, '', session as unknown as BotSession, bizForMenu)
        );
      }
      return;
    }

    const isChatMode = step === 'chat_handoff' || step === 'chat_start';

    // Defense at the cleanup boundary: translated or internally recognized
    // navigation must not create typed cancellation authority from audio.
    if (this.dedicatedVoiceDelivery && !isChatMode && voiceNavigationRequiresTypedInput(text)) {
      await this.sendSessionLocalizedText(from, VOICE_PROTECTED_TEXT, session);
      return;
    }

    // ── Escape hatches: back/cancel, menu/restart, exit/quit/stop ──
    const escapeResult = sharedVoice ? { handled: false } : await _handleEscapeHatch(
      this.ctx,
      from,
      session,
      text,
      messageType,
      destinationPhone,
      step,
      this.sendText.bind(this),
      this.deactivateSession.bind(this),
      this.handleMessage.bind(this),
      // Lazy: the copy language costs three reads and only an exit reply uses it.
      () => this.resolveHandlerCopyLang(session),
    );
    if (escapeResult.handled) return;

    // ── ACC-181: Deterministic Instant Win menu action intercept ──
    // Handles exact cap_promo_verification / promo_verification from stale or current menus.
    // Must fire BEFORE promo-code handling, semantic routing, keywords, and FlowExecutor
    // so a stale booking/reservation session cannot consume this action.
    if (session.business_id && (text === 'cap_promo_verification' || text === 'promo_verification')) {
      const caps = (session.session_data?.capabilities as string[]) || [];
      if (!caps.includes('promo_verification')) {
        await this.sendSessionLocalizedText(from, 'This feature is not available right now.', session);
        return;
      }
      try {
        const { getActivePromoEntryCampaigns, renderPromoEntryMessage } = await import('@/lib/promotions/entry');
        const campaigns = await getActivePromoEntryCampaigns(session.business_id);
        if (campaigns.length === 0) {
          await this.sendSessionLocalizedText(from, 'No active promotions right now. Check back later! 🎰', session);
        } else {
          // renderPromoEntryMessage returns merchant-authored content — passthrough
          await this.sendText(from, renderPromoEntryMessage(campaigns));
        }
      } catch (err) {
        logger.error('[BOT] Instant Win entry error:', err);
        await this.sendSessionLocalizedText(from, 'Something went wrong. Please try again.', session);
      }
      return; // Terminate — booking/reservation/FlowExecutor cannot consume this action
    }

    // ── Promo code verification (before keyword matching) ──
    // Check if this message is a promo code attempt (keyword mode or bare code mode).
    // Pass effective capabilities from the session — the bot already resolved them,
    // so we avoid a redundant businesses.capabilities DB read here.
    // Checkout owns its own promo validation (including typed NO/SKIP codes).
    if (step !== 'apply_promo' && step !== 'enter_promo_code' && !this.dedicatedVoiceDelivery && !isChatMode && session.business_id && !isAwaitingCardPin(session)) {
      const sessionCapabilities = (session.session_data?.capabilities as string[] | undefined) || [];
      // ACC-204 Blocker 1: Read persisted provenance from session creation.
      // Only sessions created from authoritative sources (pre_resolved, dedicated_number, restart)
      // will have a trusted biz_resolution. Sessions from 'returning_customer' or 'fuzzy'
      // will have those values persisted and correctly denied by the TRUSTED_PROVENANCES set.
      const sessionProvenance = deriveReentryProvenance(session.session_data?.biz_resolution as string | undefined);
      const promoResult = await _handlePromoVerification(
        this.supabase,
        this.sendText.bind(this),
        from,
        text,
        session.business_id,
        messageId, // ACC-180: request-scoped provider message ID, not stale session state
        sessionCapabilities,
        sessionProvenance, // Original authoritative provenance from session creation
        messageType, // Interactive button/list replies are never promo codes
        pickupInbound && messageId === pickupInbound.messageId && this.inboundChannel?.id === pickupInbound.channelId
          && (this.inboundChannel.channel_type === 'dedicated' || sharedConversation?.channelId === pickupInbound.channelId)
          ? { inbound: pickupInbound, session, bindingVersion: sharedConversation?.version ?? null, guardSender: this.guardNativeSender }
          : undefined,
      );
      if (promoResult.handled) return;
    }

    // ── #197: Stale "I've Paid" button recovery ──
    // Uses canonical strict parser — only exact machine postback shapes with messageType='button'.
    // Free text "paid"/"done" is NEVER intercepted here.
    const { parseStalePaymentButton } = await import('@/lib/payments/stale-button-parser');
    const staleButton = session.business_id
      ? parseStalePaymentButton(text, messageType, step)
      : { isStalePaymentButton: false } as ReturnType<typeof parseStalePaymentButton>;

    if (staleButton.isStalePaymentButton) {
      // M598: every reply here answers "I've paid" (paid_check): never counted, never capped (R-X1).
      const PAID_CHECK: BillingPurpose = 'paid_check';
      try {
        // #375: If session has a known saved-card payment ID, use payment-ID recovery
        // instead of gateway_reference lookup (which fails for sc_pending_ references).
        const savedCardPaymentId = session.session_data?._saved_card_payment_id as string | undefined;
        if (savedCardPaymentId) {
          const { recoverSavedCardPaymentForFlow } = await import('@/lib/payments/bot-recovery');
          const scRecovery = await recoverSavedCardPaymentForFlow(this.supabase, savedCardPaymentId);

          switch (scRecovery.type) {
            case 'completed':
            case 'already_completed':
              await this.sendSessionLocalizedText(from, '✅ *Payment Confirmed!*\n\nYour payment has been verified and processed.\n\n💡 Type *my bookings* to view details, or *receipt* for your payment receipt.', session, undefined, PAID_CHECK);
              return;
            case 'requires_auth':
              // authUrl is a protected transactional value — preserve exactly
              await this.sendSessionLocalizedText(from, `🔒 Your bank requires verification.\n\nPlease complete here 👇\n${scRecovery.authUrl}\n\n⚠️ Return to WhatsApp after verifying.`, session,
                { protectedValues: [scRecovery.authUrl].filter(Boolean) as string[] }, PAID_CHECK);
              return;
            case 'terminal_decline':
              await this.sendSessionLocalizedText(from, `❌ Payment could not be completed: ${scRecovery.message || 'card declined'}.\n\nPlease try again with a different payment method by typing *Hi*.`, session,
                scRecovery.message ? { protectedValues: [scRecovery.message] } : undefined, PAID_CHECK);
              return;
            case 'quarantined':
              await this.sendSessionLocalizedText(from, 'Your payment session has expired. Please start a new payment by typing *Hi*.', session, undefined, PAID_CHECK);
              return;
            case 'indeterminate':
              await this.sendSessionLocalizedText(from, "We're still verifying your previous payment. Tap *I've Paid* again shortly.", session, undefined, PAID_CHECK);
              return;
            case 'provider_confirmed':
              await this.sendSessionLocalizedText(from, "Your payment is confirmed by the provider and is still being finalized. Tap *I've Paid* again shortly.", session, undefined, PAID_CHECK);
              return;
            case 'authority_rejected':
              // Provider may already have collected funds. Keep payment-ID authority
              // fenced and never fall through to ordinary reference recovery / retry.
              await this.sendSessionLocalizedText(from, "Your payment was received by the payment provider, but Waaiio could not safely finalize it. Please do NOT pay again. Tap *I've Paid* to check the same payment again while we resolve it.", session, undefined, PAID_CHECK);
              return;
            case 'error':
              await this.sendSessionLocalizedText(from, 'We could not verify your saved-card payment right now. Please try again shortly.', session, undefined, PAID_CHECK);
              return;
            case 'not_applicable':
              // Only genuinely non-saved-card cases may use reference recovery.
              break;
          }
        }

        const { recoverByOrderReference, recoverByPaymentReference, recoverGeneric } = await import('@/lib/payments/stale-payment-recovery');

        // Determine country code for formatting
        const { data: recBiz } = await this.supabase.from('businesses')
          .select('country_code').eq('id', session.business_id).single();
        const cc = (recBiz?.country_code || 'NG') as import('@/lib/constants').CountryCode;

        const recoveryCtx = {
          supabase: this.supabase,
          businessId: session.business_id!,
          userId: session.user_id || null,
          phone: from,
          countryCode: cc,
        };

        let result;
        if (staleButton.hasPaymentReference && staleButton.paymentReference) {
          // #219: Payment-specific locator — exact payment lookup
          result = await recoverByPaymentReference(recoveryCtx, staleButton.paymentReference);
        } else if (staleButton.hasReference && staleButton.reference) {
          // Legacy: order-reference locator — backwards compatible
          result = await recoverByOrderReference(recoveryCtx, staleButton.reference);
        } else {
          result = await recoverGeneric(recoveryCtx);
        }

        // Slice 5A: Localize recovery messages (session-based, existing sendSessionLocalizedText)
        // Protected values: references, amounts, purpose labels
        const recoveryProtected: string[] = [];
        if ('referenceCode' in result && result.referenceCode) recoveryProtected.push(result.referenceCode);
        if ('amount' in result) recoveryProtected.push(formatCurrency((result as { amount: number }).amount, cc));
        const recoveryOpts = recoveryProtected.length ? { protectedValues: recoveryProtected } : undefined;

        switch (result.type) {
          case 'confirmed':
          case 'reconciling':
          case 'not_found':
          case 'integrity_error':
          case 'error':
            await this.sendSessionLocalizedText(from, result.message, session, recoveryOpts, PAID_CHECK);
            return;

          case 'disambiguation': {
            // #219: Render payment-specific locator buttons using current sender
            const candidates = result.candidates.slice(0, 3);
            const buttons = candidates.map(c => ({
              id: `i_paid_ref:${c.gatewayReference}`,
              title: c.referenceCode.slice(0, 20),
            }));
            // Localize disambiguation body; button IDs/titles are authoritative references
            // Translate the disambiguation body with protected values
            let disambigBody = result.message;
            const disambigLang = (session.session_data._detected_language as string) || '';
            if (disambigLang && disambigLang !== 'en' && session.business_id) {
              try {
                const disambigTier = (await this.supabase.from('businesses').select('subscription_tier').eq('id', session.business_id).single()).data?.subscription_tier || 'free';
                const disambigTCtx = await this.buildTranslationContext(session.business_id, disambigTier);
                disambigBody = await translateBotResponse(disambigBody, disambigLang, disambigTCtx, recoveryOpts);
              } catch { /* fail closed to English */ }
            }
            // Use this.messageSender (bound to inbound channel) — not resolveByBusinessId (#219)
            await this.messageSender.sendButtons({
              to: from,
              body: disambigBody,
              buttons,
              billingPurpose: PAID_CHECK,
            });
            return;
          }
        }
      } catch (recoveryErr) {
        logger.error('[BOT] Stale payment recovery error (non-fatal):', recoveryErr);
        // Fall through to normal flow — better than crashing
      }
    }

    // ── #165: Recurring setup/decline button interceptor ──
    // Handles recurring_setup:{intentId}, recurring_decline:{intentId},
    // recurring_freq:{frequency}:{intentId}, recurring_consent:{action}:{intentId}
    if ((messageType === 'button' || (messageType === 'list' && text.startsWith('recurring_setup:'))) && session.business_id && (
      text.startsWith('recurring_setup:') || text.startsWith('recurring_decline:') ||
      text.startsWith('recurring_freq:') || text.startsWith('recurring_consent:')
    )) {
      if (await this.handleRecurringTap(from, text, session.business_id, session.user_id, session)) return;
    }

    // ── Unified keyword matching (replaces detectIntent + old keyword + quick reply checks) ──
    // Only fire on non-free-text steps.
    // Slice 4: bounded step-owned input precedence — when the current step has typed
    // aliases and the input matches one, skip keyword routing so the step validator
    // owns it. Unrelated keywords still fire normally on these steps.
    const STEP_OWNED_INPUTS: Record<string, Set<string>> = {
      'apply_promo': new Set(['skip', 'no', 'yes', 'skip_promo', 'enter_promo', 'promo_no', 'promo_yes']),
      'post_completion': new Set(['view options', 'options', 'book again', 'order again', 'give again', 'buy more tickets', 'my bookings', 'my orders', 'my tickets', 'my giving']),
      'campaign_view': new Set(['donate', 'yes', 'back', 'donate_yes', 'donate_back']),
      'invoice_detail': new Set(['pay', 'pay now', 'back', 'back to list', 'go back']),
      'loyalty_menu': new Set(['history', 'points', 'redeem', 'redeem reward', 'back', 'view_history', 'back_to_account']),
      'loyalty_redeem': new Set(['confirm_redeem', 'skip_redeem', 'go_back']),
      'select_action': new Set(['cancel subscription', 'cancel recurring payment', 'pause', 'details', 'history', 'cancel_sub', 'pause_sub', 'resume_sub', 'view_details', 'payment_history']),
      'subscription_details': new Set(['history', 'payments', 'back', 'payment_history', 'back_subs']),
      'queue_start': new Set(['join', 'join queue', 'status', 'my position', 'queue_checkin', 'queue_status', 'check in', 'leave queue', 'leave_queue']),
      'queue_check_status': new Set(['join', 'join queue', 'leave queue', 'queue_checkin', 'leave_queue']),
      'book_for_other': new Set(['myself', 'me', 'someone else', 'other', 'for_myself', 'for_other']),
      'addon_continue': new Set(['more', 'add more', 'done', 'continue', 'more_addons', 'done_addons']),
      'list_subscriptions': new Set(['back_to_account']),
    };
    const isFreeTextStepForKeywords = isChatMode || ['collect_name', 'collect_other_name', 'collect_email', 'special_requests', 'review_text', 'enter_amount', 'collect_address', 'queue_collect_name', 'select_business_suggestion', 'enter_referral_code', 'collect_pickup_address', 'collect_dropoff_address', 'collect_package_description', 'collect_venue', 'enter_promo_code', 'save_card_pin', 'verify_card_pin', 'replace_card_pin'].includes(step)
      || isAwaitingCardPin(session);
    const stepOwnedSet = STEP_OWNED_INPUTS[step];
    // Bounded ownership: poll_question owns postback/numeric/escape + exact current option text
    const isPollOwned = step === 'poll_question' && (
      /^poll_vote_\d+$/.test(text) || /^\d{1,2}$/.test(text.trim()) ||
      ['cancel', 'skip', 'exit', 'no thanks'].includes(text.toLowerCase().trim()) ||
      // Dynamic: exact current poll option text from session_data
      ((session.session_data?.poll_options as string[]) || [])
        .some(opt => opt.toLowerCase() === text.toLowerCase().trim())
    );
    // Bounded ownership: select_campaign owns postback/go_back/numeric + exact current campaign title
    const isCampaignOwned = step === 'select_campaign' && (
      text.startsWith('campaign_') || text === 'go_back' || /^\d{1,2}$/.test(text.trim()) ||
      // Dynamic: exact current eligible campaign title from session_data
      ((session.session_data?._campaign_titles as string[]) || [])
        .some(t => t.toLowerCase() === text.toLowerCase().trim())
    );
    const inputOwnedByStep = isPollOwned || isCampaignOwned ||
      (stepOwnedSet !== undefined && stepOwnedSet.has(text.toLowerCase().trim())) ||
      // Yoruba typed answers, with or without tone marks (#1127)
      (step === 'book_for_other' && matchBookForAnswer(text) !== null);

    if (!isFreeTextStepForKeywords && !inputOwnedByStep) {
      // Typed "updates" / "get updates" (Owner decision 2026-11-06, #591 Q6):
      // ask to confirm updates from this chat's business. Same guard as every
      // other keyword, so a free-text step still gets the words as its answer.
      if (session.business_id && isUpdatesKeyword(text)) {
        const lang = await this.resolveHandlerCopyLang(session);
        await askUpdatesOptIn(this.supabase, {
          phone: from, lang, source: 'keyword', businessId: session.business_id,
          // Consent-control replies are platform-scoped, like the #942 tap replies.
          sendText: (msg) => this.sendPlatformText(from, msg),
          sendButtons: (body, buttons) => this.messageSender.sendButtons({ to: from, body, buttons }),
        });
        return;
      }

      // Use cached category from session_data (saved during session creation)
      const businessCategory = (session.session_data?.business_category as string) || null;

      const keywords = await loadUnifiedKeywords(this.supabase, session.business_id, businessCategory);
      const kwMatch = matchUnifiedKeyword(text, keywords);

      if (kwMatch && !(sharedVoice && kwMatch.action_type === 'start_capability')) {
        if (sharedVoice && (kwMatch.action_type === 'start_flow'
          || (kwMatch.action_type === 'show_menu' && parseKeywordPayload(kwMatch.payload)?.message === 'greeting'))) {
          await this.sendSessionLocalizedText(from, VOICE_PROTECTED_TEXT, session);
          return;
        }
        if (this.dedicatedVoiceDelivery && !['reply', 'acknowledge', 'show_menu', 'start_flow', 'start_capability'].includes(kwMatch.action_type)) {
          await this.sendSessionLocalizedText(from, VOICE_PROTECTED_TEXT, session);
          return;
        }
        if (sharedVoice && !(await this.guardSharedVoice(session))) return;
        const handled = await this.executeKeywordAction(from, session, kwMatch);
        if (handled) return;
      }
    }

    // Handle save card PIN creation and replacement PIN verification
    if (step === 'save_card_pin' || step === 'verify_card_pin') {
      await _handleCardPinStep(this.supabase, this.sendText.bind(this), from, session, text,
        async (msg) => { await this.messageSender.sendButtons(msg); });
      return;
    }
    if (step === 'replace_card_pin') {
      const { handleReplacementPinStep } = await import('./handlers/saved-cards');
      await handleReplacementPinStep(this.supabase, this.sendText.bind(this), from, session, text);
      return;
    }

    // (saved-card commands moved earlier — before no-session path)

    // ── Directory flow steps (shared-number business discovery) ──
    if (step === 'directory_search' || step === 'directory_results') {
      // S-1 (#256): Ensure platform discovery mode for all directory sends
      if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
      const dirSend = this.buildDirectorySend();
      const dirData = session.session_data as unknown as DirectorySessionData;
      const dirLang = directoryLanguage(session.session_data);
      const dirCountry = dirData._directory_country || null;
      const saveDirectory = async (data: DirectorySessionData) => {
        await this.supabase.from('bot_sessions').update({
          current_step: 'directory_results',
          session_data: { ...session.session_data, ...data },
        }).eq('id', session.id);
      };
      // A directory pick enters the business: search picks as 'fuzzy', past businesses
      // as 'returning_customer' (the provenance each had before #1072).
      const enterPick = async (pick: { businessId: string; botCode: string }, provenance: 'fuzzy' | 'returning_customer') => {
        if (sharedConversation) {
          return this.handleMessage(from, pick.botCode, messageType, destinationPhone,
            undefined, undefined, undefined, provenance, {
              id: session.id, version: session.version ?? 0,
              conversationVersion: sharedConversation.version, businessId: pick.businessId,
            });
        }
        await this.deactivateSession(session.id);
        await this.handleMessage(from, pick.botCode, messageType, destinationPhone, pick.businessId, undefined, undefined, provenance);
      };

      // An old next-steps button (View Options, Book again, My orders…) is navigation,
      // never a search for its own id.
      if (isNextStepsNavigation(text)) {
        return this.resumeStaleNextSteps(text, from, messageType, destinationPhone, viewOptionsTap?.businessId,
          (await getProfile())?.id || null, session, sharedConversation, viewOptionsTap?.historyKind);
      }

      // Navigation commands → restart directory
      if (/^(menu|back|exit|home|cancel|quit|stop|restart|start\s*over|directory|search)$/i.test(text)) {
        await this.deactivateSession(session.id);
        await this.handleMessage(from, 'home', messageType, destinationPhone);
        return;
      }

      // "Find a business" / "Search again" button
      if (text === 'dir_find') {
        await this.sendPlatformText(from, getFlowCopy(dirLang, 'directory.search_prompt'));
        return;
      }

      // "Browse categories" button and a category picked from that list (#1072)
      if (text === 'dir_categories') {
        await sendDirectoryCategories(this.supabase, dirSend, from, dirCountry, dirLang);
        return;
      }
      const pickedCategory = directoryCategoryFromPostback(text);
      if (pickedCategory) {
        const catData = await handleDirectoryCategorySearch(this.supabase, dirSend, from, pickedCategory, dirCountry, dirLang);
        if (catData) await saveDirectory(catData);
        return;
      }

      // Result, close match or past business (dir_biz_<uuid>; legacy dir_result_N /
      // dir_sug_N; numeric). Ids are checked against this session's stored lists.
      const selection = await handleDirectorySelection(this.supabase, dirSend, from, text, dirData, dirLang);
      if (selection) return enterPick(selection, selection.source === 'past' ? 'returning_customer' : 'fuzzy');
      // A stale or unavailable pick was answered; never run it as a search.
      if (isDirectoryPickPostback(text)) return;

      // Returning-customer quick-pick buttons from before #1072 (biz_0, biz_1)
      const bizBtnMatch = text.match(/^biz_(\d+)$/i);
      if (bizBtnMatch && dirData.suggestions) {
        const idx = parseInt(bizBtnMatch[1], 10);
        const picks = (dirData.suggestions as Array<{ id: string; name: string; bot_code: string }>);
        const pick = picks[idx];
        if (pick) return enterPick({ businessId: pick.id, botCode: pick.bot_code }, 'returning_customer');
      }

      // Check if text is a bot code (exact match bypasses directory)
      const botCodeDetection = await this.detectBotCode(text);
      if (botCodeDetection) {
        if (sharedConversation) {
          await this.deactivateSession(session.id);
          return this.handleMessage(from, text, messageType, destinationPhone,
            undefined, undefined, undefined, 'bot_code', {
              conversationVersion: sharedConversation.version, businessId: botCodeDetection,
            });
        }
        await this.deactivateSession(session.id);
        // Typed bot code in directory — resolution source 'bot_code'
        await this.handleMessage(from, text, messageType, destinationPhone, botCodeDetection, undefined, undefined, 'bot_code');
        return;
      }

      // Check for "connect <name>" / "switch <name>"
      const connectMatch = text.match(/^(?:connect|switch)\s+(.+)$/i);
      if (connectMatch) {
        const connectResult = await handleConnectCommand(
          this.supabase, dirSend, from, connectMatch[1].trim(),
          dirCountry, dirLang,
        );
        if (connectResult.action === 'enter') {
          await this.deactivateSession(session.id);
          // Connect command match — resolution source 'fuzzy'
          await this.handleMessage(from, connectResult.botCode, messageType, destinationPhone, connectResult.businessId, undefined, undefined, 'fuzzy');
          return;
        }
        if (connectResult.action === 'suggestions' && connectResult.sessionData) {
          await saveDirectory(connectResult.sessionData);
          return;
        }
        if (connectResult.action === 'search' && connectResult.sessionData) {
          await saveDirectory(connectResult.sessionData);
          return;
        }
        // action === 'none' → fall through to directory search below
      }

      // Run a directory search with the text
      const searchData = await handleDirectorySearch(
        this.supabase, dirSend, from, text, dirCountry, dirLang,
      );
      if (searchData?._directory_enter) return enterPick(searchData._directory_enter, 'fuzzy');
      if (searchData) {
        // No results: also offer the businesses the customer used before (#1072).
        let past: Array<{ id: string; name: string; bot_code: string }> = [];
        if (!searchData._directory_results?.length && !searchData._directory_suggestions?.length && !searchData._directory_near) {
          past = (await this.findReturningCustomerBusinesses(from, null, dirCountry)).slice(0, 3);
          await sendPastBusinesses(dirSend, from, past, 'id', dirLang);
        }
        await saveDirectory({ ...searchData, ...(past.length > 0 ? { suggestions: past } : {}) });
      }
      return;
    }

    // Handle "Did you mean?" business selection
    if (step === 'select_business_suggestion') {
      // S-1: No business is bound in this step — all replies must be platform-scoped
      if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
      const suggestions = (session.session_data.suggestions || []) as { id: string; name: string; bot_code: string }[];

      // Shared CAS helpers for pending-STOP handling (used by both Option C and picker blocks)
      const _fallbackCasClaim = async (): Promise<boolean> => {
        const { data: casResult, error: casErr } = await this.supabase.rpc('update_session_cas', {
          p_session_id: session.id,
          p_expected_version: session.version ?? 0,
          p_current_step: session.current_step,
          p_session_data: { ...session.session_data, _claimed: true },
        });
        if (casErr || !casResult?.success) {
          if (casResult?.reason === 'version_conflict') return false;
          logger.warn('[STOP] Fallback CAS claim failed:', casResult?.reason || casErr?.message);
          return false;
        }
        session.version = casResult.version;
        return true;
      };
      const _fallbackCasReleaseClaim = async (): Promise<boolean> => {
        const releaseData = { ...session.session_data };
        delete (releaseData as Record<string, unknown>)._claimed;
        try {
          const { data } = await this.supabase.rpc('update_session_cas', {
            p_session_id: session.id,
            p_expected_version: session.version ?? 0,
            p_current_step: session.current_step,
            p_session_data: releaseData,
          });
          if (data?.success) { session.version = data.version; return true; }
          return false;
        } catch { return false; }
      };
      const _fallbackCasDeactivate = async () => {
        const { data: casResult, error: casErr } = await this.supabase.rpc('update_session_cas', {
          p_session_id: session.id,
          p_expected_version: session.version ?? 0,
          p_current_step: 'complete',
          p_session_data: { ...session.session_data, is_active: false, _claimed: true },
        });
        if (casErr || !casResult?.success) {
          if (casResult?.reason === 'version_conflict') return false;
          logger.warn('[STOP] Fallback CAS deactivate failed:', casResult?.reason || casErr?.message);
          return false;
        }
        await this.deactivateSession(session.id);
        return true;
      };

      // ── Pending-STOP: Option C disambiguation (stop_merchant / stop_platform) ──
      // FALLBACK path — primary handling is the early dispatcher above get_bot_context.
      if (session.session_data._pending_stop_choice && !session.session_data._claimed) {
        const choiceData = session.session_data._pending_stop_choice as {
          merchantId?: string; merchantName?: string; channelId?: string;
          candidates?: Array<{ id: string; name: string; bot_code: string }>;
        };
        // Channel provenance check: resolve and reject cross-channel replay; fail closed on lookup error
        if (destinationPhone) {
          const { data: currentCh, error: chErr } = await this.supabase
            .from('whatsapp_channels').select('id')
            .eq('phone_number_id', destinationPhone).eq('is_active', true).maybeSingle();
          if (chErr || !currentCh) {
            logger.warn('[STOP] Fallback Option C: channel lookup failed, rejecting', { err: chErr?.message });
            return; // Fail closed
          }
          if (!choiceData.channelId || currentCh.id !== choiceData.channelId) {
            logger.warn('[STOP] Cross-channel Option C replay rejected or missing provenance', { stored: choiceData.channelId, current: currentCh.id });
            return;
          }
        }
        if (text === 'stop_merchant') {
          if (choiceData.merchantId) {
            // CAS-claim first (prevents concurrent double-write), then persist
            const claimed = await _fallbackCasClaim();
            if (!claimed) return;
            const persisted = await this._recordMerchantOptOut(from, choiceData.merchantId);
            if (persisted) {
              await _fallbackCasDeactivate(); // Session cleanup — opt-out already safe
              const noticeLimit = await checkRateLimitAsync(`bot_stop_confirm:${from}`, 1, 60_000);
              if (noticeLimit.allowed) {
                await this.sendPlatformText(from, `You have been unsubscribed from *${choiceData.merchantName || 'this business'}*. You will no longer receive their messages. Send START to resubscribe.`);
              }
            } else {
              // Persistence failed — release claim so customer can retry
                const released = await _fallbackCasReleaseClaim();
              await this.sendPlatformText(from, released
                ? 'Something went wrong recording your unsubscribe. Please try again.'
                : 'Something went wrong. Please send STOP again to restart.');
            }
          } else if (choiceData.candidates && choiceData.candidates.length > 0) {
            // Multi-merchant Option C → show picker (no opt-out yet, CAS first)
            const casClaimed = await _fallbackCasDeactivate();
            if (!casClaimed) return;
            const cands = choiceData.candidates;
            const sugSess = await this.createNullBizSuggestionSession(from, null, {
              suggestions: cands,
              _pending_stop: true,
              _pending_stop_channel_id: choiceData.channelId,
            });
            if (sugSess) {
              if (cands.length <= 3) {
                await this.sendPlatformButtons(from, 'Which business would you like to unsubscribe from?',
                  cands.slice(0, 3).map((s, i) => ({ id: `biz_${i}`, title: truncTitle(s.name) })));
              } else {
                const list = cands.slice(0, 10).map((s, i) => `${i + 1}. *${s.name}*`).join('\n');
                await this.sendPlatformText(from, `Which business would you like to unsubscribe from?\n\n${list}\n\nReply with the number to select, or send *cancel* to abort.`);
              }
            } else {
              await this.sendPlatformText(from, 'Something went wrong. Please try sending STOP again.');
            }
          }
          return;
        }
        if (text === 'stop_platform') {
          // CAS-claim first, then persist
          const claimed = await _fallbackCasClaim();
          if (!claimed) return;
          const persisted = await this._recordPlatformOptOut(from);
          if (persisted) {
            await _fallbackCasDeactivate(); // Session cleanup — opt-out already safe
            const noticeLimit = await checkRateLimitAsync(`bot_stop_confirm:${from}`, 1, 60_000);
            if (noticeLimit.allowed) {
              await this.sendPlatformText(from, 'You have been unsubscribed from Waaiio launch updates.');
            }
          } else {
            // Persistence failed — release claim so customer can retry
                const released2 = await _fallbackCasReleaseClaim();
            await this.sendPlatformText(from, released2
              ? 'Something went wrong recording your unsubscribe. Please try again.'
              : 'Something went wrong. Please send STOP again to restart.');
          }
          return;
        }
        // Unrecognized reply to Option C — reprompt
        await this.sendPlatformButtons(from, 'Which would you like to unsubscribe from?', [
          { id: 'stop_merchant', title: truncTitle(choiceData.merchantName || 'Business') },
          { id: 'stop_platform', title: 'Waaiio updates' },
        ]);
        return;
      }

      // ── Pending-STOP: merchant picker (user selects which merchant to stop) ──
      // FALLBACK path — primary handling is the early dispatcher above get_bot_context.
      // P1 Codex fix: validate inbound channel + atomic CAS claim before mutation
      if (session.session_data._pending_stop && !session.session_data._claimed) {
        // Channel provenance check: fail closed on lookup error
        const storedChannelId = session.session_data._pending_stop_channel_id as string | undefined;
        if (destinationPhone) {
          const { data: currentCh, error: chErr } = await this.supabase
            .from('whatsapp_channels').select('id')
            .eq('phone_number_id', destinationPhone).eq('is_active', true).maybeSingle();
          if (chErr || !currentCh) {
            logger.warn('[STOP] Fallback picker: channel lookup failed, rejecting', { err: chErr?.message });
            return; // Fail closed
          }
          // P1 Codex fix: fail closed on missing/null channel provenance
          if (!storedChannelId || currentCh.id !== storedChannelId) {
            logger.warn('[STOP] Cross-channel picker replay rejected or missing provenance', { stored: storedChannelId, current: currentCh.id });
            return;
          }
        }

        let selectedBiz: { id: string; name: string; bot_code: string } | null = null;
        const btnMatch = text.match(/^biz_(\d+)$/i);
        if (btnMatch) {
          const idx = parseInt(btnMatch[1], 10);
          selectedBiz = suggestions[idx] || null;
        }
        if (!selectedBiz) {
          const numMatch = text.match(/^(\d+)$/);
          if (numMatch) {
            const idx = parseInt(numMatch[1], 10) - 1;
            selectedBiz = suggestions[idx] || null;
          }
        }
        if (selectedBiz) {
          // Verify selected business is in the stored candidate list
          const candidateIds = new Set(suggestions.map(s => s.id));
          if (!candidateIds.has(selectedBiz.id)) {
            logger.warn('[STOP] Selected business not in candidates:', selectedBiz.id);
            return;
          }

          // CAS-claim first (prevents concurrent double-write), then persist
          const claimed = await _fallbackCasClaim();
          if (!claimed) return; // Concurrent reply already won
          const persisted = await this._recordMerchantOptOut(from, selectedBiz.id);
          if (persisted) {
            // CAS-deactivate session after successful persistence
            const { data: casResult, error: casErr } = await this.supabase.rpc('update_session_cas', {
              p_session_id: session.id,
              p_expected_version: session.version ?? 0,
              p_current_step: 'complete',
              p_session_data: { ...session.session_data, is_active: false },
            });
            if (casErr || !casResult?.success) {
              // Opt-out is recorded (safe), but session cleanup failed — log and continue
              logger.warn('[STOP] Picker CAS cleanup failed (opt-out already recorded):', casResult?.reason || casErr?.message);
            } else {
              await this.deactivateSession(session.id);
            }
            const noticeLimit = await checkRateLimitAsync(`bot_stop_confirm:${from}`, 1, 60_000);
            if (noticeLimit.allowed) {
              await this.sendPlatformText(from, `You have been unsubscribed from *${selectedBiz.name}*. You will no longer receive their messages. Send START to resubscribe.`);
            }
          } else {
            // Persistence failed — release claim so customer can retry
                const released3 = await _fallbackCasReleaseClaim();
            await this.sendPlatformText(from, released3
              ? 'Something went wrong recording your unsubscribe. Please try again.'
              : 'Something went wrong. Please send STOP again to restart.');
          }
          return;
        }
        // Cancel/abort pending stop
        if (/^(cancel|exit|nevermind|no)$/i.test(text)) {
          await this.deactivateSession(session.id);
          await this.sendPlatformText(from, 'No problem. You have not been unsubscribed.');
          return;
        }
        // Unrecognized — reprompt
        await this.sendPlatformText(from, 'Please select a business from the list above, or send *cancel* to abort.');
        return;
      }

      let selectedBiz: { id: string; name: string; bot_code: string } | null = null;

      // Handle navigation commands at suggestion step (no business_id, so escape hatch guard skips these)
      if (/^(menu|back|exit|home|cancel|quit|stop|restart|start\s*over|hi|hello|hey)$/i.test(text)) {
        await this.deactivateSession(session.id);
        await this.handleMessage(from, 'Hi', messageType, destinationPhone);
        return;
      }

      // Check for "No" / rejection
      const isNo = /^(biz_no|no|nah|nope|wrong|not)$/i.test(text);
      if (isNo) {
        await this.deactivateSession(session.id);
        await this.sendPlatformLocalizedText(from, 'No problem! Send a *business code* to connect to a business.\n\nOr type *switch* followed by a name, e.g.:\n_switch Bukka Hut_', session);
        return;
      }

      // Check for "Yes" (for single-match confirmation)
      const isYes = /^(yes|yeah|yep|yea|sure|correct|ok|okay|biz_0)$/i.test(text);
      if (isYes && suggestions.length > 0) {
        selectedBiz = suggestions[0];
      }

      if (!selectedBiz) {
        // Match button reply (biz_0, biz_1, biz_2)
        const btnMatch = text.match(/^biz_(\d+)$/i);
        if (btnMatch) {
          const idx = parseInt(btnMatch[1], 10);
          selectedBiz = suggestions[idx] || null;
        }
      }

      if (!selectedBiz) {
        // Match number reply (1, 2, 3)
        const numMatch = text.match(/^(\d+)$/);
        if (numMatch) {
          const idx = parseInt(numMatch[1], 10) - 1;
          selectedBiz = suggestions[idx] || null;
        }
      }

      if (!selectedBiz) {
        // Try matching by name (partial, case-insensitive)
        const lower = text.toLowerCase();
        selectedBiz = suggestions.find(s => s.name.toLowerCase().includes(lower)) || null;
      }

      if (selectedBiz) {
        if (sharedConversation) {
          // The database consumes this stored picker together with the binding CAS.
          return this.handleMessage(from, selectedBiz.bot_code, messageType, destinationPhone,
            undefined, undefined, undefined, 'fuzzy', {
              id: session.id, version: session.version ?? 0,
              conversationVersion: sharedConversation.version, businessId: selectedBiz.id,
            });
        }
        await this.deactivateSession(session.id);
        return this.handleMessage(from, selectedBiz.bot_code, messageType, destinationPhone);
      } else {
        await this.sendPlatformLocalizedText(from, 'Please select one of the options above, or send a *business code* to connect.', session);
        return;
      }
    }

    // Handle post-completion menu (after successful transaction)
    if (step === 'post_completion') {
      // Normalize typed aliases to canonical postback IDs
      const pcLower = text.toLowerCase().trim();
      const pcAliasMap: Record<string, string> = {
        'view options': 'pc_options', 'options': 'pc_options',
        'book again': 'pc_again', 'order again': 'pc_again', 'give again': 'pc_again', 'buy more tickets': 'pc_again',
        'my bookings': 'pc_history', 'my orders': 'pc_history', 'my tickets': 'pc_history', 'my giving': 'pc_history',
      };
      const pcText = pcAliasMap[pcLower] || text;

      // ACC-204 R4: Read provenance from session BEFORE deactivation for all pc_ paths
      const pcProvenance = deriveReentryProvenance(session.session_data?.biz_resolution as string | undefined);
      if (pcText === 'pc_options' || pcText === 'pc_done') {
        // Keep shared selection and show the menu directly, not another repeat suggestion.
        const data = { ...repeatSessionData(session.session_data), _force_capability_menu: true };
        const { data: saved, error } = await this.supabase.rpc('update_session_cas', {
          p_session_id: session.id, p_expected_version: session.version ?? 0,
          p_current_step: 'select_capability', p_session_data: data,
        });
        if (error) throw error;
        if (!saved?.success) return;
        session.current_step = 'select_capability'; session.session_data = data; session.version = saved.version;
        const { data: business } = await this.supabase.from('businesses').select(LEGACY_BUSINESS_FIELDS).eq('id', session.business_id).single();
        if (business) await this.flowExecutor.execute(from, '', session, business);
        return;
      }
      if (pcText === 'pc_again') {
        // Start over at the same business
        await this.deactivateSession(session.id);
        if (session.business_id) {
          const { data: biz } = await this.supabase
            .from('businesses').select('bot_code').eq('id', session.business_id).single();
          // ACC-204 R4: Carry forward original provenance
          await this.handleMessage(from, biz?.bot_code || 'Hi', messageType, destinationPhone, session.business_id, undefined, undefined, pcProvenance, undefined, true);
        }
        return;
      }
      if (pcText === 'pc_history') {
        // Route to the appropriate history view based on capability
        const cap = session.session_data._post_completion_cap as string || '';
        if (cap === 'ordering') {
          session.current_step = 'my_orders';
          await this.supabase.from('bot_sessions').update({ current_step: 'my_orders' }).eq('id', session.id);
          await this.handleMyOrders(session, from, '');
        } else if (cap === 'giving' || cap === 'crowdfunding') {
          // Show giving history inline then deactivate
          await this.deactivateSession(session.id);
          await this.handleMessage(from, 'my giving', messageType, destinationPhone);
        } else {
          session.current_step = 'my_bookings';
          await this.supabase.from('bot_sessions').update({ current_step: 'my_bookings' }).eq('id', session.id);
          await this.handleMyBookings(session, from, '');
        }
        return;
      }
      // Any other text at post_completion — check if it looks like a real new request
      // vs a stale button tap from the just-completed flow (e.g. "Continue" from T&C)
      const staleButtons = ['continue', 'confirm', 'yes', 'ok', 'done', 'confirm ✓', 'continue ✅'];
      if (staleButtons.includes(text.toLowerCase().trim())) {
        // Ignore stale button taps — don't restart the flow
        return;
      }
      // Genuine new input — restart
      await this.deactivateSession(session.id);
      await this.handleMessage(from, text, messageType, destinationPhone);
      return;
    }

    // Handle built-in steps (my_bookings, modify_booking, my_orders, order_detail)
    if (step === 'my_bookings') {
      await this.handleMyBookings(session, from, text);
      return;
    }
    if (step === 'modify_booking') {
      await this.handleModifyBooking(session, from, text);
      return;
    }
    if (step === 'my_orders') {
      await this.handleMyOrders(session, from, text);
      return;
    }
    if (step === 'order_detail') {
      await this.handleOrderDetailAction(session, from, text);
      return;
    }
    if (step === 'refund_select' || step === 'refund_reason') {
      await this.handleRefundRequest(session, from, text);
      return;
    }

    // ── Welcome button postback handling ──
    const wbMatch = text.match(/^wb_(\d)$/i);
    if (wbMatch && session.business_id) {
      try {
        const customConfig = await loadBotCustomConfig(this.supabase, session.business_id);
        const idx = parseInt(wbMatch[1], 10);
        const btn = customConfig.welcome_buttons[idx];
        if (btn) {
          if (btn.action === 'quick_reply' && btn.payload) {
            const qrMatch = matchQuickReply(btn.payload, customConfig.quick_replies);
            if (qrMatch) {
              await this.sendText(from, qrMatch.response);
              return;
            }
          }
          if (btn.action === 'url' && btn.payload) {
            await this.sendText(from, btn.payload);
            return;
          }
          if (btn.action === 'start_flow') {
            // Re-execute current step with empty input to show the prompt
            const { data: biz } = await this.supabase
              .from('businesses')
              .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway, is_whitelabel')
              .eq('id', session.business_id)
              .single();
            const _startFlowOv = session.business_id ? await getOverrides(session.business_id) : emptyOverrides;
            await runWithTranslationOverrides(_startFlowOv, () =>
              this.flowExecutor.execute(from, '', session as unknown as BotSession, biz as BusinessRecord | null)
            );
            return;
          }
        }
      } catch (err) {
        // #976: a refused flow reply goes to the #682 notice below, not on to more routing.
        if (isFinancialDenial(err)) throw err;
        logger.error('[BOT] Welcome button handler error (non-fatal):', err);
      }
    }

    // ── CAS-004: Canonical action dispatcher for resumed sessions ──
    // Works from ANY step (not just greeting/select_capability) for high-confidence
    // non-CREATE_NEW actions. "Where is my order?" while booking → order history.
    // Exclude free-text input steps where text should go to the flow validator.
    const casFreeTextSteps = ['collect_name', 'collect_other_name', 'collect_email', 'special_requests', 'review_text', 'enter_amount', 'collect_address', 'queue_collect_name', 'enter_referral_code', 'collect_pickup_address', 'collect_dropoff_address', 'collect_package_description', 'collect_venue', 'enter_promo_code', 'save_card_pin', 'verify_card_pin', 'replace_card_pin'];
    const awaitingCardPin = isAwaitingCardPin(session);
    const isCheckoutPromoAlias = (step === 'apply_promo' || step === 'enter_promo_code') && isPromoDeclineCode(text.trim().toUpperCase());
    const isCasExcluded = isChatMode || casFreeTextSteps.includes(step) || awaitingCardPin || isCheckoutPromoAlias;
    // Typed answers (names, emails, addresses, amounts, notes) go to the step's own validator.
    // The LLM intent fallback (~1 s) cannot add anything there, so those steps use regex only.
    const skipIntentLLM = awaitingCardPin || isCheckoutPromoAlias || casFreeTextSteps.includes(step) || ['edit_name', 'edit_address', 'enter_donor_name', 'waitlist_collect_name', 'collect_guest_names', 'enter_donation_amount', 'collect_design_notes', 'collect_measurements', 'feedback_comment', 'rsvp_dietary', 'airport_pickup_flight'].includes(step);
    // Skip AI classification for deterministic postback IDs — these are button/list taps
    // that will be handled by the flow executor's step-specific validate() function
    const isDeterministicPostback = /^(cap_|class_session_|wb_\d|pc_|restart_|rsvp_|accept_quote_|reject_quote_|TK-|go_back_biz|switch_biz|browse_menu|dir_result_\d+|dir_sug_\d+|dir_biz_[0-9a-f-]{36}|dir_cat_[a-z0-9_]{1,40}|dir_categories|dir_find|\d{1,2})$/.test(text)
      || (messageType === 'button' || messageType === 'list');
    let resumedCanonical: import('./canonical-understanding').CanonicalUnderstanding | null = null;
    // CAS-004 and the AI layer below both need the session business's tier/category and
    // conversation config. The revalidated business already has the tier; read the config once.
    const resumedBizId = session.business_id;
    const revalidatedBiz = _cachedBusiness?.id === resumedBizId ? _cachedBusiness : null;
    const loadResumedBiz = async () => revalidatedBiz
      ?? (await this.supabase.from('businesses').select('subscription_tier, category').eq('id', resumedBizId).single()).data;
    const loadResumedConvConfig = () => this.aiConfig.conversationConfig(resumedBizId!);
    _bmark(isDeterministicPostback ? 'cas004_skipped_deterministic' : 'cas004_start');
    if (session.business_id && text && !isCasExcluded && !isDeterministicPostback) {
      try {
        const { understandCanonicalMessage } = await import('./canonical-understanding');
        // Load business tier for language entitlement
        const bizForCas = await loadResumedBiz();
        resumedCanonical = await understandCanonicalMessage({
          text, businessId: session.business_id,
          businessCategory: bizForCas?.category || (session.session_data?.business_category as string) || null,
          subscriptionTier: bizForCas?.subscription_tier || 'free',
          supabase: this.supabase,
          loadConfiguredLanguages: bizId => this.aiConfig.languages(bizId),
          skipLLM: skipIntentLLM,
          verifiedVoiceTranscript: Boolean(this.dedicatedVoiceDelivery?.text),
        });

        if (this.dedicatedVoiceDelivery && (resumedCanonical.requestedAction === 'manage_existing' || resumedCanonical.requestedAction === 'read_history')) {
          await this.sendSessionLocalizedText(from, VOICE_PROTECTED_TEXT, session);
          return;
        }
        // Language blocked — use actual allowed language names
        if (resumedCanonical.languageBlocked) {
          const rLangNames = resumedCanonical.allowedLanguageNames || ['English'];
          await this.sendText(from, `This business currently supports ${rLangNames.join(' and ')}. Please send your message in ${rLangNames.length === 1 ? rLangNames[0] : 'one of those languages'}.`);
          return;
        }

        // Non-CREATE_NEW action → dispatch ONLY with high confidence
        const resumedConvConfig = await loadResumedConvConfig();
        if (!sharedVoice && resumedCanonical.requestedAction && resumedCanonical.requestedAction !== 'create_new' && resumedCanonical.requestedAction !== 'navigation'
            && resumedCanonical.confidence >= resumedConvConfig.autoRouteThreshold) {
          const { dispatchAction, sendActionRecovery } = await import('./action-dispatcher');
          const actionResult = await dispatchAction({
            supabase: this.supabase, messageSender: this.messageSender,
            flowExecutor: this.flowExecutor, from, businessId: session.business_id,
            businessName: (session.session_data?.business_name as string) || '',
            sessionData: session.session_data || {},
            semanticFamily: resumedCanonical.semanticFamily,
            requestedAction: resumedCanonical.requestedAction,
            originalText: text,
            existingSession: { id: session.id, version: session.version || 0 },
          });
          if (actionResult.handled) return;
          await sendActionRecovery(this.messageSender, from, resumedCanonical.requestedAction, actionResult.reason || 'no_handler');
          return;
        }
      } catch (err) {
        logger.warn('[BOT] CAS-004 action routing error (non-fatal):', this.dedicatedVoiceDelivery ? 'Voice understanding failed' : err);
      }
    }

    // ── Conversational AI Layer (feature-flagged) ──
    // Runs AFTER specialized handlers / keywords / escape hatches, BEFORE the
    // fallback flow executor path.  Only fires when the business has AI enabled
    // in its conversation config.
    if (session.business_id && text && !isDeterministicPostback && !awaitingCardPin && !isCheckoutPromoAlias) {
      try {
        const convConfig = await loadResumedConvConfig();
        if (convConfig.aiEnabled) {
          const orchestrator = new ConversationOrchestrator(this.supabase, convConfig);
          // Load subscription tier from session or DB for LLM tier gating
          let sessionTier: string | undefined;
          if (session.business_id) {
            const bizTierData = await loadResumedBiz();
            sessionTier = bizTierData?.subscription_tier || 'free';
          }
          const understanding = await orchestrator.understand(
            text,
            session.business_id,
            (session.session_data?.business_category as string) || null,
            session as BotSession,
            from,
            undefined,
            sessionTier,
            resumedCanonical || undefined, // CAS-004: avoid second LLM call
            { skipLLM: skipIntentLLM, verifiedVoiceTranscript: Boolean(this.dedicatedVoiceDelivery?.text) },
          );

          // Handle temporary questions (mid-flow "what are your hours?" etc.)
          if (
            understanding.recommendedAction === 'answer_business_question' &&
            understanding.temporaryQuestion
          ) {
            const bizName = (session.session_data?.business_name as string) || 'this business';
            const answer = await answerTemporaryQuestion(
              this.supabase,
              session.business_id,
              understanding.temporaryQuestion,
              bizName,
            );
            if (answer) {
              const capLabel = understanding.activeCapability
                ? understanding.activeCapability.replace(/_/g, ' ')
                : 'in a flow';
              const resumeText = session.current_step
                ? `\n\nYou were ${capLabel}. Let's continue!`
                : '';
              await this.sendText(from, answer + resumeText);
              return;
            }
          }

          // Handle corrections ("actually change the date to Friday")
          if (
            understanding.recommendedAction === 'apply_correction' &&
            understanding.corrections?.length
          ) {
            const correction = understanding.corrections[0];
            const updatedData = applyCorrection(
              session.session_data || {},
              correction,
            );
            if (sharedVoice && !(await this.guardSharedVoice(session))) return;
            const { data: casCorrResult, error: casCorrError } = await this.supabase.rpc('update_session_cas', {
              p_session_id: session.id,
              p_expected_version: session.version ?? 0,
              p_current_step: session.current_step,
              p_session_data: updatedData,
            });
            if (casCorrError) {
              logger.error('[CORRECTION] CAS RPC error:', casCorrError.message);
              throw casCorrError;
            }
            if (!casCorrResult?.success) {
              if (casCorrResult?.reason === 'version_conflict') return;
              logger.error('[CORRECTION] CAS unexpected failure:', casCorrResult?.reason);
              throw new Error(`CAS failure: ${casCorrResult?.reason || 'unknown'}`);
            }
            session.version = casCorrResult.version;
            await this.sendText(
              from,
              `Got it! Changed ${correction.field} to ${String(correction.newValue)}.`,
            );
            // Let the flow executor re-prompt the current step on next message
            return;
          }

          // Handle clarification ("did you mean booking or ordering?")
          if (understanding.recommendedAction === 'show_clarification') {
            const capability = understanding.activeCapability;
            if (capability) {
              if (this.sharedVoiceSession && !(await this.guardSharedVoiceSend())) return;
              await this.messageSender.sendButtons({
                to: from,
                body: `It looks like you want to ${understanding.intent}. Is that right?`,
                buttons: [
                  { id: `confirm_${capability}`, title: 'Yes' },
                  { id: 'show_menu', title: 'Show menu' },
                  { id: 'talk_to_human', title: 'Talk to someone' },
                ],
              });
              return;
            }
          }

          // Handle marketplace search (no business context needed)
          if (!this.dedicatedVoiceDelivery && understanding.recommendedAction === 'search_marketplace') {
            const hiddenIds = await loadDirectoryHiddenIds(this.supabase);
            if (hiddenIds === null) {
              await this.sendText(from, 'Business search is temporarily unavailable. Please try again shortly.');
              return;
            }
            const searchResult = await searchMarketplace(this.supabase, {
              category: understanding.entities.category,
              query:
                understanding.entities.serviceName ||
                understanding.entities.productName,
              locationText: understanding.entities.locationText,
              latitude: understanding.entities.latitude,
              longitude: understanding.entities.longitude,
              supportsDelivery: understanding.entities.deliveryRequired,
              partySize: understanding.entities.partySize,
              budgetMax: understanding.entities.budgetMax,
              country: undefined, // country_code not on BusinessRecord at this point
              excludeIds: hiddenIds,
            });
            if (!searchResult.ok) {
              await this.sendText(from, 'Business search is temporarily unavailable. Please try again shortly.');
              return;
            }
            const formatted = formatMarketplaceResults(searchResult.results, text);
            await this.sendText(from, formatted);
            return;
          }

          // High confidence — auto-route to flow with pre-populated entities
          if (
            understanding.recommendedAction === 'start_flow' &&
            understanding.activeCapability
          ) {
            const prePopulate: Record<string, unknown> = {};
            if (understanding.entities.date)
              prePopulate.selected_date = understanding.entities.date;
            if (understanding.entities.time)
              prePopulate.selected_time = understanding.entities.time;
            if (understanding.entities.serviceName)
              prePopulate._service_keyword =
                understanding.entities.serviceName;
            if (understanding.entities.quantity)
              prePopulate.party_size = understanding.entities.quantity;

            if (!sharedVoice && Object.keys(prePopulate).length > 0) {
              const merged = { ...session.session_data, ...prePopulate };
              await this.supabase
                .from('bot_sessions')
                .update({ session_data: merged })
                .eq('id', session.id);
            }
            // Don't return — let the normal flow routing pick up with enriched session
          }
        }
      } catch (err) {
        // Non-fatal: if the AI layer fails, fall through to default behavior
        logger.error('[BOT] Conversational AI layer error (non-fatal):', this.dedicatedVoiceDelivery ? 'Voice understanding failed' : err);
      }
    }

    // ── Default reply fallback (unified keywords already matched above) ──
    if (session.business_id && (step === 'select_capability' || step === 'greeting')
      && !isDeterministicPostback && !isMenuSelectionToken(text) && !awaitingCardPin) {
      try {
        const customConfig = await loadBotCustomConfig(this.supabase, session.business_id);
        if (customConfig.default_reply) {
          await this.sendText(from, customConfig.default_reply);
          return;
        }
      } catch (err) {
        logger.error('[BOT] Default reply error (non-fatal):', err);
      }
    }

    // Delegate to flow executor for all flow steps
    // Reuse request-scoped business if already loaded (CAP-001 revalidation)
    let business: BusinessRecord | null = _cachedBusiness;
    if (!business && session.business_id) {
      const { data: biz } = await this.supabase
        .from('businesses')
        .select('id, name, slug, category, flow_type, subscription_tier, is_whitelabel, trial_ends_at, metadata, operating_hours, country_code, payment_gateway')
        .eq('id', session.business_id)
        .single();
      business = biz as BusinessRecord | null;
    }

    // ── Fire message_received rule (non-blocking) ──
    // Never with a message typed while a saved-card PIN is expected.
    if (!sharedVoice && session.business_id && !awaitingCardPin) {
      const sendMsg = async (to: string, txt: string) => {
        await this.messageSender.sendText({ to, text: txt });
      };
      evaluateRules(this.supabase, session.business_id, 'message_received', {
        customer_phone: from,
        message_text: text,
        current_step: step,
        business_name: business?.name || '',
      }, sendMsg).catch(err => logger.error('[BOT] message_received rule error:', err));
    }

    // Chat handoff: bot is paused, route messages to human agent (delegated to handlers/chat-handoff.ts)
    if (session.business_id && step === 'chat_handoff') {
      if (this.dedicatedVoiceDelivery && session.business_id === this.dedicatedVoiceDelivery.businessId) {
        return this.handleDedicatedVoiceChat(from, session, this.dedicatedVoiceDelivery);
      }
      // ACC-204 R4: Capture provenance before passing to handler — prevents laundering via reenterBot
      const chatHandoffProvenance = deriveReentryProvenance(session.session_data?.biz_resolution as string | undefined);
      return _handleChatHandoff(
        this.supabase, this.messageSender, this.sendText.bind(this), from,
        session as { id: string; business_id: string; session_data: Record<string, unknown> },
        text, messageType, mediaUrl, this.deactivateSession.bind(this),
        (f, t, mt, _dp, bid) => this.handleMessage(f, t, mt, destinationPhone, bid, undefined, undefined, chatHandoffProvenance),
        this.forwardToBusinessOwner.bind(this),
      );
    }

    // Chat fallback: if message doesn't match any flow step and chat is enabled (delegated to handlers/chat-handoff.ts)
    if (session.business_id && step === 'chat_start') {
      if (this.dedicatedVoiceDelivery && session.business_id === this.dedicatedVoiceDelivery.businessId) {
        return this.handleDedicatedVoiceChat(from, session, this.dedicatedVoiceDelivery);
      }
      // ACC-204 R4: Capture provenance before passing to handler — prevents laundering via reenterBot
      const chatStartProvenance = deriveReentryProvenance(session.session_data?.biz_resolution as string | undefined);
      return _handleChatStart(
        this.supabase, this.messageSender, this.sendText.bind(this), from,
        session as { id: string; business_id: string; session_data: Record<string, unknown> },
        text, messageType, mediaUrl, this.deactivateSession.bind(this),
        (f, t, mt, _dp, bid) => this.handleMessage(f, t, mt, destinationPhone, bid, undefined, undefined, chatStartProvenance),
        this.forwardToBusinessOwner.bind(this),
      );
    }

    if (sharedVoice && !(await this.guardSharedVoice(session))) return;
    _bmark('flow_exec_start');
    const _finalOv = session.business_id ? await getOverrides(session.business_id) : emptyOverrides;
    await runWithTranslationOverrides(_finalOv, async () => {
      if (sharedVoice && !(await this.guardSharedVoice(session))) return;
      if (messageType === 'audio' && text.length > 0 && this.dedicatedVoiceDelivery?.text === text
          && this.dedicatedVoiceDelivery.businessId === session.business_id && business?.id === session.business_id) {
        return this.flowExecutor.execute(from, text, session as unknown as BotSession, business, mediaUrl, messageType, resumedCanonical || undefined, undefined, true);
      }
      return this.flowExecutor.execute(from, text, session as unknown as BotSession, business, mediaUrl, messageType, resumedCanonical || undefined);
    });
    _bmark('flow_exec_done');
    logger.info('[BOT-PERF] timings_ms', _btimings);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // #536: the customer is over today's limit with this business. Nothing
      // else is sent or charged; the webhook sends the one notice afterwards.
      if (isCustomerDailyLimitError(err)) {
        logger.info('[BOT] Customer daily reply limit reached for', from.slice(-4));
        return;
      }
      // M598: the shop is over its free replies with no credit and no grace. Nothing was sent or
      // charged; the webhook sends the one notice a day (installReplyTurn), so no notice here.
      if (isReplyLimitRefusal(err)) {
        logger.info('[BOT] Shop reply limit reached (no credit) for', from.slice(-4));
        return;
      }
      // #976: same check FlowExecutor uses to pass refused flow replies up to here.
      if (isFinancialDenial(err)) {
        // #682: Financial exhaustion — rate-limited customer-facing message via platform scope.
        // Platform scope bypasses the business financial gate that caused the denial.
        logger.warn('[BOT] Financial authorization denied for', from.slice(-4), ':', errMsg);
        Sentry.captureMessage(`[BOT] Financial denial: ${errMsg}`, 'warning');
        const exhaustionKey = `bot_exhaustion:${from}`;
        const exhaustionLimit = await checkRateLimitAsync(exhaustionKey, 1, 5 * 60 * 1000);
        if (exhaustionLimit.allowed) {
          try {
            if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
            await this.sendPlatformText(from, 'This business is temporarily unable to send messages. Please try again later or contact the business directly.');
          } catch (_) { /* best-effort */ }
        }
      } else {
        const fullMsg = this.dedicatedVoiceDelivery ? 'Voice input processing failed' : err instanceof Error ? `${errMsg}\n${err.stack?.slice(0, 300)}` : errMsg;
        logger.error('[BOT] handleMessage CRASH:', fullMsg);
        reportFailure(this.dedicatedVoiceDelivery ? new Error(fullMsg) : err, { area: 'bot', op: 'handle_message', businessId: preResolvedBusinessId });
        try { await this.sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.'); } catch (_) { /* ignore */ }
      }
    }
  }

  // ── Bot code detection (delegated to handlers/bot-code-detection.ts) ──

  private async detectBotCode(text: string): Promise<string | null> {
    return _detectBotCode(this.supabase, text);
  }

  private async detectBotCodeWithSuggestions(text: string, callerPhone?: string, countryFilter?: string | null, options?: { partialNameFallback?: boolean }): Promise<{
    businessId: string | null;
    suggestions?: { id: string; name: string; bot_code: string }[];
    isCategory?: boolean;
    deepLinkCapability?: string;
    authority: 'exact' | 'suggestion';
  }> {
    return _detectBotCodeWithSuggestions(this.supabase, text, callerPhone, countryFilter, options);
  }

  private rankSuggestions(
    businesses: { id: string; name: string; bot_code: string; country_code?: string | null; total_bookings?: number; rating_avg?: number; score?: number }[],
    callerPhone?: string,
  ): { id: string; name: string; bot_code: string }[] {
    return _rankSuggestions(businesses, callerPhone);
  }

  private async findReturningCustomerBusinesses(phone: string, userId: string | null, countryFilter?: string | null): Promise<{ id: string; name: string; bot_code: string; wa_method?: string | null }[]> {
    return _findReturningCustomerBusinesses(this.supabase, phone, userId, countryFilter);
  }

  private getFirstStep(flowType: FlowType): string {
    return _getFirstStep(flowType);
  }

  private getFirstStepFromCapabilities(capabilities: CapabilityId[], flowType: FlowType): string {
    // The generic flow resolver intentionally excludes admin-managed Verify.
    // An admitted customer Verify entry is always shown via the capability menu.
    return capabilities.includes('genuine_check') ? 'select_capability' : _getFirstStepFromCapabilities(capabilities, flowType);
  }

  private capabilityToFirstStep(cap: CapabilityId): string {
    return _capabilityToFirstStep(cap);
  }

  // ── Canonical copy-language resolver for handlers (#561-C) ──
  // Delegates to the exported resolveHandlerCopyLang — same production code
  // path is exercised by both BotService and tests.
  private async resolveHandlerCopyLang(session: BotSession): Promise<string> {
    const { resolveHandlerCopyLang: resolve } = await import('./resolve-handler-copy-lang');
    return resolve({
      supabase: this.supabase,
      businessId: session.business_id,
      userId: session.user_id,
      sessionLanguage: (session.session_data._detected_language as string) || null,
    });
  }

  // ── My Bookings (delegated to handlers/my-bookings.ts) ──

  private async handleMyBookings(session: BotSession, from: string, input: string): Promise<void> {
    return _handleMyBookings(this.supabase, this.messageSender, this.sendText.bind(this), this.flowExecutor, session, from, input);
  }

  private async handleRefundRequest(session: BotSession, from: string, input: string): Promise<void> {
    const lang = await this.resolveHandlerCopyLang(session);
    return _handleRefundRequest(this.supabase, this.messageSender, this.sendText.bind(this), session, from, input, lang);
  }

  private async handleViewTicket(session: BotSession, from: string, ticketId: string): Promise<void> {
    return _handleViewTicket(this.supabase, this.messageSender, this.sendText.bind(this), session, from, ticketId);
  }

  private async handleViewReservation(session: BotSession, from: string, reservationId: string): Promise<void> {
    return _handleViewReservation(this.supabase, this.messageSender, this.sendText.bind(this), session, from, reservationId);
  }

  private async handleModifyBooking(session: BotSession, from: string, input: string): Promise<void> {
    return _handleModifyBooking(this.supabase, this.messageSender, this.sendText.bind(this), this.flowExecutor, session, from, input);
  }

  // ── My Orders (delegated to handlers/my-orders.ts) ──

  private async handleMyOrders(session: BotSession, from: string, input: string): Promise<void> {
    const lang = await this.resolveHandlerCopyLang(session);
    return _handleMyOrders(this.supabase, this.messageSender, this.sendText.bind(this), this.routeToMyAccountMenu.bind(this), session, from, input, lang);
  }

  private async handleOrderDetail(session: BotSession, from: string, orderId: string): Promise<void> {
    const lang = await this.resolveHandlerCopyLang(session);
    return _handleOrderDetail(this.supabase, this.messageSender, this.sendText.bind(this), session, from, orderId, lang);
  }

  private async handleOrderDetailAction(session: BotSession, from: string, input: string): Promise<void> {
    const lang = await this.resolveHandlerCopyLang(session);
    return _handleOrderDetailAction(this.supabase, this.messageSender, this.sendText.bind(this), this.routeToMyAccountMenu.bind(this), session, from, input, lang);
  }

  // ── Route to My Account Menu (delegated to handlers/my-account-menu.ts) ──

  private async routeToMyAccountMenu(session: BotSession, from: string): Promise<void> {
    return _routeToMyAccountMenu(this.supabase, this.flowExecutor, session, from);
  }

  // ── Transaction Document Handler ──────────────────────────

  private async handleTransactionDocument(from: string, userId: string, type: 'history' | 'receipt' | 'annual', lang?: string): Promise<void> {
    return _handleTransactionDocument(this.supabase, this.messageSender, this.sendText.bind(this), from, userId, type, lang);
  }

  // ── Quote Response Handler ──────────────────────────────

  private async handleQuoteResponse(from: string, quoteId: string, action: 'accept' | 'reject', digest?: string): Promise<void> {
    return _handleQuoteResponse(this.supabase, this.sendText.bind(this), from, quoteId, action, digest,
      (to, text) => sendBotText(this.messageSender, to, text, { payingCustomer: true }));
  }

  // ── Ticket Check-in via WhatsApp ──────────────────────

  private async handleTicketCheckin(from: string, ticketCode: string): Promise<void> {
    return _handleTicketCheckin(this.supabase, this.sendText.bind(this), from, ticketCode);
  }

  // ── Unified Keyword Action Executor (delegated to handlers/keyword-actions.ts) ──

  private async executeKeywordAction(
    from: string,
    session: BotSession,
    kw: UnifiedKeyword,
  ): Promise<boolean> {
    if (this.sharedVoiceSession) {
      return _executeKeywordAction(this.ctx, from, session, kw, this.handleMessage.bind(this), () => this.guardSharedVoiceSend());
    }
    return _executeKeywordAction(this.ctx, from, session, kw, this.handleMessage.bind(this));
  }

  // ── Helpers ──────────────────────────────────────────────

  private async getActiveSession(phone: string): Promise<BotSession | null> {
    return _getActiveSession(this.supabase, phone);
  }

  /**
   * #165 recurring taps (recurring_setup / recurring_decline / recurring_freq / recurring_consent) for one business.
   * Returns true when the tap was answered; false falls through to the normal flow, as before.
   */
  private async handleRecurringTap(
    from: string,
    text: string,
    businessId: string,
    userId: string | null,
    session: { session_data: Record<string, unknown>; business_id?: string | null },
  ): Promise<boolean> {
    try {
      const parts = text.split(':');

      if (text.startsWith('recurring_decline:')) {
        // Decline: pass user_id to RPC for authorization check
        const intentId = parts[1];
        if (intentId) {
          if (!userId) {
            await this.sendSessionLocalizedText(from, 'Unable to verify your identity.', session);
            return true;
          }

          const { data: declineResult, error: declineErr } = await this.supabase.rpc('decline_recurring_offer', {
            p_intent_id: intentId,
            p_business_id: businessId,
            p_user_id: userId,
          });
          const result = declineResult as Record<string, unknown> | null;
          if (declineErr || !result?.declined) {
            const reason = String(result?.reason || declineErr?.message || 'unknown');
            if (reason === 'expired') {
              await this.sendSessionLocalizedText(from, 'This recurring offer has expired. Your payment is already confirmed.', session);
            } else if (reason === 'user_mismatch') {
              await this.sendSessionLocalizedText(from, 'This offer is for a different account.', session);
            } else if (reason === 'tenant_mismatch') {
              await this.sendSessionLocalizedText(from, 'Unable to process this request.', session);
            } else if (reason?.startsWith('invalid_state_')) {
              await this.sendSessionLocalizedText(from, 'This offer is no longer available.', session);
            } else {
              await this.sendSessionLocalizedText(from, 'Could not decline the offer. Please try again.', session);
            }
            return true;
          }
          await this.sendSessionLocalizedText(from, 'No problem! Your payment is confirmed.', session);
          return true;
        }
      } else {
        // Setup, frequency selection, or consent confirmation
        // Extract intent ID (always the last colon-separated part)
        const intentId = parts[parts.length - 1];
        if (intentId) {
          const { handleRecurringSetupInteraction } = await import('@/lib/payments/recurring-setup');

          // Resolve sender for CTA buttons
          let resolvedSender: import('@/lib/channels/message-sender').MessageSender | null = null;
          try {
            const { ChannelResolver } = await import('@/lib/channels/channel-resolver');
            const resolver = new ChannelResolver(this.supabase);
            const resolved = await resolver.resolveByBusinessId(businessId);
            if (resolved) resolvedSender = resolved.sender;
          } catch { /* non-critical */ }

          const result = await handleRecurringSetupInteraction(
            this.supabase, intentId, businessId,
            userId, from, text, resolvedSender,
          );

          if (result.handled) {
            if (result.message) {
              await this.sendText(from, result.message);
            }
            return true;
          }
        }
      }
    } catch (recurringErr) {
      logger.error('[BOT] Recurring setup interceptor error (non-fatal):', recurringErr);
      // Fall through to normal flow
    }
    return false;
  }

  private async deactivateSession(sessionId: string): Promise<void> {
    return _deactivateSession(this.supabase, sessionId);
  }

  /** A phone this shop blocked (table, plus the legacy metadata list). Blocked customers get no reply. */
  private async isBlockedByShop(from: string, shop: { id: string; metadata?: unknown }): Promise<boolean> {
    return isPhoneBlockedByShop(this.supabase, from, shop);
  }

  /**
   * Own number (r5 section 4): on a shared number, a shop that has its own number gets one fixed reply,
   * always sent as Waaiio and at most once per customer and shop in 24 hours. True = answered, or silent
   * on purpose. Only after the status, blocked-phone and messaging-suspended checks.
   */
  private async answerMovedShop(from: string, shop: MovedShop): Promise<boolean> {
    let reply: string | null;
    try {
      reply = await movedShopReply(this.supabase, shop);
    } catch (err) {
      return this.movedShopCheckFailed(from, (err as Error).message);
    }
    if (!reply) return false;
    if (await takeMovedShopReply(this.supabase, from, shop.id)) await this.sendAsWaaiio(from, reply);
    return true;
  }

  private buildBusinessGreeting(
    business: BusinessRecord,
    config: import('./standalone.service').WhatsAppConfigBundle,
    tierInfo: import('./standalone.service').TierCheckResult,
    language: string,
    overrides: Parameters<typeof runWithTranslationOverrides>[0],
  ): string {
    return runWithTranslationOverrides(overrides, () => {
      let greeting: string;
      if (config.templates.greeting !== 'Welcome! How can I help you today?') {
        greeting = this.standaloneService.fillTemplate(config.templates.greeting, { restaurant_name: business.name, business_name: business.name });
      } else if (config.alias) {
        const labels = getCategoryLabels(business.category);
        greeting = this.intelligence.getPersonaGreeting(config.alias, business.name, labels.confirmationEmoji);
      } else {
        greeting = getFlowCopy(language, 'greeting.welcome_default');
      }
      if (!tierInfo.isWhitelabel) greeting += '\n\n' + getFlowCopy(language, 'greeting.powered_by');
      return greeting + '\n\n' + getFlowCopy(language, 'greeting.cancel_hint');
    });
  }

  private async sendVerifyReply(from: string, input: VerifyBotReplyInput, platform = false): Promise<void> {
    try {
      const { renderVerifyBotReply } = await import('@/lib/genuine/bot-replies');
      await this.sendRenderedVerifyReply(from, renderVerifyBotReply(input), platform);
    } catch {
      logger.warn('[VERIFY] Reply rendering unavailable');
    }
  }

  private async sendRenderedVerifyReply(from: string, reply: VerifyBotReply | null, platform = false): Promise<boolean> {
    try {
      if (!reply) return false;
      if (platform) {
        // Only tenantless notices use the platform sender. Product results always
        // use the authenticated business and the separate Verify billing purpose.
        await this.sendAsWaaiio(from, reply.text);
        return true;
      }
      const purpose = 'genuine_check';
      if (!isBillingPurpose(purpose)) return false;
      const sent = reply.buttons?.length
        ? await this.messageSender.sendButtons({ to: from, body: reply.text, buttons: reply.buttons, footer: reply.footer, billingPurpose: purpose, messageCategory: 'service', noRetry: true })
        : await this.messageSender.sendText({ to: from, text: reply.text, billingPurpose: purpose, messageCategory: 'service', noRetry: true });
      return sent.success === true;
    } catch {
      logger.warn('[VERIFY] Reply dispatch unavailable');
      return false;
    }
  }

  /** Catch-first product checking on an authenticated channel. No input from this
   * path reaches Custom Flow, staff relay, semantic routing or conversation logs. */
  private async tryVerifyInbound(args: {
    from: string; text: string; messageType: string; messageId?: string; internal: boolean;
    session: BotSession | null; shared: { channelId: string; version: number; businessId: string | null; session: BotSession | null; moved: boolean } | null;
    dedicatedBusinessId?: string; getProfile: () => Promise<{ id: string } | null>;
  }): Promise<boolean | 'menu'> {
    const { from, text, messageType, messageId, internal, shared, dedicatedBusinessId, getProfile } = args;
    let session = args.session;
    let intent = classifyVerifyInbound(text, messageType, internal, session);
    let displayedVerifySelection = false;
    if (!internal && messageType === 'text' && session?.business_id && session.current_step === 'select_capability'
      && !isVerifyReportDraft(readVerifyState(session)) && !verifyProtectedStep(session)
      && (intent.kind === 'ordinary' || intent.kind === 'check' || intent.kind === 'invalid' || intent.kind === 'ask')) {
      const choice = resolveFlowMenuSelection(session, session.business_id, text);
      const label = session.session_data._verify_menu_label;
      const snapshot = session.session_data._custom_flow_menu as { businessId?: string; sessionId?: string; postbacks?: string[] } | undefined;
      const exactLabel = typeof label === 'string' && text.trim().toLowerCase() === label.toLowerCase()
        && snapshot?.businessId === session.business_id && snapshot.sessionId === session.id && snapshot.postbacks?.includes('cap_genuine_check');
      displayedVerifySelection = (intent.kind === 'ordinary' && choice.kind === 'selection' && choice.postback === 'cap_genuine_check') || !!exactLabel;
      if (displayedVerifySelection) {
        // Preserve business-code and already-live Custom Flow precedence, as
        // the established numbered-menu adapter does for other entries.
        if (/^[a-z0-9-]{2,30}$/i.test(text.trim())) {
          const exact = await this.supabase.from('businesses').select('id').ilike('bot_code', text.trim()).eq('status', 'active').maybeSingle();
          if (exact.error || exact.data) return false;
        }
        const { loadActiveSession } = await import('@/lib/bot/custom-flow/session');
        if (await loadActiveSession(this.supabase, session.business_id, from)) return false;
        intent = { kind: 'ask' };
      }
    }
    if (intent.kind === 'ordinary') return false;
    // Unbound item-shaped text is a QR hint only on an authenticated shared
    // conversation. A dedicated customer starting a fresh chat still gets the
    // ordinary first-message flow until reaching a valid bare-code step.
    if (intent.kind === 'unbound_bare' && (this.inboundChannel?.channel_type !== 'shared'
      || shared?.channelId !== this.inboundChannel.id || dedicatedBusinessId || shared?.session?.business_id)) return false;
    const prefill = intent.kind === 'prefill';
    const existingState = readVerifyState(session);
    // An ungranted merchant can still have an ordinary VERIFY promo or keyword.
    // Reserved scan envelopes and Verify machine postbacks never fall through.
    if (intent.kind === 'stale') return true;
    const reserved = prefill || displayedVerifySelection || !!existingState || messageType !== 'text';
    if (!verifyRolloutEnabled() || !isBillingPurpose('genuine_check')) return reserved;
    // M653 is the read-only readiness check, before any lookup or session
    // binding. M649 check and M653 send authorities still fence actual usage.
    const readiness = await this.supabase.rpc('svc_genuine_bot_ready_653');
    if (readiness.error || readiness.data !== true) return reserved;
    const channel = this.inboundChannel;
    const dedicated = channel?.channel_type === 'dedicated' && channel.business_id === dedicatedBusinessId && !!dedicatedBusinessId;
    const verifiedShared = channel?.channel_type === 'shared' && shared?.channelId === channel.id && !dedicatedBusinessId;
    if (!dedicated && !verifiedShared) return prefill || messageType !== 'text' || !!existingState;
    if (!messageId || internal) return prefill || messageType !== 'text' || !!existingState
      || intent.kind === 'ask' || intent.kind === 'invalid' || (intent.kind === 'check' && intent.mode === 'explicit');

    let businessId = dedicated ? dedicatedBusinessId! : (shared?.session?.business_id === shared?.businessId ? shared?.businessId : null);
    let code = intent.kind === 'check' ? intent.code : null;
    const protectedStep = verifyProtectedStep(session);
    const language = typeof session?.session_data._detected_language === 'string' ? session.session_data._detected_language : undefined;
    if (!protectedStep && session && isVerifyReportDraft(existingState) && (prefill || intent.kind === 'ask' || intent.kind === 'invalid'
      || (intent.kind === 'check' && intent.mode === 'explicit'))) {
      const binding = verifiedShared ? { channelId: shared!.channelId, version: shared!.version } : undefined;
      if (!await this.discardVerifyReportDraft(from, session, binding)) return true;
    }


    const notice = async (kind: VerifyBotReplyInput['kind'], shopName?: string) => {
      // Same restrained cadence for all platform routing notices. Do not read a
      // target shop's inventory to choose which notice is sent.
      const limit = await checkRateLimitAsync(`verify-routing:${kind}:${from}`, 1, 60 * 60_000);
      if (limit.allowed) await this.sendVerifyReply(from, { kind, language, shopName }, !dedicated);
    };
    if (prefill) {
      // A staff chat or PIN owns the current conversation, even when the QR
      // names its own shop. No target resolution, logging, or relaying occurs.
      if (protectedStep) {
        if (session?.business_id && await cardPinChatRefused(this.supabase, from, session.business_id)) return true;
        const name = session?.business_id
          ? (await this.supabase.from('businesses').select('name').eq('id', session.business_id).maybeSingle()).data?.name
          : undefined;
        await notice(protectedStep === 'card_pin' ? 'switch_hint_pin' : 'switch_hint', name);
        return true;
      }
      if (dedicated && await cardPinChatRefused(this.supabase, from, dedicatedBusinessId!)) return true;
      const fixed = dedicated ? await this.supabase.from('businesses').select('id,bot_code').eq('id', dedicatedBusinessId!).maybeSingle() : null;
      const resolved = await resolveVerifyPrefill(this.supabase, text, {
        channel: dedicated ? 'dedicated' : 'shared', isTypedText: true,
        fixedBusiness: fixed && !fixed.error && fixed.data ? { id: fixed.data.id, botCode: fixed.data.bot_code } : undefined,
      });
      if (resolved.kind !== 'bound') {
        if (resolved.kind === 'not_prefill') return true;
        await notice(resolved.kind);
        return true;
      }
      businessId = resolved.businessId;
      code = resolved.code;
    } else if (!businessId) {
      // Exact ordinary business codes still take precedence over a code-shaped
      // unbound item. Only the neutral QR hint is emitted for other item-shaped
      // input; no item inventory or merchant binding is touched.
      if (intent.kind === 'unbound_bare' && /^[a-z0-9-]{2,30}$/i.test(text.trim())) {
        const exact = await this.supabase.from('businesses').select('id').ilike('bot_code', text.trim()).eq('status', 'active').maybeSingle();
        if (exact.error || exact.data) return false;
      }
      await notice('shared_no_brand');
      return true;
    }
    if (!businessId) return true;
    if ((messageType === 'button' || messageType === 'list') && text === 'cap_genuine_check' && this.tappedMessageId
      && !await this.tappedMessageIsFrom(businessId)) return true;
    if (intent.kind === 'check' && intent.mode === 'bare' && verifiedShared && /^[a-z0-9-]{2,30}$/i.test(text.trim())) {
      const exact = await this.supabase.from('businesses').select('id').ilike('bot_code', text.trim()).eq('status', 'active').maybeSingle();
      if (exact.error || exact.data) return false;
    }
    const switched = session?.business_id !== businessId;
    if (!prefill && switched && !dedicated) return false;

    // Fetch the selected/fixed business only. The same status, block and
    // moved-own-number guards as ordinary session creation apply to this route.
    const { data: shop, error: shopError } = await this.supabase.from('businesses')
      .select(`id,name,status,metadata,messaging_suspended,bot_code,wa_method,assigned_channel_id,whatsapp_channel_id,subscription_tier,category,flow_type,trial_ends_at,timezone,is_whitelabel,country_code,${VISIT_AUTOMATION_EMBED}`)
      .eq('id', businessId).maybeSingle();
    if (shopError || !shop) return prefill || !!existingState || messageType !== 'text';
    if (shop.status !== 'active') {
      await this.sendPlatformText(from, 'This business is currently unavailable. Please try again later.');
      return true;
    }
    if (await this.isBlockedByShop(from, shop)) return true;
    if (shop.messaging_suspended === true) {
      if (!dedicated) await this.sendAsWaaiio(from, 'This business is currently unavailable. Please try again later.');
      return true;
    }
    const movedContinuation = verifiedShared && shared!.moved && shared!.businessId === businessId && shared!.session?.id === session?.id;
    if (verifiedShared && !movedContinuation && await this.answerMovedShop(from, shop as unknown as MovedShop)) return true;
    if (verifiedShared && !movedContinuation && shop.assigned_channel_id !== shared!.channelId) return true;

    const [configured, overrides] = await Promise.all([
      getConfiguredCapabilities(this.supabase, businessId),
      this.supabase.from('capability_overrides').select('capability').eq('business_id', businessId),
    ]);
    // An unreadable authority is not a known unavailable contract. Do not
    // bind a scanned merchant or invent its ordinary capabilities on error.
    if (prefill && (!configured.ok || overrides.error)) return true;
    const granted = configured.ok && !overrides.error && configured.rows.some(c => c.capability === 'genuine_check' && c.is_enabled)
      && (overrides.data || []).some(c => c.capability === 'genuine_check');
    if (!prefill && !displayedVerifySelection && !existingState && messageType === 'text' && !granted) return false;
    const featureTrial = await resolveFeatureTrialEndsAt(this.supabase, businessId);
    // S10: per-country tier map (inert until plan_features is set; else the built-in constant).
    const tierRequirements = await getResolvedTierRequirements((shop as { country_code?: string | null }).country_code, { useServiceClient: true });
    const policy = resolveEffectiveCaps({ configuredCapabilities: withLegacyPublicCapabilities(configured.ok ? configured.rows : [], getLegacyDefaultCapabilities(shop.category)),
      overrides: (overrides.data || []).map(r => r.capability), tier: shop.subscription_tier, trialEndsAt: featureTrial, tierRequirements });
    const replyBase = { businessName: shop.name, language: session?.business_id === businessId ? language : undefined, timezone: shop.timezone, subscriptionTier: shop.subscription_tier,
      isWhitelabel: shop.is_whitelabel, liveChat: policy.effective.includes('chat') };
    if (!granted && !prefill) {
      // A stale Verify action can get the unavailable reply, but ordinary bare
      // codes still belong to the merchant's existing promo or menu handling.
      if (intent.kind === 'check' && intent.mode === 'bare') return false;
      this.messageSender.bindBusiness?.(businessId);
      await this.sendVerifyReply(from, { ...replyBase, kind: 'unavailable' });
      return true;
    }
    if (dedicated && prefill && session?.business_id === businessId && session.session_data._inbound_channel_id
      && session.session_data._inbound_channel_id !== channel!.id) {
      // Match ordinary wrong-number session cleanup, but only after this QR is
      // proved to name the dedicated number's own admitted merchant.
      await this.deactivateSession(session.id);
      session = null;
    }
    // Explicit merchant identifiers are allowed to switch a shared conversation;
    // typed VERIFY and bare code checks are confined to its existing binding.
    if (switched || !session) {
      const context = await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: businessId });
      if (context.error || !context.data) return true;
      const candidate = context.data.has_session ? context.data.session as BotSession : null;
      if (candidate?.business_id === businessId) {
        if (candidate.session_data?._inbound_channel_id !== channel!.id || verifyProtectedStep(candidate)) return true;
        session = { ...candidate, session_data: candidate.session_data || {} };
      } else {
        // The existing tenant/phone unique index also covers inactive rows.
        // Preserve a renewed row: delete an expired active row only while its
        // expiry still satisfies the cutoff, and delete inactive rows separately.
        const expired = await this.supabase.from('bot_sessions').delete()
          .eq('business_id', businessId).eq('whatsapp_number', from).eq('is_active', true).lt('expires_at', new Date().toISOString());
        if (expired.error) return true;
        const inactive = await this.supabase.from('bot_sessions').delete()
          .eq('business_id', businessId).eq('whatsapp_number', from).eq('is_active', false);
        if (inactive.error) return true;
        // A QR contains no spoken-language signal. Use only this merchant's
        // previously selected supported language, or the deterministic default.
        const targetPhone = from.startsWith('+') ? from : '+' + from;
        const { data: preference } = await this.supabase.from('customer_profiles').select('preferred_language')
          .eq('business_id', businessId).eq('phone', targetPhone).maybeSingle();
        let savedLanguage: string | undefined;
        if (typeof preference?.preferred_language === 'string') {
          const allowed = offeredLanguages(getEffectiveLanguages(shop.subscription_tier, await this.aiConfig.languages(businessId)));
          if (allowed.includes(preference.preferred_language)) savedLanguage = preference.preferred_language;
        }
        const inserted = await this.supabase.from('bot_sessions').insert({
          business_id: businessId, whatsapp_number: from, user_id: (await getProfile())?.id ?? null,
          current_step: 'select_capability', is_active: true, expires_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
          session_data: { _verify_created_by_check: true, _inbound_channel_id: channel!.id,
            business_id: businessId, business_name: shop.name, business_category: shop.category, _force_capability_menu: true,
            ...(savedLanguage ? { _detected_language: savedLanguage } : {}),
            biz_resolution: dedicated ? 'dedicated_number' : 'fuzzy', capabilities: await resolveCustomerBotCapabilities(this.supabase, policy.effective) },
        }).select().single();
        // On concurrent insert fail closed. A later inbound re-resolves the
        // canonical session rather than sending against an unbound row.
        if (inserted.error || !inserted.data) return true;
        session = inserted.data as BotSession;
      }
    }
    if (!session || session.business_id !== businessId) return true;
    replyBase.language = typeof session.session_data._detected_language === 'string' ? session.session_data._detected_language : undefined;
    let bindingVersion = shared?.version;
    if (verifiedShared && (switched || shared!.session?.id !== session.id)) {
      const selected = await this.supabase.rpc('select_shared_conversation', {
        p_phone: from, p_channel_id: shared!.channelId, p_session_id: session.id,
        p_expected_version: shared!.version, p_picker_id: null, p_picker_version: null,
      });
      if (selected.error || selected.data !== true) return true;
      bindingVersion = shared!.version + 1;
    }
    const current = async () => {
      if (!verifiedShared) {
        const reread = await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: businessId });
        return !reread.error && reread.data?.has_session === true && reread.data.session?.id === session!.id
          && reread.data.session?.version === session!.version;
      }
      const reread = await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: shared!.channelId });
      return !reread.error && reread.data?.version === bindingVersion && reread.data?.business_id === businessId
        && reread.data.session?.id === session!.id && reread.data.session?.version === session!.version;
    };
    if (!await current()) return true;
    this.messageSender.bindBusiness?.(businessId);
    if (!granted) {
      // Q22/F10b: the reserved prefill names this merchant even when Verify is
      // unavailable. Only after the canonical target binding is current may
      // we send the unavailable reply and offer its ordinary menu.
      const { renderVerifyBotReply } = await import('@/lib/genuine/bot-replies');
      const reply = renderVerifyBotReply({ ...replyBase, kind: 'unavailable' });
      if (!reply) return true;
      const data = session.session_data;
      const idle = session.current_step === 'select_capability' && !data.active_capability
        && !data.booking_id && !data.order_id && !data.reservation_id && !data.invoice_id
        && !isPayingSession(session.current_step, data);
      if (!idle) {
        // A scan is not consent to cancel an existing checkout or reservation.
        // Let an explicit, target-scoped Menu tap use ordinary safe cleanup.
        reply.buttons = [{ id: `verify_unavailable_menu:${businessId}:${session.id}:${session.version}:${verifiedShared ? bindingVersion : 0}`,
          title: getFlowCopy(replyBase.language, 'genuine.button_menu') }];
        await this.sendRenderedVerifyReply(from, reply);
        return true;
      }
      const menuData: Record<string, unknown> = { ...data,
        capabilities: await resolveCustomerBotCapabilities(this.supabase, policy.effective.filter(cap => cap !== 'genuine_check')),
        _force_capability_menu: true };
      delete menuData._verify;
      delete menuData._verify_menu_label;
      delete menuData._custom_flow_menu;
      if (!await current()) return true;
      const saved = await this.supabase.rpc('update_session_cas', { p_session_id: session.id, p_expected_version: session.version,
        p_current_step: 'select_capability', p_session_data: menuData });
      if (saved.error || !saved.data?.success) return true;
      session.session_data = menuData;
      session.version = saved.data.version;
      if (!await current() || !await this.sendRenderedVerifyReply(from, reply)) return true;
      const { data: business, error } = await this.supabase.from('businesses').select(LEGACY_BUSINESS_FIELDS).eq('id', businessId).single();
      if (error || !business) return true;
      const translationOverrides = await createOverridesLoader(this.supabase).get(businessId);
      if (await current()) await runWithTranslationOverrides(translationOverrides, () => this.flowExecutor.execute(from, '', session!, business));
      return true;
    }
    const persist = async (state: VerifySessionState): Promise<boolean> => {
      if (!await current()) return false;
      const data = { ...session!.session_data, _verify: state };
      const response = await this.supabase.rpc('update_session_cas', { p_session_id: session!.id,
        p_expected_version: session!.version, p_current_step: session!.current_step, p_session_data: data });
      if (response.error || !response.data?.success) return false;
      session!.version = response.data.version;
      session!.session_data = data;
      return await current();
    };
    const draftScope = (kind: VerifyDraft['kind'], challengeId: string, eventId: string | undefined, version: number) => ({
      kind, challengeId, eventId, version, businessId, sessionId: session!.id, channelId: channel!.id, from,
    });
    const persistDraft = async (draft: VerifyDraft, challengeId: string, eventId?: string): Promise<boolean> => {
      try {
        const sealed = sealVerifyDraft(draftScope(draft.kind, challengeId, eventId, session!.version + 1), draft);
        return await persist({ mode: draft.kind, eventId, challengeId, sealed });
      } catch { return false; }
    };
    const readDraft = (state: VerifySessionState | undefined): VerifyDraft | null => {
      if (!state?.challengeId || (state.mode !== 'age' && state.mode !== 'report_place' && state.mode !== 'report_location')) return null;
      return openVerifyDraft(draftScope(state.mode, state.challengeId, state.eventId, session!.version), state.sealed);
    };
    if (intent.kind === 'report_start' || intent.kind === 'report_place' || intent.kind === 'report_location' || intent.kind === 'report_retry') {
      const eventId = existingState?.eventId;
      if (!eventId || !await current()) return true;
      const draft = readDraft(existingState);
      if (isVerifyReportDraft(existingState) && !draft) return true;
      const draftId = isVerifyReportDraft(existingState) ? existingState!.challengeId! : randomUUID();
      const identity = { businessId, from, eventId };
      const reply = (kind: 'place' | 'location' | 'thanks' | 'already') => renderVerifyReportPrompt(kind, eventId, replyBase);
      const promptPlace = async () => {
        if (!await persistDraft({ kind: 'report_place', noticeSent: false }, draftId, eventId)) return;
        // Retain the contact notice acceptance only after the provider confirms
        // the exact prompt. A lost or ambiguous send cannot permit submission.
        if (await this.sendRenderedVerifyReply(from, reply('place'))) {
          await persistDraft({ kind: 'report_place', noticeSent: true }, draftId, eventId);
        }
      };
      if (intent.kind === 'report_start') {
        const status = await readVerifyReportStatus(this.supabase, identity);
        if (!await current()) return true;
        if (status === 'already') {
          if (await persist({ mode: 'after_check', eventId })) await this.sendRenderedVerifyReply(from, reply('already'));
        } else if (status === 'eligible') {
          if (draft?.kind === 'report_location') {
            await this.sendRenderedVerifyReply(from, reply('location'));
          } else {
            await promptPlace();
          }
        } else {
          await this.sendVerifyReply(from, { ...replyBase, kind: 'unavailable' });
        }
        return true;
      }
      if (draft?.kind === 'report_place') {
        const place = intent.kind === 'report_place' ? verifyReportPlace(intent.place) : null;
        if (!place || !draft.noticeSent) {
          await promptPlace();
          return true;
        }
        if (await persistDraft({ kind: 'report_location', place }, draftId, eventId)) {
          await this.sendRenderedVerifyReply(from, reply('location'));
        }
        return true;
      }
      if (draft?.kind !== 'report_location') return true;
      if (intent.kind !== 'report_location') {
        await this.sendRenderedVerifyReply(from, reply('location'));
        return true;
      }
      const location = intent.skip ? null : verifyReportLocation(this.inboundLocation);
      if (!intent.skip && !location) {
        await this.sendRenderedVerifyReply(from, reply('location'));
        return true;
      }
      const result = await submitVerifyReport(this.supabase, { ...identity, place: draft.place, location });
      if (!await current()) return true;
      if (result === 'created' || result === 'already') {
        if (await persist({ mode: 'after_check', eventId })) await this.sendRenderedVerifyReply(from, reply(result === 'created' ? 'thanks' : 'already'));
      } else {
        await this.sendVerifyReply(from, { ...replyBase, kind: 'unavailable' });
      }
      return true;
    }
    if (intent.kind === 'event_navigation') {
      if (intent.action === 'menu') return 'menu';
      if (!policy.effective.includes('chat')) return true;
      // This tap explicitly leaves the suspended prior flow and opens chat.
      // The existing cleanup authority keeps paid/confirmed obligations intact.
      const { safeFlowCleanup } = await import('./handlers/escape-hatches');
      if (!await safeFlowCleanup(this.supabase, session.session_data, session.user_id)) {
        await this.sendSessionLocalizedText(from, getFlowCopy(language, 'nav.cancel_retry'), session);
        return true;
      }
      session.session_data.capabilities = await resolveCustomerBotCapabilities(this.supabase, policy.effective);
      if (!await this.releaseVerifyFirstContact(from, session, verifiedShared ? { channelId: shared!.channelId, version: bindingVersion! } : null, { kind: 'talk' }) || !await current()) return true;
      const data = { ...repeatSessionData(session.session_data), active_capability: 'chat', _step_history: ['select_capability', 'chat_start'] };
      const response = await this.supabase.rpc('update_session_cas', { p_session_id: session.id, p_expected_version: session.version,
        p_current_step: 'chat_start', p_session_data: data });
      if (response.error || !response.data?.success) return true;
      session.current_step = 'chat_start'; session.session_data = data; session.version = response.data.version;
      if (!await current()) return true;
      const { data: business } = await this.supabase.from('businesses').select(LEGACY_BUSINESS_FIELDS).eq('id', businessId).single();
      if (business) await this.flowExecutor.execute(from, '', session, business);
      return true;
    }
    if (intent.kind === 'ask') {
      if (await persist({ mode: 'ask_code' })) await this.sendVerifyReply(from, { ...replyBase, kind: 'ask_code' });
      return true;
    }
    if (intent.kind === 'invalid' || (prefill && !code)) {
      if (await persist({ mode: 'ask_code' })) await this.sendVerifyReply(from, { ...replyBase, kind: 'invalid' });
      return true;
    }
    try {
      const pendingAge = intent.kind === 'age' ? readDraft(existingState) : null;
      const digests = intent.kind === 'age' ? pendingAge?.kind === 'age' ? pendingAge.digests : null : code ? prepareVerifyCheck(code, intent.kind === 'check' ? intent.mode : 'explicit') : null;
      if (!digests) return true;
      const checked = await runVerifyCheck(this.supabase, { businessId, from, inboundMessageId: messageId, digests,
        ageAnswer: intent.kind === 'age' ? intent.answer : undefined });
      if (checked.result === 'pass_through') return false;
      if (checked.result === 'rollout_off') return !(intent.kind === 'check' && intent.mode === 'bare');
      if (checked.result === 'promo_hit') {
        // The DB proved a live bare-code campaign and did not claim it. Let the
        // unchanged Instant Win handler make the one authoritative claim.
        if (!code || !await current()) return true;
        const promo = await _handlePromoVerification(this.supabase, this.sendText.bind(this), from, code,
          businessId, messageId, policy.effective, deriveReentryProvenance(session.session_data.biz_resolution as string | undefined), messageType);
        return promo.handled || !!existingState;
      }
      if (checked.replay || checked.send === false) return true;
      const challengeId = checked.result === 'age_question' ? randomUUID() : undefined;
      const persisted = challengeId ? await persistDraft({ kind: 'age', digests }, challengeId)
        : await persist({ mode: 'after_check', eventId: checked.check_event_id });
      if (persisted) await this.sendVerifyReply(from, { ...replyBase, kind: checked.result, result: checked, challengeId });
      return true;
    } catch {
      // Never log raw item text, hashes, or the upstream exception. No fallback
      // RPC or ordinary flow receives a handled explicit check or ask-code input.
      if (await current()) await this.sendVerifyReply(from, { ...replyBase, kind: 'unavailable' });
      return true;
    }
  }

  /** Q22 Menu taps confer only the exact active session's ordinary navigation authority. */
  private async handleVerifyUnavailableMenu(from: string, destinationPhone: string | undefined,
    dedicatedBusinessId: string | undefined, tap: RegExpExecArray): Promise<void> {
    const [, businessId, sessionId, rawVersion, rawBinding] = tap;
    const version = Number(rawVersion), bindingVersion = Number(rawBinding);
    const channel = this.inboundChannel;
    if (!channel || !Number.isSafeInteger(version) || !Number.isSafeInteger(bindingVersion)) return;
    const shared = channel.channel_type === 'shared' && !dedicatedBusinessId && bindingVersion > 0;
    const dedicated = channel.channel_type === 'dedicated' && channel.business_id === businessId
      && dedicatedBusinessId === businessId && bindingVersion === 0;
    if (!shared && !dedicated) return;

    // The signed provider tap must identify a Verify service reply sent on
    // this exact number to this customer, not just another message from A.
    const attempt = await this.supabase.from('message_send_attempts').select('id')
      .eq('meta_message_id', this.tappedMessageId!).eq('business_id', businessId)
      .eq('recipient_phone', from).eq('channel_id', channel.id).eq('billing_purpose', 'genuine_check')
      .limit(1).maybeSingle();
    if (attempt.error || !attempt.data) return;
    const read = async (expected: number): Promise<BotSession | null> => {
      const result = shared
        ? await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: channel.id })
        : await this.supabase.rpc('get_bot_context', { p_phone: from, p_business_id: businessId });
      if (result.error || (shared && (result.data?.business_id !== businessId || result.data?.version !== bindingVersion))
        || (!shared && result.data?.has_session !== true)) return null;
      const row = result.data?.session as BotSession | null | undefined;
      if (!row || row.id !== sessionId || row.business_id !== businessId || row.whatsapp_number !== from
        || !row.is_active || row.version !== expected || row.session_data?._inbound_channel_id !== channel.id
        || verifyProtectedStep(row) || row.session_data._pending_stop || row.session_data._pending_stop_choice) return null;
      return { ...row, session_data: { ...row.session_data } };
    };
    const session = await read(version);
    if (!session) return;
    const shop = await this.supabase.from('businesses').select('id,status,metadata,messaging_suspended')
      .eq('id', businessId).maybeSingle();
    if (shop.error || !shop.data || shop.data.status !== 'active' || shop.data.messaging_suspended
      || await this.isBlockedByShop(from, shop.data)) return;

    // This reserved branch runs before ordinary dispatch, so reuse the same
    // pause and repeated-message guard rather than letting a special tap bypass it.
    if (!this.inboundRecorded) {
      this.inboundRecorded = true;
      const inbound = await recordCustomerInbound(this.supabase, from, tap[0], 'button');
      if (inbound.ignore) {
        if (inbound.pausedNoticeDue) await this.sendPlatformText(from, pausedNotice(inbound.pausedMinutes));
        return;
      }
    }
    const timeout = this.intelligence.isTimedOut(from);
    if (timeout.timedOut) {
      await this.sendPlatformText(from, pausedNotice(timeout.remaining));
      return;
    }

    // Claim the exact button version before any commerce cleanup; a duplicate
    // or replaced session cannot claim it again. Recheck the canonical binding
    // after our CAS so a switch while authorizing the tap is a silent no-op.
    if (!await read(version)) return;
    const claim = await this.supabase.rpc('update_session_cas', { p_session_id: session.id,
      p_expected_version: version, p_current_step: session.current_step, p_session_data: session.session_data });
    if (claim.error || !claim.data?.success || !Number.isSafeInteger(claim.data.version)) return;
    const admitted = await read(claim.data.version);
    if (!admitted) return;

    this.messageSender.bindBusiness?.(businessId);
    // Existing explicit Menu navigation owns payment/booking cancellation and
    // recovery. It receives only this admitted target, never a fresh B session.
    // After it deactivates A, do not reopen A if the shared selection moved.
    await _handleEscapeHatch(this.ctx, from, admitted, 'menu', 'button', destinationPhone,
      admitted.current_step, this.sendText.bind(this), this.deactivateSession.bind(this),
      async (...args) => {
        if (shared) {
          const live = await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: channel.id });
          if (live.error || live.data?.business_id !== businessId || live.data?.version !== bindingVersion) return;
        }
        await this.handleMessage(...args);
      }, () => this.resolveHandlerCopyLang(admitted));
  }

  private async discardVerifyReportDraft(from: string, session: BotSession, shared?: { channelId: string; version: number }): Promise<boolean> {
    if (!isVerifyReportDraft(readVerifyState(session))) return true;
    if (shared) {
      const live = await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: shared.channelId });
      if (live.error || live.data?.version !== shared.version || live.data?.business_id !== session.business_id
        || live.data.session?.id !== session.id || live.data.session?.version !== session.version) return false;
    }
    const data = { ...session.session_data };
    delete data._verify;
    const cleared = await this.supabase.rpc('update_session_cas', { p_session_id: session.id, p_expected_version: session.version,
      p_current_step: session.current_step, p_session_data: data });
    if (cleared.error || !cleared.data?.success) return false;
    session.session_data = data; session.version = cleared.data.version;
    return true;
  }

  /** A check-created session defers ordinary first-contact side effects until a
   * later ordinary message. Claim the marker with session CAS before any send. */
  private async releaseVerifyFirstContact(from: string, session: BotSession, shared: { channelId: string; version: number } | null,
    action: { kind: 'ordinary'; text: string; messageType: string } | { kind: 'talk' }): Promise<boolean> {
    const state = readVerifyState(session);
    const deferred = session.session_data._verify_created_by_check === true;
    if (!state && !deferred) return true;
    const stillBound = async () => {
      if (!shared) return true;
      const row = await this.supabase.rpc('get_shared_conversation', { p_phone: from, p_channel_id: shared.channelId });
      return !row.error && row.data?.version === shared.version && row.data?.business_id === session.business_id
        && row.data.session?.id === session.id && row.data.session?.version === session.version;
    };
    if (!await stillBound()) return false;
    const data = { ...session.session_data };
    delete data._verify;
    delete data._verify_created_by_check;
    const response = await this.supabase.rpc('update_session_cas', { p_session_id: session.id,
      p_expected_version: session.version, p_current_step: session.current_step, p_session_data: data });
    if (response.error || !response.data?.success) return false;
    session.session_data = data;
    session.version = response.data.version;
    if (!await stillBound()) return false;
    if (!deferred || !session.business_id) return true;
    const businessId = session.business_id;
    const shop = await this.supabase.from('businesses').select(`id,name,status,metadata,messaging_suspended,category,slug,flow_type,subscription_tier,trial_ends_at,is_whitelabel,country_code,payment_gateway,operating_hours,timezone,${VISIT_AUTOMATION_EMBED}`).eq('id', businessId).maybeSingle();
    if (shop.error || !shop.data || shop.data.status !== 'active' || shop.data.messaging_suspended || await this.isBlockedByShop(from, shop.data)) return false;
    this.messageSender.bindBusiness?.(businessId);
    if (action.kind === 'ordinary') trackInboundMessage(this.supabase, businessId, null).catch(() => {});
    const config = await this.standaloneService.loadWhatsAppConfigBundle(businessId);
    const capabilities = (session.session_data.capabilities || []) as string[];
    if (capabilities.includes('auto_reply') && config?.auto_reply_enabled && config.business_hours) {
      const open = isWithinBusinessHours(config.business_hours as BusinessHours, (config.business_hours as BusinessHours).timezone);
      if (!open) await this.sendText(from, config.away_message || getFlowCopy('en', 'greeting.away'));
      else if (config.instant_reply_enabled && config.instant_reply_message) await this.sendText(from, config.instant_reply_message);
    }
    // Talk only clears the deferred marker and sends the due away/instant
    // reply. It never starts a visit, greeting, or language picker.
    if (action.kind === 'talk') return true;
    if (shopUsesVisitAutomation(shop.data as Parameters<typeof shopUsesVisitAutomation>[0])) {
      const visit = fireVisitAutomation({ supabase: this.supabase, businessId, businessName: shop.data.name, customerPhone: from,
        sendMessage: async (to, txt) => { await this.messageSender.sendText({ to, text: txt }); } });
      try { after(visit); } catch { /* outside a request (tests, scripts) */ }
    } else {
      await claimConversationStart(this.supabase, businessId, from);
    }
    // Only the first ordinary turn reaches here. Navigation already has its
    // own established escape behavior; a Menu/greeting is rendered directly
    // on this check-created session instead of restarting and claiming twice.
    const ordinaryText = action.text.trim();
    const nav = recognizeNavigationCommand(ordinaryText);
    const wantsMenu = nav === 'menu' || nav === 'restart' || isRestartGreeting(ordinaryText.replace(/[.!?,]+$/, '').trim());
    if (!wantsMenu && (nav === 'exit' || nav === 'cancel' || nav === 'back' || /^(?:directory|home)$/i.test(ordinaryText))) return true;
    if (!config || !await stillBound()) return false;
    const overrides = await createOverridesLoader(this.supabase).get(businessId);
    const allowed = offeredLanguages(getEffectiveLanguages(shop.data.subscription_tier, await this.aiConfig.languages(businessId)));
    const existingLanguage = typeof session.session_data._detected_language === 'string' ? session.session_data._detected_language : null;
    if (!existingLanguage && allowed.length > 1 && (action.messageType === 'text' || wantsMenu)) {
      const pending = { ...session.session_data, _pending_first_message: wantsMenu ? 'menu' : action.text, _verify_deferred_welcome: true };
      const posted = await this.supabase.rpc('update_session_cas', { p_session_id: session.id, p_expected_version: session.version,
        p_current_step: session.current_step, p_session_data: pending });
      if (posted.error || !posted.data?.success) return false;
      session.session_data = pending; session.version = posted.data.version;
      if (await stillBound()) await runWithTranslationOverrides(overrides, () => this.sendLanguagePicker(from, { id: businessId, name: shop.data!.name }, allowed, this.messageSender));
      return false;
    }
    const tier = await this.standaloneService.checkTierLimitsFromBusiness(businessId, shop.data.subscription_tier, shop.data.is_whitelabel);
    if (!tier?.allowed || !await stillBound()) return false;
    const greeting = this.buildBusinessGreeting(shop.data as BusinessRecord, config, tier, existingLanguage || 'en', overrides);
    if (wantsMenu) {
      session.session_data._greeting = greeting;
      await runWithTranslationOverrides(overrides, () => this.flowExecutor.execute(from, '', session, shop.data));
      return false;
    }
    await this.sendSessionLocalizedText(from, greeting, session);
    return true;
  }

  /** True only when this shop sent the message that was tapped. Unknown or unreadable is no. */
  private async tappedMessageIsFrom(businessId: string): Promise<boolean> {
    if (!this.tappedMessageId) return false;
    const { data, error } = await this.supabase.from('message_send_attempts').select('id')
      .eq('meta_message_id', this.tappedMessageId).eq('business_id', businessId).limit(1).maybeSingle();
    return !error && !!data;
  }

  /** Whether this customer's live chat with the shop is at a card step. Unreadable is yes. */
  private async atCardStep(from: string, businessId: string): Promise<boolean> {
    const { data, error } = await this.supabase.from('bot_sessions').select('id')
      .eq('whatsapp_number', from).eq('business_id', businessId).eq('is_active', true)
      .gt('expires_at', new Date().toISOString()).in('current_step', CARD_STEPS).limit(1).maybeSingle();
    return !!error || !!data;
  }

  /**
   * #1790: true only when select_shared_conversation refused this session for its channel stamp alone, and the chat
   * is really unfinished. The row is this customer's (whatsapp_number, as M493 matches it) live chat with this shop, not stamped with this shared number, while the shop and
   * the number still pass every other check the function makes (M493). An unstamped row must also hold something,
   * the same conditions that keep it on the insert path: money in progress, linked work or an open staff chat (a
   * row stamped with another number is a real chat there). Any other cause returns false, and so does a failed read
   * of the row, the shop, the number or the staff chats. A failed linked-work read counts as linked work, as on the
   * insert path, which kept the row for that reason.
   */
  private async unfinishedChatBlocksSelection(from: string, businessId: string, channelId: string, sessionId: string): Promise<boolean> {
    try {
      return await this.unfinishedChatBlocksSelectionUnsafe(from, businessId, channelId, sessionId);
    } catch (err) {
      // Only picks the wording of a reply: any failure means "not shown", never a failed message.
      logger.warn('[BOT] unfinished-chat check failed:', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private async unfinishedChatBlocksSelectionUnsafe(from: string, businessId: string, channelId: string, sessionId: string): Promise<boolean> {
    const [row, biz, channel] = await Promise.all([
      this.supabase.from('bot_sessions').select('whatsapp_number, business_id, is_active, expires_at, current_step, session_data').eq('id', sessionId).maybeSingle(),
      this.supabase.from('businesses').select('status, wa_method, assigned_channel_id').eq('id', businessId).maybeSingle(),
      this.supabase.from('whatsapp_channels').select('channel_type, is_active, connection_status').eq('id', channelId).maybeSingle(),
    ]);
    if (row.error || biz.error || channel.error || !row.data || !biz.data || !channel.data) return false;
    const s = row.data as { whatsapp_number: string | null; business_id: string | null; is_active: boolean; expires_at: string | null;
      current_step: string | null; session_data: Record<string, unknown> | null };
    const stamp = s.session_data?._inbound_channel_id ?? null;
    const blockedByStamp = s.whatsapp_number === from && s.business_id === businessId && s.is_active && !!s.expires_at && Date.parse(s.expires_at) > Date.now()
      && stamp !== channelId
      && biz.data.status === 'active' && biz.data.wa_method === 'shared' && biz.data.assigned_channel_id === channelId
      && channel.data.channel_type === 'shared' && channel.data.is_active === true && channel.data.connection_status === 'active';
    if (!blockedByStamp) return false;
    if (stamp !== null || holdsMoneyInProgress(s)) return true;
    if (!await sessionHasNoLinkedWork(this.supabase, sessionId, businessId, from)) return true;
    const staff = await this.supabase.from('chat_conversations').select('id', { count: 'exact', head: true })
      .eq('bot_session_id', sessionId).in('status', ['open', 'pending']);
    return !staff.error && (staff.count ?? 0) > 0;
  }

  /** answerMovedShop for a shop that is not loaded yet, with the checks a new message about it gets. */
  private async answerIfShopMoved(from: string, businessId: string): Promise<boolean> {
    const { data, error } = await this.supabase.from('businesses')
      .select('id, name, bot_code, wa_method, assigned_channel_id, whatsapp_channel_id, status, messaging_suspended, metadata')
      .eq('id', businessId).maybeSingle();
    if (error) return this.movedShopCheckFailed(from, error.message);
    if (!data?.wa_method || data.wa_method === 'shared') return false;
    if (await this.isBlockedByShop(from, data)) return true;
    if (data.status !== 'active' || data.messaging_suspended === true) {
      await this.sendAsWaaiio(from, 'This business is currently unavailable. Please try again later.');
      return true;
    }
    return this.answerMovedShop(from, data);
  }

  /** Closed: nothing starts with a shop that may have moved. */
  private async movedShopCheckFailed(from: string, why: string): Promise<true> {
    logger.error('[OWN-NUMBER] moved-shop check failed:', why);
    await this.sendAsWaaiio(from, 'Business selection is temporarily unavailable. Please try again shortly.');
    return true;
  }

  /** Waaiio's own message on a shared number, even if a shop was bound earlier in this message: never billed to a shop. */
  private async sendAsWaaiio(from: string, text: string): Promise<void> {
    this.messageSender.enterPlatformDiscovery?.();
    await this.sendPlatformText(from, text);
  }

  /**
   * Create (or recover) a null-business select_business_suggestion session.
   * Handles stale expired sessions and 23505 collisions safely.
   * Returns the session row on success, null on unrecoverable failure (logged + Sentry).
   */
  private async createNullBizSuggestionSession(
    from: string, userId: string | null,
    sessionData: Record<string, unknown>, ttlMs: number = 30 * 60 * 1000,
  ): Promise<BotSession | null> {
    const now = new Date().toISOString();
    // (a) Deactivate expired-but-active null-biz sessions
    await this.supabase.from('bot_sessions').update({ is_active: false })
      .eq('whatsapp_number', from).is('business_id', null).eq('is_active', true).lt('expires_at', now);
    // (b) Insert (no delete of inactive rows — no unique index makes them collide;
    //     idx_bot_sessions_unique_active_null_biz is partial on is_active=true only)
    const { data: sess, error: insertErr } = await this.supabase.from('bot_sessions').insert({
      whatsapp_number: from, user_id: userId, business_id: null,
      current_step: 'select_business_suggestion', session_data: sessionData,
      is_active: true, expires_at: new Date(Date.now() + ttlMs).toISOString(),
    }).select().single();
    if (!insertErr && sess) return sess as unknown as BotSession;
    // (d) 23505: existing active null session survived cleanup (not expired)
    if (insertErr?.code === '23505') {
      const { data: existing } = await this.supabase.from('bot_sessions').select('*')
        .eq('whatsapp_number', from).is('business_id', null).eq('is_active', true).single();
      if (existing && !existing.business_id) {
        if (existing.expires_at && new Date(existing.expires_at) < new Date()) {
          // Expired (race) — CAS deactivation conditional on version + is_active + expires_at.
          // Prevents deactivating a session renewed concurrently between our read and this update.
          const expiryCutoff = new Date().toISOString();
          const { data: casDead } = await this.supabase.from('bot_sessions')
            .update({ is_active: false, version: (existing.version ?? 0) + 1 })
            .eq('id', existing.id)
            .is('business_id', null)
            .eq('is_active', true)
            .lt('expires_at', expiryCutoff)
            .eq('version', existing.version ?? 0)
            .select('id');
          if (!casDead || (casDead as unknown[]).length === 0) {
            // CAS got 0 rows — session was renewed concurrently; re-read rather than inserting.
            logger.info('[BOT] createNullBizSuggestionSession: CAS got 0 rows (concurrent renewal?), re-reading:', existing.id);
            const { data: reReadRaw } = await this.supabase.from('bot_sessions')
              .select('*').eq('id', existing.id).single();
            const reRead = reReadRaw as unknown as BotSession | null;
            if (reRead && reRead.is_active && reRead.expires_at && new Date(reRead.expires_at) > new Date()) {
              logger.info('[BOT] createNullBizSuggestionSession: resumed renewed session after CAS race:', reRead.id);
              return reRead;
            }
            logger.error('[BOT] createNullBizSuggestionSession: CAS race — session not renewable, failing closed:', existing.id);
            return null;
          }
          // CAS succeeded — stale session cleared. Retry the insert exactly once.
          // If the retry also fails for any reason (incl. another 23505) return null;
          // callers handle null with a recoverable error message. No loop, no second retry.
          logger.info('[BOT] createNullBizSuggestionSession: CAS deactivation succeeded, retrying insert once:', existing.id);
          const { data: retried, error: retryErr } = await this.supabase.from('bot_sessions').insert({
            whatsapp_number: from, user_id: userId, business_id: null,
            current_step: 'select_business_suggestion', session_data: sessionData,
            is_active: true, expires_at: new Date(Date.now() + ttlMs).toISOString(),
          }).select().single();
          if (!retryErr && retried) {
            logger.info('[BOT] createNullBizSuggestionSession: retry insert succeeded:', (retried as unknown as BotSession).id);
            return retried as unknown as BotSession;
          }
          logger.error('[BOT] createNullBizSuggestionSession: retry insert failed:', retryErr?.message, retryErr?.code);
          return null;
        }
        // Not expired — update in place (CAS: version must match to prevent concurrent overwrites;
        // advance version so a stale second worker holding the old version cannot overwrite this write)
        const { data: updated, error: updateErr } = await this.supabase.from('bot_sessions')
          .update({ current_step: 'select_business_suggestion', session_data: sessionData,
            expires_at: new Date(Date.now() + ttlMs).toISOString(), version: (existing.version ?? 0) + 1 })
          .eq('id', existing.id).eq('whatsapp_number', from).is('business_id', null)
          .eq('is_active', true).eq('version', existing.version ?? 0).select().single();
        if (!updateErr && updated) {
          logger.info('[BOT] createNullBizSuggestionSession: updated existing session:', existing.id);
          return updated as unknown as BotSession;
        }
        logger.error('[BOT] createNullBizSuggestionSession: update failed:', updateErr?.message);
        Sentry.captureException(updateErr || new Error('Null-biz suggestion session update failed'));
        return null;
      }
    }
    // (e) Unrecoverable
    logger.error('[BOT] createNullBizSuggestionSession: insert failed:', insertErr?.message, insertErr?.code);
    Sentry.captureException(insertErr || new Error('Null-biz suggestion session insert failed'));
    return null;
  }

  /**
   * Create or update a null-business directory session (directory_search or directory_results).
   * The partial unique index allows ONE active null-biz session per phone.
   *
   * Lifecycle:
   * (a) UPDATE any existing active null-biz session to the new step — avoids INSERT 23505.
   * (b) If 0 rows updated (no active session): INSERT fresh session.
   * (c) On INSERT 23505 (concurrent insert race): re-read and CAS-UPDATE in place.
   * (d) Any unrecoverable failure: return null (caller logs; reply already sent — no second message).
   */
  private async navigationChannelData(from: string, destinationPhone: string | undefined, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!destinationPhone) return data;
    const { data: channel } = await this.supabase.from('whatsapp_channels').select('id, channel_type')
      .eq('phone_number_id', destinationPhone).eq('is_active', true).maybeSingle();
    if (!channel || channel.channel_type !== 'shared') return data;
    const { data: context, error } = await this.supabase.rpc('get_shared_conversation', {
      p_phone: from, p_channel_id: channel.id,
    });
    if (error) throw new Error('Cannot persist channel-bound business navigation');
    return { ...data, _inbound_channel_id: channel.id, _conversation_version: context?.version ?? 0 };
  }

  /** Country of a shared inbound channel (directory scope), or null. */
  /**
   * #1072 step 2: a location pin in the directory — nearest businesses, saved as
   * a directory result list (ids and names only; no coordinates, no distances).
   */
  private async handleDirectoryPin(
    from: string,
    destinationPhone: string | undefined,
    session: BotSession | null,
    channelId: string,
    pin: { latitude: number; longitude: number },
    getProfile: () => Promise<{ id: string } | null>,
  ): Promise<void> {
    if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
    const dirData = (session?.session_data || {}) as unknown as Partial<DirectorySessionData>;
    const country = dirData._directory_country || await this.sharedChannelCountry(channelId);
    const lang = directoryLanguage(session?.session_data);
    const data = await handleDirectoryNearby(
      this.supabase, this.buildDirectorySend(), from, pin, country, lang, dirData._directory_near,
    );
    if (!data) return; // rate-limited or unavailable — reply already sent, session kept
    if (session) {
      await this.supabase.from('bot_sessions').update({
        current_step: 'directory_results',
        session_data: { ...session.session_data, ...data },
      }).eq('id', session.id);
      return;
    }
    const profile = await getProfile();
    const created = await this.createDirectorySession(
      from, profile?.id || null, 'directory_results',
      await this.navigationChannelData(from, destinationPhone, { ...data }),
    );
    if (!created) logger.warn('[BOT] createDirectorySession(location pin) failed — session not persisted after search');
  }

  private async sharedChannelCountry(channelId: string): Promise<string | null> {
    const { data } = await this.supabase.from('whatsapp_channels').select('country_code').eq('id', channelId).maybeSingle();
    return (data as { country_code?: string | null } | null)?.country_code || null;
  }

  /**
   * #1072: enter the one business whose exact name was typed — a directory pick
   * ('fuzzy' provenance), handed off the same way as the connect command's exact match.
   */
  private async enterExactDirectoryMatch(
    from: string, messageType: string, destinationPhone: string | undefined,
    pick: { businessId: string; botCode: string },
    session: BotSession | null,
    sharedConversation: { version: number } | null,
    provenance: 'fuzzy' | 'returning_customer' = 'fuzzy',
  ): Promise<void> {
    if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
    if (sharedConversation) {
      return this.handleMessage(from, pick.botCode, messageType, destinationPhone,
        undefined, undefined, undefined, provenance, {
          conversationVersion: sharedConversation.version, businessId: pick.businessId,
        });
    }
    if (session) await this.deactivateSession(session.id);
    return this.handleMessage(from, pick.botCode, messageType, destinationPhone, pick.businessId, undefined, undefined, provenance, undefined, true);
  }

  /**
   * A next-steps button tapped with no business chat open (Owner bug 2026-11-18).
   * Goes back to the business the button names when it is one of this customer's
   * past businesses; otherwise to the past-business picker ("home"). Never searches.
   * "My bookings / My orders / My giving" (pc_history:<kind>:<business>) opens this number's
   * own history, sent as that business (Owner bug 2026-11-20); older bare buttons: picker.
   */
  private async resumeStaleNextSteps(
    id: string, from: string, messageType: string, destinationPhone: string | undefined,
    namedBusinessId: string | undefined, userId: string | null,
    directorySession: BotSession | null,
    sharedConversation: { version: number } | null,
    historyKind?: HistoryKind,
  ): Promise<void> {
    if (id.toLowerCase() === 'pc_history') {
      const owner = namedBusinessId && historyKind
        ? (await this.findReturningCustomerBusinesses(from, userId, null)).find(b => b.id === namedBusinessId)
        : undefined;
      if (owner && sharedConversation && owner.wa_method !== 'shared' && await this.answerIfShopMoved(from, owner.id)) return;
      if (owner) {
        // The reply is sent as the business the button came from; the history itself is
        // looked up from this number's own profile, exactly as when the customer types it.
        if (directorySession) await this.deactivateSession(directorySession.id);
        if (this.messageSender.bindBusiness) this.messageSender.bindBusiness(owner.id);
        const typed = historyKind === 'orders' ? 'my orders' : historyKind === 'giving' ? 'my giving' : 'my bookings';
        // Named like a pick, so a moved shop's 24-hour chat does not take the answer over.
        return this.handleMessage(from, typed, messageType, destinationPhone, undefined, undefined, undefined, undefined,
          sharedConversation ? { conversationVersion: sharedConversation.version, businessId: owner.id } : undefined);
      }
      if (directorySession) await this.deactivateSession(directorySession.id);
      return this.handleMessage(from, 'home', messageType, destinationPhone);
    }
    if (namedBusinessId) {
      const owner = (await this.findReturningCustomerBusinesses(from, userId, null)).find(b => b.id === namedBusinessId)
        ?? await this.recentNativeFormBusiness(from, namedBusinessId);
      // An open directory session is closed with the selection, as a directory pick does.
      if (owner && directorySession && sharedConversation) {
        if (this.messageSender.enterPlatformDiscovery) this.messageSender.enterPlatformDiscovery();
        return this.handleMessage(from, owner.bot_code, messageType, destinationPhone,
          undefined, undefined, undefined, 'returning_customer', {
            id: directorySession.id, version: directorySession.version ?? 0,
            conversationVersion: sharedConversation.version, businessId: owner.id,
          });
      }
      if (owner) {
        return this.enterExactDirectoryMatch(from, messageType, destinationPhone,
          { businessId: owner.id, botCode: owner.bot_code }, directorySession, sharedConversation, 'returning_customer');
      }
    }
    if (directorySession) await this.deactivateSession(directorySession.id);
    return this.handleMessage(from, 'home', messageType, destinationPhone);
  }

  /**
   * A WhatsApp form answered from this number in the last 24 hours makes its business a
   * place this customer has been, like a past chat or booking: the form receipt's Main menu
   * button then opens that business, not the directory (Owner 2026-12-19). Native form
   * answers save this number's digits; only an active business qualifies.
   */
  private async recentNativeFormBusiness(phone: string, businessId: string): Promise<{ id: string; name: string; bot_code: string; wa_method?: string | null } | undefined> {
    const digits = phone.replace(/\D/g, '');
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: answered } = await this.supabase.from('form_responses').select('id')
      .eq('business_id', businessId).eq('customer_phone', digits).eq('submission_source', 'native')
      .gte('submitted_at', since).limit(1);
    if (!answered?.length) return undefined;
    const { data: business } = await this.supabase.from('businesses').select('id, name, bot_code, wa_method')
      .eq('id', businessId).eq('status', 'active').maybeSingle();
    return business?.bot_code ? business : undefined;
  }

  private async createDirectorySession(
    from: string,
    userId: string | null,
    step: 'directory_search' | 'directory_results',
    sessionData: Record<string, unknown>,
    ttlMs: number = 30 * 60 * 1000,
  ): Promise<BotSession | null> {
    const newExpiry = new Date(Date.now() + ttlMs).toISOString();
    // (a) UPDATE any existing active null-biz session — prevents 23505 on INSERT
    const { data: updated, error: updateErr } = await this.supabase.from('bot_sessions')
      .update({ current_step: step, session_data: sessionData, expires_at: newExpiry })
      .eq('whatsapp_number', from).is('business_id', null).eq('is_active', true)
      .select().single();
    if (!updateErr && updated) {
      logger.info('[BOT] createDirectorySession: updated existing session to:', step, (updated as unknown as BotSession).id);
      return updated as unknown as BotSession;
    }
    // (b) No active session — INSERT fresh
    const { data: sess, error: insertErr } = await this.supabase.from('bot_sessions').insert({
      whatsapp_number: from, user_id: userId, business_id: null,
      current_step: step, session_data: sessionData,
      is_active: true, expires_at: newExpiry,
    }).select().single();
    if (!insertErr && sess) return sess as unknown as BotSession;
    // (c) 23505: concurrent INSERT won — re-read and CAS-UPDATE
    if (insertErr?.code === '23505') {
      const { data: existing } = await this.supabase.from('bot_sessions').select('*')
        .eq('whatsapp_number', from).is('business_id', null).eq('is_active', true).single();
      if (existing) {
        const existingSess = existing as unknown as BotSession;
        const { data: casUpdated } = await this.supabase.from('bot_sessions')
          .update({ current_step: step, session_data: sessionData, expires_at: newExpiry, version: (existingSess.version ?? 0) + 1 })
          .eq('id', existingSess.id).is('business_id', null).eq('is_active', true)
          .eq('version', existingSess.version ?? 0)
          .select().single();
        if (casUpdated) {
          logger.info('[BOT] createDirectorySession: CAS-update after concurrent insert:', step, existingSess.id);
          return casUpdated as unknown as BotSession;
        }
      }
      logger.error('[BOT] createDirectorySession: 23505 recovery failed for step:', step);
      Sentry.captureException(new Error(`createDirectorySession 23505 recovery failed: ${step}`));
      return null;
    }
    // (d) Unrecoverable
    logger.error('[BOT] createDirectorySession: insert failed:', insertErr?.message, insertErr?.code);
    Sentry.captureException(insertErr || new Error(`createDirectorySession insert failed: ${step}`));
    return null;
  }

  /**
   * Send the first-contact language picker as a WhatsApp interactive list.
   * Only shown when: no active session, no saved language preference,
   * and the business offers more than one certified language.
   */
  private async sendLanguagePicker(
    from: string,
    business: { id: string; name: string },
    allowedLanguages: string[],
    sender: MessageSender,
  ): Promise<void> {
    // Import language catalog for native names
    const { LANGUAGE_CATALOG } = await import('@/lib/bot/languages');

    const catalog = LANGUAGE_CATALOG as ReadonlyArray<{ code: string; displayName: string; nativeName: string; certified: boolean }>;

    // Flag emoji per language, shown on each option so the picker is easier
    // to scan at a glance (Owner 2026-12-23: picker felt bland and text-heavy).
    // A shared flag between Nigerian languages is fine — the native name next
    // to it still differentiates.
    const flagFor = (code: string): string => {
      switch (code) {
        case 'en': return '🇬🇧';
        case 'pcm': return '🇳🇬';
        case 'yo': return '🇳🇬';
        case 'ig': return '🇳🇬';
        case 'ha': return '🇳🇬';
        case 'tw': return '🇬🇭';
        case 'fr': return '🇫🇷';
        case 'es': return '🇪🇸';
        default: return '🌐';
      }
    };

    const rows = allowedLanguages
      .filter(code => code !== 'en') // English is the default, show others
      .map(code => {
        const entry = catalog.find(l => l.code === code);
        const name = entry?.nativeName || entry?.displayName || code;
        return {
          title: `${flagFor(code)} ${name}`,
          description: entry?.displayName || '',
          postbackText: `lang_pick_${code}`,
        };
      });

    // Always include English as the last option
    rows.push({
      title: `${flagFor('en')} English`,
      description: '',
      postbackText: 'lang_pick_en',
    });

    if (rows.length < 2) return; // No point showing a single-option picker

    const { getFlowCopy } = await import('@/lib/bot/flows/flow-localization');

    // Build multilingual body: English line + one line per non-English offered
    // language. Each line gets a 🌐 prefix and lines are separated by a blank
    // line, so the picker reads cleanly instead of as a wall of text
    // (Owner 2026-12-23).
    const bodyLines: string[] = [`🌐 ${getFlowCopy('en', 'lang.picker_body')}`];
    for (const code of allowedLanguages) {
      if (code === 'en') continue;
      const localizedLine = getFlowCopy(code, 'lang.picker_body');
      // Only add if it differs from the English line (has a real translation)
      if (localizedLine && localizedLine !== getFlowCopy('en', 'lang.picker_body')) {
        const entry = catalog.find(l => l.code === code);
        const tag = entry?.nativeName ? ` (${entry.nativeName})` : '';
        bodyLines.push(`🌐 ${localizedLine}${tag}`);
      }
    }

    await sender.sendList({
      to: from,
      title: business.name,
      body: bodyLines.join('\n\n'),
      buttonLabel: getFlowCopy('en', 'lang.picker_button'),
      items: rows,
    });
  }

  private async sendText(to: string, text: string, opts?: { billingPurpose?: BillingPurpose }): Promise<void> {
    if (this.sharedVoiceSession && !(await this.guardSharedVoiceSend())) return;
    return sendBotText(this.messageSender, to, text, opts);
  }

  /** #1005 PR 3a: after Yes, one link to the RSVP page with Yes pre-selected. False when it could not be sent. */
  private async sendPartyRsvpLink(to: string, businessId: string, inviteToken: string): Promise<boolean> {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
    const link = `${appUrl}/rsvp/${encodeURIComponent(inviteToken)}?rsvp=yes`;
    try {
      this.messageSender.bindBusiness?.(businessId);
      await this.messageSender.sendText({
        to,
        text: `🎉 Great, you're coming!\n\nTo confirm, tap the link to say how many are coming and answer the host's questions. It takes under a minute:\n${link}`,
      });
      return true;
    } catch (err) {
      logger.warn('[BOT] RSVP link not sent; using the questions in chat:', (err as Error).message);
      return false;
    }
  }

  /**
   * S-1 (#256): Platform-scoped text send for pre-business shared-channel sends.
   * Bypasses the business hard-stop guard. ONLY for Waaiio/platform greetings,
   * business pickers, STOP/START, abuse warnings, and guidance — NOT for
   * business-attributable messages.
   */
  private async sendPlatformText(to: string, text: string): Promise<void> {
    if (this.messageSender.sendPlatformText) {
      await this.messageSender.sendPlatformText({ to, text });
    } else {
      // Fallback for non-MetaCloudSender implementations (tests)
      await this.messageSender.sendText({ to, text });
    }
  }

  /**
   * Reply to a customer updates confirmation tap (#591 Q6). After a recorded Yes
   * or a No thanks inside a business chat, the reply comes with the next-steps
   * menu and "Powered by Waaiio.com" (Owner rule: every completed transaction
   * ends with a menu). Button ids are the words the customer could type, so
   * they work whatever step the chat is on.
   */
  private async sendUpdatesOptInReply(
    from: string,
    session: BotSession | null,
    lang: string,
    reply: { text: string; nextSteps: boolean },
  ): Promise<void> {
    if (!reply.nextSteps || !session?.business_id) {
      await this.sendPlatformText(from, reply.text);
      return;
    }
    const [{ data: biz }, shared] = await Promise.all([
      this.supabase.from('businesses').select('subscription_tier, is_whitelabel').eq('id', session.business_id).maybeSingle(),
      isSharedConversation(this.supabase, session.session_data),
    ]);
    const buttons = [
      // My Account needs a customer profile, which a session with a user has.
      ...(session.user_id ? [{ id: 'my account', title: getFlowCopy(lang, 'account.title') }] : []),
      { id: viewOptionsPostback('menu', session.business_id), title: getFlowCopy(lang, 'nav.view_options') },
      ...(shared ? [{ id: 'directory', title: 'Search directory' }] : []),
    ];
    await this.messageSender.sendButtons({
      to: from,
      body: `${reply.text}\n\n${getFlowCopy(lang, 'menu.what_next')}`,
      buttons,
      // No branding line when the business could not be read (it may be white-label).
      footer: biz ? getPoweredByInteractiveFooter(biz.subscription_tier, biz.is_whitelabel) : undefined,
    });
  }

  /**
   * S-1 (#256): Platform-scoped buttons send for pre-business shared-channel sends.
   */
  private async sendPlatformButtons(to: string, body: string, buttons: Array<{ id: string; title: string }>): Promise<void> {
    if (this.messageSender.sendPlatformButtons) {
      await this.messageSender.sendPlatformButtons({ to, body, buttons });
    } else {
      await this.messageSender.sendButtons({ to, body, buttons });
    }
  }

  /**
   * Platform-scoped list send for pre-business directory results.
   * Uses the sender's sendPlatformList (same guard semantics as sendPlatformText:
   * allowed only in platform discovery mode, refused with a business bound).
   */
  private async sendPlatformList(to: string, msg: {
    title: string;
    body: string;
    buttonLabel: string;
    items: Array<{ title: string; description?: string; postbackText: string }>;
    footer?: string;
  }): Promise<void> {
    if (this.messageSender.sendPlatformList) {
      await this.messageSender.sendPlatformList({ to, ...msg });
    } else {
      // Fallback for test senders without sendPlatformList
      await this.messageSender.sendList({ to, title: msg.title, body: msg.body, buttonLabel: msg.buttonLabel, items: msg.items, footer: msg.footer });
    }
  }

  /**
   * Build the platform send helpers needed by the directory handler.
   */
  private buildDirectorySend(): Parameters<typeof sendDirectoryGreeting>[0] {
    return {
      sendPlatformText: this.sendPlatformText.bind(this),
      sendPlatformButtons: this.sendPlatformButtons.bind(this),
      sendPlatformList: this.sendPlatformList.bind(this),
    };
  }

  /** Send text with auto-translation based on session language */
  private async sendLocalizedText(to: string, text: string, session: { session_data: Record<string, unknown> } | null, tCtx: TranslationContext): Promise<void> {
    const lang = (session?.session_data?._detected_language as string) || '';
    const translated = lang ? await translateBotResponse(text, lang, tCtx) : text;
    if (this.sharedVoiceSession && !(await this.guardSharedVoiceSend())) return;
    return sendBotText(this.messageSender, to, translated);
  }

  /**
   * Localized send — resolves translation context from session's business.
   * For Waaiio-owned customer-facing text in the active-session path.
   * If session has no business or no detected language, sends English (no LLM call).
   *
   * Callers that interpolate dynamic values (merchant names, URLs, references)
   * MUST pass them as protectedValues so they survive translation byte-for-byte.
   */
  private async sendSessionLocalizedText(
    to: string,
    text: string,
    session: { session_data: Record<string, unknown>; business_id?: string | null },
    opts?: TranslateOptions,
    billingPurpose?: BillingPurpose,
  ): Promise<void> {
    const purpose = billingPurpose ? { billingPurpose } : undefined;
    const lang = (session.session_data._detected_language as string) || '';
    if (!lang || lang === 'en') {
      if (this.sharedVoiceSession && !(await this.guardSharedVoiceSend())) return;
      return sendBotText(this.messageSender, to, text, purpose);
    }
    const tier = session.business_id
      ? (await this.supabase.from('businesses').select('subscription_tier').eq('id', session.business_id).single()).data?.subscription_tier || 'free'
      : 'free';
    const tCtx = await this.buildTranslationContext(session.business_id || null, tier);
    const translated = await translateBotResponse(text, lang, tCtx, opts);
    if (this.sharedVoiceSession && !(await this.guardSharedVoiceSend())) return;
    return sendBotText(this.messageSender, to, translated, purpose);
  }

  /**
   * Platform-scoped localized send — same translation logic as sendSessionLocalizedText,
   * but sends via sendPlatformText (bypasses business hard-stop guard).
   * For tenantless suggestion-step replies that must be both platform-scoped AND translated.
   * If translation fails, sends the English text platform-scoped (never silence).
   */
  private async sendPlatformLocalizedText(
    to: string,
    text: string,
    session: { session_data: Record<string, unknown>; business_id?: string | null },
    opts?: TranslateOptions,
  ): Promise<void> {
    const lang = (session.session_data._detected_language as string) || '';
    if (!lang || lang === 'en') {
      return this.sendPlatformText(to, text);
    }
    let textToSend = text;
    try {
      const tCtx = await this.buildTranslationContext(null, 'free');
      textToSend = await translateBotResponse(text, lang, tCtx, opts);
    } catch (err) {
      logger.error('[BOT] sendPlatformLocalizedText translation error (sending English):', err);
    }
    return this.sendPlatformText(to, textToSend);
  }

  /** Build TranslationContext for a business — resolves entitlement from tier + configured languages */
  private async buildTranslationContext(businessId: string | null, tier: string): Promise<TranslationContext> {
    const configuredLangs = businessId
      ? await this.aiConfig.languages(businessId)
      : null;
    const entitlement = getEffectiveLanguages(tier, configuredLangs);
    return { entitlement, businessId: businessId || '', supabase: this.supabase };
  }

  private async handleDedicatedVoiceChat(from: string, session: BotSession, voice: DedicatedVoiceDelivery): Promise<void> {
    if (session.business_id !== voice.businessId || session.whatsapp_number !== from
        || (session.session_data._inbound_channel_id && session.session_data._inbound_channel_id !== voice.channelId)) return;
    if (!(await this.guardSharedVoice(session))) return;
    if (!(await voiceChatCapabilities(this.supabase, voice.businessId))?.includes('chat')) {
      await this.sendSessionLocalizedText(from, voice.guidance, session);
      return;
    }
    if (!(await this.guardSharedVoice(session))) return;
    const path = await storeDedicatedVoiceAudio(this.supabase, voice);
    if (!(await this.guardSharedVoice(session))) return;
    if (!voice.text && !path) {
      await this.sendSessionLocalizedText(from, voice.guidance, session);
      return;
    }
    const handler = session.current_step === 'chat_handoff' ? _handleChatHandoff : _handleChatStart;
    await handler(this.supabase, this.messageSender, this.sendText.bind(this), from,
      session as { id: string; business_id: string; session_data: Record<string, unknown> },
      voice.text ?? VOICE_CHAT_PLACEHOLDER, 'audio', path, this.deactivateSession.bind(this),
      async () => {}, this.forwardToBusinessOwner.bind(this),
      isSharedVoiceDelivery(voice) ? () => this.guardSharedVoice(session) : undefined);
    // Any re-entry remains request-scoped, and the attachment is only saved once.
    this.dedicatedVoiceDelivery = undefined;
  }

  private async forwardToBusinessOwner(
    businessId: string,
    customerPhone: string,
    customerName: string | null,
    messageText: string,
  ): Promise<void> {
    return _forwardToBusinessOwner(this.ctx, businessId, customerPhone, customerName, messageText);
  }

  /**
   * #721 STOP handler: resolves merchant context, records opt-out with proven persistence.
   * Returns true if the STOP was handled (caller should return), false if not a STOP scenario.
   */
  private async _handleStopRequest(
    from: string,
    preResolvedBusinessId: string | undefined,
    destinationPhone: string | undefined,
    sharedVoice?: { voice: SharedVoiceDelivery; session: BotSession },
  ): Promise<boolean> {
    // P1 TENANT PROVENANCE: resolve authenticated channelId from destinationPhone
    let resolvedChannelId: string | null = null;
    if (destinationPhone) {
      const { data: ch, error: chErr } = await this.supabase
        .from('whatsapp_channels').select('id')
        .eq('phone_number_id', destinationPhone).eq('is_active', true).maybeSingle();
      if (chErr) {
        logger.error('[STOP] Channel lookup error — fail closed:', chErr.message);
        await this.sendPlatformText(from, 'Something went wrong. Please try again.');
        return true; // Fail closed: DB error on channel lookup
      }
      resolvedChannelId = ch?.id || null;
    }

    // 1. Resolve merchant context
    let merchantId: string | null = null;
    let merchantName: string | null = null;
    let candidates: Array<{ id: string; name: string; bot_code: string }> = [];

    if (preResolvedBusinessId || sharedVoice) {
      // Authenticated dedicated number or exact selected voice session.
      if (sharedVoice && (resolvedChannelId !== sharedVoice.voice.channelId || !(await this.guardSharedVoice(sharedVoice.session)))) return true;
      merchantId = sharedVoice?.voice.businessId ?? preResolvedBusinessId!;
      const { data: biz, error: bizErr } = await this.supabase
        .from('businesses').select('name').eq('id', merchantId).single();
      if (bizErr) {
        logger.error('[STOP] Business lookup failed — fail closed:', bizErr.message);
        await this.sendPlatformText(from, 'Something went wrong. Please try again.');
        return true; // P1 DATA: fail closed on read error
      }
      merchantName = biz?.name || 'this business';
    } else {
      // Shared channel — resolve from recent sessions
      const resolved = await this._resolveStopCandidates(from, destinationPhone);
      if (resolved.error) {
        // DB read error — fail closed, do not proceed with any consent mutation
        logger.error('[STOP] Merchant resolution failed — not proceeding with consent change');
        await this.sendPlatformText(from, 'Something went wrong. Please try again.');
        return true;
      }
      candidates = resolved.candidates;
      // Only auto-select a single candidate when channel-verified (Tier 1).
      // Tier 2 (cross-channel history) must always show picker — never auto-mutate consent.
      if (candidates.length === 1 && resolved.channelVerified) {
        merchantId = candidates[0].id;
        merchantName = candidates[0].name;
      }
    }

    // 2. Check platform (launch subscriber) context
    const { data: launchSub, error: launchErr } = await this.supabase
      .from('launch_subscribers').select('id')
      .eq('wa_number', from).eq('opt_in_status', 'active').maybeSingle();
    if (launchErr) {
      logger.error('[STOP] Launch subscriber lookup failed — fail closed:', launchErr.message);
      await this.sendPlatformText(from, 'Something went wrong. Please try again.');
      return true; // P1 DATA: fail closed on read error
    }
    const hasLaunchSub = !!launchSub;

    if (sharedVoice && !(await this.guardSharedVoice(sharedVoice.session))) return true;

    // 3. Route to the correct path
    if (merchantId && !hasLaunchSub) {
      // Merchant only — record opt-out
      const persisted = await this._recordMerchantOptOut(from, merchantId);
      if (persisted) {
        await checkRateLimitAsync(`bot_stop_confirm:${from}`, 1, 60_000);
        await this.sendPlatformText(from, `You have been unsubscribed from *${merchantName}*. You will no longer receive their messages. Send START to resubscribe.`);
      } else {
        await this.sendPlatformText(from, 'Something went wrong recording your unsubscribe. Please try again.');
      }
      return true;
    }

    if (!merchantId && candidates.length === 0 && hasLaunchSub) {
      // Platform only — record launch opt-out
      const persisted = await this._recordPlatformOptOut(from);
      if (persisted) {
        await checkRateLimitAsync(`bot_stop_confirm:${from}`, 1, 60_000);
        await this.sendPlatformText(from, 'You have been unsubscribed from Waaiio launch updates. Send START to resubscribe.');
      } else {
        await this.sendPlatformText(from, 'Something went wrong recording your unsubscribe. Please try again.');
      }
      return true;
    }

    if (merchantId && hasLaunchSub) {
      // Option C: single merchant + platform — ask which to stop
      // P1 TENANT PROVENANCE: store resolved channelId, not raw destinationPhone
      const sugSess = await this.createNullBizSuggestionSession(from, null, {
        suggestions: [],
        _pending_stop_choice: { merchantId, merchantName, channelId: resolvedChannelId },
      });
      if (sugSess) {
        await this.sendPlatformButtons(from, 'Which would you like to unsubscribe from?', [
          { id: 'stop_merchant', title: truncTitle(merchantName || 'This business') },
          { id: 'stop_platform', title: 'Waaiio updates' },
        ]);
      } else {
        await this.sendPlatformText(from, 'Something went wrong. Please try sending STOP again.');
      }
      return true;
    }

    // P1 OWNER OPTION C: unverified merchant(s) + platform → show Option C first, then picker
    if (!merchantId && candidates.length >= 1 && hasLaunchSub) {
      const sugSess = await this.createNullBizSuggestionSession(from, null, {
        suggestions: candidates.slice(0, 10),
        _pending_stop_choice: { candidates: candidates.slice(0, 10), channelId: resolvedChannelId },
      });
      if (sugSess) {
        await this.sendPlatformButtons(from, 'Which would you like to unsubscribe from?', [
          { id: 'stop_merchant', title: 'A business' },
          { id: 'stop_platform', title: 'Waaiio updates' },
        ]);
      } else {
        await this.sendPlatformText(from, 'Something went wrong. Please try sending STOP again.');
      }
      return true;
    }

    if (!merchantId && candidates.length >= 1) {
      // Unverified merchant(s) (no platform sub) — show picker for explicit confirmation
      // P1 TENANT PROVENANCE: store resolved channelId, not raw destinationPhone
      const sugSess = await this.createNullBizSuggestionSession(from, null, {
        suggestions: candidates.slice(0, 10),
        _pending_stop: true,
        _pending_stop_channel_id: resolvedChannelId,
      });
      if (sugSess) {
        if (candidates.length <= 3) {
          await this.sendPlatformButtons(from, 'Which business would you like to unsubscribe from?',
            candidates.slice(0, 3).map((s, i) => ({ id: `biz_${i}`, title: truncTitle(s.name) })));
        } else {
          const list = candidates.slice(0, 10).map((s, i) => `${i + 1}. *${s.name}*`).join('\n');
          await this.sendPlatformText(from, `Which business would you like to unsubscribe from?\n\n${list}\n\nReply with the number to select, or send *cancel* to abort.`);
        }
      } else {
        await this.sendPlatformText(from, 'Something went wrong. Please try sending STOP again.');
      }
      return true;
    }

    if (!merchantId && candidates.length === 0 && !hasLaunchSub) {
      // No context at all — acknowledge but nothing to do
      await this.sendPlatformText(from, 'You are not currently subscribed to any messages. No action needed.');
      return true;
    }

    return true;
  }

  /**
   * #721 START handler: scoped to identified merchant.
   */
  private async _handleStartRequest(
    from: string,
    preResolvedBusinessId: string | undefined,
    _destinationPhone: string | undefined,
  ): Promise<boolean> {
    if (preResolvedBusinessId) {
      // Resubscribe for this specific merchant
      const { data: updated, error: resubErr } = await this.supabase
        .from('messaging_opt_outs')
        .update({ resubscribed_at: new Date().toISOString() })
        .eq('phone', ensurePlus(from))
        .eq('business_id', preResolvedBusinessId)
        .eq('channel', 'whatsapp')
        .is('resubscribed_at', null)
        .select('id');

      if (resubErr) {
        logger.error('[BOT] START resubscribe error:', resubErr.message);
        await this.sendPlatformText(from, 'Something went wrong. Please try again.');
        return true;
      }
      if (updated && updated.length > 0) {
        await this.sendPlatformText(from, 'You have been resubscribed. You will receive messages from this business again.');
      } else {
        await this.sendPlatformText(from, 'You are already subscribed. No action needed.');
      }
      return true;
    }

    // Shared channel: resolve merchant context same as STOP, then resubscribe that merchant only.
    // Per Owner decision: START is merchant-specific. Do NOT resubscribe all businesses or platform.
    const resolved = await this._resolveStopCandidates(from, _destinationPhone);
    if (resolved.error) {
      logger.error('[START] Merchant resolution failed — not proceeding with consent change');
      await this.sendPlatformText(from, 'Something went wrong. Please try again.');
      return true;
    }
    // Only auto-resubscribe when channel-verified (same provenance safety as STOP)
    if (resolved.candidates.length === 1 && resolved.channelVerified) {
      const { data: updated, error: resubErr } = await this.supabase
        .from('messaging_opt_outs')
        .update({ resubscribed_at: new Date().toISOString() })
        .eq('phone', ensurePlus(from))
        .eq('business_id', resolved.candidates[0].id)
        .eq('channel', 'whatsapp')
        .is('resubscribed_at', null)
        .select('id');
      if (resubErr) {
        logger.error('[BOT] START resubscribe error:', resubErr.message);
        await this.sendPlatformText(from, 'Something went wrong. Please try again.');
        return true;
      }
      if (updated && updated.length > 0) {
        await this.sendPlatformText(from, `You have been resubscribed to *${resolved.candidates[0].name}*. You will receive their messages again.`);
      } else {
        await this.sendPlatformText(from, 'You are already subscribed. No action needed.');
      }
      return true;
    }
    // Multiple or zero candidates — inform customer
    await this.sendPlatformText(from, 'To resubscribe, please message the business first, then send START.');
    return true;
  }

  /**
   * Record merchant opt-out using INSERT + 23505 conflict detection.
   * Returns true only when the row is provably persisted (returned row ID).
   */
  private async _recordMerchantOptOut(from: string, businessId: string): Promise<boolean> {
    // Normalize phone to +E.164 for consistent storage and suppression matching.
    // Meta inbound sends digits-only; broadcast recipients may use +E.164.
    const normalizedPhone = ensurePlus(from);
    const { data: inserted, error: insertErr } = await this.supabase
      .from('messaging_opt_outs')
      .insert({
        phone: normalizedPhone,
        business_id: businessId,
        channel: 'whatsapp',
        opt_out_type: 'all',
        opted_out_at: new Date().toISOString(),
      })
      .select('id');

    if (!insertErr && inserted && inserted.length > 0) {
      logger.info('[BOT] STOP opt-out recorded:', inserted[0].id, 'for business:', businessId);
      return true;
    }

    if (insertErr?.code === '23505') {
      // Already opted out (unique index conflict) — verify the row exists
      const { count } = await this.supabase
        .from('messaging_opt_outs')
        .select('id', { count: 'exact', head: true })
        .eq('phone', normalizedPhone)
        .eq('business_id', businessId)
        .eq('channel', 'whatsapp')
        .is('resubscribed_at', null);
      if (count && count > 0) {
        logger.info('[BOT] STOP opt-out already exists for business:', businessId);
        return true;
      }
    }

    logger.error('[BOT] STOP opt-out INSERT failed:', insertErr?.message, insertErr?.code);
    return false;
  }

  /**
   * Record platform (launch subscriber) opt-out.
   * Returns true only when provably persisted.
   */
  private async _recordPlatformOptOut(from: string): Promise<boolean> {
    const { data: updated, error: updateErr } = await this.supabase
      .from('launch_subscribers')
      .update({
        opt_in_status: 'opted_out',
        notification_status: 'skipped',
        updated_at: new Date().toISOString(),
      })
      .eq('wa_number', from)
      .eq('opt_in_status', 'active')
      .select('id');

    if (!updateErr && updated && updated.length > 0) {
      logger.info('[BOT] Platform STOP recorded for:', from);
      return true;
    }

    if (updateErr) {
      logger.error('[BOT] Platform STOP update failed:', updateErr.message);
      return false;
    }

    // No rows updated — might already be opted out
    const { data: existing } = await this.supabase
      .from('launch_subscribers')
      .select('opt_in_status')
      .eq('wa_number', from)
      .maybeSingle();
    if (existing?.opt_in_status === 'opted_out') {
      logger.info('[BOT] Platform STOP already opted out for:', from);
      return true;
    }

    logger.warn('[BOT] Platform STOP: no launch_subscribers row found for:', from);
    return false;
  }

  /**
   * Resolve merchant candidates for STOP on shared channels.
   * Tier 1: active sessions with matching channel. Tier 2: recent sessions for this phone.
   */
  /**
   * Resolve merchant candidates for STOP on shared channels.
   * Returns { candidates, channelVerified }.
   * channelVerified=true: Tier 1 match (same channel). Safe to auto-select single candidate.
   * channelVerified=false: Tier 2 history (cross-channel). Must show picker even for 1 candidate.
   */
  private async _resolveStopCandidates(
    from: string,
    destinationPhone: string | undefined,
  ): Promise<{ candidates: Array<{ id: string; name: string; bot_code: string }>; channelVerified: boolean; error?: boolean }> {
    // Resolve channel ID from destinationPhone
    let channelId: string | null = null;
    if (destinationPhone) {
      const { data: ch, error: chErr } = await this.supabase
        .from('whatsapp_channels')
        .select('id')
        .eq('phone_number_id', destinationPhone)
        .eq('is_active', true)
        .maybeSingle();
      if (chErr) {
        logger.error('[STOP] _resolveStopCandidates: channel lookup error:', chErr.message);
        return { candidates: [], channelVerified: false, error: true };
      }
      channelId = ch?.id || null;
    }

    // Tier 1: active sessions where _inbound_channel_id matches current channel
    if (channelId) {
      const { data: tier1, error: t1Err } = await this.supabase
        .from('bot_sessions')
        .select('business_id')
        .eq('whatsapp_number', from)
        .not('business_id', 'is', null)
        .eq('session_data->>_inbound_channel_id', channelId)
        .eq('is_active', true)
        .gte('expires_at', new Date().toISOString())
        .limit(10);
      if (t1Err) {
        logger.error('[STOP] _resolveStopCandidates: tier1 session query error:', t1Err.message);
        return { candidates: [], channelVerified: false, error: true };
      }
      if (tier1 && tier1.length > 0) {
        const bizIds = [...new Set(tier1.map(s => s.business_id).filter(Boolean))] as string[];
        try {
          return { candidates: await this._fetchBizSummaries(bizIds), channelVerified: true };
        } catch { return { candidates: [], channelVerified: false, error: true }; }
      }
    }

    // Tier 2: recent sessions for this phone (any status) — cross-channel history.
    // These are CHOICES only, never auto-selected for consent mutation.
    const { data: tier2, error: t2Err } = await this.supabase
      .from('bot_sessions')
      .select('business_id')
      .eq('whatsapp_number', from)
      .not('business_id', 'is', null)
      .order('updated_at', { ascending: false })
      .limit(20);
    if (t2Err) {
      logger.error('[STOP] _resolveStopCandidates: tier2 session query error:', t2Err.message);
      return { candidates: [], channelVerified: false, error: true };
    }
    if (tier2 && tier2.length > 0) {
      const bizIds = [...new Set(tier2.map(s => s.business_id).filter(Boolean))] as string[];
      try {
        return { candidates: await this._fetchBizSummaries(bizIds.slice(0, 10)), channelVerified: false };
      } catch { return { candidates: [], channelVerified: false, error: true }; }
    }

    return { candidates: [], channelVerified: false };
  }

  private async _fetchBizSummaries(
    bizIds: string[],
  ): Promise<Array<{ id: string; name: string; bot_code: string }>> {
    if (bizIds.length === 0) return [];
    const { data: businesses, error: bizErr } = await this.supabase
      .from('businesses')
      .select('id, name, bot_code')
      .in('id', bizIds)
      .eq('status', 'active');
    if (bizErr) {
      logger.error('[STOP] _fetchBizSummaries: business query error:', bizErr.message);
      throw new Error('STOP_CANDIDATE_FETCH_ERROR'); // Propagate to caller for fail-closed handling
    }
    return (businesses || []).map(b => ({
      id: b.id, name: b.name, bot_code: b.bot_code || '',
    }));
  }
}
