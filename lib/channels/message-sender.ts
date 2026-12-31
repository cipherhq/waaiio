/**
 * Unified MessageSender interface
 *
 * MetaCloudService is wrapped behind this common interface so the bot
 * doesn't need to know the details of the underlying provider.
 */

import { MetaCloudService, type MetaCloudCredentials } from './meta-cloud';
import { isCapturedMessageId } from '@/lib/bot-capture/capture-switch';
import { withCaptureBusiness } from '@/lib/bot-capture/capture-context';
import { MetaApiError } from './meta-api-error';
import { isCircuitOpen, recordSuccess, recordFailure, CircuitBreakerOpenError } from '@/lib/circuit-breaker';
import { PreEmissionRecoveryError } from './pre-emission-error';
import { assertMessagingAllowed, MessagingSuspendedError } from '@/lib/channels/send-guard';
import {
  createAttempt,
  markSending,
  markAccepted,
  markFailed,
  markAmbiguous,
  updateAttemptContext,
  isAmbiguousTransportError,
  AmbiguousSendError,
  WamidPersistenceError,
  GateBlockError,
  type AttemptParams,
} from '@/lib/channels/attempt-recording';
import { channelAccessToken } from '@/lib/channels/channel-key';
import { assertOwnNumberLive, assertOwnNumberPass, noteOwnNumberSendFailure } from '@/lib/channels/own-number-health';
import { resolveRecipientCountry } from '@/lib/channels/phone-country';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import type { CustomerReplyGuard } from '@/lib/messaging/customer-message-guard';
import { REPLY_LIMIT_NO_CREDIT, type BillingPurpose, type ReplyTurnHooks } from '@/lib/messaging/reply-fair-use';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * M602 (R-L1): the billing check says a fair-use warning may be due. The email is sent after the reply, never
 * before it, and never holds it up; the modules are loaded only then, so the sender's own load is unchanged.
 * The database decides if one is really due.
 */
function queueReplyWarning(businessId: string): void {
  // Server only. Some dashboard pages import this file, and Next sets `typeof window` per bundle, so this
  // check keeps the email modules (server-only) out of the browser bundle. A browser never sends anyway.
  // The imports must sit inside this block: the bundler drops a constant-false block, not code after a return.
  if (typeof window === 'undefined') {
    const work = import('@/lib/messaging/reply-warnings')
      .then(m => m.maybeSendReplyWarning(businessId))
      .catch(err => logger.warn('[SENDER] Reply warning failed (non-critical):', (err as Error).message));
    import('next/server')
      .then(({ after }) => { try { after(work); } catch { /* outside a request (cron, tests): the work runs on its own */ } })
      .catch(() => { /* no Next runtime: the work runs on its own */ });
  }
}

// Suspension detection for retry logic — uses message-based matching
// rather than instanceof to work correctly when send-guard is mocked in tests

const CIRCUIT_KEY = 'meta-cloud';

/**
 * #261: Settle a message cost reservation via RPC.
 * Uses service client since this runs server-side in the send path.
 * On settlement failure: logs and marks needs_reconciliation = true.
 * Returns true if settlement succeeded, false otherwise.
 */
async function settleAttempt(attemptId: string, outcome: 'charged' | 'released'): Promise<boolean> {
  try {
    const service = createServiceClient();
    const { data, error } = await service.rpc('settle_message_cost', { p_attempt_id: attemptId, p_outcome: outcome });

    if (error) {
      logger.error(`[SENDER] settle_message_cost(${outcome}) RPC error for attempt ${attemptId}: ${error.message}`);
      // Mark needs_reconciliation on failure
      const { error: flagError } = await service
        .from('message_send_attempts')
        .update({ needs_reconciliation: true })
        .eq('id', attemptId);
      if (flagError) {
        logger.error(`[SENDER] Failed to set needs_reconciliation for attempt ${attemptId}: ${flagError.message}`);
      }
      return false;
    }

    // Check the settlement result
    const result = data as Record<string, unknown> | null;
    if (result && result.settled === false && result.reason !== 'already_terminally_settled') {
      logger.warn(`[SENDER] settle_message_cost(${outcome}) rejected for attempt ${attemptId}: ${result.reason}`);
      const svc = createServiceClient();
      const { error: flagError } = await svc
        .from('message_send_attempts')
        .update({ needs_reconciliation: true })
        .eq('id', attemptId);
      if (flagError) {
        logger.error(`[SENDER] Failed to set needs_reconciliation for attempt ${attemptId}: ${flagError.message}`);
      }
      return false;
    }

    return true;
  } catch (err) {
    logger.error(`[SENDER] settle_message_cost(${outcome}) exception for attempt ${attemptId}:`, (err as Error).message);
    // Best-effort: try to flag for reconciliation
    try {
      const service = createServiceClient();
      await service
        .from('message_send_attempts')
        .update({ needs_reconciliation: true })
        .eq('id', attemptId);
    } catch {
      // Ignore — best effort
    }
    return false;
  }
}

async function withRetry<T>(
  fn: () => Promise<T>,
  retries = 2,
  delay = 1000,
  /** Optional guard called before each attempt (including retries).
   *  Throw to abort the retry loop — e.g. deadline-exceeded. */
  beforeEachAttempt?: () => void,
): Promise<T> {
  // Check circuit breaker before attempting any call
  if (isCircuitOpen(CIRCUIT_KEY)) {
    throw new CircuitBreakerOpenError(CIRCUIT_KEY);
  }

  for (let i = 0; i <= retries; i++) {
    // Deadline/ownership guard — checked before each provider attempt
    if (beforeEachAttempt) beforeEachAttempt();

    try {
      const result = await fn();
      recordSuccess(CIRCUIT_KEY);
      return result;
    } catch (err) {
      // Don't retry client errors (4xx) — they won't succeed on retry.
      // Meta Cloud API errors include the HTTP status in the message (e.g. "Cloud API error: 400").
      const errMsg = err instanceof Error ? err.message : String(err);
      const is4xx = /\b4\d{2}\b/.test(errMsg);
      const isSuspended = (err instanceof Error && err.message.includes('Messaging suspended'))
        || (err instanceof Error && err.message.includes('missing_business_id'));
      // #257: Ambiguous transport outcomes (timeout/reset after potential emission) — NEVER retry
      const isAmbiguous = err instanceof AmbiguousSendError
        || (err instanceof Error && isAmbiguousTransportError(err));
      // #257: WAMID persistence failure after successful send — message was delivered, NEVER retry
      const isWamidFailure = err instanceof WamidPersistenceError;
      // #261: Financial gate block (reserved attempt failed to enter sending) — NEVER retry.
      // Retrying would create a fresh attempt+reservation and potentially emit after the
      // original reservation was released by expiry.
      const isGateBlock = err instanceof GateBlockError;
      // Lane 3: Financial authorization denials are business-logic errors, not Meta API failures.
      // They must NOT contribute to the circuit breaker or trigger retries.
      const isFinancialDenial = err instanceof Error && errMsg.startsWith('Financial authorization');

      // Only record failure for server errors (5xx) or network errors, not client errors or suspensions
      if (!is4xx && !isSuspended && !isAmbiguous && !isWamidFailure && !isGateBlock && !isFinancialDenial) {
        recordFailure(CIRCUIT_KEY);
      }

      // Don't retry: client errors, suspension blocks, ambiguous, WAMID persistence, gate blocks, financial denials, or last attempt
      if (is4xx || isSuspended || isAmbiguous || isWamidFailure || isGateBlock || isFinancialDenial || i === retries) throw err;
      await new Promise(r => setTimeout(r, delay * (i + 1)));
    }
  }
  throw new Error('Retry exhausted');
}

export interface MessageSender {
  /**
   * S-1 (#256): Platform-scoped text send. Bypasses business hard-stop guard.
   * ONLY for pre-business Waaiio/platform sends on shared channels (greetings,
   * business pickers, STOP/START acknowledgements, abuse warnings, guidance).
   * Must NOT be used for tenant business messages, transactions, reminders,
   * campaigns, or any business-attributable send.
   */
  sendPlatformText?(msg: { to: string; text: string }): Promise<{ success?: boolean; messageId?: string }>;
  sendPlatformButtons?(msg: { to: string; body: string; buttons: Array<{ id: string; title: string }>; footer?: string }): Promise<{ success?: boolean; messageId?: string }>;
  sendPlatformList?(msg: {
    to: string;
    title: string;
    body: string;
    buttonLabel: string;
    items: Array<{ title: string; description?: string; postbackText: string }>;
    footer?: string;
  }): Promise<{ success?: boolean; messageId?: string }>;
  /**
   * #1104: Waaiio's own template message to its users and account owners
   * (admin broadcasts), from a shared number. Never business-attributable:
   * refuses on a sender bound to a business, so no merchant credit is used.
   * One provider call, no retry.
   */
  sendPlatformTemplate?(msg: {
    to: string;
    templateName: string;
    languageCode: string;
    templateParams: string[];
    messageCategory: 'marketing' | 'utility';
  }): Promise<{ success?: boolean; messageId?: string }>;
  /** S-1 (#256): Bind a resolved business to this sender for hard-stop guard. */
  bindBusiness?(businessId: string): void;
  /** S-1 (#256): Transition to tenantless platform discovery scope. */
  enterPlatformDiscovery?(): void;
  /** S-1 (#256): Read the currently bound business identity. */
  readonly boundBusinessId?: string;
  /** Verify the server-pinned transport without returning its credential. */
  matchesTransport?(channelId: string, businessId: string, credential: MetaCloudCredentials): boolean;
  sendText(msg: { to: string; text: string; noRetry?: boolean; transactionRef?: string; currentEmissionAllowed?: (attemptId?: string) => Promise<boolean>; messageCategory?: string; /** #536: payment-link reply, never daily-limited. */ payingCustomer?: boolean; /** M598 purpose (reply-fair-use.ts). */ billingPurpose?: BillingPurpose }): Promise<{ success?: boolean; messageId?: string }>;
  sendList(msg: {
    to: string;
    title: string;
    body: string;
    buttonLabel: string;
    items: Array<{ title: string; description?: string; postbackText: string }>;
    sections?: Array<{
      title: string;
      items: Array<{ title: string; description?: string; postbackText: string }>;
    }>;
    footer?: string;
    messageCategory?: string;
    noRetry?: boolean;
    /** M598: why this message is sent (lib/messaging/reply-fair-use.ts). Only allowlisted call sites set it. */
    billingPurpose?: BillingPurpose;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendButtons(msg: {
    to: string;
    body: string;
    buttons: Array<{ id: string; title: string }>;
    footer?: string;
    messageCategory?: string;
    transactionRef?: string;
    currentEmissionAllowed?: (attemptId?: string) => Promise<boolean>;
    /** Single application attempt where an ambiguous retry must not send twice. */
    noRetry?: boolean;
    /** M598: why this message is sent (lib/messaging/reply-fair-use.ts). Only allowlisted call sites set it. */
    billingPurpose?: BillingPurpose;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendImage(msg: {
    to: string;
    imageUrl: string;
    caption?: string;
    messageCategory?: string;
    /** Single application attempt for durably authorized ticket delivery. */
    noRetry?: boolean;
    /** M598: why this message is sent (lib/messaging/reply-fair-use.ts). Only allowlisted call sites set it. */
    billingPurpose?: BillingPurpose;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendDocument(msg: {
    to: string;
    documentUrl: string;
    filename: string;
    caption?: string;
    messageCategory?: string;
    /** Opt-in final authorization for an already pinned, one-attempt business send. */
    currentEmissionAllowed?: (attemptId?: string) => Promise<boolean>;
    /** Single application attempt for durably authorized ticket delivery. */
    noRetry?: boolean;
    /** M598: why this message is sent (lib/messaging/reply-fair-use.ts). Only allowlisted call sites set it. */
    billingPurpose?: BillingPurpose;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendAudio(msg: {
    to: string;
    audioUrl: string;
    messageCategory?: string;
    billingPurpose?: BillingPurpose;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendTemplate?(msg: {
    /** Notification queue only: report strictly proven zero-emission transient failures. */
    reportSafePreEmissionFailure?: boolean;
    to: string;
    templateName: string;
    /** Explicit provider locale; omitted callers retain the en_US provider default. */
    languageCode?: string;
    templateParams: string[];
    /** Parameters for an approved dynamic text header. */
    headerParams?: string[];
    /** Opt-in final authorization for an already pinned, one-attempt business send. */
    currentEmissionAllowed?: (attemptId?: string) => Promise<boolean>;
    transactionRef?: string;
    buttonParams?: string[];
    /** Quick-reply button payloads, in the template's button order. Not combined with buttonParams. */
    quickReplyPayloads?: string[];
    noRetry?: boolean;
    messageCategory?: string;
    /** Merchant alerts (#1193 S12): pin the config version, cost and currency that were checked. */
    configVersionId?: string;
    estimatedCostMinor?: number;
    currencyCode?: string;
    /** M598: why this message is sent (lib/messaging/reply-fair-use.ts). Only allowlisted call sites set it. */
    billingPurpose?: BillingPurpose;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendFlow?(msg: {
    noRetry?: boolean;
    to: string;
    bodyText: string;
    flowId: string;
    flowCta: string;
    screen: string;
    flowToken?: string;
    data?: Record<string, unknown>;
    messageCategory?: string;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendReaction?(msg: {
    to: string;
    messageId: string;
    emoji: string;
    messageCategory?: string;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendLocation?(msg: {
    to: string;
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
    messageCategory?: string;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendProduct?(msg: {
    to: string;
    catalogId: string;
    productRetailerId: string;
    body?: string;
    footer?: string;
    messageCategory?: string;
  }): Promise<{ success?: boolean; messageId?: string }>;
  sendProductList?(msg: {
    to: string;
    catalogId: string;
    header: string;
    body: string;
    footer?: string;
    sections: Array<{ title: string; productRetailerIds: string[] }>;
    messageCategory?: string;
  }): Promise<{ success?: boolean; messageId?: string }>;
}

/** The channel row a sender was built from. */
export interface SenderChannel {
  id: string;
  phoneNumberId: string;
  /** Own number only: the stored (encrypted) key this sender uses; null = no usable key, every send is refused. */
  ownKey?: string | null;
  /** Own number only: the shop the number belongs to. */
  shopId?: string;
  /** Own number the shop left, sending inside its receipt window (r5 §6.1, M593). Re-checked before every send. */
  retiredPass?: true;
}

/**
 * Adapter that wraps MetaCloudService into the MessageSender interface
 * so it conforms to the unified MessageSender interface.
 */
export class MetaCloudSender implements MessageSender {
  /** Optional per-attempt guard (e.g. deadline check) — called before each provider attempt including retries. */
  beforeEachAttempt?: () => void;

  /**
   * Customer daily-limit guard for the inbound message being answered (#536).
   * Set by the webhook around bot.handleMessage only. Called before any
   * business-paid send; throws CustomerDailyLimitError to refuse it.
   */
  customerReplyGuard?: CustomerReplyGuard;

  /**
   * M598 per-turn reply facts for the inbound message being answered: set by the webhook
   * around bot.handleMessage only (installReplyTurn). Supplies paying/flowActive for the
   * attempt insert and hears a reply-limit refusal so the customer gets one notice a day.
   */
  replyTurn?: ReplyTurnHooks;

  /**
   * S-1 (#256): Private business identity for the hard-stop guard.
   * Only modifiable through bindBusiness() and enterPlatformDiscovery().
   */
  private _businessId: string;

  /** #257: Supabase client for attempt recording. Null = recording disabled. */
  private _supabase: SupabaseClient | null;

  /** @param channel The channel row this sender was built from, recorded on every attempt (M564 payer). Never taken from callers. */
  constructor(
    private cloud: MetaCloudService,
    supabase?: SupabaseClient | null,
    private channel?: SenderChannel,
  ) {
    this._businessId = '';
    this._supabase = supabase || null;
  }

  /**
   * #257: Create an attempt, run the #256 guard, mark sending, execute provider call.
   * Agreed lifecycle: attempt INSERT → #256 authorization → durable sending → emission.
   * Creates a fresh attempt for each retry iteration.
   * Gate OFF: recording failure does not block send.
   * Gate ON: recording/persistence failure blocks send (zero Meta emission).
   */
  private async withAttemptAndGuard<T extends { messageId?: string }>(
    providerCall: (recheckBeforeMessage?: () => Promise<void>) => Promise<T>,
    params: Omit<AttemptParams, 'businessId' | 'attemptScope' | 'channelId' | 'phoneNumberId'> & { recipientPhone: string; messageCategory?: string },
    /** Platform-scoped sends skip the guard when no business is bound */
    options?: { platformScopeAllowed?: boolean; reportSafePreEmissionFailure?: boolean; payingCustomer?: boolean; currentEmissionAllowed?: (attemptId?: string) => Promise<boolean> },
  ): Promise<T> {
    const isPlatform = !this._businessId && options?.platformScopeAllowed;
    const scope: 'business' | 'platform' = isPlatform ? 'platform' : 'business';
    const operationFence = params.transactionRef !== undefined;
    if (operationFence && (!params.transactionRef || !options?.currentEmissionAllowed || isPlatform || !this._businessId)) {
      throw new GateBlockError('Operation-scoped send requires a current business emission guard');
    }
    // Preserve existing callers: only an explicitly pinned send refuses a credential refresh or scope change.
    const pinned = options?.currentEmissionAllowed
      ? { cloud: this.cloud, channel: this.channel, businessId: this._businessId } : null;

    if (this.channel?.ownKey === null) {
      throw new GateBlockError('Own number has no usable key — zero Meta emission');
    }

    // #261: Business-scoped sends require Supabase client for attempt/financial authority.
    // This is independent of the #257 recording gate — financial authorization cannot
    // be bypassed simply because #257 is OFF. GateBlockError is non-retryable.
    if (!isPlatform && !this._supabase) {
      throw new GateBlockError('Business send requires attempt authority (Supabase client unavailable) — zero Meta emission');
    }

    const verifyReply = params.billingPurpose === 'genuine_check';
    if (verifyReply && (isPlatform || !this._businessId || params.messageCategory !== 'service' || params.templateName)) {
      throw new GateBlockError('Verify billing purpose requires a business service reply — zero Meta emission');
    }

    // Customer daily limit: refuse any business-billed send before an attempt
    // row or reservation exists, including platform-style replies sent while a
    // business is bound (dedicated numbers). STOP/START messages get no guard;
    // a payment-link reply (payingCustomer) is never refused.
    if (!isPlatform && !verifyReply && !options?.payingCustomer && this._businessId && this.customerReplyGuard) {
      await this.customerReplyGuard(this._businessId, params.recipientPhone);
    }

    // 1. Create pre-WAMID attempt with authoritative pricing context.
    // Populate it on INSERT: the financial RPC must never depend on a later
    // best-effort update to obtain the recipient country or message category.
    const recipientCountryCode = !isPlatform ? resolveRecipientCountry(params.recipientPhone) : null;
    const messageCategory = params.messageCategory || null;
    // M598: a call-site purpose wins; otherwise a paying customer's reply is a payment-step reply.
    // The facts come from one session read per inbound message and fail to false/false.
    const turnFacts = !isPlatform && this._businessId && this.replyTurn
      ? await this.replyTurn.facts(this._businessId, params.recipientPhone)
      : null;
    const billingPurpose: BillingPurpose | undefined = !isPlatform
      ? params.billingPurpose ?? (turnFacts?.paying || options?.payingCustomer ? 'payment_step' : undefined)
      : undefined;
    const verifyDispatchClaim = verifyReply ? globalThis.crypto.randomUUID() : undefined;
    const attemptId = this._supabase
      ? await createAttempt(this._supabase, {
          ...params,
          billingPurpose,
          ...(verifyDispatchClaim ? { verifyDispatchClaim } : {}),
          flowActive: !isPlatform ? turnFacts?.flowActive === true : undefined,
          recipientCountryCode: recipientCountryCode || undefined,
          messageCategory: messageCategory || undefined,
          businessId: this._businessId || null,
          attemptScope: scope,
          channelId: this.channel?.id,
          phoneNumberId: this.channel?.phoneNumberId,
        })
      : null;

    // M653: admission is authoritative even with the attempt-recording gate OFF.
    // A rejected/missing Verify attempt must never fall back to an unrecorded send.
    if ((verifyReply || operationFence) && !attemptId) {
      throw new GateBlockError(verifyReply
        ? 'Verify reply requires authorized attempt recording — zero Meta emission'
        : 'Guarded send requires authorized attempt recording — zero Meta emission');
    }

    // #261: Resolve recipient country and update attempt context
    let wasReserved = false;
    // M602: a warning for an authorized reply is queued only once Meta has taken the reply (a failed send is given back).
    let warnAfterSend = false;
    if (attemptId && this._supabase && !isPlatform) {
      // Keep the existing context-update path for compatibility; INSERT already
      // supplies both fields so an update failure cannot erase billing context.
      await updateAttemptContext(this._supabase, attemptId, recipientCountryCode, messageCategory);
    }

    // 2. #256 authorization guard (after attempt creation)
    if (!isPlatform) {
      // Pre-auth deadline check (#279)
      if (this.beforeEachAttempt) this.beforeEachAttempt();
      try {
        await assertMessagingAllowed(this._businessId);
      } catch (guardErr) {
        // Suspension/deadline block: no Meta emission occurred.
        // Attempt stays pending_authorization (not failed_send — that would be false state).
        // No financial encumbrance exists, so no compensating release is needed.
        if (options?.reportSafePreEmissionFailure && typeof MessagingSuspendedError === 'function' && guardErr instanceof MessagingSuspendedError
          && ['db_error', 'unverifiable'].includes(guardErr.reason)) {
          throw new PreEmissionRecoveryError(guardErr);
        }
        throw guardErr;
      }

      // #261: Financial authorization gate
      // Fail-closed: ANY RPC/DB error => zero Meta emission. Only explicit
      // enforcement_required: false from a successful RPC call may skip authorization.
      if (attemptId) {
        try {
          const service = createServiceClient();
          const { data: authResult, error: authError } = await service.rpc('check_or_authorize_send', { p_attempt_id: attemptId });

          if (authError) {
            // Only explicit PostgreSQL transaction rollback proves no reservation committed.
            if (options?.reportSafePreEmissionFailure && ['40001', '40P01'].includes(authError.code)) {
              throw new PreEmissionRecoveryError(authError);
            }
            // RPC error: fail closed — zero Meta emission
            logger.error('[SENDER] check_or_authorize_send RPC error — fail closed:', authError.message);
            throw new Error(`Financial authorization RPC error: ${authError.message}`);
          } else if (authResult) {
            const result = authResult as Record<string, unknown>;
            if (result.enforcement_required === false) {
              // Gate OFF: proceed (explicit successful response)
            } else if (result.authorized === true) {
              // Gate ON, authorized: proceed
              wasReserved = true;
              warnAfterSend = result.warn_due === true;
            } else if (result.authorized === false) {
              // Gate ON, rejected: zero Meta emission
              if (result.reason === REPLY_LIMIT_NO_CREDIT) {
                this.replyTurn?.refused(this._businessId, params.recipientPhone);
                if (result.warn_due === true && this._businessId) queueReplyWarning(this._businessId);
              }
              throw new Error(`Financial authorization denied: ${result.reason || 'unknown'}`);
            } else {
              // Unexpected response shape: fail closed
              logger.error('[SENDER] check_or_authorize_send unexpected response — fail closed:', JSON.stringify(result));
              throw new Error('Financial authorization: unexpected RPC response');
            }
          } else {
            // Null data with no error: fail closed
            logger.error('[SENDER] check_or_authorize_send returned null — fail closed');
            throw new Error('Financial authorization: null RPC response');
          }
        } catch (finErr) {
          if (finErr instanceof PreEmissionRecoveryError) throw finErr;
          if (finErr instanceof Error && (
            finErr.message.startsWith('Financial authorization denied:') ||
            finErr.message.startsWith('Financial authorization RPC error:') ||
            finErr.message.startsWith('Financial authorization:')
          )) {
            throw finErr;
          }
          // Any other error (network, etc.): fail closed — zero Meta emission
          logger.error('[SENDER] Financial authorization check failed — fail closed:', (finErr as Error).message);
          throw new Error(`Financial authorization error: ${(finErr as Error).message}`);
        }
      }

      // Post-auth deadline check (#279) — catches expiry during async authorization
      if (this.beforeEachAttempt) this.beforeEachAttempt();

      // #261: Re-check hard stop after financial authorization
      // If blocked now but reservation exists, compensate then block
      try {
        await assertMessagingAllowed(this._businessId);
      } catch (guardErr) {
        if (wasReserved && attemptId) {
          const released = await settleAttempt(attemptId, 'released');
          if (!released) {
            logger.error(`[SENDER] Hard-stop release failed for attempt ${attemptId} — needs_reconciliation set`);
          }
        }
        // Hard stop wins regardless of release outcome — zero Meta emission
        throw guardErr;
      }
    }

    // Own number: a warm server may hold the key for minutes after the number was left or the key erased.
    if (this.channel?.ownKey) {
      try {
        await this.useKeyStoredNow(this.channel);
      } catch (liveErr) {
        if (wasReserved && attemptId) await settleAttempt(attemptId, 'released');
        throw liveErr;
      }
    }

    // 3. Durable pre-emission marker
    // When financially reserved, markSending MUST succeed before emission —
    // the cross-state trigger rejects if the reservation was released by expiry,
    // and that rejection must not be swallowed (independent of #257 gate state).
    if (verifyReply && attemptId && verifyDispatchClaim) {
      const claim = { p_attempt_id: attemptId, p_business_id: this._businessId, p_claim: verifyDispatchClaim };
      let authorized = false;
      try {
        const { data, error } = await createServiceClient().rpc('svc_genuine_dispatch_653', {
          ...claim, p_reserved: wasReserved,
        });
        authorized = !error && data === true;
      } catch {
        // Missing acknowledgement is never proof of permission to emit.
      }
      if (!authorized) {
        // This invocation has not called the provider. Exact claim compensation
        // handles a committed marker whose acknowledgement was lost, without
        // changing a different attempt or requiring the rollout to be ON.
        let cancelled = false;
        for (let retry = 0; retry < 2 && !cancelled; retry++) {
          try {
            const { data, error } = await createServiceClient().rpc('svc_genuine_cancel_dispatch_653', claim);
            cancelled = !error && data === true;
            if (!error) break;
          } catch {
            // Retry the same cancellation token once, never the dispatch.
          }
        }
        if (!cancelled) logger.error(`[SENDER] Verify reply cancellation unconfirmed for attempt ${attemptId}`);
        throw new GateBlockError('Verify dispatch authorization not granted — zero Meta emission');
      }
    } else if (attemptId && this._supabase) {
      try {
        await markSending(this._supabase, attemptId, { financiallyReserved: wasReserved || operationFence });
      } catch (error) {
        if (operationFence && wasReserved) await settleAttempt(attemptId, 'released');
        throw error;
      }
    }

    // 4. Provider emission. An opt-in pin check runs after financial admission,
    // current-key refresh and durable sending marker, with no provider call on denial.
    const pinDenied = pinned ? new GateBlockError('Current message scope could not be verified — zero Meta message emission') : null;
    const recheckBeforeMessage = pinned && options?.currentEmissionAllowed ? async () => {
      const sameSender = () => pinned.cloud === this.cloud && pinned.channel === this.channel
        && pinned.businessId === this._businessId;
      let allowed = false;
      try {
        allowed = sameSender() && await options.currentEmissionAllowed!(attemptId ?? undefined) === true && sameSender();
        if (allowed && operationFence) this.beforeEachAttempt?.();
      } catch { allowed = false; /* Unverified current scope is not authority to send. */ }
      if (!allowed) throw pinDenied;
    } : undefined;
    try {
      if (recheckBeforeMessage) await recheckBeforeMessage();
      // #1665 S5: label a staging capture with the bound business (read only by the capture switch).
      const result = await withCaptureBusiness(this._businessId || null, () => providerCall(recheckBeforeMessage));

      // 5. Link WAMID on success
      if (attemptId && this._supabase && result.messageId) {
        await markAccepted(this._supabase, attemptId, result.messageId);
      }
      // #1665 S16: a staging capture (synthetic `captured.` id, never sent to Meta) releases its
      // reservation at once; no Meta status will ever charge it, and it is never marked delivered.
      if (attemptId && wasReserved && isCapturedMessageId(result.messageId)) {
        await settleAttempt(attemptId, 'released');
      }
      if (warnAfterSend && this._businessId) queueReplyWarning(this._businessId);
      return result;
    } catch (err) {
      if (pinDenied && err === pinDenied) {
        // No WhatsApp message POST occurred, even if document media preparation ran.
        if (attemptId && this._supabase) {
          try { await markFailed(this._supabase, attemptId); }
          catch { logger.warn('[SENDER] Zero-emission attempt marker could not be saved'); }
          if (wasReserved) await settleAttempt(attemptId, 'released');
        }
        throw err;
      }
      // A confidential operation can carry a handover code in its payload;
      // provider errors may echo payload fields. Preserve typed status/code for
      // health and outcome classification, and never log or return raw text.
      const safeError = operationFence
        ? err instanceof MetaApiError
          ? new MetaApiError('Operation-scoped Meta send rejected', err.httpStatus, err.metaErrorCode, err.metaErrorSubcode)
          : err instanceof WamidPersistenceError
            ? new WamidPersistenceError(err.attemptId, err.wamid, 'Operation-scoped acknowledgement unavailable')
            : new Error('Operation-scoped message outcome unverified')
        : err;
      reportFailure(safeError, { area: 'whatsapp_send', op: 'provider_send', businessId: this._businessId });
      // A left number has no health to judge (r5 §6.1): its failures are not counted.
      if (this.channel?.ownKey && this._supabase && !this.channel.retiredPass) {
        await noteOwnNumberSendFailure(this._supabase, { channelId: this.channel.id, storedKey: this.channel.ownKey, phone: params.recipientPhone, error: safeError });
      }
      if (attemptId && this._supabase) {
        if (err instanceof WamidPersistenceError) {
          // Message sent, WAMID persistence failed — already marked needs_reconciliation
        } else if (err instanceof Error && isAmbiguousTransportError(err)) {
          await markAmbiguous(this._supabase, attemptId);
          throw new AmbiguousSendError(operationFence ? 'Operation-scoped message outcome unverified' : err.message, attemptId);
        } else {
          await markFailed(this._supabase, attemptId);
          // #261: Release financial reservation on non-ambiguous provider failure
          if (wasReserved) {
            await settleAttempt(attemptId, 'released');
          }
        }
      }
      throw safeError;
    }
  }

  /** Own number: sends go out with the key stored now, or not at all. */
  private async useKeyStoredNow(channel: SenderChannel): Promise<void> {
    const { stored, wabaId } = channel.retiredPass
      ? await assertOwnNumberPass(this._supabase, channel.id, channel.shopId)
      : await assertOwnNumberLive(this._supabase, channel.id, channel.shopId);
    if (stored === channel.ownKey) return;
    const accessToken = channelAccessToken({ channel_type: 'dedicated', connection_method: 'embedded_signup', meta_access_token: stored });
    if (!accessToken) throw new GateBlockError('Own number has no usable key — zero Meta emission');
    this.cloud = new MetaCloudService({ accessToken, phoneNumberId: channel.phoneNumberId, wabaId });
    this.channel = { ...channel, ownKey: stored };
  }

  /** Read-only access to the current business identity for diagnostics/tests. */
  get boundBusinessId(): string { return this._businessId; }

  matchesTransport(channelId: string, businessId: string, credential: MetaCloudCredentials): boolean {
    return this.channel?.id === channelId && this._businessId === businessId && this.cloud.matchesCredentials(credential);
  }

  /**
   * Bind a resolved business identity to this sender.
   * Once bound, ALL sends (including platform-scoped) check the hard-stop guard.
   * Call this when BotService resolves/resumes/switches tenant.
   */
  bindBusiness(businessId: string): void {
    if (businessId) this._businessId = businessId;
  }

  /**
   * Explicitly transition to platform discovery scope (tenantless).
   * Clears the bound business so platform sends can proceed without
   * the business hard-stop guard. Used when BotService transitions
   * from a known tenant to neutral business discovery (switch_biz,
   * home command, session deactivation).
   *
   * NOT a generic guard bypass — after this, business-scoped sends
   * still fail closed on missing businessId. A new tenant must be
   * bound via bindBusiness() before business-scoped sends work.
   */
  enterPlatformDiscovery(): void {
    this._businessId = '';
  }

  // ── Platform-scoped sends (S-1 #256) ──
  // SCOPE-AWARE: if a business is bound, the guard is checked.
  // Only genuinely tenantless (_businessId='') skips the guard.

  async sendPlatformText(msg: { to: string; text: string }) {
    const result = await withRetry(async () => {
      return this.withAttemptAndGuard(
        () => this.cloud.sendText({ to: msg.to, text: msg.text }),
        { recipientPhone: msg.to },
        { platformScopeAllowed: true },
      );
    }, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendPlatformButtons(msg: { to: string; body: string; buttons: Array<{ id: string; title: string }>; footer?: string }) {
    const result = await withRetry(async () => {
      return this.withAttemptAndGuard(
        () => this.cloud.sendButtons({
          to: msg.to, bodyText: msg.body.slice(0, 1024),
          footerText: msg.footer ? msg.footer.slice(0, 60) : undefined,
          buttons: msg.buttons.map(b => ({ id: b.id, title: b.title.slice(0, 20) })),
        }),
        { recipientPhone: msg.to },
        { platformScopeAllowed: true },
      );
    }, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendPlatformList(msg: {
    to: string;
    title: string;
    body: string;
    buttonLabel: string;
    items: Array<{ title: string; description?: string; postbackText: string }>;
    footer?: string;
  }) {
    const truncatedTitle = msg.title.length > 24 ? msg.title.slice(0, 21) + '...' : msg.title;
    const truncatedBody = msg.body.slice(0, 1024);
    const truncatedButtonLabel = msg.buttonLabel.slice(0, 20);
    const sections = [{
      title: truncatedTitle,
      rows: msg.items.map(item => ({
        id: item.postbackText,
        title: item.title.length > 24 ? item.title.slice(0, 21) + '...' : item.title,
        description: item.description ? item.description.slice(0, 72) : item.description,
      })),
    }];

    const result = await withRetry(async () => {
      return this.withAttemptAndGuard(
        () => this.cloud.sendList({
          to: msg.to,
          headerText: truncatedTitle,
          bodyText: truncatedBody,
          footerText: msg.footer ? msg.footer.slice(0, 60) : undefined,
          buttonText: truncatedButtonLabel,
          sections,
        }),
        { recipientPhone: msg.to },
        { platformScopeAllowed: true },
      );
    }, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendPlatformTemplate(msg: {
    to: string;
    templateName: string;
    languageCode: string;
    templateParams: string[];
    messageCategory: 'marketing' | 'utility';
  }) {
    // A bound sender would make this a business send, billed to that business.
    if (this._businessId) throw new GateBlockError('Platform template send refused on a business-bound sender — zero Meta emission');
    const components = msg.templateParams.length
      ? [{ type: 'body' as const, parameters: msg.templateParams.map(p => ({ type: 'text' as const, text: p })) }]
      : [];
    const result = await this.withAttemptAndGuard(
      () => this.cloud.sendTemplate({ to: msg.to, templateName: msg.templateName, languageCode: msg.languageCode, components }),
      { recipientPhone: msg.to, messageCategory: msg.messageCategory, templateName: msg.templateName },
      { platformScopeAllowed: true },
    );
    return { success: true, messageId: result.messageId };
  }

  // ── Business-scoped sends — require business identity, fail-closed ──

  async sendText(msg: { to: string; text: string; noRetry?: boolean; transactionRef?: string; currentEmissionAllowed?: (attemptId?: string) => Promise<boolean>; messageCategory?: string; payingCustomer?: boolean; billingPurpose?: BillingPurpose }) {
    if (msg.transactionRef !== undefined && !msg.noRetry) throw new GateBlockError('Operation-scoped send requires noRetry');
    // #257 lifecycle: attempt → deadline → #256 guard → deadline → sending → emission
    const textCall = async () => {
      return this.withAttemptAndGuard(
        () => this.cloud.sendText({ to: msg.to, text: msg.text }),
        { recipientPhone: msg.to, messageCategory: msg.messageCategory, billingPurpose: msg.billingPurpose, transactionRef: msg.transactionRef },
        msg.currentEmissionAllowed
          ? { payingCustomer: msg.payingCustomer, currentEmissionAllowed: msg.currentEmissionAllowed }
          : msg.payingCustomer ? { payingCustomer: true } : undefined,
      );
    };
    const result = msg.noRetry ? await textCall() : await withRetry(textCall, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendList(msg: {
    to: string;
    title: string;
    body: string;
    buttonLabel: string;
    items: Array<{ title: string; description?: string; postbackText: string }>;
    sections?: Array<{
      title: string;
      items: Array<{ title: string; description?: string; postbackText: string }>;
    }>;
    footer?: string;
    messageCategory?: string;
    noRetry?: boolean;
    billingPurpose?: BillingPurpose;
  }) {
    // Enforce WhatsApp API limits: title 24 chars, body 1024 chars, buttonLabel 20 chars, item title 24 chars, item description 72 chars
    const truncatedTitle = msg.title.length > 24 ? msg.title.slice(0, 21) + '...' : msg.title;
    const truncatedBody = msg.body.slice(0, 1024);
    const truncatedButtonLabel = msg.buttonLabel.slice(0, 20);

    const sections = msg.sections
      ? msg.sections.map(s => ({
          title: s.title.length > 24 ? s.title.slice(0, 21) + '...' : s.title,
          rows: s.items.map(item => ({
            id: item.postbackText,
            title: item.title.length > 24 ? item.title.slice(0, 21) + '...' : item.title,
            description: item.description ? item.description.slice(0, 72) : item.description,
          })),
        }))
      : [{
          title: truncatedTitle,
          rows: msg.items.map(item => ({
            id: item.postbackText,
            title: item.title.length > 24 ? item.title.slice(0, 21) + '...' : item.title,
            description: item.description ? item.description.slice(0, 72) : item.description,
          })),
        }];

    const listCall = () => this.withAttemptAndGuard(() => this.cloud.sendList({
      to: msg.to,
      headerText: truncatedTitle,
      bodyText: truncatedBody,
      footerText: msg.footer ? msg.footer.slice(0, 60) : undefined,
      buttonText: truncatedButtonLabel,
      sections,
    }), { recipientPhone: msg.to, messageCategory: msg.messageCategory, billingPurpose: msg.billingPurpose });
    const result = msg.noRetry ? await listCall() : await withRetry(listCall, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendButtons(msg: {
    to: string;
    body: string;
    buttons: Array<{ id: string; title: string }>;
    footer?: string;
    messageCategory?: string;
    transactionRef?: string;
    currentEmissionAllowed?: (attemptId?: string) => Promise<boolean>;
    noRetry?: boolean;
    billingPurpose?: BillingPurpose;
  }) {
    if (msg.transactionRef !== undefined && !msg.noRetry) throw new GateBlockError('Operation-scoped send requires noRetry');
    const buttonsCall = async () => this.withAttemptAndGuard(() => this.cloud.sendButtons({
      to: msg.to,
      bodyText: msg.body.slice(0, 1024),
      footerText: msg.footer ? msg.footer.slice(0, 60) : undefined,
      buttons: msg.buttons.map(b => ({ id: b.id, title: b.title.slice(0, 20) })),
    }), { recipientPhone: msg.to, messageCategory: msg.messageCategory, billingPurpose: msg.billingPurpose, transactionRef: msg.transactionRef },
    { currentEmissionAllowed: msg.currentEmissionAllowed });
    const result = msg.noRetry ? await buttonsCall() : await withRetry(buttonsCall, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendImage(msg: { to: string; imageUrl: string; caption?: string; messageCategory?: string; noRetry?: boolean; billingPurpose?: BillingPurpose }) {
    const imageCall = async () => this.withAttemptAndGuard(
      () => this.cloud.sendImage({ to: msg.to, imageUrl: msg.imageUrl, caption: msg.caption }),
      { recipientPhone: msg.to, messageCategory: msg.messageCategory, billingPurpose: msg.billingPurpose },
    );
    const result = msg.noRetry ? await imageCall() : await withRetry(imageCall, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendDocument(msg: { to: string; documentUrl: string; filename: string; caption?: string; messageCategory?: string; noRetry?: boolean; billingPurpose?: BillingPurpose; currentEmissionAllowed?: (attemptId?: string) => Promise<boolean> }) {
    const documentCall = async () => this.withAttemptAndGuard(
      recheckBeforeMessage => this.cloud.sendDocument(
        { to: msg.to, documentUrl: msg.documentUrl, filename: msg.filename, caption: msg.caption },
        recheckBeforeMessage,
      ),
      { recipientPhone: msg.to, messageCategory: msg.messageCategory, billingPurpose: msg.billingPurpose },
      { currentEmissionAllowed: msg.currentEmissionAllowed },
    );
    const result = msg.noRetry ? await documentCall() : await withRetry(documentCall, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendAudio(msg: { to: string; audioUrl: string; messageCategory?: string; billingPurpose?: BillingPurpose }) {
    const result = await withRetry(async () => { return this.withAttemptAndGuard(() => this.cloud.sendAudio({ to: msg.to, audioUrl: msg.audioUrl }), { recipientPhone: msg.to, messageCategory: msg.messageCategory, billingPurpose: msg.billingPurpose }); }, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendTemplate(msg: {
    /** Notification queue only: report strictly proven zero-emission transient failures. */
    reportSafePreEmissionFailure?: boolean;
    to: string;
    templateName: string;
    /** Explicit provider locale; omitted callers retain the en_US provider default. */
    languageCode?: string;
    templateParams: string[];
    /** Parameters for an approved dynamic text header. */
    headerParams?: string[];
    /** Opt-in final authorization for an already pinned, one-attempt business send. */
    currentEmissionAllowed?: (attemptId?: string) => Promise<boolean>;
    transactionRef?: string;
    buttonParams?: string[];
    /** Quick-reply button payloads, in the template's button order. Not combined with buttonParams. */
    quickReplyPayloads?: string[];
    /** Skip automatic retry for delivery-critical sends where ambiguous outcomes must not produce duplicate provider POSTs */
    noRetry?: boolean;
    messageCategory?: string;
    /** Merchant alerts (#1193 S12): the config version, cost and currency that were checked; billing refuses if any changed. */
    configVersionId?: string;
    estimatedCostMinor?: number;
    currencyCode?: string;
    billingPurpose?: BillingPurpose;
  }) {
    const components: Array<{ type: 'header' | 'body' | 'button'; parameters: Array<{ type: 'text'; text: string } | { type: 'payload'; payload: string }>; sub_type?: string; index?: number }> = [];
    if (msg.headerParams?.length) {
      components.push({ type: 'header', parameters: msg.headerParams.map(text => ({ type: 'text', text })) });
    }
    components.push({
      type: 'body',
      parameters: msg.templateParams.map(text => ({ type: 'text', text })),
    });
    // Add button parameters (for URL buttons with dynamic suffix)
    if (msg.buttonParams?.length) {
      msg.buttonParams.forEach((param, index) => {
        components.push({ type: 'button' as const, sub_type: 'url', index, parameters: [{ type: 'text' as const, text: param }] });
      });
    }
    // Quick-reply payloads come back in the inbound webhook as msg.button.payload.
    msg.quickReplyPayloads?.forEach((payload, index) => {
      components.push({ type: 'button' as const, sub_type: 'quick_reply', index, parameters: [{ type: 'payload' as const, payload }] });
    });
    if (msg.transactionRef !== undefined && !msg.noRetry) throw new GateBlockError('Operation-scoped send requires noRetry');
    const templateCall = async () => {
      return this.withAttemptAndGuard(
        () => this.cloud.sendTemplate({ to: msg.to, templateName: msg.templateName, languageCode: msg.languageCode, components }),
        { recipientPhone: msg.to, templateName: msg.templateName, messageCategory: msg.messageCategory, configVersionId: msg.configVersionId, estimatedCostMinor: msg.estimatedCostMinor, currencyCode: msg.currencyCode, billingPurpose: msg.billingPurpose, transactionRef: msg.transactionRef },
        {reportSafePreEmissionFailure: msg.reportSafePreEmissionFailure, currentEmissionAllowed: msg.currentEmissionAllowed},
      );
    };
    const result = msg.noRetry ? await templateCall() : await withRetry(templateCall, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendFlow(msg: { noRetry?: boolean; to: string; bodyText: string; flowId: string; flowCta: string; screen: string; flowToken?: string; data?: Record<string, unknown>; messageCategory?: string }) {
    const attempt = () => this.withAttemptAndGuard(() => this.cloud.sendFlow(msg), { recipientPhone: msg.to, messageCategory: msg.messageCategory });
    const result = msg.noRetry ? await attempt() : await withRetry(attempt, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendReaction(msg: { to: string; messageId: string; emoji: string; messageCategory?: string }) {
    const result = await withRetry(async () => { return this.withAttemptAndGuard(() => this.cloud.sendReaction(msg), { recipientPhone: msg.to, messageCategory: msg.messageCategory }); }, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendLocation(msg: { to: string; latitude: number; longitude: number; name?: string; address?: string; messageCategory?: string }) {
    const result = await withRetry(async () => { return this.withAttemptAndGuard(() => this.cloud.sendLocation(msg), { recipientPhone: msg.to, messageCategory: msg.messageCategory }); }, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendProduct(msg: { to: string; catalogId: string; productRetailerId: string; body?: string; footer?: string; messageCategory?: string }) {
    const result = await withRetry(async () => { return this.withAttemptAndGuard(() => this.cloud.sendProduct({ to: msg.to, catalogId: msg.catalogId, productId: msg.productRetailerId, body: msg.body, footer: msg.footer }), { recipientPhone: msg.to, messageCategory: msg.messageCategory }); }, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }

  async sendProductList(msg: { to: string; catalogId: string; header: string; body: string; footer?: string; sections: Array<{ title: string; productRetailerIds: string[] }>; messageCategory?: string }) {
    const result = await withRetry(async () => { return this.withAttemptAndGuard(() => this.cloud.sendProductList({ to: msg.to, catalogId: msg.catalogId, headerText: msg.header, bodyText: msg.body, footerText: msg.footer, sections: msg.sections.map(s => ({ title: s.title, productIds: s.productRetailerIds })) }), { recipientPhone: msg.to, messageCategory: msg.messageCategory }); }, 2, 1000, this.beforeEachAttempt);
    return { success: true, messageId: result.messageId };
  }
}
