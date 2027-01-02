import { titanDvaEntryEnabled } from '@/lib/payments/titan-dva/config';
import { checkoutProgress, forwardCheckoutProgress, withCheckoutReply, type CheckoutProgress } from '@/lib/messaging/checkout-reply-progress';
import { isSharedConversation, DIRECTORY_ACTION, transactionNextSteps, viewOptionsPostback, historyPostback, type HistoryKind } from './shared/navigation';
import { redactPrivateLinkPath } from '@/lib/sentry-redact';
import type { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import type { MessageSender } from '@/lib/channels/message-sender';
import { translateBotResponse, type TranslationContext } from '@/lib/bot/translate';
import { localizeMessage } from '@/lib/bot/outbound-localizer';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { paymentNextStepsMenuSent } from '@/lib/payments/next-steps-menu';
import { getEffectiveLanguages, type LanguageEntitlement } from '@/lib/bot/language-policy';
import { offeredLanguages, notOfferedNotice, clearlyWrittenIn, saveBusinessLanguage } from '@/lib/bot/language-offer';
import { createAiConfigReader, type AiConfigReader } from '@/lib/bot/ai-config-reader';
import type { SupportedLanguage } from '@/lib/bot/languages';
import { CERTIFIED_LANGUAGES } from '@/lib/bot/languages';
import {
  parseLanguagePreferenceIntent,
  classifyLanguageSwitchReply,
  writePreferredResponseLanguage,
  resolveEffectiveResponseLanguage,
} from '@/lib/bot/language-preference';
import type { StandaloneService } from '@/lib/bot/standalone.service';
import { safeFlowCleanup, type FlowCleanupReport } from '@/lib/bot/handlers/escape-hatches';
import { gateQuietShop } from '@/lib/bot/quiet-shop';
import { recognizeNavigationCommand } from '@/lib/bot/inbound-command-normalization';
import type { BotIntelligenceService } from '@/lib/bot/bot-intelligence';
import { invalidInputPauseNotice, isPayingSession, recordInvalidInput } from '@/lib/messaging/customer-message-guard';
import type { FlowContext, PromptMessage } from './types';
import type { FlowType, BusinessCategoryKey, CountryCode } from '@/lib/constants';
import { getFlowCopy, fillFlowCopy } from './flow-localization';
import { clearServiceCatalogState } from './shared/service-categories';
import { getFlowDefinition, getFlowStep, getFlowStepAcrossFlows, getExtendedFlowDefinition } from './registry';
import type { CapabilityId } from '@/lib/capabilities/types';
import { checkConversationLimit, trackOutboundMessage, getConversationLimitMessage, checkSpendThresholds } from '@/lib/bot/conversation-guard';
import { checkLowBalanceAlerts } from '@/lib/messaging/low-balance-alerts';
import { isFinancialDenial, RefusedSendError } from '@/lib/bot/financial-denial';
import { after } from 'next/server';
import { loadOverrides, evaluateBranchConditions, type StepOverride } from '@/lib/bot/step-overrides';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { awaitWhatsAppDelivery, DeliveryWaitBudget, PROMPT_DELIVERY_BUDGET_MS, registerDeliveryWait } from '@/lib/channels/delivery-wait';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { logDropoff } from '@/lib/bot/flow-analytics';
import { FlowExecutionCollector, createScopedSender, generateExecutionId } from './instrumentation';
import { flushExecutionAnalytics } from './analytics-flush';
import { CARD_PIN_LOG_MASK, isAwaitingCardPin } from '@/lib/bot/card-pin-guard';

// Steps where users type arbitrary text (names, addresses, codes, PINs).
// Navigation words like "back" should NOT be intercepted on these steps.
const FREE_TEXT_STEPS = ['collect_name', 'collect_other_name', 'collect_email', 'special_requests', 'review_text', 'enter_amount', 'collect_address', 'queue_collect_name', 'select_business_suggestion', 'enter_referral_code', 'collect_pickup_address', 'collect_dropoff_address', 'collect_package_description', 'collect_venue', 'enter_promo_code', 'save_card_pin', 'verify_card_pin', 'chat_handoff', 'chat_start'];

const BACK_WORDS = ['back', 'go back', 'previous'];

// "Back" keeps answers, so steps skip themselves on a saved answer. Steps that
// opt in with reshowAfterBack are listed in _back_passed_steps when "back" goes
// past them: going forward again, each is shown once instead of skipped (and its
// reply is then treated as re-shown by "back"). Every other step's skipIf runs.
const BACK_PASSED_STEPS = '_back_passed_steps';

/** Clears the "back" navigation marks when the customer leaves or restarts the flow. */
function clearBackNavigation(data: Record<string, unknown>): void {
  delete data[BACK_PASSED_STEPS];
  delete data._back_reshown_step;
}

// These saved-card PIN waits return to an informational or input prompt. A
// genuine Back must abandon the unsubmitted PIN challenge, so re-confirming
// can produce a fresh offer. Scheduling's separate saved_card_prompt has a
// payment-creating predecessor and retains its existing handling.
const SAVED_CARD_PIN_BACK: Readonly<Record<string, readonly string[]>> = {
  process_order: ['review_order_summary'],
  process_payment: ['confirm_amount', 'collect_name'],
  create_reservation: ['reservation_confirmation', 'collect_name', 'collect_email'],
  process_tickets: ['ticket_confirmation', 'collect_name'],
  donation_payment: ['confirm_donation'],
  invoice_pay: ['invoice_detail'],
};

// Pre-transaction text questions whose Back/Menu/Exit commands already have
// working handlers. Keep the flow as well as the step in this allowlist:
// collect_name, for example, also exists in the payment flow.
const TEXT_NAVIGATION_STEPS: Readonly<Record<string, readonly string[]>> = {
  scheduling: ['collect_name', 'collect_other_name', 'collect_email', 'special_requests', 'pre_booking_questions', 'collect_venue'],
  reservation: ['collect_name', 'collect_email', 'special_requests', 'airport_pickup_time'],
  ordering: ['collect_name', 'collect_email', 'collect_address', 'collect_pickup_address', 'collect_dropoff_address', 'collect_package_description'],
  ticketing: ['collect_name'],
  queue: ['queue_collect_name'],
};
const TEXT_NAVIGATION_CAPABILITIES = new Set(['scheduling', 'appointment', 'class_booking', 'table_reservation', 'reservation', 'ordering', 'ticketing', 'queue']);
const textNavigationFor = new WeakMap<PromptMessage, { body: string; footer: string }>();

function withTextPromptNavigation(messages: PromptMessage[], stepId: string, flowType: string, ctx: FlowContext): PromptMessage[] {
  const data = ctx.session.session_data;
  const activeCapability = data.active_capability as string | undefined;
  if (!TEXT_NAVIGATION_STEPS[flowType]?.includes(stepId)
    || (activeCapability && !TEXT_NAVIGATION_CAPABILITIES.has(activeCapability))
    || isPayingSession(stepId, data)
    || (Array.isArray(data._step_history) && data._step_history.some(previous => isPayingSession(previous, data)))
    || messages.some(message => message.type !== 'text' || message._verifyAskCode)) return messages;

  const prompt = messages[messages.length - 1];
  if (!prompt || prompt.type !== 'text' || !prompt.text.trim()) return messages;
  const footer = getFlowCopy(ctx.copyLang, 'nav.footer');
  const text = `${prompt.text}\n\n${footer}`;
  // Never shorten merchant-authored questions or add an extra paid reply to
  // fit a footer. Meta limits a plain text message to 4096 characters.
  if (prompt.text.includes(footer) || text.length > 4096) return messages;
  // Translate the original question alone so known phrase-book copy still
  // takes the no-LLM path and command words cannot be translated by the model.
  textNavigationFor.set(prompt, { body: prompt.text, footer });
  prompt.text = text;
  return messages;
}

type ConversationLogEntry = { role: 'bot' | 'user'; content: string; timestamp: string };

/** #976: prompt message → the conversation_log entry written for it (for refused-reply cleanup). */
const logEntryFor = new WeakMap<PromptMessage, ConversationLogEntry>();

/** The text a prompt message is saved under in conversation_log (before #963 redaction). */
function promptLogText(msg: PromptMessage): string {
  switch (msg.type) {
    case 'text': return msg.text;
    case 'buttons': return msg.body;
    case 'list': return msg.body;
    case 'image': return msg.caption || '[Image]';
    case 'document': return msg.caption || msg.filename || '[Document]';
    default: return '';
  }
}

/**
 * Which flow_type's overrides apply when the bot moves into a step. The flow editor saves a step's
 * override under the flow the step belongs to (step-manifest), so the waitlist join and name steps,
 * reached from a booking, read the 'waitlist' rows. waitlist_confirm keeps the primary flow's rows,
 * as before: its prompt writes the waitlist entry, and a Custom or Skip override replaces the prompt,
 * so switching its overrides on would confirm a customer who was never enrolled. Every other step
 * found in another flow also keeps the primary flow's rows, as before.
 */
const WAITLIST_OVERRIDE_STEPS = new Set(['waitlist_join', 'waitlist_collect_name']);
export function nextStepOverrideFlowType(primaryFlowType: string, nextFlowType: string, nextStepId: string): string {
  return nextFlowType === 'waitlist' && WAITLIST_OVERRIDE_STEPS.has(nextStepId) ? nextFlowType : primaryFlowType;
}

export class FlowExecutor {
  private currentBusinessId: string | null = null;
  private sharedVoiceGuard?: (session: { id: string; business_id?: string | null; version: number }) => Promise<boolean>;
  private sharedVoiceReceipt?: { messageId: string; claimToken: string };

  /** One signed shared voice request may execute only its pinned session. */
  setSharedVoiceGuard(guard: NonNullable<FlowExecutor['sharedVoiceGuard']>, receipt: NonNullable<FlowExecutor['sharedVoiceReceipt']>): void {
    this.sharedVoiceGuard = guard;
    this.sharedVoiceReceipt = receipt;
  }
  /** Waaiio Delivery (PR-2): a pin for the next execute() only; cleared when read. */
  private inboundLocationPin: { lat: number; lng: number } | null = null;

  /** Hand a location pin to the next execute() call (the drop-off step reads it as ctx.locationPin). */
  setInboundLocationPin(pin: { lat: number; lng: number }): void {
    this.inboundLocationPin = pin;
  }

  constructor(
    private readonly supabase: SupabaseClient,
    private readonly sender: MessageSender,
    private readonly standalone: StandaloneService,
    private readonly intelligence: BotIntelligenceService,
    /** ai_conversation_config read once per business for the inbound message (bot latency 2026-11-19). */
    private readonly aiConfig: AiConfigReader = createAiConfigReader(supabase),
  ) {}

  /**
   * Execute a flow step for the given session.
   * If input is empty, sends the step's prompt.
   * If input is provided, validates and advances.
   */
  async execute(
    from: string,
    input: string,
    session: {
      id: string;
      user_id: string | null;
      business_id: string | null;
      current_step: string;
      session_data: Record<string, unknown>;
      conversation_log?: Array<{ role: 'bot' | 'user'; content: string; timestamp: string }>;
      version: number;
    },
    business: {
      id: string;
      name: string;
      slug: string;
      category: BusinessCategoryKey;
      flow_type: FlowType;
      subscription_tier: string;
      trial_ends_at: string | null;
      metadata: Record<string, unknown>;
      country_code?: CountryCode;
      payment_gateway?: string | null;
    } | null,
    mediaUrl?: string,
    mediaType?: string,
    /** CAS-004: Ephemeral current-message canonical understanding */
    currentCanonical?: import('@/lib/bot/canonical-understanding').CanonicalUnderstanding,
    /** @internal Test-only seam: skip instrumentation for benchmark comparison. Production default: false. */
    _skipInstrumentation?: boolean,
    verifiedVoiceTranscript = false,
    /** Execution-local current merchant prompt scope, rechecked at emission. */
    merchantPromptGuard?: (session: { id: string; version: number }) => Promise<boolean>,
  ): Promise<void> {
    if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return;
    if (merchantPromptGuard && !(await merchantPromptGuard(session))) return;
    // Waaiio Delivery (PR-2): the pin belongs to this message only, taken before any early return.
    const locationPin = this.inboundLocationPin;
    this.inboundLocationPin = null;
    // F19: a Starter shop quiet for the country's dormancy window has its WhatsApp bot
    // paused — serve no flow/menu/greeting; the customer gets one pointer to the shop's
    // web link. Inert until the Owner switches dormancy on per country (is_starter_dormant
    // then resolves it); resolves to not-paused everywhere in production today.
    if (await gateQuietShop(this.supabase, business?.id || session.business_id, from, this.sender,
      { countryCode: business?.country_code, tier: business?.subscription_tier })) return;
    // Determine which flow to use: active_capability takes priority
    const activeCap = session.session_data.active_capability as CapabilityId | undefined;
    const flowType = activeCap
      ? this.capabilityToFlowType(activeCap)
      : (business?.flow_type || 'scheduling');
    const stepId = session.current_step;
    // #976: lines already in the transcript when this execution started are never removed on a refusal.
    const logAtStart = new Set(session.conversation_log ?? []);

    // #267: Per-execution instrumentation collector (in-memory, no DB I/O yet)
    // Test seam: _skipInstrumentation bypasses collector/scoped-sender/flush for benchmark comparison
    const instrumentationEnabled = !_skipInstrumentation;
    const executionId = instrumentationEnabled ? generateExecutionId() : '';
    const instrumentBusinessId = business?.id || session.business_id || '';
    const collector = instrumentationEnabled ? new FlowExecutionCollector(executionId, instrumentBusinessId) : null;
    if (collector) collector.freezeContext(flowType, stepId, activeCap || null);

    // #267: Track whether execution reached a terminal state
    let executionReachedTerminal = false;

    // #267: Execution-local scoped sender — NO mutation of this.sender.
    // Two overlapping execute() calls on the same FlowExecutor instance each
    // get their own collector-backed proxy. Private send methods accept an
    // optional sender parameter so they use the execution-local proxy.
    const guard = merchantPromptGuard && this.sharedVoiceGuard
      ? async (candidate: typeof session) => await this.sharedVoiceGuard!(candidate) && await merchantPromptGuard(candidate)
      : merchantPromptGuard || this.sharedVoiceGuard;
    const guardedSender = guard ? new Proxy(this.sender, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        if (typeof property !== 'string' || !property.startsWith('send')) return value.bind(target);
        return async (...args: unknown[]) => {
          if (!(await guard(session))) return { success: false };
          return value.apply(target, args);
        };
      },
    }) : this.sender;
    const scopedSender = collector
      ? createScopedSender(guardedSender as unknown as Record<string, unknown>, collector) as unknown as MessageSender
      : guardedSender;

    try { // #267: try/finally for instrumentation flush

    // CAS-007: Verify active_capability is authorized (in session's effective set).
    // Prevents defective/pre-filled session state from starting an unauthorized flow.
    // MANAGE_EXISTING steps and pseudo-capabilities are exempt.
    const MANAGE_EXISTING_STEPS = new Set([
      'my_bookings', 'modify_booking', 'my_orders', 'order_detail',
      'list_subscriptions', 'loyalty_menu', 'invoice_list', 'my_account_menu',
      'refund_select', 'refund_confirm', 'chat_handoff',
      'post_completion',
    ]);
    const PSEUDO_CAPS = new Set(['my_account', 'waiver']);
    if (activeCap && !PSEUDO_CAPS.has(activeCap) && !MANAGE_EXISTING_STEPS.has(stepId)) {
      const effectiveCaps = (session.session_data.capabilities as string[]) || [];
      if (!effectiveCaps.includes(activeCap)) {
        // CAS-007: Unauthorized capability — recover session via CAS-005 primitives
        const { clearRejectedTransactionalState, buildCapabilityRecoveryMessage } = await import('@/lib/bot/capability-recovery');
        const { getUserFacingCapabilities } = await import('@/lib/bot/handlers/flow-routing');

        // Clean transactional state and redirect to capability selection
        clearRejectedTransactionalState(session.session_data);
        session.current_step = 'select_capability';

        const ufCaps = getUserFacingCapabilities(effectiveCaps as CapabilityId[]);
        const msg = buildCapabilityRecoveryMessage(activeCap, ufCaps, business?.category || 'other');

        // CAS-persist the recovery (version-gated)
        const recovered = await this.casUpdateSession(session, {
          current_step: 'select_capability',
          session_data: session.session_data,
        });
        if (!recovered) return; // stale worker — send nothing

        await this.sendText(from, msg, scopedSender);
        return;
      }
    }

    // Store business ID for outbound tracking
    this.currentBusinessId = business?.id || session.business_id || null;

    // BOT-PERF: Timing instrumentation for flow executor
    const _ft0 = Date.now();
    const _ftimings: Record<string, number> = {};
    const _fmark = (l: string) => { _ftimings[l] = Date.now() - _ft0; };

    // Try the primary flow first, then search across all flows (synchronous registry lookup)
    let step = getFlowStep(flowType as FlowType, stepId);
    let resolvedFlowType: string = flowType;

    if (!step) {
      // Cross-flow lookup (handles capability-selection → flow handoff)
      const crossResult = getFlowStepAcrossFlows(stepId);
      if (crossResult) {
        step = crossResult.step;
        resolvedFlowType = crossResult.flowType;
      }
    }

    // Resolve language entitlement once per execute() — before any translation call.
    // Must precede step-not-found error path which also needs translation.
    // Bot latency 2026-11-19: the read starts now and is awaited together with the
    // prechecks below, which do not depend on it.
    const configuredLangsPromise = session.business_id
      ? this.aiConfig.languages(session.business_id)
      : Promise.resolve(null);
    const tier = business?.subscription_tier || 'free';

    if (!step) {
      const entitlement = getEffectiveLanguages(tier, await configuredLangsPromise);
      Sentry.captureMessage('Flow step not found', { level: 'warning', extra: { stepId, flowType, sessionId: session.id } });
      const errLang = this.resolveCopyLang(session, entitlement);
      const errMsg = getFlowCopy(errLang, 'error.generic');
      if (!session.conversation_log) session.conversation_log = [];
      session.conversation_log.push({ role: 'bot', content: errMsg, timestamp: new Date().toISOString() });
      if (!await this.persistConversationLog(session, session.conversation_log)) return;
      await this.sendText(from, errMsg, scopedSender);
      await this.deactivateSession(session.id);
      logDropoff(this.supabase, { businessId: session.business_id || undefined, flowType, stepId, reason: 'error' });
      return;
    }

    // BOT-PERF: Parallelize independent prechecks
    // last_active_at update, conversation limit check, and step overrides are all
    // independent of each other and of the flow step resolution above.
    // last_active_at is non-critical (returning-customer recency, not transactional authority)
    // so it runs fire-and-forget with error logging to avoid blocking the response.
    const prechecks: Promise<unknown>[] = [];

    // 1. last_active_at — non-critical, fire-and-forget with error logging
    Promise.resolve(
      this.supabase
        .from('bot_sessions')
        .update({ last_active_at: new Date().toISOString() })
        .eq('id', session.id)
    ).then(() => { _fmark('last_active_at'); })
      .catch(err => logger.warn('[EXECUTOR] last_active_at update failed (non-critical):', err));

    // 2. Conversation limit check — required, blocks response if over limit
    //    BOT-PERF: pass known tier to skip redundant business fetch
    let convLimitResult: { allowed: boolean } = { allowed: true };
    if (this.currentBusinessId) {
      prechecks.push(
        checkConversationLimit(this.supabase, this.currentBusinessId, business?.subscription_tier)
          .then(r => { convLimitResult = r; _fmark('conv_limit'); })
      );
    }

    // 3. Step overrides — needed before skipIf/prompt
    let override: StepOverride | undefined;
    if (business) {
      prechecks.push(
        loadOverrides(this.supabase, business.id, resolvedFlowType)
          .then(overrides => { override = overrides.get(stepId); _fmark('load_overrides'); })
          .catch(err => { logger.warn('[EXECUTOR] loadOverrides failed:', err); _fmark('load_overrides'); })
      );
    }

    // Wait for all required prechecks (not last_active_at) and the language read
    const [configuredLangs] = await Promise.all([configuredLangsPromise, ...prechecks]);
    _fmark('prechecks_done');
    const entitlement = getEffectiveLanguages(tier, configuredLangs);
    const translationCtx: TranslationContext = {
      entitlement,
      businessId: session.business_id || '',
      supabase: this.supabase,
    };

    // Check conversation limit result
    if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return;
    if (!convLimitResult.allowed) {
      await this.sendText(from, getConversationLimitMessage(), scopedSender);
      return;
    }

    // Build flow context (no DB calls — synchronous)
    // ctx.t reads _detected_language at call time so a mid-execute language switch
    // (e.g. "switch to french") is immediately reflected in the re-prompt.
    // #267: scopedSender created before try block (Correction 1) — used for both ctx and executor sends
    const ctx: FlowContext = {
      supabase: this.supabase,
      sender: scopedSender,
      deferredTransitionMessages: [],
      hasServicePickerInput: stepId === 'select_service' && !!input.trim(),
      persistServiceCatalogSnapshot: async data => {
        if (session.current_step !== 'select_service') return false;
        const saved = await this.casUpdateSession(session, {
          current_step: session.current_step, session_data: data,
        });
        if (saved) session.session_data = data;
        return saved;
      },
      standalone: this.standalone,
      intelligence: this.intelligence,
      from,
      session,
      business,
      mediaUrl,
      mediaType,
      ...(mediaType === 'audio' && verifiedVoiceTranscript ? { verifiedVoiceTranscript: true } : {}),
      locationPin,
      t: (text: string) => {
        const currentLang = (session.session_data._detected_language as string) || '';
        return translateBotResponse(text, currentLang, translationCtx);
      },
      copyLang: this.resolveCopyLang(session, entitlement),
      offeredLanguages: offeredLanguages(entitlement),
      currentCanonical, // CAS-004: ephemeral, not persisted
    };

    // A step that "back" re-showed keeps its earlier answer, so its skipIf would
    // move forward again. Another "back" on it always goes back. Any other reply
    // skips skipIf only on steps that opt in (reshowAfterBack: date, time); other
    // steps' skipIf decides whether they apply or loads their data, so it runs.
    // The mark only covers that step.
    if (session.session_data._back_reshown_step !== undefined && session.session_data._back_reshown_step !== stepId) {
      delete session.session_data._back_reshown_step;
    }
    const isBackWord = BACK_WORDS.includes(input.toLowerCase().trim()) && !FREE_TEXT_STEPS.includes(stepId);
    const reshownByBack = !!input && session.session_data._back_reshown_step === stepId
      && (isBackWord || step.reshowAfterBack?.(ctx) === true);

    // Check if step should be skipped (override or programmatic)
    // A step may limit when a merchant's Skip applies (allowSkipOverride), on the reply turn as on the
    // advance into it, so a reply typed at that step is never dropped by the Skip.
    const shouldSkip = (override?.action === 'skip' && (!step.allowSkipOverride || await step.allowSkipOverride(ctx)))
      || (!reshownByBack && override?.action !== 'require' && step.skipIf && await step.skipIf(ctx));
    _fmark('skip_check');

    if (shouldSkip) {
      if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return;
      const nextStepId = await step.next(ctx);
      if (nextStepId) {
        await this.advanceToStep(session, nextStepId, from, ctx, translationCtx, scopedSender);
      } else {
        await this.deactivateSession(session.id);
      }
      return;
    }

    // No input = show prompt (possibly customized)
    if (!input) {
      if (!session.conversation_log) session.conversation_log = [];
      if (override?.action === 'custom' && override.customPrompt) {
        this.trackStepHistory(session, stepId);
        const prompt = withTextPromptNavigation([{ type: 'text', text: override.customPrompt }], stepId, resolvedFlowType, ctx)[0];
        const customText = prompt.type === 'text' ? prompt.text : override.customPrompt;
        session.conversation_log.push({ role: 'bot', content: customText, timestamp: new Date().toISOString() });
        if (!await this.persistConversationLog(session, session.conversation_log)) return;
        _fmark('cas_persist');
        await this.sendText(from, customText, scopedSender);
        _fmark('meta_send');
      } else {
        const messages = withTextPromptNavigation(await step.prompt(ctx), stepId, resolvedFlowType, ctx);
        _fmark('step_prompt');
        if (messages.length > 0) {
          this.trackStepHistory(session, stepId);
        }
        this.logPromptMessages(session, messages);
        // ACC-008: If step declares nextAfterPrompt, transition current_step before CAS persist.
        // This replaces unsafe direct bot_sessions.current_step DB writes from prompt().
        // String for unconditional; function for conditional (receives ctx after prompt ran).
        const nap = typeof step.nextAfterPrompt === 'function'
          ? step.nextAfterPrompt(ctx)
          : step.nextAfterPrompt;
        if (nap) {
          session.current_step = nap;
        }
        // Persist session_data after prompt — flows may store state (e.g., item lists for validation)
        const promptSaved = await this.casUpdateSession(session, {
          current_step: session.current_step,
          session_data: session.session_data,
          conversation_log: session.conversation_log,
        });
        if (!promptSaved) return; // stale — another worker already advanced
        _fmark('cas_persist');
        await this.sendMessages(from, messages, session, translationCtx, scopedSender);
        if (stepId==='process_order') await this.maybeSendDvaCheckoutHint(session,ctx,from);
        _fmark('meta_send');
      }
      logger.info('[EXECUTOR-PERF] timings_ms', _ftimings);
      executionReachedTerminal = true; // #267: prompt shown
      return;
    }

    // Log user input to conversation_log (cap at 100 entries to prevent JSONB bloat).
    // While a saved-card PIN is expected the message is never kept, only a mark.
    if (!session.conversation_log) session.conversation_log = [];
    const loggedInput = isAwaitingCardPin(session) ? CARD_PIN_LOG_MASK : verifiedVoiceTranscript ? '[Voice message]' : input;
    session.conversation_log.push({ role: 'user', content: loggedInput, timestamp: new Date().toISOString() });
    if (session.conversation_log.length > 100) {
      session.conversation_log = session.conversation_log.slice(-100);
    }

    // A language switch must be confirmed before changing either session or profile.
    // Keep this separate from commerce confirmations (PIN, payment, order approval).
    const pendingLanguage = session.session_data._pending_language_switch as
      | { language: string; persistent?: boolean }
      | undefined;
    if (pendingLanguage) {
      // Global escape commands must not be blocked by a pending language switch.
      // Clear the pending state and fall through to the normal escape handlers.
      // L1: Back-navigation words also escape, but ONLY on non-free-text steps
      // (matching the existing BACK_WORDS handler which skips free-text).
      const isBackNav = /^(back|go\s+back|previous)$/i.test(input.trim());
      // Must match ALL cancel/restart tokens from the global escape handlers below,
      // including multilingual forms, to avoid trapping users at confirmation.
      const trimmedInput = input.trim().toLowerCase();
      const ESCAPE_CANCEL = ['stop', 'quit', 'exit', 'end', 'cancel', 'annuler', 'arreter', 'dake', 'dawó', 'gyae'];
      const ESCAPE_RESTART = ['start over', 'restart', 'reset', 'recommencer', 'tun bẹrẹ', 'start again'];
      const isGlobalEscape = ESCAPE_CANCEL.includes(trimmedInput) || ESCAPE_RESTART.includes(trimmedInput);
      // Human-support escalation uses the same pattern as the handler at line ~548.
      const escalationPattern = /\b(talk|speak|chat)\s+(to|with)\s+(a\s+)?(human|agent|person|staff|someone)\b|\b(live\s+(agent|chat|support))\b|\b(customer\s+service)\b|\b(i\s+need\s+(a\s+)?(human|agent|help))\b/i;
      const isHumanEscalation = escalationPattern.test(trimmedInput) || trimmedInput === 'talk_to_human';
      if (isGlobalEscape || isHumanEscalation || (isBackNav && !FREE_TEXT_STEPS.includes(stepId))) {
        delete session.session_data._pending_language_switch;
        if (!await this.casUpdateSession(session, {
          current_step: session.current_step, session_data: session.session_data,
        })) return;
        // Fall through to the global escape handlers below
      } else {
        const decision = classifyLanguageSwitchReply(input);
        const currentLang = this.resolveCopyLang(session, entitlement);
        if (decision === 'other') {
          const { getLanguageName } = await import('@/lib/bot/languages');
          await this.sendText(from, fillFlowCopy(currentLang, 'lang.switch_confirm', {
            langName: getLanguageName(pendingLanguage.language),
          }), scopedSender);
          return;
        }

        delete session.session_data._pending_language_switch;
        if (decision === 'confirm') {
          const targetLang = pendingLanguage.language;
          const allowed = CERTIFIED_LANGUAGES.includes(targetLang)
            && entitlement.allowedLanguages.includes(targetLang)
            && (targetLang === 'en' || entitlement.translationAllowed);
          if (!allowed) {
            if (!await this.casUpdateSession(session, {
              current_step: session.current_step, session_data: session.session_data,
            })) return;
            await this.sendText(from, notOfferedNotice({
              copyLang: currentLang, requested: targetLang,
              businessName: business?.name || '', offered: ctx.offeredLanguages || ['en'],
            }), scopedSender);
            return;
          }
          // Store 'en' (not undefined) so a switch to English is remembered for this session and
          // payment messages do not fall back to another language (Owner decision A, 2026-12-14),
          // as bot.service.ts does when the customer declines the remembered-language offer.
          session.session_data._detected_language = targetLang;
          if (!await this.casUpdateSession(session, {
            current_step: session.current_step, session_data: session.session_data,
          })) return;
          // Owner 2026-11-29: a switch also becomes this business's saved pick,
          // so the next visit opens in the same language.
          await saveBusinessLanguage(this.supabase, session.business_id, from, targetLang);
          if (session.user_id && pendingLanguage.persistent) {
            try {
              await writePreferredResponseLanguage(this.supabase as never, session.user_id, targetLang);
            } catch (err) {
              // Session switch succeeded but global preference write failed.
              // The lang.switched copy says "Switched to X ✅" — accurately describes
              // the session-level change without claiming the global preference was saved.
              // Log for monitoring; do not send a false "saved preference" confirmation.
              logger.warn('[EXECUTOR] Language preference persistence failed:', err);
            }
          }
          const { getLanguageName } = await import('@/lib/bot/languages');
          const switched = targetLang === 'en'
            ? getFlowCopy('en', 'lang.switched_english')
            : fillFlowCopy(targetLang, 'lang.switched', { langName: getLanguageName(targetLang) });
          await this.sendText(from, switched, scopedSender);
          ctx.copyLang = this.resolveCopyLang(session, entitlement);
        } else {
          if (!await this.casUpdateSession(session, {
            current_step: session.current_step, session_data: session.session_data,
          })) return;
          await this.sendText(from, getFlowCopy(currentLang, 'lang.switch_cancelled'), scopedSender);
        }

        const retryMsgs = withTextPromptNavigation(await step.prompt(ctx), stepId, resolvedFlowType, ctx);
        if ((stepId === 'select_service' || stepId === 'enter_promo_code') && !await this.persistConversationLog(session, session.conversation_log)) return;
        await this.sendMessages(from, retryMsgs, session, translationCtx, scopedSender);
        return;
      }
    }

    // ── Navigation: "back" command ──
    // Only intercept on non-free-text steps so users can literally type "back" as input
    const lowerInputTrimmed = input.toLowerCase().trim();
    if (BACK_WORDS.includes(lowerInputTrimmed) && !FREE_TEXT_STEPS.includes(stepId)) {
      const history = (session.session_data._step_history as string[]) || [];
      if (history.length >= 2) {
        // Pop current step, get previous
        const leftStep = history.pop();
        const prevStep = history[history.length - 1];
        session.session_data._step_history = history;
        if (stepId === 'select_service') clearServiceCatalogState(session.session_data, true);
        const data = session.session_data;
        if (leftStep === stepId && leftStep !== prevStep && step.reshowAfterBack) {
          const passed = Array.isArray(data[BACK_PASSED_STEPS]) ? (data[BACK_PASSED_STEPS] as string[]) : [];
          if (!passed.includes(leftStep)) data[BACK_PASSED_STEPS] = [...passed, leftStep];
        }
        if (prevStep !== stepId && SAVED_CARD_PIN_BACK[stepId]?.includes(prevStep)
          && data._awaiting_card_pin === true && typeof data._saved_method_id === 'string' && data._saved_method_id
          && !data._saved_card_paid && !data._saved_card_indeterminate && !data._saved_card_requires_auth
          && !data._saved_card_payment_id && !data.payment_reference && !data.bank_transfer_reference) {
          delete data._awaiting_card_pin;
          delete data._saved_method_id;
        }
        session.current_step = prevStep;
        data._back_reshown_step = prevStep;
        const backSaved = await this.casUpdateSession(session, {
          current_step: prevStep,
          session_data: session.session_data,
          conversation_log: session.conversation_log,
        });
        if (!backSaved) return; // stale — another worker already advanced
        // Re-prompt the previous step
        const ownPrevStep = getExtendedFlowDefinition(resolvedFlowType)?.steps.find(candidate => candidate.id === prevStep);
        const crossPrevStep = ownPrevStep ? null : getFlowStepAcrossFlows(prevStep);
        const prevStepDef = ownPrevStep || crossPrevStep?.step;
        if (prevStepDef) {
          const prevMessages = withTextPromptNavigation(await prevStepDef.prompt(ctx), prevStep, crossPrevStep?.flowType ?? resolvedFlowType, ctx);
          this.logPromptMessages(session, prevMessages);
          if (!await this.persistConversationLog(session, session.conversation_log)) return;
          await this.sendMessages(from, prevMessages, session, translationCtx, scopedSender);
        }
        return;
      } else {
        const noBackLang = this.resolveCopyLang(session, entitlement);
        const noBackMsg = getFlowCopy(noBackLang, 'nav.at_beginning');
        session.conversation_log.push({ role: 'bot', content: noBackMsg, timestamp: new Date().toISOString() });
        if (!await this.persistConversationLog(session, session.conversation_log)) return;
        await this.sendText(from, noBackMsg, scopedSender);
        return;
      }
    }

    // Global escape hatch: cancel / start over at any step
    // Supports English + Pidgin + Yoruba + French + Hausa + Twi
    const lowerInput = input.toLowerCase().trim();
    const CANCEL_WORDS = ['stop', 'quit', 'exit', 'end', 'cancel', 'annuler', 'arreter', 'dake', 'dawó', 'gyae'];
    const RESTART_WORDS = ['start over', 'restart', 'reset', 'recommencer', 'tun bẹrẹ', 'start again'];
    if (CANCEL_WORDS.includes(lowerInput)) {
      // Clean up pending reservations via authoritative RPCs
      const cancelReport: FlowCleanupReport = {};
      const cancelCleanupOk = await safeFlowCleanup(this.supabase, session.session_data || {}, session.user_id, cancelReport);
      if (!cancelCleanupOk) {
        const errLang = this.resolveCopyLang(session, entitlement);
        const errMsg = getFlowCopy(errLang, 'nav.cancel_retry') || 'Something went wrong. Please try again.';
        await this.sendText(from, errMsg, scopedSender);
        return;
      }
      clearBackNavigation(session.session_data);
      const cancelLang = this.resolveCopyLang(session, entitlement);
      const cancelMsg = getFlowCopy(cancelLang, 'nav.cancelled');
      session.conversation_log.push({ role: 'bot', content: cancelMsg, timestamp: new Date().toISOString() });
      if (!await this.persistConversationLog(session, session.conversation_log)) return;
      await this.deactivateSession(session.id);
      await this.sendText(from, cancelMsg, scopedSender);
      logDropoff(this.supabase, { businessId: session.business_id || undefined, flowType, stepId, reason: 'cancelled', capability: session.session_data?.active_capability as string });
      // A typed "cancel" (not stop/quit/exit/end): Order/Booking Cancelled + After Cancellation
      // for what the cleanup really cancelled (Owner Q3). After the bot's own reply.
      if (session.business_id && recognizeNavigationCommand(input) === 'cancel') {
        const { firePersonCancelAutomation } = await import('@/lib/bot/automation/booking-cancel-automation');
        await firePersonCancelAutomation(this.supabase, session.business_id, (session.session_data?.business_name as string) || '', cancelReport,
          async (to, txt) => { await this.sendText(to, txt, scopedSender); });
      }
      return;
    }
    if (RESTART_WORDS.includes(lowerInput)) {
      // Clean up pending reservations via authoritative RPCs
      const restartCleanupOk = await safeFlowCleanup(this.supabase, session.session_data || {}, session.user_id);
      if (!restartCleanupOk) {
        const errLang = this.resolveCopyLang(session, entitlement);
        const errMsg = getFlowCopy(errLang, 'nav.cancel_retry') || 'Something went wrong. Please try again.';
        await this.sendText(from, errMsg, scopedSender);
        return;
      }
      clearBackNavigation(session.session_data);
      const restartLang = this.resolveCopyLang(session, entitlement);
      const restartMsg = getFlowCopy(restartLang, 'nav.no_problem');
      session.conversation_log.push({ role: 'bot', content: restartMsg, timestamp: new Date().toISOString() });
      if (!await this.persistConversationLog(session, session.conversation_log)) return;
      await this.deactivateSession(session.id);
      await this.sendText(from, restartMsg, scopedSender);
      logDropoff(this.supabase, { businessId: session.business_id || undefined, flowType, stepId, reason: 'restarted', capability: session.session_data?.active_capability as string });
      return;
    }

    // Explicit language requests stage a presentation-only confirmation.
    // Neither the saved preference nor the active checkout state changes yet.
    const languagePreferenceIntent = parseLanguagePreferenceIntent(input);
    let skipBareSwitch = false;
    // Preserve the one-time validation result: repeating validation can perform
    // side effects (for example, live-chat forwarding or DB writes).
    let preValidation: Awaited<ReturnType<typeof step.validate>> | undefined;
    if (languagePreferenceIntent?.isBare && step) {
      if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return;
      const beforeProbe = stepId === 'select_service' ? { ...session.session_data } : undefined;
      preValidation = await step.validate(input, ctx);
      if (preValidation.valid || (stepId === 'select_service' && preValidation.recognizedServiceCatalogInput)) {
        skipBareSwitch = true;
      } else if (beforeProbe) {
        session.session_data = beforeProbe;
      }
    }
    if (languagePreferenceIntent && !skipBareSwitch) {
      const targetLang = languagePreferenceIntent.language;
      const currentLang = this.resolveCopyLang(session, entitlement);
      const { getLanguageName } = await import('@/lib/bot/languages');
      if (targetLang === currentLang) {
        // L3: Persistent intent ("always use X") must be confirmed before writing
        // the global preference. The session may match due to business-level fallback,
        // not because the user deliberately chose it globally.
        if (languagePreferenceIntent.persistence === 'persistent' && session.user_id) {
          session.session_data._pending_language_switch = {
            language: targetLang,
            persistent: true,
          };
          if (!await this.casUpdateSession(session, {
            current_step: session.current_step, session_data: session.session_data,
          })) return;
          await this.sendText(from, fillFlowCopy(currentLang, 'lang.confirm_save_preference', {
            langName: getLanguageName(targetLang),
          }), scopedSender);
          return;
        }
        // L4: Non-persistent "already selected" — acknowledge and re-prompt step.
        await this.sendText(from, getFlowCopy(currentLang, 'lang.already_selected'), scopedSender);
        const retryMsgs = withTextPromptNavigation(await step.prompt(ctx), stepId, resolvedFlowType, ctx);
        if ((stepId === 'select_service' || stepId === 'enter_promo_code') && !await this.persistConversationLog(session, session.conversation_log)) return;
        await this.sendMessages(from, retryMsgs, session, translationCtx, scopedSender);
        return;
      }
      const allowed = CERTIFIED_LANGUAGES.includes(targetLang)
        && entitlement.allowedLanguages.includes(targetLang)
        && (targetLang === 'en' || entitlement.translationAllowed);
      if (!allowed) {
        await this.sendText(from, notOfferedNotice({
          copyLang: currentLang, requested: targetLang,
          businessName: business?.name || '', offered: ctx.offeredLanguages || ['en'],
        }), scopedSender);
        const retryMsgs = withTextPromptNavigation(await step.prompt(ctx), stepId, resolvedFlowType, ctx);
        if ((stepId === 'select_service' || stepId === 'enter_promo_code') && !await this.persistConversationLog(session, session.conversation_log)) return;
        await this.sendMessages(from, retryMsgs, session, translationCtx, scopedSender);
        return;
      }
      session.session_data._pending_language_switch = {
        language: targetLang,
        persistent: languagePreferenceIntent.persistence === 'persistent',
      };
      if (!await this.casUpdateSession(session, {
        current_step: session.current_step, session_data: session.session_data,
      })) return;
      await this.sendText(from, fillFlowCopy(currentLang, 'lang.switch_confirm', {
        langName: getLanguageName(targetLang),
      }), scopedSender);
      return;
    }

    // Owner 2026-11-29: a customer writing in a language this business does
    // not offer is told once per chat which languages it replies in, then the
    // message is handled as usual. Skipped on free-text answers (names,
    // addresses, notes), where a stray word could look like another language.
    if (business && !session.session_data._lang_not_offered_notice && !FREE_TEXT_STEPS.includes(stepId)) {
      const writtenIn = clearlyWrittenIn(input);
      const offered = ctx.offeredLanguages || ['en'];
      if (writtenIn && writtenIn !== 'en' && !offered.includes(writtenIn)) {
        session.session_data._lang_not_offered_notice = true;
        if (!await this.casUpdateSession(session, {
          current_step: session.current_step, session_data: session.session_data,
        })) return;
        await this.sendText(from, notOfferedNotice({
          copyLang: this.resolveCopyLang(session, entitlement), requested: writtenIn,
          businessName: business.name, offered,
        }), scopedSender);
      }
    }

    // Global escalation escape hatch: "talk to human" works at any step
    const escalationPattern = /\b(talk|speak|chat)\s+(to|with)\s+(a\s+)?(human|agent|person|staff|someone)\b|\b(live\s+(agent|chat|support))\b|\b(customer\s+service)\b|\b(i\s+need\s+(a\s+)?(human|agent|help))\b/i;
    const isTalkToHumanButton = lowerInput === 'talk_to_human';
    if ((escalationPattern.test(lowerInput) || isTalkToHumanButton) && business) {
      // CAS-007: Use session's effective capabilities (tier-aware), not tier-blind getEnabledCapabilities
      const caps = (session.session_data.capabilities as string[]) || [];
      if (caps.includes('chat')) {
        const { escalateToHuman } = await import('@/lib/bot/handoff.service');
        // Get customer name
        const phoneP = from.startsWith('+') ? from : `+${from}`;
        const phoneN = from.startsWith('+') ? from.slice(1) : from;
        let customerName: string | null = null;
        const { data: profile } = await this.supabase
          .from('profiles')
          .select('first_name, last_name')
          .or(`phone.eq.${sanitizeFilterValue(phoneP)},phone.eq.${sanitizeFilterValue(phoneN)}`)
          .limit(1)
          .maybeSingle();
        if (profile?.first_name) {
          customerName = `${profile.first_name}${profile.last_name ? ' ' + profile.last_name : ''}`;
        }
        if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return;
        const result = await escalateToHuman({
          supabase: this.supabase,
          sender: scopedSender,
          from,
          businessId: business.id,
          businessName: business.name,
          sessionId: session.id,
          sessionData: session.session_data,
          currentStep: session.current_step,
          customerName,
          notificationSender: this.sender, // #267: raw sender for owner/staff (excluded from counting)
          ...(this.sharedVoiceGuard && this.sharedVoiceReceipt ? { sharedVoice: {
            ...this.sharedVoiceReceipt,
            sessionVersion: session.version,
            onCommitted: version => { session.version = version; },
            recheck: () => this.sharedVoiceGuard!(session),
          } } : {}),
        });
        // M302 already persisted the handoff and incremented the version. Do
        // not overwrite its new chat step and data with our old flow snapshot.
        if (this.sharedVoiceReceipt && (result.success || result.reason === 'stale_voice')) return;
        if (!result.success) {
          // Escalation failed — send recoverable message, do not leave false state
          const escLang = this.resolveCopyLang(session, entitlement);
          const failMsg = getFlowCopy(escLang, 'error.escalation_failed');
          session.conversation_log.push({ role: 'bot', content: failMsg, timestamp: new Date().toISOString() });
          if (!await this.persistConversationLog(session, session.conversation_log || [])) return;
          await this.sendText(from, failMsg, scopedSender);
        } else {
          if (!await this.persistConversationLog(session, session.conversation_log || [])) return;
        }
        return;
      } else {
        // CAS-008: Chat capability not enabled — tell the customer clearly
        const chatLang = this.resolveCopyLang(session, entitlement);
        const unavailableMsg = fillFlowCopy(chatLang, 'chat.unavailable', { businessName: business.name });
        session.conversation_log.push({ role: 'bot', content: unavailableMsg, timestamp: new Date().toISOString() });
        if (!await this.persistConversationLog(session, session.conversation_log || [])) return;
        await this.sendText(from, unavailableMsg, scopedSender);
        return;
      }
    }

    // Check for media messages at text-only steps
    // If mediaType is set (image, audio, video, sticker, document) and the input is empty
    // or looks like a media URL, prompt user to reply with text instead
    // Steps with acceptsMedia=true can handle media directly (e.g. payment proof screenshots)
    const isMediaMessage = mediaType && ['image', 'audio', 'video', 'sticker', 'voice', 'document'].includes(mediaType);
    const isEmptyOrMediaOnly = !input.trim() || (isMediaMessage && !input.trim());
    if (isMediaMessage && isEmptyOrMediaOnly && !step.acceptsMedia) {
      const mediaLang = this.resolveCopyLang(session, entitlement);
      const mediaHint = getFlowCopy(mediaLang, 'error.media_unsupported');
      const cancelHint = getFlowCopy(mediaLang, 'cancelHint');
      const errText = `${mediaHint}\n\n_${cancelHint}_`;
      session.conversation_log.push({ role: 'bot', content: errText, timestamp: new Date().toISOString() });
      // Re-send interactive prompts so user gets fresh clickable options
      const retryMessages = await step.prompt(ctx);
      if (retryMessages.some(m => m.type === 'buttons' || m.type === 'list')) {
        this.logPromptMessages(session, retryMessages);
      }
      if (!await this.persistConversationLog(session, session.conversation_log)) return;
      await this.sendText(from, errText, scopedSender);
      if (retryMessages.some(m => m.type === 'buttons' || m.type === 'list')) {
        await this.sendMessages(from, retryMessages, undefined, translationCtx, scopedSender, session);
      }
      return;
    }

    // ── Mid-flow entity extraction: pre-fill future steps from rich text ──
    const INTENT_FILLABLE_STEPS = new Set([
      'select_date', 'select_time', 'select_service', 'select_staff',
      'select_party_size', 'select_quantity', 'select_location',
      'select_capability', 'select_event', 'select_ticket_type',
      'select_checkin', 'select_checkout',
    ]);

    // Map of which field each step "owns" — don't inject into the current step's field
    const STEP_OWNS_FIELD: Record<string, string> = {
      'select_date': 'date',
      'select_time': 'time',
      'select_party_size': 'party_size',
      'select_quantity': 'party_size',
    };

    let pendingEntities: Record<string, unknown> = {};
    if (INTENT_FILLABLE_STEPS.has(stepId) && input.split(/\s+/).length >= 2) {
      const { extractEntitiesOnly } = await import('@/lib/bot/smart-intent');
      const entities = extractEntitiesOnly(input);
      const ownedField = STEP_OWNS_FIELD[stepId];
      const activeCap = session.session_data.active_capability as string | undefined;

      if (entities.date && !session.session_data.date && ownedField !== 'date') {
        pendingEntities.date = entities.date;
      }
      if (entities.specificTime && !session.session_data.time && ownedField !== 'time') {
        pendingEntities.time = entities.specificTime;
      }
      if (entities.timePreference && !session.session_data._time_preference) {
        pendingEntities._time_preference = entities.timePreference;
      }
      if (entities.quantity && !session.session_data.party_size && ownedField !== 'party_size') {
        // Only inject party_size for booking-related capabilities
        if (['scheduling', 'appointment', 'table_reservation', 'reservation'].includes(activeCap || '')) {
          pendingEntities.party_size = entities.quantity;
        }
      }
      if (entities.amount && !session.session_data.amount) {
        // Only inject amount for payment-related capabilities
        if (['payment', 'giving', 'invoice', 'crowdfunding'].includes(activeCap || '')) {
          pendingEntities.amount = entities.amount;
        }
      }
    }

    // ── #559: Handle pending reroute confirmation ──
    const pendingReroute = session.session_data._pending_reroute as { capability: string } | undefined;
    if (pendingReroute) {
      const effectiveLang = session.session_data._detected_language as string | undefined;
      const copyLang = effectiveLang && entitlement.allowedLanguages.includes(effectiveLang)
        ? effectiveLang : 'en';
      const typedReply = input.trim();
      const isYes = input === 'REROUTE_YES'
        || typedReply.toLowerCase() === getFlowCopy(copyLang, 'yes').toLowerCase()
        || /^(yes|yeah|yep|yea|y|confam|confirm|ok|okay|sure)\s*$/i.test(typedReply);
      // Any non-YES response (including REROUTE_NO and the displayed stayHere label)
      // clears the pending state and re-prompts
      delete session.session_data._pending_reroute;
      if (isYes) {
        // Revalidate: target capability must still be enabled for this business
        const { getEnabledCapabilities } = await import('@/lib/capabilities/service');
        const currentCaps = await getEnabledCapabilities(this.supabase, session.business_id!);
        const targetCap = pendingReroute.capability as CapabilityId;
        if (currentCaps.includes(targetCap)) {
          // Recompute firstStep from server-side authority (never from stored state)
          const { capabilityToFirstStep } = await import('@/lib/bot/handlers/flow-routing');
          const targetStep = capabilityToFirstStep(targetCap);
          // Clear stale transactional state before switching (shared cleanup)
          const { clearStaleCapabilityState } = await import('./shared/capability-transition');
          clearStaleCapabilityState(
            session.session_data,
            session.session_data.active_capability as string | undefined,
            targetCap,
          );
          session.session_data.active_capability = targetCap;
          await this.advanceToStep(session, targetStep, from, ctx, translationCtx, scopedSender);
          return;
        }
        // Capability no longer valid — fail closed, re-prompt current step
      }
      // Clear pending state via CAS, then re-prompt current step
      const retryMessages = withTextPromptNavigation(await step.prompt(ctx), stepId, resolvedFlowType, ctx);
      if (retryMessages.some(m => m.type === 'buttons' || m.type === 'list')) {
        this.logPromptMessages(session, retryMessages);
      }
      if (!await this.casUpdateSession(session, {
        current_step: session.current_step,
        session_data: session.session_data,
        conversation_log: session.conversation_log,
      })) return; // Stale — send nothing
      await this.sendMessages(from, retryMessages, undefined, translationCtx, scopedSender, session);
      return;
    }

    // Validate input — reuse the probe result from bare-name disambiguation if available
    _fmark('pre_validate');
    if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return;
    const result = preValidation ?? await step.validate(input, ctx);
    _fmark('step_validate');

    if (!result.valid) {
      // CAS-005: Stale worker must exit silently — no messages, no persistence
      if (result.abortSilently) return;

      if (result.choicePrompt) {
        const messages = [result.choicePrompt];
        this.logPromptMessages(session, messages);
        if (!await this.persistConversationLog(session, session.conversation_log)) return;
        await this.sendMessages(from, messages, undefined, translationCtx, scopedSender, session);
        executionReachedTerminal = true;
        return;
      }

      // ── #559: Mid-flow reroute probe (deterministic, zero LLM) ──
      // Only on non-free-text guided steps, only for create_new intents
      if (!FREE_TEXT_STEPS.includes(stepId)) {
        const { parseSmartIntent } = await import('@/lib/bot/smart-intent');
        const probe = parseSmartIntent(input);
        if (probe.understood && probe.intent && (probe.requestedAction === 'create_new' || !probe.requestedAction)) {
          const activeCap = session.session_data.active_capability as CapabilityId | undefined;
          let targetFamily = probe.semanticFamily;
          // If family is null (ambiguous "book"), disambiguate by business category
          if (!targetFamily && probe.intent === 'booking') {
            const { disambiguateByCategory } = await import('@/lib/bot/semantic-resolver');
            const { getEnabledCapabilities } = await import('@/lib/capabilities/service');
            const caps = await getEnabledCapabilities(this.supabase, session.business_id!);
            targetFamily = disambiguateByCategory(business?.category || null, caps);
          }
          if (targetFamily) {
            const { resolveSemanticCapability } = await import('@/lib/bot/semantic-resolver');
            const { getEnabledCapabilities } = await import('@/lib/capabilities/service');
            const caps = await getEnabledCapabilities(this.supabase, session.business_id!);
            const resolution = resolveSemanticCapability(targetFamily, 'create_new', caps);
            if (resolution.canRoute && resolution.matchedCapability && resolution.matchedCapability !== activeCap) {
              // Offer reroute — persist pending state via CAS BEFORE sending buttons
              const { getFlowCopy, getRerouteKey } = await import('./flow-localization');
              const effectiveLang = session.session_data._detected_language as string | undefined;
              // Check entitlement for static copy
              const langEntitlement = getEffectiveLanguages(
                business?.subscription_tier || 'free',
                await this.aiConfig.languages(session.business_id!),
              );
              const copyLang = effectiveLang && langEntitlement.allowedLanguages.includes(effectiveLang)
                ? effectiveLang : 'en';

              session.session_data._pending_reroute = { capability: resolution.matchedCapability };
              const rerouteBody = getFlowCopy(copyLang, getRerouteKey(probe.intent));
              session.conversation_log.push({ role: 'bot', content: rerouteBody, timestamp: new Date().toISOString() });

              const casSaved = await this.casUpdateSession(session, {
                current_step: session.current_step,
                session_data: session.session_data,
                conversation_log: session.conversation_log,
              });
              if (!casSaved) return; // Stale — send nothing

              const rerouteMsg: PromptMessage = {
                type: 'buttons',
                body: rerouteBody,
                buttons: [
                  { id: 'REROUTE_YES', title: getFlowCopy(copyLang, 'yes') },
                  { id: 'REROUTE_NO', title: getFlowCopy(copyLang, 'stayHere') },
                ],
              };
              await this.sendMessages(from, [rerouteMsg], undefined, translationCtx, scopedSender, session);
              return;
            }
          }
        }
      }

      // #536: a run of invalid replies at one step pauses the customer on
      // every instance, with one notice instead of another paid re-prompt.
      // Payment steps are never paused.
      const invalidRun = isPayingSession(stepId, session.session_data)
        ? { paused: false, minutes: 0 }
        : await recordInvalidInput(this.supabase, from, `${session.id}:${stepId}`);
      if (invalidRun.paused) {
        await this.sendText(from, invalidInputPauseNotice(invalidRun.minutes), scopedSender);
        executionReachedTerminal = true;
        return;
      }

      // ── Standard validation failure: localized error + re-prompt ──
      const { getFlowCopy } = await import('./flow-localization');
      const effectiveLang = session.session_data._detected_language as string | undefined;
      const langEntitlement = getEffectiveLanguages(
        business?.subscription_tier || 'free',
        await this.aiConfig.languages(session.business_id!),
      );
      const copyLang = effectiveLang && langEntitlement.allowedLanguages.includes(effectiveLang)
        ? effectiveLang : 'en';

      let errText = '';
      if (result.errorMessage) {
        // Use deterministic copy for known messages, LLM for dynamic ones
        const knownError = result.errorMessage === 'That option is not available. Tap one of the choices above.';
        const translatedError = knownError
          ? getFlowCopy(copyLang, 'invalidSelection')
          : await this.maybeTranslate(result.errorMessage, session, translationCtx);
        const cancelHint = getFlowCopy(copyLang, 'cancelHint');
        errText = `${translatedError}\n\n_${cancelHint}_`;
        session.conversation_log.push({ role: 'bot', content: errText, timestamp: new Date().toISOString() });
      }
      const retryMessages = await step.prompt(ctx);
      const hasInteractive = retryMessages.some(m => m.type === 'buttons' || m.type === 'list');
      if (hasInteractive) {
        this.logPromptMessages(session, retryMessages);
      }

      if (result.persistSessionDataOnFailure) {
        // CAS-005: ONE atomic persistence with complete conversation_log
        const casSaved = await this.casUpdateSession(session, {
          current_step: session.current_step,
          session_data: session.session_data,
          conversation_log: session.conversation_log,
        });
        if (!casSaved) return; // Stale worker — send nothing
      } else {
        if (!await this.persistConversationLog(session, session.conversation_log)) return;
      }

      // Send responses AFTER successful persistence
      if (errText) await this.sendText(from, errText, scopedSender);
      if (hasInteractive) await this.sendMessages(from, retryMessages, undefined, translationCtx, scopedSender, session);
      executionReachedTerminal = true; // #267: validation error handled
      return;
    }

    // Merge data into session
    if (result.data) {
      Object.assign(session.session_data, result.data);
    }
    // After validate succeeds, merge pending entities into session_data
    if (Object.keys(pendingEntities).length > 0) {
      Object.assign(session.session_data, pendingEntities);
    }
    const validateSaved = await this.casUpdateSession(session, {
      current_step: session.current_step,
      session_data: session.session_data,
      conversation_log: session.conversation_log,
    });
    if (!validateSaved) return; // stale — another worker already advanced

    // ── Branch conditions: check override-based branching before default next() ──
    let nextStepId: string | null = null;
    if (!ctx.orderCancellationTurn && override?.branchConditions && override.branchConditions.length > 0) {
      // Only jump to a real step of the flow these overrides belong to; anything
      // else falls through to step.next() instead of ending the session.
      const branchFlow = getExtendedFlowDefinition(resolvedFlowType);
      nextStepId = evaluateBranchConditions(override.branchConditions, session.session_data,
        target => !!branchFlow?.steps.some(s => s.id === target));
    }
    // Fall through to default next() if no branch matched
    if (!nextStepId) {
      if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return;
      nextStepId = await step.next(ctx);
    }
    _fmark('step_next');

    if (nextStepId) {
      const progress = checkoutProgress(ctx, stepId, nextStepId, result.data);
      await this.advanceToStep(session, nextStepId, from, ctx, translationCtx, scopedSender, progress);
      _fmark('advance_done');
      executionReachedTerminal = true; // #267: advanced to next step
      logger.info('[EXECUTOR-PERF] timings_ms', _ftimings);
    } else {
      // Flow complete — persist log before deactivating
      if (!await this.persistConversationLog(session, session.conversation_log || [])) return;

      // Check if successful completion (not cancellation) — show "What's next?" menu
      const sd = session.session_data;
      const isCancellation = sd._action === 'cancel' || sd._action === 'cancelled'
        || sd.cancelled === true || sd._action === 'cart_empty'
        || sd._queue_cancelled === true || sd.waitlist_action === 'decline';
      // ACC-008: Payment-pending sessions must not trigger post-completion menu.
      // A session with an initialized payment reference that hasn't been confirmed
      // is still awaiting payment — it has not successfully completed.
      // Once payment is confirmed (_action === 'payment_confirmed'), post-completion is allowed.
      const hasPaymentRef = !!(sd.payment_reference || sd.bank_transfer_reference);
      const isPaymentConfirmed = sd._action === 'payment_confirmed' || sd._action === 'already_confirmed';
      const isPaymentPending = hasPaymentRef && !isPaymentConfirmed;

      if (!isCancellation && !isPaymentPending && session.business_id) {
        // Explicit successful completion hooks own card/opt-in/menu sequencing.
        // Do not produce another menu while that durable chain waits for input.
        if (sd._transaction_followup_key || (isPaymentConfirmed && await paymentNextStepsMenuSent(this.supabase, session.business_id, sd, new Date(_ft0).toISOString()))) {
          // Version-checked like the menu path: if another message already moved
          // this session on (e.g. the save-card PIN step), leave it alone.
          if (await this.casUpdateSession(session, { current_step: 'complete', session_data: sd })) {
            await this.deactivateSession(session.id);
          }
        } else {
          await this.showPostCompletionMenu(from, session, ctx, translationCtx, scopedSender);
        }
        logDropoff(this.supabase, { businessId: session.business_id || undefined, flowType, stepId, reason: 'completed', capability: sd.active_capability as string });
      } else {
        // State-neutral navigation also covers free cancellations and payment-pending exits.
        await scopedSender.sendText({ to: from, text: transactionNextSteps(
          String(sd.active_capability || ''), await isSharedConversation(this.supabase, sd)) });
        await this.deactivateSession(session.id);
        logDropoff(this.supabase, { businessId: session.business_id || undefined, flowType, stepId, reason: 'cancelled', capability: sd.active_capability as string });
      }
      executionReachedTerminal = true; // #267: flow completed or cancelled
    }

    } catch (err) {
      // #976: a refused reply was never delivered; remove it from the saved transcript,
      // then let BotService answer the refusal with the #682 notice.
      if (err instanceof RefusedSendError) await this.dropUnsentLogEntries(session, logAtStart, err);
      throw err;
    } finally { // #267: Instrumentation flush — off critical path, never throws
      // No sender restoration needed — scopedSender is execution-local,
      // this.sender was never mutated.

      if (collector) {
        if (executionReachedTerminal) {
          collector.markComplete();
        } else {
          collector.markIncomplete();
        }
        // Correction 4: Await flush so telemetry completes before execute() resolves.
        // Errors are caught internally — never propagates to caller.
        try {
          await flushExecutionAnalytics(collector, this.supabase);
        } catch (err) {
          logger.warn('[FLOW-ANALYTICS] Background flush failed', { error: String(err) });
        }
      }
    }
  }

  private async advanceToStep(
    session: { id: string; session_data: Record<string, unknown>; user_id: string | null; business_id: string | null; current_step: string; conversation_log?: Array<{ role: 'bot' | 'user'; content: string; timestamp: string }>; version: number },
    nextStepId: string,
    from: string,
    ctx: FlowContext,
    tCtx: TranslationContext,
    sender?: MessageSender,
    progress?: CheckoutProgress,
  ): Promise<void> {
    const leavingServicePicker = session.current_step === 'select_service' && nextStepId !== 'select_service';
    if (leavingServicePicker) clearServiceCatalogState(session.session_data, true);
    session.current_step = nextStepId;
    const advanceSaved = await this.casUpdateSession(session, {
      current_step: nextStepId,
      session_data: session.session_data,
      conversation_log: session.conversation_log || [],
    });
    if (!advanceSaved) return; // stale — another worker already advanced

    // Try primary flow, then cross-flow lookup
    const activeCap = session.session_data.active_capability as CapabilityId | undefined;
    const primaryFlowType = activeCap
      ? this.capabilityToFlowType(activeCap)
      : (ctx.business?.flow_type || 'scheduling');
    const flow = getFlowDefinition(primaryFlowType as FlowType);
    let nextStep = flow?.steps.find(s => s.id === nextStepId) || null;
    let nextFlowType: string = primaryFlowType;

    if (!nextStep) {
      const crossResult = getFlowStepAcrossFlows(nextStepId);
      nextStep = crossResult?.step || null;
      if (crossResult) nextFlowType = crossResult.flowType;
    }

    if (!nextStep) {
      Sentry.captureMessage('advanceToStep: next step not found', { level: 'warning', extra: { nextStepId, primaryFlowType, sessionId: session.id } });
      const errMsg = getFlowCopy('en', 'error.generic');
      await this.sendText(from, errMsg, sender);
      await this.deactivateSession(session.id);
      return;
    }

    // ── Step overrides for the next step ──
    let nextOverride: StepOverride | undefined;
    if (ctx.business && !ctx.orderCancellationTurn) {
      try {
        const overrides = await loadOverrides(this.supabase, ctx.business.id, nextStepOverrideFlowType(primaryFlowType, nextFlowType, nextStepId));
        nextOverride = overrides.get(nextStepId);
      } catch (err) { logger.warn('[EXECUTOR] loadOverrides failed:', err); }
    }

    // Check skip (override or programmatic)
    // An opted-in step "back" went past is shown again, not skipped on its saved answer.
    const shownAgain = nextOverride?.action !== 'skip' && nextStep.reshowAfterBack?.(ctx) === true
      && this.takeBackPassedStep(session, nextStepId);
    const skipOverride = nextOverride?.action === 'skip'
      && (!nextStep.allowSkipOverride || await nextStep.allowSkipOverride(ctx));
    const shouldSkipNext = skipOverride
      || (!shownAgain && nextOverride?.action !== 'require' && nextStep.skipIf && await nextStep.skipIf(ctx));

    if (shouldSkipNext) {
      if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return;
      const afterNext = await nextStep.next(ctx);
      if (afterNext) {
        await this.advanceToStep(session, afterNext, from, ctx, tCtx, sender, forwardCheckoutProgress(progress, nextStepId, afterNext));
      } else {
        await this.deactivateSession(session.id);
      }
      return;
    }

    // Destination CAS succeeded; scope closes even on refusal or a thrown prompt.
    await withCheckoutReply(progress, async () => {
      if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return;
      const deferred = ctx.deferredTransitionMessages?.splice(0) || [];
      // Show next step's prompt (possibly customized)
      if (nextOverride?.action === 'custom' && nextOverride.customPrompt) {
        if (!session.conversation_log) session.conversation_log = [];
        this.trackStepHistory(session, nextStepId);
        const translatedCustom = await this.maybeTranslate(nextOverride.customPrompt, session, tCtx);
        const prompt = withTextPromptNavigation([{ type: 'text', text: translatedCustom }], nextStepId, nextFlowType, ctx)[0];
        const customText = prompt.type === 'text' ? prompt.text : translatedCustom;
        this.logPromptMessages(session, deferred);
        session.conversation_log.push({ role: 'bot', content: customText, timestamp: new Date().toISOString() });
        if (!await this.persistConversationLog(session, session.conversation_log)) return;
        if (deferred.length) await this.sendMessages(from, deferred, undefined, tCtx, sender, session);
        await this.sendText(from, customText, sender);
      } else {
        const messages = [...deferred, ...withTextPromptNavigation(await nextStep.prompt(ctx), nextStepId, nextFlowType, ctx)];
        if (messages.length > 0) {
          this.trackStepHistory(session, nextStepId);
        }
        this.logPromptMessages(session, messages);
        // ACC-008: Honor nextAfterPrompt in advanceToStep as well.
        const advNap = typeof nextStep.nextAfterPrompt === 'function'
          ? nextStep.nextAfterPrompt(ctx)
          : nextStep.nextAfterPrompt;
        if (advNap) {
          session.current_step = advNap;
        }
        if (!await this.persistConversationLog(session, session.conversation_log || [])) return;
        await this.sendMessages(from, messages, undefined, tCtx, sender, session);
        if (nextStepId==='process_order') await this.maybeSendDvaCheckoutHint(session,ctx,from);
        // #1819: the prompt finished the transaction, so the what's-next menu follows now
        // (current_step becomes post_completion); next() of this step is never run.
        if (nextStep.completesFlow?.(ctx)) await this.showPostCompletionMenu(from, session, ctx, tCtx, sender);
      }
    });
  }

  /** Private account-number hint only after the ordinary checkout prompt's CAS and send. */
  private async maybeSendDvaCheckoutHint(session: FlowContext['session'], ctx: FlowContext, from: string): Promise<void> {
    if (!titanDvaEntryEnabled() || session.current_step!=='await_order_payment' || !ctx.business || !session.user_id) return;
    const orderId=session.session_data.order_id;
    if (typeof orderId!=='string' || session.session_data._titan_dva_checkout_order===orderId) return;
    const language=session.session_data._detected_language;
    if (language!=null && language!=='en') return;
    try {
      const {dvaCheckoutHint}=await import('@/lib/bot/titan-dva/account-entry');
      const args={businessId:ctx.business.id,shopName:ctx.business.name,customerId:session.user_id,phone:from,sessionId:session.id,orderId};
      if (!await dvaCheckoutHint(this.supabase,args)) return;
      const sessionData={...session.session_data,_titan_dva_checkout_order:orderId};
      if (!await this.casUpdateSession(session,{current_step:session.current_step,session_data:sessionData})) return;
      session.session_data=sessionData;
      if (this.sharedVoiceGuard && !await this.sharedVoiceGuard(session)) return;
      const fresh=await dvaCheckoutHint(this.supabase,args);
      if (!fresh) return;
      if (fresh.kind==='active') await ctx.sender.sendText({to:from,text:fresh.body,noRetry:true});
      else await ctx.sender.sendButtons({to:from,body:fresh.body,buttons:[fresh.button],noRetry:true});
    } catch { /* Ordinary payment methods already sent; never log private account numbers. */ }
  }

  /**
   * True when "back" went past this step: it leaves the list and is marked as
   * re-shown, so its prompt is shown and the reply is answered, not skipped.
   */
  private takeBackPassedStep(session: { session_data: Record<string, unknown> }, stepId: string): boolean {
    const passed = session.session_data[BACK_PASSED_STEPS];
    if (!Array.isArray(passed) || !passed.includes(stepId)) return false;
    const rest = (passed as string[]).filter(id => id !== stepId);
    if (rest.length) session.session_data[BACK_PASSED_STEPS] = rest;
    else delete session.session_data[BACK_PASSED_STEPS];
    session.session_data._back_reshown_step = stepId;
    return true;
  }

  /** Track which steps the user has actually seen (not auto-skipped) for "back" navigation */
  private trackStepHistory(
    session: { session_data: Record<string, unknown> },
    stepId: string,
  ): void {
    const history = (session.session_data._step_history as string[]) || [];
    if (history[history.length - 1] !== stepId) {
      history.push(stepId);
      // Keep last 10 steps max to prevent session bloat
      if (history.length > 10) history.shift();
      session.session_data._step_history = history;
    }
  }

  /**
   * `session` switches on translation of the messages into the session language. `footerSession`
   * (#1822) is read only for the navigation footer's language: prompts already in the customer's
   * copy language are sent without `session`, so they are not translated again, yet their footer
   * must match the first page's ("exit (comot)", not the English "exit (leave)").
   */
  private async sendMessages(to: string, messages: PromptMessage[], session: { session_data: Record<string, unknown> } | undefined, tCtx: TranslationContext, sender?: MessageSender, footerSession?: { session_data: Record<string, unknown> }): Promise<void> {
    if (messages.length === 0) return;

    // Inject navigation footer on interactive messages (buttons/list) if not already set
    // Uses deterministic static copy with canonical language authority — no LLM call (#561)
    const footerSource = session ?? footerSession;
    const footerLang = footerSource ? this.resolveCopyLang(footerSource, tCtx.entitlement) : 'en';
    const localizedFooter = getFlowCopy(footerLang, 'nav.footer');
    for (const m of messages) {
      if (!m._verifyAskCode && (m.type === 'buttons' || m.type === 'list') && !m.footer) {
        // Assign deterministic footer — replaces hardcoded NAV_FOOTER (#561-B)
        Object.assign(m, { footer: localizedFooter });
      }
    }

    // Translate all messages if session has a non-English language
    const lang = session?.session_data?._detected_language as string | undefined;
    const shouldTranslate = lang && lang !== 'en';

    let sent = 0;
    let refusedAt = -1;
    let refusal: unknown;
    // #1070: media is delivered asynchronously by Meta; wait (bounded) for it to reach
    // the phone before the next message so product/event images arrive before options.
    const deliveryBudget = new DeliveryWaitBudget(PROMPT_DELIVERY_BUDGET_MS);
    for (let i = 0; i < messages.length; i++) {
      try {
        const msg = shouldTranslate && !messages[i]._verifyAskCode ? await this.translateMessage(messages[i], lang!, tCtx) : messages[i];
        const mediaWamid = await this.sendSingleMessage(to, msg, sender);
        sent++;
        const waitForMedia = Boolean(mediaWamid) && i < messages.length - 1;
        // Register before any other work so an early "delivered" status is not missed.
        if (waitForMedia && this.supabase) await registerDeliveryWait(this.supabase, mediaWamid!);
        const afterSend = messages[i]._afterSend;
        if (afterSend) await afterSend().catch(err => logger.warn('[EXECUTOR] After-send step failed:', (err as Error).message));
        if (waitForMedia) {
          await awaitWhatsAppDelivery(this.supabase, [mediaWamid], { budget: deliveryBudget, alreadyRegistered: true });
        }
      } catch (err) {
        if (isFinancialDenial(err)) {
          // #976: no balance (or spend cap reached). The rest of the batch would be refused too,
          // so stop here; BotService sends the customer the #682 notice.
          refusedAt = i;
          refusal = err;
          break;
        }
        logger.error('[EXECUTOR] Failed to send message', i + 1, 'of', messages.length, 'to', to, ':', err);
        reportFailure(err, { area: 'whatsapp_send', op: 'flow_batch_send', businessId: this.currentBusinessId });
      }
    }
    if (this.currentBusinessId) {
      // Not awaited (the reply is not delayed), but kept alive after the webhook responds via after().
      const keepAlive = (p: Promise<unknown>) => {
        try { after(p); } catch { /* outside a request (cron, tests): the work runs on its own */ }
      };
      // #976: count outbound usage only when a message actually went out.
      if (sent > 0) {
        keepAlive(trackOutboundMessage(this.supabase, this.currentBusinessId).catch(err => logger.warn('[EXECUTOR] Failed to track outbound message:', err)));
      }
      // #682: Non-blocking threshold check after each outbound message
      keepAlive(checkSpendThresholds(this.supabase, this.currentBusinessId).catch(err => logger.warn('[EXECUTOR] Threshold check failed (non-critical):', err)));
      // Low messaging-balance alert for the merchant (dashboard + email); also runs when a send was refused.
      keepAlive(checkLowBalanceAlerts(this.supabase, this.currentBusinessId).catch(err => logger.warn('[EXECUTOR] Low-balance check failed (non-critical):', err)));
    }
    if (refusedAt >= 0) {
      const unsent = messages.slice(refusedAt);
      throw new RefusedSendError(refusal, promptLogText(unsent[0]), unsent.map(m => logEntryFor.get(m)).find(Boolean));
    }
  }

  /**
   * #976: a refused reply was never delivered, so remove it from conversation_log, together with
   * every later bot entry written in this execution: each bot line is written just before it is
   * sent, sends go in the same order, and the execution stops at the refusal, so none of them
   * reached the customer. The refused line is found by the logged message object or, for plain
   * text sends, by its text among this execution's new bot entries. Nothing found = nothing removed.
   * One extra session save, only on refusal; a stale save writes nothing. Never throws.
   */
  private async dropUnsentLogEntries(
    session: { id: string; version: number; current_step: string; session_data: Record<string, unknown>; conversation_log?: ConversationLogEntry[] },
    logAtStart: Set<ConversationLogEntry>,
    refusal: RefusedSendError,
  ): Promise<void> {
    const log = session.conversation_log;
    if (!log) return;
    const isNewBotLine = (e: ConversationLogEntry) => e.role === 'bot' && !logAtStart.has(e);
    let from = refusal.refusedEntry ? log.indexOf(refusal.refusedEntry) : -1;
    if (from < 0 || !isNewBotLine(log[from])) {
      const text = refusal.refusedText;
      from = -1;
      if (text) {
        for (let i = log.length - 1; i >= 0; i--) {
          if (isNewBotLine(log[i]) && (log[i].content === text || log[i].content === redactPrivateLinkPath(text))) { from = i; break; }
        }
      }
    }
    if (from < 0) return;
    const kept = log.filter((e, i) => i < from || !isNewBotLine(e));
    session.conversation_log = kept;
    try {
      if (!await this.persistConversationLog(session, kept)) {
        logger.info('[EXECUTOR] Refused-reply log cleanup skipped: session changed meanwhile');
      }
    } catch (err) {
      logger.warn('[EXECUTOR] Refused-reply log cleanup failed (non-critical):', (err as Error).message);
    }
  }

  /**
   * Translate a single prompt message through the canonical outbound localizer.
   * Localizes all Waaiio-owned presentation fields (title, body, buttonLabel,
   * section titles, footer, captions). Preserves merchant item titles and all
   * action/postback IDs unchanged.
   */
  private async translateMessage(msg: PromptMessage, lang: string, tCtx: TranslationContext): Promise<PromptMessage> {
    // Delegate to the shared outbound localizer.
    // waaiioOwnedItemTitles defaults to false — merchant-entered list items
    // stay untranslated. Individual flows that build Waaiio-owned menus
    // (capability-selection, navigation) should pass waaiioOwnedItemTitles: true
    // via the new localizeMessage API when needed.
    const navigation = textNavigationFor.get(msg);
    if (navigation && msg.type === 'text') {
      const localized = await localizeMessage({ ...msg, text: navigation.body }, lang, tCtx);
      if (localized.type === 'text') {
        const text = `${localized.text}\n\n${navigation.footer}`;
        // Preserve the localized question if its translation fills the text limit.
        return text.length <= 4096 ? { ...localized, text } : localized;
      }
      return localized;
    }
    return localizeMessage(msg, lang, tCtx);
  }

  /** Sends one prompt message. Returns the WAMID for an image/document (for #1070 delivery waits). */
  private async sendSingleMessage(to: string, msg: PromptMessage, sender?: MessageSender): Promise<string | undefined> {
    const s = sender || this.sender;
    // The F15b prompt is already fixed/localized and has a server-owned
    // Verify billing purpose; the sender's M653 authority fences rollout.
    const verifyPurpose = msg._verifyAskCode ? { billingPurpose: 'genuine_check' as const, messageCategory: 'service', noRetry: true } : {};
    switch (msg.type) {
      case 'text':
        await s.sendText({ to, text: msg.text, ...verifyPurpose });
        break;
      case 'list': {
        const result = await s.sendList({ to, title: msg.title, body: msg.body, buttonLabel: msg.buttonLabel, items: msg.items, sections: msg.sections, footer: msg.footer });
        // A guarded sender can refuse explicitly without throwing. Do not run delivery-triggered work.
        if (msg._afterSend && result?.success === false) throw new Error('List send was not accepted');
        break;
      }
      case 'buttons':
        await s.sendButtons({ to, body: msg.body, buttons: msg.buttons, footer: msg.footer, ...verifyPurpose });
        break;
      case 'image': {
        // WhatsApp doesn't support WebP — convert via our API proxy
        let imageUrl = msg.imageUrl;
        if (imageUrl.toLowerCase().endsWith('.webp')) {
          const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
          imageUrl = `${appUrl}/api/images/convert?url=${encodeURIComponent(imageUrl)}`;
        }
        return (await s.sendImage({ to, imageUrl, caption: msg.caption }))?.messageId;
      }
      case 'document':
        return (await s.sendDocument({ to, documentUrl: msg.url, filename: msg.filename, caption: msg.caption }))?.messageId;
    }
    return undefined;
  }

  private async sendText(to: string, text: string, sender?: MessageSender): Promise<void> {
    const s = sender || this.sender;
    try {
      await s.sendText({ to, text });
    } catch (err) {
      // #976: carry the refused text so execute() can remove its conversation_log line.
      throw isFinancialDenial(err) ? new RefusedSendError(err, text) : err;
    }
  }

  /** Translate text if session has a detected non-English language */
  private async maybeTranslate(
    text: string,
    session: { session_data: Record<string, unknown> },
    tCtx: TranslationContext,
  ): Promise<string> {
    const lang = session.session_data._detected_language as string | undefined;
    if (!lang || lang === 'en') return text;
    return translateBotResponse(text, lang, tCtx);
  }

  /**
   * Resolve the deterministic copy language for a session.
   * Delegates to the canonical resolveEffectiveResponseLanguage —
   * the same authority the rest of Waaiio uses for response-language selection.
   * No second policy implementation.
   */
  private resolveCopyLang(
    session: { session_data: Record<string, unknown>; user_id?: string | null },
    entitlement: LanguageEntitlement,
  ): string {
    const result = resolveEffectiveResponseLanguage({
      // No explicit language intent at this point — that's handled separately
      // by the language-switch escape hatches above
      explicitLanguage: null,
      // _detected_language is the session-scoped response language (set when
      // language was confirmed/auto-activated by CAS-004 or explicit switch)
      sessionLanguage: (session.session_data._detected_language as string) || null,
      // Remembered preference is read during session creation, not per-message.
      // At this point the session already has _detected_language set if
      // a remembered preference was activated. Pass null to avoid double-lookup.
      rememberedLanguage: null,
      entitlement,
      certifiedLanguages: CERTIFIED_LANGUAGES,
    });
    return result.language;
  }

  /** Extract text from prompt messages and append to session's conversation_log */
  private logPromptMessages(
    session: { conversation_log?: Array<{ role: 'bot' | 'user'; content: string; timestamp: string }> },
    messages: PromptMessage[],
  ): void {
    if (!session.conversation_log) session.conversation_log = [];
    const ts = new Date().toISOString();
    for (const msg of messages) {
      const text = promptLogText(msg);
      if (text) {
        // #963: private intake links are single-use secrets; the saved transcript
        // keeps "[token]" while the client still receives the full link.
        const entry: ConversationLogEntry = { role: 'bot', content: redactPrivateLinkPath(text), timestamp: ts };
        session.conversation_log.push(entry);
        // #976: remembered so the entry can be removed if this message is refused.
        logEntryFor.set(msg, entry);
      }
    }
  }

  /**
   * Persist conversation_log via CAS. Returns true if the caller owns the
   * session (version matched), false if stale. On success, bumps
   * session.version locally so subsequent CAS calls use the new version.
   *
   * Uses update_session_cas with unchanged current_step/session_data to
   * atomically write the log and increment the version.
   */
  private async persistConversationLog(
    session: { id: string; version: number; current_step: string; session_data: Record<string, unknown> },
    log: Array<{ role: 'bot' | 'user'; content: string; timestamp: string }>,
  ): Promise<boolean> {
    return this.casUpdateSession(session, {
      current_step: session.current_step,
      session_data: session.session_data,
      conversation_log: log,
    });
  }

  private async deactivateSession(sessionId: string): Promise<void> {
    await this.supabase.rpc('deactivate_session_atomic', { p_session_id: sessionId });
  }

  /**
   * After a successful transaction, show contextual "What's next?" buttons
   * instead of silently ending the session.
   */
  private async showPostCompletionMenu(
    from: string,
    session: { id: string; session_data: Record<string, unknown>; business_id: string | null; version: number },
    ctx: FlowContext,
    tCtx: TranslationContext,
    sender?: MessageSender,
  ): Promise<void> {
    const cap = (session.session_data.active_capability as string) || '';
    const flowType = ctx.business?.flow_type || 'scheduling';
    const lang = (session.session_data._detected_language as string) || '';

    // Contextual buttons based on what the customer just did
    let buttons: Array<{ id: string; title: string }>;
    // Names the business, so a tap after this session expires can go back to it.
    const viewOptions = viewOptionsPostback('pc_options', session.business_id || ctx.business?.id);
    const history = (kind: HistoryKind) => historyPostback(kind, session.business_id || ctx.business?.id);

    const cl = ctx.copyLang;
    if (cap === 'giving' || cap === 'crowdfunding') {
      buttons = [
        { id: 'pc_again', title: getFlowCopy(cl, 'post.give_again') },
        { id: history('giving'), title: getFlowCopy(cl, 'post.my_giving') },
        { id: viewOptions, title: getFlowCopy(cl, 'nav.view_options') },
      ];
    } else if (cap === 'ticketing') {
      buttons = [
        { id: 'pc_again', title: getFlowCopy(cl, 'post.buy_more_tickets') },
        { id: history('bookings'), title: getFlowCopy(cl, 'post.my_tickets') },
        { id: viewOptions, title: getFlowCopy(cl, 'nav.view_options') },
      ];
    } else if (cap === 'ordering') {
      buttons = [
        { id: 'pc_again', title: getFlowCopy(cl, 'post.order_again') },
        { id: history('orders'), title: getFlowCopy(cl, 'account.my_orders') },
        { id: viewOptions, title: getFlowCopy(cl, 'nav.view_options') },
      ];
    } else if (cap === 'reservation') {
      buttons = [
        { id: 'pc_again', title: getFlowCopy(cl, 'post.book_again') },
        { id: history('bookings'), title: getFlowCopy(cl, 'post.my_bookings') },
        { id: viewOptions, title: getFlowCopy(cl, 'nav.view_options') },
      ];
    } else {
      // scheduling, appointment, payment, default
      buttons = [
        { id: 'pc_again', title: getFlowCopy(cl, 'post.book_again') },
        { id: history('bookings'), title: getFlowCopy(cl, 'post.my_bookings') },
        { id: viewOptions, title: getFlowCopy(cl, 'nav.view_options') },
      ];
    }

    const bodyText = getFlowCopy(cl, 'menu.what_next');

    // Offer an account only after this exact paid and finalized order.
    // The private handler rechecks the same order after a signed tap.
    let dvaOffer: Awaited<ReturnType<typeof import('@/lib/bot/titan-dva/account-entry').dvaPaidOrderOffer>> = null;
    if (titanDvaEntryEnabled() && cap === 'ordering' && ctx.business && ctx.copyLang === 'en'
      && session.session_data._titan_dva_offer_order_id !== session.session_data.order_id) {
      const { dvaPaidOrderOffer } = await import('@/lib/bot/titan-dva/account-entry');
      dvaOffer = await dvaPaidOrderOffer(this.supabase, { businessId: ctx.business.id, shopName: ctx.business.name,
        customerId: ctx.session.user_id, phone: from, sessionId: session.id, orderId: session.session_data.order_id });
    }

    // Keep session alive on post_completion step so buttons work
    const saved = await this.casUpdateSession(session, {
      current_step: 'post_completion',
      session_data: { ...session.session_data, _post_completion_cap: cap,
        ...(dvaOffer ? { _titan_dva_offer_order_id: dvaOffer.orderId } : {}) },
    });
    if (!saved) return; // stale — another worker owns this session

    // Localize the entire post-completion message through the canonical boundary
    const shared = await isSharedConversation(this.supabase, session.session_data);
    if (cap === 'payment' || cap === 'invoice') {
      buttons = [{ id: viewOptions, title: getFlowCopy(cl, 'nav.view_options') },
        { id: 'history', title: 'Payment history' }];
    }
    const listItems = [
      ...[...buttons, ...(shared ? [DIRECTORY_ACTION] : [])].map(b => ({ title: b.title, postbackText: b.id })),
    ];
    const postCompletionMsg: PromptMessage = shared
      ? { type: 'list', title: getFlowCopy(cl, 'menu.title'), body: bodyText,
        buttonLabel: getFlowCopy(cl, 'nav.view_options'),
        items: listItems,
      }
      : { type: 'buttons', body: bodyText, buttons };
    const shouldTranslate = lang && lang !== 'en';
    const localizedMsg = shouldTranslate
      ? await localizeMessage(postCompletionMsg, lang, tCtx)
      : postCompletionMsg;

    // Brand line under every completed transaction's menu. Added after
    // localization so "Waaiio.com" is never translated; hidden for white-label plans.
    const footer = getPoweredByInteractiveFooter(ctx.business?.subscription_tier, ctx.business?.is_whitelabel);
    const s = sender || this.sender;
    if (dvaOffer) {
      try { await s.sendButtons({ to: from, body: dvaOffer.body, buttons: dvaOffer.buttons, footer, noRetry: true }); }
      catch { /* Optional offer cannot suppress the customer's existing next-steps menu. */ }
    }
    if (localizedMsg.type === 'buttons') {
      await s.sendButtons({ to: from, body: localizedMsg.body, buttons: localizedMsg.buttons, footer });
    } else if (localizedMsg.type === 'list') {
      await s.sendList({ to: from, ...localizedMsg, footer });
    }
  }

  /** Map a capability to its corresponding FlowType */
  private capabilityToFlowType(cap: CapabilityId): FlowType {
    switch (cap) {
      case 'scheduling': return 'scheduling';
      case 'payment': return 'payment';
      case 'ordering': return 'ordering';
      case 'appointment': return 'scheduling'; // appointments use scheduling infrastructure
      case 'ticketing': return 'ticketing';
      case 'reservation': return 'reservation';
      case 'whatsapp_sign': return 'scheduling'; // no bot flow — dashboard only
      case 'giving': return 'payment'; // giving uses payment infrastructure
      case 'crowdfunding': return 'payment'; // crowdfunding uses payment infrastructure
      case 'reports': return 'scheduling'; // reports don't have their own flow
      case 'queue': return 'queue';
      case 'feedback': return 'scheduling'; // feedback uses its own extended flow
      case 'loyalty': return 'scheduling'; // loyalty is post-completion, no dedicated flow
      case 'chat': return 'scheduling'; // chat is handled in bot.service
      case 'waitlist': return 'scheduling'; // waitlist uses its own extended flow
      case 'referral': return 'scheduling'; // referral is post-completion
      case 'staff': return 'scheduling'; // staff enhances scheduling
      default: return 'scheduling';
    }
  }

  /**
   * Compare-and-set session update. Returns true if the update succeeded,
   * false if there was a version conflict (stale write).
   * On success, bumps session.version locally.
   */
  private async casUpdateSession(
    session: { id: string; version: number },
    fields: {
      current_step: string;
      session_data: Record<string, unknown>;
      conversation_log?: Array<{ role: 'bot' | 'user'; content: string; timestamp: string }>;
      step_history?: string[];
    },
  ): Promise<boolean> {
    if (this.sharedVoiceGuard && !(await this.sharedVoiceGuard(session))) return false;
    const { data: casResult } = await this.supabase.rpc('update_session_cas', {
      p_session_id: session.id,
      p_expected_version: session.version ?? 0,
      p_current_step: fields.current_step,
      p_session_data: fields.session_data,
      p_conversation_log: fields.conversation_log ?? null,
      p_step_history: fields.step_history ?? null,
    });

    if (!casResult?.success) {
      if (casResult?.reason === 'version_conflict') {
        logger.warn('[EXECUTOR] Session version conflict — stale write rejected', {
          sessionId: session.id,
          expected: casResult.expected_version,
          current: casResult.current_version,
        });
      } else {
        logger.error('[EXECUTOR] Session CAS update failed:', casResult?.reason);
      }
      return false;
    }

    // Update local session object with new version
    session.version = casResult.version;
    return true;
  }
}
