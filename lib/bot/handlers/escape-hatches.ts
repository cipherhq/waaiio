import { LEGACY_BUSINESS_FIELDS } from '@/lib/supabase/business-projection';
import type { BotSession, BotContext } from '../bot-types';
import {
  normalizeInboundCommand,
  recognizeNavigationCommand,
  type NavigationCommand,
} from '../inbound-command-normalization';
import { handleCorrectionReentry } from './correction-reentry';
import { getFlowCopy, fillFlowCopy } from '../flows/flow-localization';
import { clearBookingPromo, clearOrderPromo, isPromoEntryPostback, resolvePromoEntryPostback } from '../flows/shared/checkout-promo-navigation';
import { logger } from '@/lib/logger';
import { deriveReentryProvenance } from '../reentry-context';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Safely clean up pending reservations when abandoning a conversational flow.
 * Uses authoritative cancellation RPCs that handle slot release, stock restoration,
 * promo reservation release, payment-state fencing, and ownership verification.
 *
 * NEVER bypasses these authorities with direct status writes.
 *
 * Returns false if any RPC call fails (caller should not tell customer cancellation succeeded).
 */
/** What safeFlowCleanup really cancelled. */
export interface FlowCleanupReport { cancelledOrderId?: string; cancelledBookingId?: string }

export async function safeFlowCleanup(
  supabase: SupabaseClient,
  sessionData: Record<string, unknown>,
  userId: string | null,
  /** Filled with what this call really cancelled (RPC said cancelled=true), so a
   *  customer's own typed "cancel" can fire the cancel automation (Owner Q3). */
  report?: FlowCleanupReport,
): Promise<boolean> {
  let ok = true;

  if (sessionData.booking_id) {
    // Atomic pending-only cancellation via M471 RPC.
    // The RPC locks the booking row with FOR UPDATE, checks status = 'pending',
    // verifies ownership, then delegates to cancel_booking_with_release for
    // canonical resource release. Confirmed bookings are atomically preserved.
    const { data: result, error } = await supabase.rpc('cancel_pending_booking_for_navigation', {
      p_booking_id: sessionData.booking_id as string,
      p_expected_user_id: userId || '00000000-0000-0000-0000-000000000000',
    });
    if (error) {
      logger.error('[NAV-CLEANUP] cancel_pending_booking_for_navigation RPC failed', { bookingId: sessionData.booking_id, error: error.message });
      ok = false;
    } else if (result === null || result === undefined) {
      // Unexpected NULL response — treat as failure, preserve session
      logger.error('[NAV-CLEANUP] cancel_pending_booking_for_navigation returned null', { bookingId: sessionData.booking_id });
      ok = false;
    } else if (result.cancelled) {
      if (report) report.cancelledBookingId = sessionData.booking_id as string;
    } else if (!result.cancelled) {
      const reason = result.reason as string;
      // Safe terminal outcomes: entity is paid or already in a non-pending state.
      // These are expected and mean the entity is correctly preserved.
      const safeReasons = ['has_successful_payment', 'not_pending'];
      if (safeReasons.includes(reason)) {
        logger.info('[NAV-CLEANUP] booking preserved during navigation', { bookingId: sessionData.booking_id, reason, status: result.status });
      } else {
        // not_owner, not_found, missing_params, or unknown — something unexpected.
        // Treat as cleanup failure to preserve the session.
        logger.error('[NAV-CLEANUP] booking cleanup uncertain', { bookingId: sessionData.booking_id, reason });
        ok = false;
      }
    }
  }

  if (sessionData.order_id) {
    const { data: result, error } = await supabase.rpc('cancel_order_immediate', {
      p_order_id: sessionData.order_id as string,
      p_reason: 'customer_cancel',
    });
    if (error) {
      logger.error('[NAV-CLEANUP] cancel_order_immediate RPC failed', { orderId: sessionData.order_id, error: error.message });
      ok = false;
    } else if (result === null || result === undefined) {
      logger.error('[NAV-CLEANUP] cancel_order_immediate returned null', { orderId: sessionData.order_id });
      ok = false;
    } else if (result.cancelled) {
      if (report) report.cancelledOrderId = sessionData.order_id as string;
    } else if (!result.cancelled) {
      const reason = result.reason as string;
      // cancel_order_immediate returns 'not_found' or 'has_successful_payment'
      // or the order's current status (e.g. 'confirmed','processing','delivered','cancelled').
      // 'not_found' means session references a missing order — uncertain, fail safe.
      if (reason === 'not_found') {
        logger.error('[NAV-CLEANUP] order cleanup uncertain', { orderId: sessionData.order_id, reason });
        ok = false;
      } else {
        // has_successful_payment or non-pending status — order is in a known safe state
        logger.info('[NAV-CLEANUP] order preserved during navigation', { orderId: sessionData.order_id, reason });
      }
    }
  }

  // Cancel pending property reservations via M471 atomic RPC.
  // The RPC locks the reservation, checks status=pending, verifies ownership,
  // and fences successful payments — same pattern as bookings.
  if (sessionData.reservation_id) {
    const { data: resResult, error: resErr } = await supabase.rpc('cancel_pending_reservation_for_navigation', {
      p_reservation_id: sessionData.reservation_id as string,
      p_expected_user_id: userId || '00000000-0000-0000-0000-000000000000',
    });
    if (resErr) {
      logger.error('[NAV-CLEANUP] cancel_pending_reservation_for_navigation RPC failed', { reservationId: sessionData.reservation_id, error: resErr.message });
      ok = false;
    } else if (resResult === null || resResult === undefined) {
      logger.error('[NAV-CLEANUP] reservation RPC returned null', { reservationId: sessionData.reservation_id });
      ok = false;
    } else if (!resResult.cancelled) {
      const reason = resResult.reason as string;
      const safeReasons = ['has_successful_payment', 'not_pending'];
      if (safeReasons.includes(reason)) {
        logger.info('[NAV-CLEANUP] reservation preserved during navigation', { reservationId: sessionData.reservation_id, reason, status: resResult.status });
      } else {
        logger.error('[NAV-CLEANUP] reservation cleanup uncertain', { reservationId: sessionData.reservation_id, reason });
        ok = false;
      }
    }
  }

  // Cancel pending bank transfers (simple status write — no inventory/slot/payment authority needed)
  if (sessionData.bank_transfer_reference) {
    const { error: transferErr } = await supabase.from('pending_transfers')
      .update({ status: 'cancelled' })
      .eq('reference_code', sessionData.bank_transfer_reference as string)
      .eq('status', 'pending');
    if (transferErr) {
      logger.error('[NAV-CLEANUP] pending_transfers cancel failed', { ref: sessionData.bank_transfer_reference, error: transferErr.message });
      ok = false;
    }
  }

  return ok;
}

type TestableCommandPattern = { test(value: string): boolean };

function commandPattern(command: NavigationCommand): TestableCommandPattern {
  return { test: (value: string) => recognizeNavigationCommand(value) === command };
}

// ── Navigation commands: deterministic, exact/anchored, never overridable ──
// Keep the historical exported .test() surface so existing callers do not need
// to own language normalization or command aliases.
export const CANCEL_PATTERN = commandPattern('cancel');
export const EXIT_PATTERNS = [commandPattern('exit')];
export const MENU_PATTERNS = [commandPattern('menu'), commandPattern('restart')];
export const HOME_PATTERN = commandPattern('home');
export const BACK_PATTERNS = [commandPattern('back')];
// Combined for legacy checks — excludes "back" (handled in executor) and "menu"/"home" (handled separately)
export const ESCAPE_HATCH_PATTERNS = [
  CANCEL_PATTERN,
  ...EXIT_PATTERNS,
  ...MENU_PATTERNS,
];

/**
 * Handle escape hatch commands: back/cancel, menu/restart, exit/quit/stop.
 * Recognition is multilingual, but existing transition owners retain side effects.
 */
export async function handleEscapeHatch(
  ctx: BotContext,
  from: string,
  session: BotSession,
  text: string,
  messageType: string,
  destinationPhone: string | undefined,
  step: string,
  sendText: (to: string, text: string) => Promise<void>,
  deactivateSession: (sessionId: string) => Promise<void>,
  handleMessage: (from: string, text: string, type: string, dest?: string, bizId?: string, mediaUrl?: string, messageId?: string, provenance?: string, pickerSelection?: { id?: string; version?: number; conversationVersion: number; businessId: string }, internalRestart?: boolean) => Promise<void>,
  /** Copy language, or a resolver for it. A resolver runs only when an exit reply needs the language. */
  lang?: string | (() => Promise<string>),
): Promise<{ handled: boolean }> {
  const { supabase, messageSender, flowExecutor, intelligence } = ctx;
  let resolvedLang: string | undefined;
  const copyLang = async (): Promise<string> => {
    if (resolvedLang === undefined) resolvedLang = (typeof lang === 'function' ? await lang() : lang) || 'en';
    return resolvedLang;
  };

  const isChatMode = step === 'chat_handoff' || step === 'chat_start';
  const isBookingMgmt = step === 'my_bookings' || step === 'modify_booking' || step === 'my_orders' || step === 'order_detail' || step === 'list_subscriptions' || step === 'loyalty_menu' || step === 'invoice_list';
  const trimmedText = text.trim();
  const normalizedText = normalizeInboundCommand(trimmedText);
  const promoEntryTap = isPromoEntryPostback(trimmedText, messageType);
  const promoEntryAction = promoEntryTap ? resolvePromoEntryPostback(session, trimmedText, messageType) : null;
  if (promoEntryTap && promoEntryAction !== 'back') {
    // Continue is validated by the checkout. Stale or typed machine IDs must not
    // fall through to another step or be treated as a customer-supplied code.
    return { handled: promoEntryAction !== 'continue' };
  }
  const navigationCommand = promoEntryAction === 'back' ? 'back' : recognizeNavigationCommand(trimmedText);

  // English "help" is owned by BotService immediately before this handler.
  // Canonicalize multilingual aliases back into that same owner rather than
  // duplicating help behavior here.
  if (navigationCommand === 'help' && normalizedText !== 'help') {
    await handleMessage(from, 'help', messageType, destinationPhone);
    return { handled: true };
  }

  // Slice 2 correction re-entry: this is only wiring. The deterministic parser
  // proposes a target, CAS persists the rewind, and the existing FlowExecutor
  // retains all validation/availability/stock authority. Chat/free-text handoff
  // remains untouched.
  if (!isChatMode) {
    const correctionReentry = await handleCorrectionReentry(ctx, from, session, trimmedText);
    if (correctionReentry.handled) return correctionReentry;
  }

  // "cancel" = safely abandon the flow and return to business menu (Owner decision 2026-10-25).
  // "back" = go back one step in the flow.
  const isCancel = navigationCommand === 'cancel';
  const isBack = navigationCommand === 'back';
  const isCancelOrBack = isCancel || isBack;
  const isExitWord = navigationCommand === 'exit';
  const isMenuWord = navigationCommand === 'menu' || navigationCommand === 'restart';
  const isEscapeHatch = isCancelOrBack || isExitWord || isMenuWord;

  // ── 3 SIMPLE COMMANDS: back/cancel, menu, exit ──

  // "back" or "cancel" in booking management → go back to My Account menu
  if (isCancelOrBack && isBookingMgmt && !isChatMode) {
    // Route back to My Account menu (not restart completely) — use CAS to prevent stale overwrite
    const newData: Record<string, unknown> = { ...session.session_data, active_capability: 'my_account' };
    // Clear any pending language confirmation so it doesn't trap the next input
    // after navigation completes (the executor receives '' and skips the pending handler).
    delete newData._pending_language_switch;
    const { data: casResult } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id,
      p_expected_version: session.version ?? 0,
      p_current_step: 'my_account_menu',
      p_session_data: newData,
    });
    if (!casResult?.success) return { handled: true }; // stale — silently exit
    session.current_step = 'my_account_menu';
    session.session_data = newData;
    session.version = casResult.version;
    // Load business context if available
    let biz = null;
    if (session.business_id) {
      const { data } = await supabase
        .from('businesses')
        .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway')
        .eq('id', session.business_id).single();
      biz = data;
    }
    await flowExecutor.execute(from, '', session, biz);
    return { handled: true };
  }

  // "back" in flow steps → existing executor remains the owner.
  // "cancel" → safely abandon the current flow and return to business menu.

  if (isEscapeHatch && (session.business_id || isBookingMgmt) && !isChatMode) {
    intelligence.resetAbuse(from);

    // ── "cancel" → safely abandon flow and return to business menu ──
    if (isCancel && session.business_id) {
      const bizId = session.business_id;
      // ACC-204: Preserve business provenance — prevents trust laundering via cancel
      const cancelProvenance = deriveReentryProvenance(session.session_data?.biz_resolution as string | undefined);
      const cancelReport: FlowCleanupReport = {};
      const cleanupOk = await safeFlowCleanup(supabase, session.session_data || {}, session.user_id, cancelReport);

      if (!cleanupOk) {
        const lang = session.session_data?._detected_language as string || 'en';
        await messageSender.sendText({
          to: from,
          text: getFlowCopy(lang, 'nav.cancel_retry'),
        });
        return { handled: true };
      }

      await deactivateSession(session.id);
      await handleMessage(from, 'Hi', messageType, destinationPhone, bizId, undefined, undefined, cancelProvenance, undefined, true);
      // The customer typed "cancel": Order/Booking Cancelled + After Cancellation for what it
      // really cancelled (Owner Q3: a person cancelling fires). After the bot's own reply.
      const { firePersonCancelAutomation } = await import('@/lib/bot/automation/booking-cancel-automation');
      await firePersonCancelAutomation(supabase, bizId, (session.session_data?.business_name as string) || '', cancelReport,
        async (to, txt) => { await messageSender.sendText({ to, text: txt }); });
      return { handled: true };
    }

    // ── "menu" / "restart" / "start over" → restart current business menu ──
    if (isMenuWord && session.business_id) {
      const bizId = session.business_id;
      const menuProvenance = deriveReentryProvenance(session.session_data?.biz_resolution as string | undefined);
      const menuCleanupOk = await safeFlowCleanup(supabase, session.session_data || {}, session.user_id);
      if (!menuCleanupOk) {
        const lang = session.session_data?._detected_language as string || 'en';
        await messageSender.sendText({
          to: from,
          text: getFlowCopy(lang, 'nav.cancel_retry'),
        });
        return { handled: true };
      }
      await deactivateSession(session.id);
      await handleMessage(from, 'Hi', messageType, destinationPhone, bizId, undefined, undefined, menuProvenance, undefined, true);
      return { handled: true };
    }

    // ── "back" → go back one step ──
    if (isBack) {
      // For free-text steps (enter_amount, collect_name, etc.), the executor
      // won't intercept back/cancel. Handle it here instead.
      const FREE_TEXT_STEPS = ['collect_name', 'collect_other_name', 'collect_email', 'special_requests', 'review_text', 'enter_amount', 'collect_address', 'queue_collect_name', 'collect_pickup_address', 'collect_dropoff_address', 'collect_package_description', 'collect_venue', 'enter_promo_code'];
      if (FREE_TEXT_STEPS.includes(step)) {
        const history = (session.session_data._step_history as string[]) || [];
        if (history.length >= 2) {
          history.pop();
          const prevStep = history[history.length - 1];
          const newData: Record<string, unknown> = { ...session.session_data, _step_history: history };
          if (step === 'enter_promo_code') {
            clearOrderPromo(newData);
            clearBookingPromo(newData);
          }
          // Clear any pending language confirmation so it doesn't trap the next input
          // after navigation completes (the executor receives '' and skips the pending handler).
          delete newData._pending_language_switch;
          const { data: casResult } = await supabase.rpc('update_session_cas', {
            p_session_id: session.id,
            p_expected_version: session.version ?? 0,
            p_current_step: prevStep,
            p_session_data: newData,
          });
          if (!casResult?.success) return { handled: true }; // stale — silently exit
          session.session_data = newData;
          session.current_step = prevStep;
          session.version = casResult.version;
          const biz = session.business_id
            ? (await supabase.from('businesses').select(LEGACY_BUSINESS_FIELDS).eq('id', session.business_id).single()).data
            : null;
          if (biz) {
            await flowExecutor.execute(from, '', session as unknown as BotSession, biz);
          }
          return { handled: true };
        }
        // No history — restart menu
        if (session.business_id) {
          await deactivateSession(session.id);
          await handleMessage(from, 'Hi', messageType, destinationPhone, session.business_id, undefined, undefined, undefined, undefined, true);
          return { handled: true };
        }
      }
      // Non-free-text steps: if at beginning (select_capability/greeting), show options instead of dead-end
      const earlySteps = ['select_capability', 'greeting', 'post_completion'];
      if (earlySteps.includes(step) && session.business_id) {
        const { data: biz } = await supabase.from('businesses').select('name').eq('id', session.business_id).single();
        await deactivateSession(session.id);
        const cl = await copyLang();
        const exitBody = biz?.name
          ? fillFlowCopy(cl, 'nav.exit_what_next', { businessName: biz.name })
          : getFlowCopy(cl, 'nav.exit_fallback');
        await messageSender.sendButtons({
          to: from,
          body: exitBody,
          buttons: [
            { id: 'go_back_biz', title: getFlowCopy(cl, 'nav.back_to_menu') },
            { id: 'switch_biz', title: getFlowCopy(cl, 'nav.switch_business') },
          ],
        });
        return { handled: true };
      }

      // Preserve the FlowExecutor as owner of ordinary step-history navigation.
      // Existing English forms fall through unchanged. Multilingual aliases are
      // converted to the canonical English command the executor already owns.
      const legacyExecutorWords = new Set(['back', 'go back', 'previous']);
      if (!legacyExecutorWords.has(normalizedText) && session.business_id) {
        const { data: biz } = await supabase
          .from('businesses')
          .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, country_code, payment_gateway')
          .eq('id', session.business_id)
          .single();
        if (biz) {
          await flowExecutor.execute(
            from,
            'back',
            session as unknown as BotSession,
            biz,
          );
          return { handled: true };
        }
      }
      // Existing English non-free-text steps fall through to executor unchanged.
    }

    // ── "exit" / "quit" / "stop" → leave business ──
    if (isExitWord) {
      const exitCleanupOk = await safeFlowCleanup(supabase, session.session_data || {}, session.user_id);
      if (!exitCleanupOk) {
        const lang = session.session_data?._detected_language as string || 'en';
        await messageSender.sendText({
          to: from,
          text: getFlowCopy(lang, 'nav.cancel_retry'),
        });
        return { handled: true };
      }
      await deactivateSession(session.id);

      // Find the business — from session or from history
      let escBizId = session.business_id;
      if (!escBizId) {
        const { data: lastSess } = await supabase
          .from('bot_sessions')
          .select('business_id')
          .eq('whatsapp_number', from)
          .not('business_id', 'is', null)
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        escBizId = lastSess?.business_id || null;
      }

      // Always show clear options — never dead-end text
      if (escBizId) {
        const { data: escBiz } = await supabase.from('businesses').select('name').eq('id', escBizId).single();
        const cl = await copyLang();
        const exitBody = escBiz?.name
          ? fillFlowCopy(cl, 'nav.exit_what_next', { businessName: escBiz.name })
          : getFlowCopy(cl, 'nav.exit_fallback');
        await messageSender.sendButtons({
          to: from,
          body: exitBody,
          buttons: [
            { id: 'go_back_biz', title: getFlowCopy(cl, 'nav.back_to_menu') },
            { id: 'switch_biz', title: getFlowCopy(cl, 'nav.switch_business') },
          ],
        });
      } else {
        // No business found at all — guide them
        await sendText(from, getFlowCopy(await copyLang(), 'nav.no_business_guide'));
      }
      return { handled: true };
    }
  }

  return { handled: false };
}
