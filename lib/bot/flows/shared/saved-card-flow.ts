/**
 * Shared saved-card flow helpers for #268 message optimization.
 *
 * Provides reusable saved-card offer, PIN verification, and charge logic
 * that any paid flow can consume via the provider-neutral SavedPaymentAdapter.
 * No provider-specific tokens (authorization_code, etc.) are exposed.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { FlowContext, PromptMessage, ValidationResult } from '../types';
import { savedPaymentAdapter } from '@/lib/payments/saved-payment-adapter';
import type { SavedPaymentDisplay, ChargeOutcome } from '@/lib/payments/saved-payment-adapter';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { getFlowCopy, fillFlowCopy } from '@/lib/bot/flows/flow-localization';
import { logger } from '@/lib/logger';
import { customerFeeMessageLines } from '@/lib/payments/customerFeeDisplay';
import { CUSTOMER_FEE_TOTAL_CHANGED } from '@/lib/payments/customerFeeLabels';

/** Validate currency_code: non-empty, 3 uppercase letters (ISO 4217 canonical form) */
function isValidCurrencyCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Z]{3}$/.test(code);
}

/**
 * Resolve authoritative currency code from the countries table.
 * Uses the request Supabase client — no dependency on module-global cache.
 * Fails closed on DB error, missing/inactive country, or malformed currency.
 */
export async function resolveAuthoritativeCurrency(
  supabase: SupabaseClient,
  countryCode: string,
): Promise<string | null> {
  try {
    const { data: countryRow, error: countryErr } = await supabase
      .from('countries')
      .select('currency_code')
      .eq('code', countryCode)
      .eq('is_active', true)
      .maybeSingle();

    if (countryErr) {
      logger.error('[SAVED-CARD] Country currency lookup failed — fail closed', { countryCode, countryErr });
      return null;
    }
    if (!countryRow) {
      logger.error('[SAVED-CARD] Country not found or inactive — fail closed', { countryCode });
      return null;
    }
    if (!isValidCurrencyCode(countryRow.currency_code)) {
      logger.error('[SAVED-CARD] Country has invalid currency_code — fail closed', { countryCode, currency: countryRow.currency_code });
      return null;
    }
    return countryRow.currency_code;
  } catch (err) {
    logger.error('[SAVED-CARD] Country resolution threw — fail closed', { countryCode, err });
    return null;
  }
}

/** What a saved-card offer is for, so its payment fee preview applies the same rules as the charge. */
export interface SavedCardFeeContext {
  transactionCategory: string;
  entity?: { bookingId?: string; orderId?: string; invoiceId?: string };
}

/**
 * The total a saved-card offer shows, payment fee included, and the fee lines to put above the
 * question (F15). Worked out by the same resolver the charge uses, with the same kind and sale.
 *
 * The total is kept in the session as `_saved_card_total` and sent with the charge, which refuses a
 * different total (F17). With no line (every offer today) the total is the sale amount and there
 * are no lines, so the offer reads exactly as before.
 */
export async function previewSavedCardTotal(
  ctx: FlowContext,
  amount: number,
  fee: SavedCardFeeContext,
): Promise<{ total: number; lines: string[] }> {
  let total = amount;
  let lines: string[] = [];
  if (ctx.business) {
    // A preview that cannot be worked out shows the plain offer. That is safe: the charge works the
    // line out again and refuses any total other than the one shown here (F17), so the worst case
    // is the customer being sent a payment link that states the fee.
    try {
      const { resolveCustomerFeeForPayment } = await import('@/lib/payments/customerFeeWriter');
      const line = await resolveCustomerFeeForPayment(ctx.supabase, {
        businessId: ctx.business.id,
        goodsMajor: amount,
        transactionCategory: fee.transactionCategory,
        entity: fee.entity,
      });
      if (line.fee != null) {
        total = Math.round((amount + line.fee) * 100) / 100;
        const cc = (ctx.business.country_code || 'NG') as CountryCode;
        lines = customerFeeMessageLines(ctx.copyLang, { goods: amount, fee: line.fee, total }, (n) => formatCurrency(n, cc));
      }
    } catch (err) {
      logger.warn('[SAVED-CARD] Payment fee preview failed — plain offer shown', { err });
      total = amount;
      lines = [];
    }
  }
  ctx.session.session_data._saved_card_total = total;
  return { total, lines };
}

/** The total the customer agreed to in the saved-card offer, if one was shown (F17). */
export function savedCardShownTotal(ctx: FlowContext): number | undefined {
  const t = ctx.session.session_data._saved_card_total;
  return typeof t === 'number' && Number.isFinite(t) ? t : undefined;
}

/**
 * Check for a saved payment method and build the offer prompt.
 * Returns null if no saved method is available or _skip_saved_card is set.
 */
export async function buildSavedCardOffer(
  ctx: FlowContext,
  amount: number,
  fee: SavedCardFeeContext,
): Promise<{ display: SavedPaymentDisplay; prompt: PromptMessage } | null> {
  if (!ctx.business) return null;
  const d = ctx.session.session_data;
  if (d._skip_saved_card) return null;
  // #393: Prevent duplicate offer when PIN entry is in progress.
  // When validate() sends the PIN prompt and next() re-enters the same step,
  // prompt() must not re-emit the saved-card offer.
  if (d._awaiting_card_pin) return null;

  const methods = await savedPaymentAdapter.getSavedMethods(
    ctx.supabase, ctx.business.id, ctx.from,
  );
  if (methods.length === 0) return null;

  const display = methods[0];
  const cc = (ctx.business.country_code || 'NG') as CountryCode;
  // F15: with a payment fee, the fee and total to pay go above the question, and the question
  // names the total the card will be charged. With none the offer is unchanged.
  const { total, lines: feeLines } = await previewSavedCardTotal(ctx, amount, fee);
  const question = fillFlowCopy(ctx.copyLang, 'savedcard.pay_with_saved', { amount: formatCurrency(total, cc), cardLabel: display.displayLabel });

  return {
    display,
    prompt: {
      type: 'buttons',
      body: feeLines.length > 0 ? `${feeLines.join('\n')}\n\n${question}` : question,
      buttons: [
        { id: 'pay_saved', title: fillFlowCopy(ctx.copyLang, 'savedcard.pay_with_last4', { last4: display.last4 || 'card' }) },
        { id: 'pay_new', title: getFlowCopy(ctx.copyLang, 'savedcard.use_different') },
        { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
      ],
    },
  };
}

/**
 * Handle saved-card validation input within a flow step.
 * Call this at the TOP of a process step's validate() when saved-card is active.
 * Returns a ValidationResult if handled, or null if the input is not saved-card related.
 */
export async function handleSavedCardInput(
  input: string,
  ctx: FlowContext,
  opts: {
    amount: number;
    reference: string;
    entityId: { bookingId?: string; orderId?: string; reservationId?: string; invoiceId?: string; campaignId?: string };
    transactionCategory: string;
    donorName?: string | null;
  },
): Promise<ValidationResult | null> {
  const d = ctx.session.session_data;
  const action = input.toLowerCase().trim();

  // ── "Pay with saved card" button ──
  if (action === 'pay_saved') {
    // #393 R1: Duplicate/replayed pay_saved while already awaiting PIN must be
    // idempotent — no requiresPin(), no re-sent PIN challenge, no provider side effect.
    if (d._awaiting_card_pin) {
      return { valid: true };
    }

    const methodId = d._saved_method_id as string;
    if (!methodId || !ctx.business) {
      return { valid: true, data: { _skip_saved_card: true } };
    }

    const pinStatus = await savedPaymentAdapter.requiresPin(
      ctx.supabase, methodId, ctx.business.id, ctx.from,
    );

    if (pinStatus.required) {
      if (pinStatus.locked) {
        await ctx.sender.sendText({
          to: ctx.from,
          text: await ctx.t('🔒 This card is locked due to too many wrong PIN attempts. Type *remove card* to delete it and save again.'),
        });
        return { valid: true, data: { _skip_saved_card: true } };
      }
      await ctx.sender.sendText({
        to: ctx.from,
        text: await ctx.t('🔒 Enter your *4-digit Waaiio PIN* (not your bank/ATM PIN) to confirm payment.\n\nFor privacy, you can delete your PIN message from this chat after sending it.'),
      });
      return { valid: true, data: { _awaiting_card_pin: true, _saved_method_id: methodId } };
    }

    // No PIN — charge directly
    return await chargeSavedCard(ctx, methodId, opts);
  }

  // ── PIN verification ──
  if (d._awaiting_card_pin && /^\d{4}$/.test(action)) {
    const methodId = d._saved_method_id as string;
    if (!methodId || !ctx.business) {
      return { valid: true, data: { _skip_saved_card: true, _awaiting_card_pin: false } };
    }

    const pinResult = await savedPaymentAdapter.verifyPin(
      ctx.supabase, methodId, ctx.business.id, ctx.from, action,
    );

    if (!pinResult.valid) {
      if (pinResult.locked) {
        await ctx.sender.sendText({
          to: ctx.from,
          text: await ctx.t('🔒 Too many wrong attempts. Card locked for 30 minutes. Type *remove card* to delete and re-save.'),
        });
        return { valid: true, data: { _skip_saved_card: true, _awaiting_card_pin: false } };
      }
      await ctx.sender.sendText({
        to: ctx.from,
        text: await ctx.t(`⚠️ Wrong PIN. ${pinResult.attemptsRemaining} attempt${pinResult.attemptsRemaining !== 1 ? 's' : ''} remaining.\n🔐 Try again:`),
      });
      return { valid: false };
    }

    // PIN correct — charge
    return await chargeSavedCard(ctx, methodId, { ...opts, clearPin: true });
  }

  // ── Awaiting PIN but non-digit input ──
  if (d._awaiting_card_pin) {
    if (action === 'cancel' || action === 'go_back') {
      // R3-B1: PIN-stage cancel = full transaction cancel, not pay-new fallback
      return { valid: true, data: { _saved_card_cancelled: true, _awaiting_card_pin: false } };
    }
    // Allow switching to a different card without cancelling the transaction
    if (action === 'pay_new') {
      return { valid: true, data: { _skip_saved_card: true, _awaiting_card_pin: false } };
    }
    await ctx.sender.sendText({
      to: ctx.from,
      text: await ctx.t('Please enter your *4-digit Waaiio PIN* or type *cancel*:'),
    });
    return { valid: false };
  }

  // ── "Use different card" button ──
  if (action === 'pay_new') {
    return { valid: true, data: { _skip_saved_card: true } };
  }

  // ── Cancel from saved-card offer (Blocker 5) ──
  if (action === 'cancel' || action === 'go_back') {
    return { valid: true, data: { _skip_saved_card: true, _saved_card_cancelled: true } };
  }

  // Not a saved-card input — let the flow handle it
  return null;
}

export function getSavedCardInboundChannel(ctx: FlowContext): string | null {
  const channelId = ctx.session.session_data._inbound_channel_id;
  return typeof channelId === 'string' && channelId.trim() ? channelId : null;
}

async function chargeSavedCard(
  ctx: FlowContext,
  methodId: string,
  opts: {
    amount: number;
    reference: string;
    entityId: { bookingId?: string; orderId?: string; reservationId?: string; invoiceId?: string; campaignId?: string };
    transactionCategory: string;
    donorName?: string | null;
    clearPin?: boolean;
  },
): Promise<ValidationResult> {
  // #382 / #219 hard stop: a WhatsApp-origin saved-card charge must have the
  // exact inbound channel before any payment row/provider side effect occurs.
  const inboundChannelId = getSavedCardInboundChannel(ctx);
  if (!inboundChannelId) {
    logger.warn('[SAVED-CARD] WhatsApp-origin charge blocked — no inbound channel');
    return {
      valid: false,
      errorMessage: getFlowCopy(ctx.copyLang, 'payment.process_error'),
    };
  }

  const cc = (ctx.business?.country_code || 'NG');

  // Resolve currency authoritatively from DB — no module-global cache dependency.
  // Fail closed: no provider dispatch or payment INSERT on resolution failure.
  const currency = await resolveAuthoritativeCurrency(ctx.supabase, cc);
  if (!currency) {
    // Transient failure. Keep _awaiting_card_pin=true (already in session).
    // Executor re-prompts; user enters PIN again on retry (no attempt penalty:
    // correct PIN resets pin_attempts to 0). No session mutation needed.
    return {
      valid: false,
      errorMessage: getFlowCopy(ctx.copyLang, 'payment.currency_error'),
    };
  }

  // Use the stored authorization_email from the saved method (not session email).
  // The adapter resolves the email from the saved_payment_methods row.
  // If authorization_email is missing (legacy card), the adapter declines safely.
  const result: ChargeOutcome = await savedPaymentAdapter.chargeSavedMethod(ctx.supabase, {
    methodId,
    customerPhone: ctx.from,
    amount: opts.amount,
    currency,
    email: '', // Adapter overrides with authorization_email from saved method
    reference: opts.reference,
    businessId: ctx.business!.id,
    ...opts.entityId,
    transactionCategory: opts.transactionCategory,
    donorName: opts.donorName,
    inboundChannelId,
    confirmationOrigin: 'whatsapp',
    // F17: the total the offer showed; the charge refuses a different one.
    expectedTotal: savedCardShownTotal(ctx),
  });

  const clearPinData = opts.clearPin ? { _awaiting_card_pin: false } : {};

  if (result.status === 'charged' || result.status === 'already_charged') {
    return {
      valid: true,
      data: {
        _saved_card_paid: true,
        _saved_card_payment_id: result.paymentId,
        _action: 'payment_confirmed',
        ...clearPinData,
      },
    };
  }
  if (result.status === 'indeterminate') {
    return {
      valid: true,
      data: {
        _saved_card_indeterminate: true,
        _saved_card_payment_id: result.paymentId,
        ...clearPinData,
      },
    };
  }
  if (result.status === 'requires_provider_auth' && 'authUrl' in result) {
    // Blocker 4: Send auth URL to customer and route to payment-await step
    await ctx.sender.sendText({
      to: ctx.from,
      text: await ctx.t(`🔒 Your bank requires verification.\n\nPlease complete here 👇\n${result.authUrl}\n\n⚠️ Return to WhatsApp after verifying.`),
    });
    return {
      valid: true,
      data: {
        _saved_card_requires_auth: true,
        _saved_card_payment_id: result.paymentId,
        payment_reference: opts.reference,
        ...clearPinData,
      },
    };
  }

  // F17: the total changed since the offer. Nothing was charged; the flow falls back to a payment
  // link, whose message shows the new payment fee and total before the customer pays.
  return {
    valid: true,
    data: {
      _skip_saved_card: true,
      _saved_card_error: 'message' in result ? result.message : 'Card charge failed',
      ...('message' in result && result.message === CUSTOMER_FEE_TOTAL_CHANGED && { _saved_card_total: null }),
      ...clearPinData,
    },
  };
}
