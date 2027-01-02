import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import type { StandaloneService } from '@/lib/bot/standalone.service';
import type { BotIntelligenceService } from '@/lib/bot/bot-intelligence';
import type { FlowType, BusinessCategoryKey, CountryCode } from '@/lib/constants';

// ── Message types the bot can send ──

export interface PromptText {
  type: 'text';
  text: string;
}

export interface PromptList {
  type: 'list';
  title: string;
  body: string;
  buttonLabel: string;
  items: Array<{ title: string; description?: string; postbackText: string }>;
  /** Optional sections for grouping items (e.g. by category). Max 10 sections, 10 rows each. */
  sections?: Array<{
    title: string;
    items: Array<{ title: string; description?: string; postbackText: string }>;
  }>;
  /** Optional footer text (max 60 chars per WhatsApp API) */
  footer?: string;
}

export interface PromptButtons {
  type: 'buttons';
  body: string;
  buttons: Array<{ id: string; title: string }>;
  /** Optional footer text (max 60 chars per WhatsApp API) */
  footer?: string;
}

export interface PromptImage {
  type: 'image';
  imageUrl: string;
  caption?: string;
}

export interface PromptDocument {
  type: 'document';
  url: string;
  filename: string;
  caption?: string;
}

/**
 * Optional localization metadata — attached by flows to declare ownership
 * and protected dynamic values for the outbound localization boundary.
 *
 * - protectedValues: strings that must survive translation byte-for-byte
 *   (merchant names, URLs, transaction references, etc.)
 * - waaiioOwnedItemTitles: when true, list item titles are Waaiio-owned
 *   UI labels (capability menus, navigation) and should be translated.
 *   Default false — merchant-entered product/service names pass through.
 */
export interface LocalizationMeta {
  protectedValues?: string[];
  waaiioOwnedItemTitles?: boolean;
}

export type PromptMessage = (PromptText | PromptList | PromptButtons | PromptImage | PromptDocument) & {
  /** Optional localization metadata for the outbound translation boundary */
  _localization?: LocalizationMeta;
  /** F15b: fixed, prelocalized Verify ask-code prompt built by the admitted menu. */
  _verifyAskCode?: true;
  /**
   * Runs once, right after this message was handed to WhatsApp. Never runs when the
   * message is not sent (stale session, send failure), so work tied to delivery
   * (e.g. saving a client intake link, #963) happens only for a delivered message.
   */
  _afterSend?: () => Promise<unknown>;
};

// ── Validation result ──

export interface ValidationResult {
  valid: boolean;
  errorMessage?: string;
  /** Offer a selection without advancing or counting the input as an invalid attempt. */
  choicePrompt?: PromptList & Pick<PromptMessage, '_afterSend' | '_localization'>;
  /** Exact, non-advancing service/category match for the bare-language probe. */
  recognizedServiceCatalogInput?: boolean;
  /** Merge into session_data */
  data?: Record<string, unknown>;
  /** CAS-005: When true, FlowExecutor persists session_data on validation failure.
   *  Used when validation-failure cleanup must survive across messages. */
  persistSessionDataOnFailure?: boolean;
  /** CAS-005: When true, FlowExecutor returns immediately — no messages, no
   *  persistence, no prompts. Used when a stale CAS worker must silently exit. */
  abortSilently?: boolean;
}

// ── Flow context (passed to every step) ──

export interface FlowContext {
  supabase: SupabaseClient;
  sender: MessageSender;
  /** This turn's explicit order cancellation owns payment prompts and branch routing. */
  orderCancellationTurn?: 'explicit' | 'saved_card';
  /** Ephemeral next() confirmations, emitted only after destination CAS. */
  deferredTransitionMessages?: PromptMessage[];
  /** This execution started on select_service with an incoming customer message. */
  hasServicePickerInput?: boolean;
  /** Promote the provisional service-picker ordinal map after transport acceptance. */
  persistServiceCatalogSnapshot?: (data: Record<string, unknown>) => Promise<boolean>;
  standalone: StandaloneService;
  intelligence: BotIntelligenceService;
  from: string;
  session: {
    id: string;
    user_id: string | null;
    business_id: string | null;
    current_step: string;
    session_data: Record<string, unknown>;
    version: number;
  };
  business: {
    id: string;
    name: string;
    slug: string;
    category: BusinessCategoryKey;
    flow_type: FlowType;
    subscription_tier: string;
    trial_ends_at: string | null;
    metadata: Record<string, unknown>;
    operating_hours?: Record<string, { open?: string; close?: string; closed?: boolean }>;
    country_code?: CountryCode;
    /** Preferred payment gateway override stored on the business record */
    payment_gateway?: string | null;
    /** Per-business white-label switch (server-set); hides Waaiio branding when true */
    is_whitelabel?: boolean | null;
  } | null;
  /** Current message media URL (image/audio/video/document from WhatsApp) */
  mediaUrl?: string;
  /** Current message media type */
  mediaType?: string;
  /** Request-scoped: usable transcript accepted for a verified dedicated voice message. */
  verifiedVoiceTranscript?: boolean;
  /**
   * Waaiio Delivery (PR-2): the location pin sent with this message, only when the session is at the drop-off
   * step. Used once for the quote, never stored in session data or logged.
   */
  locationPin?: { lat: number; lng: number } | null;
  /** Translate text using session language. No-op if English or no language set. */
  t(text: string): Promise<string>;
  /** Deterministic copy language — resolved via canonical effective/certified/entitled
   *  policy. Use with getFlowCopy(ctx.copyLang, key). Added by #561-B. */
  copyLang: string;
  /** Reply languages this business offers ('en' first), from the live entitlement.
   *  Two or more → the main menu shows "Change language". Unset in some tests. */
  offeredLanguages?: string[];
  /** CAS-004: Ephemeral current-message canonical understanding. NOT persisted.
   *  Used by capability-selection to avoid re-classifying the same message. */
  currentCanonical?: import('@/lib/bot/canonical-understanding').CanonicalUnderstanding;
}

// ── Flow step config ──

export interface FlowStepConfig {
  id: string;
  /** Generate prompt messages to send to the user */
  prompt(ctx: FlowContext): Promise<PromptMessage[]>;
  /** Process user input, return validation result */
  validate(input: string, ctx: FlowContext): Promise<ValidationResult>;
  /** Return next step id, or null to complete the flow */
  next(ctx: FlowContext): Promise<string | null>;
  /** Optionally skip this step */
  skipIf?(ctx: FlowContext): Promise<boolean>;
  /** If true, media messages (images, documents) are passed through to validate() instead of being rejected */
  acceptsMedia?: boolean;
  /**
   * After prompt() runs, the executor sets current_step to this value before CAS-persisting.
   * This is the safe replacement for direct bot_sessions.current_step DB writes from prompt().
   * The executor owns the transition via CAS — no direct DB mutation needed.
   * Backwards-compatible: if omitted or returns undefined, current_step stays unchanged.
   *
   * String for unconditional transitions (e.g., add_to_cart → continue_or_checkout).
   * Function for conditional transitions (e.g., process_order → await_order_payment only
   * when payment was initialized). Receives FlowContext after prompt() has run.
   */
  nextAfterPrompt?: string | ((ctx: FlowContext) => string | undefined);

  /**
   * #1819: true when this step's prompt finishes the transaction (e.g. the price request is
   * submitted). After the prompt is sent, the executor shows the post-completion menu at once
   * instead of waiting for another message to run next(). Return false (e.g. the work failed)
   * to keep today's behaviour. Steps without it are unchanged.
   */
  completesFlow?: (ctx: FlowContext) => boolean;

  /**
   * Opt-in: after "back" went past this step, show it again on the way forward
   * instead of running skipIf (which would skip on the answer kept from before).
   * Only for steps whose skipIf means "already answered"; a step whose skipIf
   * decides whether it applies or loads its data must not set this.
   */
  reshowAfterBack?: (ctx: FlowContext) => boolean;

  /**
   * Opt-in: whether a merchant's saved "skip" override may skip this step now. A step that
   * collects something a later step needs can refuse the skip until it already has it;
   * the step is then shown as usual. Without this, a "skip" override always skips.
   */
  allowSkipOverride?: (ctx: FlowContext) => Promise<boolean>;
}

// ── Flow definition ──

export interface FlowDefinition {
  type: FlowType;
  steps: FlowStepConfig[];
}
