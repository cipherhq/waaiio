/**
 * Saved-card offer authority — durable payment-scoped Save/Replace CTA.
 *
 * Uses SECURITY DEFINER RPCs from M389 for all state transitions.
 * Does NOT store provider secrets in the offer row.
 *
 * Implementation-Agent: Claude Code
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { canonicalSavedCardPhone } from './saved-card-compat';
import { STRIPE_PIN_NOT_NOW_PREFIX } from './stripe-pin-not-now';
import { paystackPaymentMatchesSavedCardScope, resolvePaystackSavedCardScope, withSavedCardScope } from './saved-card-scope';
import { CARD_PIN_SET_PREFIX, cardPinChatRefused } from '@/lib/bot/card-pin-guard';
import { truncTitle } from '@/lib/bot/utils/truncate';

/**
 * On a shared number, before a card PIN question is typed into the chat: let the
 * customer's chat there be the shop's PIN chat. Given only where no chat is open.
 */
export interface ChooseCardPinChat {
  channelId: string;
  /** True when the shop's PIN chat must not be opened (blocked customer, suspended or unreadable shop). */
  refused: (businessId: string) => Promise<boolean>;
  bind: (sessionId: string) => Promise<boolean>;
  /** Sends the "Set my PIN" button when the PIN chat could not be chosen. */
  sendButtons: (msg: { to: string; body: string; buttons: Array<{ id: string; title: string }> }) => Promise<unknown>;
}

function cardLabelOf(brand: unknown, last4: unknown): string {
  return `${((brand as string) || 'Card').toUpperCase()} ****${(last4 as string) || '????'}`;
}

/** Paystack: the question that creates the PIN of a card being saved. */
export function paystackSavePinText(auth: Record<string, unknown>): string {
  return `💳 Saving *${cardLabelOf(auth.brand, auth.last4)}*\n\nCreate a *4-digit Waaiio PIN* (not your bank/ATM PIN) to secure this card.\nType your 4-digit PIN now:`;
}

/** Paystack: the question that asks the existing PIN before a saved card is replaced. */
export function paystackReplacePinText(oldLabel: string, newLabel: string): string {
  return `💳 Replace saved card ${oldLabel} with ${newLabel}?\n\nEnter your *Waaiio PIN* to confirm, or type *cancel*.`;
}

async function shopName(supabase: SupabaseClient, businessId: string): Promise<string | null> {
  const { data, error } = await supabase.from('businesses').select('name').eq('id', businessId).maybeSingle();
  return error ? null : ((data?.name as string | undefined) || null);
}

// ─── Payment-customer resolver (K4) ───

/**
 * Resolve the canonical customer phone for a payment by reading its entity.
 * Same authority chain as send-confirmation.ts entity resolution.
 */
async function resolvePaymentCustomerPhone(
  supabase: SupabaseClient,
  payment: { id: string; booking_id?: string | null; reservation_id?: string | null; invoice_id?: string | null; order_id?: string | null; campaign_id?: string | null; user_id?: string | null },
): Promise<string | null> {
  // Entity-specific phone resolution (most specific first)
  if (payment.booking_id) {
    const { data, error } = await supabase.from('bookings').select('guest_phone').eq('id', payment.booking_id).single();
    if (error || !data?.guest_phone) return null;
    return canonicalSavedCardPhone(data.guest_phone);
  }
  if (payment.reservation_id) {
    const { data, error } = await supabase.from('reservations').select('guest_phone').eq('id', payment.reservation_id).single();
    if (error || !data?.guest_phone) return null;
    return canonicalSavedCardPhone(data.guest_phone);
  }
  if (payment.invoice_id) {
    const { data, error } = await supabase.from('invoices').select('customer_phone').eq('id', payment.invoice_id).single();
    if (error || !data?.customer_phone) return null;
    return canonicalSavedCardPhone(data.customer_phone);
  }
  if (payment.order_id) {
    const { data, error } = await supabase.from('orders').select('delivery_phone').eq('id', payment.order_id).single();
    if (error || !data?.delivery_phone) return null;
    return canonicalSavedCardPhone(data.delivery_phone);
  }
  // E4+F5: Campaign donation phone authority — requires exact successful donation row
  if (payment.campaign_id) {
    const { data, error } = await supabase.from('campaign_donations').select('donor_phone')
      .eq('payment_id', payment.id).eq('status', 'success').single();
    if (error || !data?.donor_phone) return null;
    return canonicalSavedCardPhone(data.donor_phone);
  }
  // D2: user_id/profile fallback — direct payment binding
  if (payment.user_id) {
    const { data, error } = await supabase.from('profiles').select('phone').eq('id', payment.user_id).single();
    if (error || !data?.phone) return null;
    return canonicalSavedCardPhone(data.phone);
  }
  return null;
}

/**
 * Public wrapper for payment customer phone verification.
 * Used by bot.service.ts to verify button-tap ownership before acting.
 */
export async function verifyPaymentCustomerPhone(
  supabase: SupabaseClient,
  payment: { id: string; booking_id?: string | null; reservation_id?: string | null; invoice_id?: string | null; order_id?: string | null; campaign_id?: string | null; user_id?: string | null },
): Promise<string | null> {
  return resolvePaymentCustomerPhone(supabase, payment);
}

// ─── Eligibility (K7: fail-closed on all reads) ───

interface OfferEligibility {
  eligible: boolean;
  offerType?: 'save' | 'replace';
  cardDisplay?: string;
  currentMethodId?: string;
  reason?: string;
}

export async function checkSavedCardOfferEligibility(
  supabase: SupabaseClient,
  paymentId: string,
  customerPhone: string,
  businessId: string,
): Promise<OfferEligibility> {
  const canonPhone = canonicalSavedCardPhone(customerPhone);
  if (!canonPhone) return { eligible: false, reason: 'invalid_phone' };

  // K7: fail-closed payment read
  const { data: payment, error: payErr } = await supabase.from('payments')
    .select('id, status, gateway, metadata, business_id, booking_id, reservation_id, invoice_id, order_id, campaign_id, user_id')
    .eq('id', paymentId).single();
  if (payErr || !payment) return { eligible: false, reason: 'payment_read_error' };
  if (payment.status !== 'success' || payment.gateway !== 'paystack') return { eligible: false, reason: 'payment_not_eligible' };

  // Verify payment business_id matches caller context
  if (payment.business_id !== businessId) return { eligible: false, reason: 'business_mismatch' };

  const meta = (payment.metadata || {}) as Record<string, unknown>;
  if (meta.payment_origin !== 'platform' && meta.payment_origin !== 'byo') return { eligible: false, reason: 'not_platform' };

  const auth = meta._card_authorization as Record<string, unknown> | undefined;
  if (!auth?.reusable || !auth?.authorization_code || !auth?.email) return { eligible: false, reason: 'auth_not_eligible' };

  // D2: Verify payment belongs to this customer — fail closed when unresolved
  const paymentPhone = await resolvePaymentCustomerPhone(supabase, payment);
  if (!paymentPhone) return { eligible: false, reason: 'customer_unresolved' };
  if (paymentPhone !== canonPhone) return { eligible: false, reason: 'customer_mismatch' };

  // K7: fail-closed compatibility read. The card is saved on the Paystack account
  // that took this payment: Waaiio's shared account or this merchant's own (#1065).
  const scope = await resolvePaystackSavedCardScope(supabase, businessId);
  if (!scope.eligible) return { eligible: false, reason: scope.reason };
  if (!paystackPaymentMatchesSavedCardScope(payment, businessId, scope)) return { eligible: false, reason: 'payment_scope_mismatch' };

  // K7: fail-closed saved-card read
  const phoneN = canonPhone.slice(1);
  const { data: existing, error: savedErr } = await withSavedCardScope(supabase.from('saved_payment_methods')
    .select('id, authorization_code, card_last4')
    .in('customer_phone', [canonPhone, phoneN])
    .eq('is_active', true).eq('gateway', 'paystack'), scope).maybeSingle();
  if (savedErr) return { eligible: false, reason: 'saved_card_read_error' };

  const cardLabel = `${((auth.brand as string) || 'Card').toUpperCase()} ****${(auth.last4 as string) || '????'}`;

  if (!existing) return { eligible: true, offerType: 'save', cardDisplay: cardLabel };
  if (existing.authorization_code === (auth.authorization_code as string)) return { eligible: false, reason: 'same_auth_already_saved' };
  return { eligible: true, offerType: 'replace', cardDisplay: cardLabel, currentMethodId: existing.id };
}

// ─── Post-finalization CTA (K1: uses RPCs, K6: error classification) ───

export async function checkAndOfferSavedCard(
  supabase: SupabaseClient,
  paymentId: string,
  customerPhone: string,
  businessId: string,
  sender: { sendButtons: (msg: { to: string; body: string; buttons: Array<{ id: string; title: string }>; messageCategory?: string }) => Promise<{ messageId?: string }> } | null,
  channelId?: string | null,
): Promise<void> {
  if (!sender) return;
  const canonPhone = canonicalSavedCardPhone(customerPhone);
  if (!canonPhone) return;

  try {
    const eligibility = await checkSavedCardOfferEligibility(supabase, paymentId, customerPhone, businessId);
    if (!eligibility.eligible || !eligibility.offerType) return;

    // K1: Atomic create/claim via RPC
    const { data: offerResult, error: offerErr } = await supabase.rpc('create_or_claim_saved_card_offer', {
      p_payment_id: paymentId,
      p_customer_phone: canonPhone,
      p_business_id: businessId,
      p_offer_type: eligibility.offerType,
      p_current_method_id: eligibility.currentMethodId || null,
      p_card_display: eligibility.cardDisplay || null,
      p_channel_id: channelId || null,
    });

    if (offerErr || !offerResult?.claimed) return;
    const claimToken = offerResult.claim_token as string;

    // Build button CTA
    const to = canonPhone.replace(/^\+/, '');
    let body: string;
    let buttons: Array<{ id: string; title: string }>;

    if (eligibility.offerType === 'save') {
      body = `💳 Save ${eligibility.cardDisplay} for faster checkout next time?`;
      buttons = [
        { id: `save_card_accept:${paymentId}`, title: 'Save card' },
        { id: `save_card_decline:${paymentId}`, title: 'Not now' },
      ];
    } else {
      body = `💳 Replace your saved card with ${eligibility.cardDisplay}?`;
      buttons = [
        { id: `replace_card_accept:${paymentId}`, title: 'Replace card' },
        { id: `replace_card_decline:${paymentId}`, title: 'Keep current' },
      ];
    }

    // Slice 5A: Localize the offer body while preserving card label
    try {
      const { resolveProactiveLocalization } = await import('@/lib/payments/proactive-localization');
      const l10n = await resolveProactiveLocalization(supabase, customerPhone, businessId);
      if (l10n.language !== 'en') {
        body = await l10n.translate(body, [eligibility.cardDisplay].filter(Boolean) as string[]);
        // Button titles are Waaiio-owned UI — localize; IDs must remain exact
        for (let i = 0; i < buttons.length; i++) {
          buttons[i] = { ...buttons[i], title: await l10n.translate(buttons[i].title) };
        }
      }
    } catch { /* fail closed to English */ }

    // D5: Error classification using real error classes from attempt-recording
    try {
      const result = await sender.sendButtons({ to, body, buttons, messageCategory: 'service' });
      const wamid = result?.messageId;
      if (!wamid) {
        // D5: Missing WAMID — conservatively ambiguous (may have emitted)
        await supabase.rpc('mark_saved_card_offer_ambiguous', { p_payment_id: paymentId, p_claim_token: claimToken });
        return;
      }
      // WAMID present → claim-token-fenced sent
      const { data: sentResult } = await supabase.rpc('mark_saved_card_offer_sent', {
        p_payment_id: paymentId, p_claim_token: claimToken,
        p_meta_message_id: wamid,
      });
      // If mark_sent rejects (e.g. missing_wamid race), mark ambiguous
      if (sentResult && !sentResult.success) {
        await supabase.rpc('mark_saved_card_offer_ambiguous', { p_payment_id: paymentId, p_claim_token: claimToken });
      }
    } catch (sendErr: unknown) {
      // D5: Use actual error classes from lib/channels/attempt-recording
      const { AmbiguousSendError, WamidPersistenceError } = await import('@/lib/channels/attempt-recording');
      if (sendErr instanceof AmbiguousSendError || sendErr instanceof WamidPersistenceError) {
        // Outcome may have emitted — mark ambiguous, no auto-resend
        await supabase.rpc('mark_saved_card_offer_ambiguous', { p_payment_id: paymentId, p_claim_token: claimToken });
      } else {
        // Definite pre-emission failure (GateBlockError, auth error, etc.) → retryable pending
        await supabase.rpc('release_saved_card_offer', { p_payment_id: paymentId, p_claim_token: claimToken });
      }
    }
  } catch (err) {
    logger.warn('[SAVED-CARD-OFFER] non-fatal error:', err);
  }
}

// ─── Retry pending offer on already_completed (K2/Refinement 1) ───

export async function retryPendingSavedCardOffer(
  supabase: SupabaseClient,
  paymentId: string,
): Promise<void> {
  try {
    // Read existing offer
    const { data: offer, error: offerErr } = await supabase.from('payment_saved_card_offers')
      .select('id, state, customer_phone, business_id, channel_id')
      .eq('payment_id', paymentId).maybeSingle();

    if (offerErr || !offer || offer.state !== 'pending') return;

    // D7: fail closed when historical offer has null business_id
    if (!offer.business_id) return;

    // Resolve channel from the stored channel_id
    if (!offer.channel_id) return;
    const { ChannelResolver } = await import('@/lib/channels/channel-resolver');
    const resolver = new ChannelResolver(supabase);
    const resolved = await resolver.resolveByChannelId(offer.channel_id);
    if (!resolved?.sender?.sendButtons) return;

    // Stamp business authority for the send
    if (offer.business_id) resolved.sender.bindBusiness?.(offer.business_id);

    await checkAndOfferSavedCard(
      supabase, paymentId, offer.customer_phone, offer.business_id,
      resolved.sender, offer.channel_id,
    );
  } catch (err) {
    logger.warn('[SAVED-CARD-OFFER] retry non-fatal error:', err);
  }
}

// ─── Decline confirmation helper ───

async function sendDeclineConfirmation(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  sendButtons: ((msg: { to: string; body: string; buttons: Array<{ id: string; title: string }> }) => Promise<unknown>) | undefined,
  from: string,
  session: import('@/lib/bot/bot-types').BotSession | null,
  action: 'save_decline' | 'replace_decline',
  paymentId: string,
  canonPhone: string,
  bindBusiness?: (businessId: string) => void,
): Promise<void> {
  const { getFlowCopy, fillFlowCopy } = await import('@/lib/bot/flows/flow-localization');
  const { loadBusinessOverrides, loadPlatformOverrides, runWithTranslationOverrides } = await import('@/lib/bot/translations');

  // Resolve business from payment — fail closed on error, no-row, or null business_id.
  // Never substitute session.business_id; use payment's business_id only.
  const { data: payment, error: paymentErr } = await supabase.from('payments')
    .select('business_id').eq('id', paymentId).single();
  if (paymentErr || !payment) {
    logger.warn('[SAVED-CARD-DECLINE] Payment lookup failed — no bind, no send', { paymentId });
    return;
  }
  const businessId = payment.business_id;
  if (!businessId) {
    logger.warn('[SAVED-CARD-DECLINE] Payment has null business_id — no bind, no send', { paymentId });
    return;
  }

  // Reject when session is bound to a different business
  if (session?.business_id && session.business_id !== businessId) {
    logger.warn('[SAVED-CARD-DECLINE] Business mismatch — session vs payment', { paymentId });
    return;
  }

  bindBusiness?.(businessId);

  // Resolve language: session._detected_language → default 'en' (same source as bot flows)
  const lang = (session?.session_data as Record<string, unknown> | undefined)?._detected_language as string || 'en';

  // Load translation overrides for business context (#633)
  let businessOverrides = new Map<string, string>();
  let platformOverrides = new Map<string, string>();
  try {
    [businessOverrides, platformOverrides] = await Promise.all([
      businessId ? loadBusinessOverrides(supabase, businessId) : Promise.resolve(new Map<string, string>()),
      loadPlatformOverrides(supabase),
    ]);
  } catch { /* fail closed to English defaults */ }

  const to = from.replace(/^\+/, '');

  await runWithTranslationOverrides({ business: businessOverrides, platform: platformOverrides }, async () => {
    let body: string;
    if (action === 'replace_decline') {
      // Saved cards are scoped per-business (UNIQUE(business_id, customer_phone, gateway)).
      // If no businessId, skip the query and use generic copy.
      let savedCardLast4: string | null = null;
      if (businessId) {
        const phoneN = canonPhone.slice(1);
        const { data: savedCards } = await supabase.from('saved_payment_methods')
          .select('card_last4')
          .in('customer_phone', [canonPhone, phoneN])
          .eq('is_active', true).eq('gateway', 'paystack')
          .eq('business_id', businessId)
          .order('last_used_at', { ascending: false, nullsFirst: false })
          .limit(1);
        savedCardLast4 = savedCards?.[0]?.card_last4 || null;
      }
      if (savedCardLast4) {
        body = fillFlowCopy(lang, 'savedcard.decline_keep_last4', { last4: savedCardLast4 });
      } else {
        body = getFlowCopy(lang, 'savedcard.decline_keep_generic');
      }
    } else {
      body = getFlowCopy(lang, 'savedcard.decline_not_saved');
    }

    const buttons = [
      { id: `savedcard_menu:${paymentId}`, title: getFlowCopy(lang, 'savedcard.btn_main_menu') },
      { id: `savedcard_done:${paymentId}`, title: getFlowCopy(lang, 'savedcard.btn_done') },
    ];

    if (sendButtons) {
      await sendButtons({ to, body, buttons });
    } else {
      // Fallback: plain text when sendButtons unavailable
      await sendText(from, body);
    }
  });
}

// ─── Button action handler (K5: atomic accept/decline via RPCs) ───

export async function handleSavedCardOfferAction(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  from: string,
  session: import('@/lib/bot/bot-types').BotSession | null,
  action: 'save_accept' | 'save_decline' | 'replace_accept' | 'replace_decline',
  paymentId: string,
  bindBusiness?: (businessId: string) => void,
  sendButtons?: (msg: { to: string; body: string; buttons: Array<{ id: string; title: string }> }) => Promise<unknown>,
  chooseChat?: ChooseCardPinChat,
): Promise<void> {
  const canonPhone = canonicalSavedCardPhone(from);
  if (!canonPhone) { await sendText(from, '⚠️ Invalid phone number.'); return; }

  const { data: followup, error: followupError } = await supabase.from('transaction_followups')
    .select('business_id,state').eq('payment_id', paymentId).eq('phone', canonPhone).maybeSingle();
  if (followupError) return;
  if (followup && session?.business_id && followup.business_id !== session.business_id) return;
  if (followup && !['waiting_card', 'card_active'].includes(followup.state)) {
    const { resumePaidTransactionFollowup } = await import('./transaction-followup');
    await resumePaidTransactionFollowup(supabase, paymentId);
    return;
  }

  if (action === 'save_decline' || action === 'replace_decline') {
    // D4: Atomic decline via RPC with expected offer type binding
    const expectedDeclineType = action === 'save_decline' ? 'save' : 'replace';
    const { data: result, error: declineErr } = await supabase.rpc('decline_saved_card_offer', {
      p_payment_id: paymentId, p_customer_phone: canonPhone, p_expected_offer_type: expectedDeclineType,
    });
    // E6: Explicit switch on all known RPC result codes
    if (declineErr || !result) {
      await sendText(from, '⚠️ Could not process your response.\n👉 Type *save card* to try again.');
      return;
    }
    switch (result.result) {
      case 'transitioned':
      case 'already_declined':
        // Send decline confirmation with navigation buttons
        await sendDeclineConfirmation(supabase, sendText, followup ? undefined : sendButtons, from, session, action, paymentId, canonPhone, bindBusiness);
        if (followup) {
          const { finishTransactionCardStep } = await import('./transaction-followup');
          await finishTransactionCardStep(supabase, paymentId, from, followup.business_id);
        }
        return;
      case 'wrong_customer':
        await sendText(from, 'This offer is not for your account.');
        return;
      case 'wrong_type':
        await sendText(from, 'Unexpected action for this offer.');
        return;
      case 'already_accepted':
        await sendText(from, 'This offer was already accepted.');
        return;
      case 'not_found':
      case 'invalid_state':
      default:
        await sendText(from, 'This offer is no longer available.');
        return;
    }
  }

  // ACCEPT path
  const expectedType = action === 'save_accept' ? 'save' : 'replace';
  const { data: acceptResult } = await supabase.rpc('accept_saved_card_offer', {
    p_payment_id: paymentId, p_customer_phone: canonPhone, p_expected_offer_type: expectedType,
  });

  if (!acceptResult) { await sendText(from, '⚠️ Failed to process.\n👉 Type *save card* to try again.'); return; }

  switch (acceptResult.result) {
    case 'transitioned':
    case 'already_accepted':
      // K5: Both transitioned and replay-accept converge on exact-payment helper
      await startSavedCardFromPaymentId(supabase, sendText, from, session, paymentId, bindBusiness, chooseChat);
      return;
    case 'declined':
      await sendText(from, 'This offer was declined. Type *save card* if you change your mind.');
      return;
    case 'wrong_customer':
      await sendText(from, 'This offer is not for your account.');
      return;
    case 'wrong_type':
      await sendText(from, 'Unexpected action for this offer.');
      return;
    default:
      await sendText(from, 'This offer is no longer available. Type *save card* to try again.');
  }
}

// ─── Shared exact-payment authority helper (K3+K4) ───

export async function startSavedCardFromPaymentId(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  from: string,
  session: import('@/lib/bot/bot-types').BotSession | null,
  paymentId: string,
  bindBusiness?: (businessId: string) => void,
  chooseChat?: ChooseCardPinChat,
): Promise<void> {
  const canonPhone = canonicalSavedCardPhone(from);
  if (!canonPhone) { await sendText(from, '⚠️ Invalid phone number.'); return; }
  const phoneN = canonPhone.slice(1);
  // A chat with no shop (the directory) is not turned into the shop's PIN chat: the
  // shop's own chat is opened for the PIN instead, and chosen below.
  if (session && !session.business_id) session = null;

  // K3+K4: Re-read the exact payment (never search for "most recent")
  const { data: payment, error: payErr } = await supabase.from('payments')
    .select('id, status, gateway, metadata, business_id, booking_id, reservation_id, invoice_id, order_id, campaign_id, user_id')
    .eq('id', paymentId).single();

  if (payErr || !payment || payment.status !== 'success') {
    await sendText(from, 'This payment is no longer available for card saving.');
    return;
  }
  // Verify payment/customer authority before binding the shared-channel sender.
  // The sender starts tenantless on a shared number; only the exact source payment may bind it.
  const paymentPhone = await resolvePaymentCustomerPhone(supabase, payment);
  if (!paymentPhone) {
    await sendText(from, '⚠️ Could not verify payment ownership.\n👉 Try again.');
    return;
  }
  if (paymentPhone !== canonPhone) {
    await sendText(from, 'This payment does not belong to your account.');
    return;
  }

  const businessId = payment.business_id;
  if (!businessId) { await sendText(from, '⚠️ Could not determine the business.'); return; }
  // Shared number, no chat open: nothing is made or sent for a shop that blocked this customer.
  if (chooseChat && await chooseChat.refused(businessId)) return;

  // HOTFIX #331: bind only after exact payment + canonical customer ownership are proven.
  // This preserves the #256 hard-stop while allowing early saved-card routes to send safely.
  bindBusiness?.(businessId);

  // E5: Gateway-specific message so the user knows why saving is unavailable.
  if (payment.gateway !== 'paystack') {
    await sendText(from, 'Card saving is currently available for Paystack payments only.');
    return;
  }

  const meta = (payment.metadata || {}) as Record<string, unknown>;
  if (meta.payment_origin !== 'platform' && meta.payment_origin !== 'byo') { await sendText(from, 'This payment cannot be used to save a card.'); return; }

  const auth = meta._card_authorization as Record<string, unknown> | undefined;
  if (!auth?.reusable || !auth?.authorization_code || !auth?.email) {
    await sendText(from, 'Card authorization is not available.');
    return;
  }

  const scope = await resolvePaystackSavedCardScope(supabase, businessId);
  if (!scope.eligible || !paystackPaymentMatchesSavedCardScope(payment, businessId, scope)) {
    await sendText(from, 'Card saving is not available for this business.');
    return;
  }

  // Current saved card state
  const { data: existingMethods, error: savedErr } = await withSavedCardScope(supabase.from('saved_payment_methods')
    .select('id, authorization_code, customer_code, card_last4, card_brand')
    .in('customer_phone', [canonPhone, phoneN])
    .eq('is_active', true).eq('gateway', 'paystack'), scope);

  if (savedErr) { await sendText(from, '⚠️ Could not check your saved card.\n👉 Try again.'); return; }
  if (existingMethods && existingMethods.length > 1) {
    await sendText(from, 'There is an issue with your saved card. Please contact support.');
    return;
  }

  const existing = existingMethods?.[0] || null;
  // Preserve the exact accepted offer so the existing durable card acknowledgment
  // and recovery path can release this transaction's continuation after delivery.
  const { data: sourceOffer, error: sourceOfferError } = await supabase.from('payment_saved_card_offers')
    .select('id,channel_id,state').eq('payment_id', paymentId).eq('business_id', businessId)
    .eq('customer_phone', canonPhone).maybeSingle();
  if (sourceOfferError) { await sendText(from, '⚠️ Could not check card setup.\n👉 Please try again.'); return; }
  const acceptedOffer = sourceOffer?.state === 'accepted' ? sourceOffer : null;
  // Shared conversation lookup requires originating-channel provenance even
  // when establishment replaces an existing row's entire session_data.
  // On a shared number with no chat open, the PIN chat is made on the number the customer is on.
  const inboundChannelId = [chooseChat?.channelId, acceptedOffer?.channel_id, meta._inbound_channel_id,
    session?.session_data?._inbound_channel_id]
    .find((value): value is string => typeof value === 'string' && value.length > 0);
  const channelProvenance = inboundChannelId ? { _inbound_channel_id: inboundChannelId } : {};

  if (!existing) {
    // K3: Directly establish save_card_pin using THIS payment ID
    const saveData = {
      ...channelProvenance,
      _save_card_pending: true,
      _save_card_business_id: businessId,
      _save_card_gateway: 'paystack',
      _save_card_auth: auth,
      _save_card_payment_id: paymentId,
      _save_card_offer_id: acceptedOffer?.id || null,
      _replace_offer_id: null,
      _saved_card_channel_id: acceptedOffer?.channel_id || null,
    };

    // D3: Establish session for PIN creation — rebind to exact source-payment business
    if (session) {
      const { data: casResult } = await supabase.rpc('update_session_cas', {
        p_session_id: session.id, p_expected_version: session.version ?? 0,
        p_current_step: 'save_card_pin', p_session_data: { ...session.session_data, ...saveData },
        p_business_id: businessId,
      });
      if (!casResult?.success) {
        await sendText(from, '⚠️ Could not start card save.\n👉 Try again.');
        return;
      }
    } else {
      // No session — create short-lived save session with normalized digits-only phone
      const { data: sessionResult, error: sessionRpcErr } = await supabase.rpc('establish_saved_card_session', {
        p_canon_phone: canonPhone,
        p_business_id: businessId,
        p_current_step: 'save_card_pin',
        p_session_data: saveData,
      });
      if (sessionRpcErr || !sessionResult) {
        await sendText(from, '⚠️ Could not start card save.\n👉 Try again.');
        return;
      }
      if (!await chooseCardPinChat(chooseChat, sessionResult)) {
        await sendPinButtonInstead(supabase, chooseChat!, from, canonPhone, businessId, 'save', cardLabelOf(auth.brand, auth.last4), sessionResult);
        return;
      }
    }

    await sendText(from, paystackSavePinText(auth));
    return;
  }

  if (existing.authorization_code === (auth.authorization_code as string)) {
    await sendText(from, 'Your saved card is already up to date.');
    const { finishTransactionCardStep } = await import('./transaction-followup');
    await finishTransactionCardStep(supabase, paymentId, from, businessId);
    return;
  }

  // K3: Different card → replacement flow using THIS payment ID + existing method
  const { createHash } = await import('crypto');
  const stateHash = createHash('sha256').update(
    `${existing.id}:${existing.authorization_code}:${existing.customer_code}`
  ).digest('hex');

  const replaceData = {
    ...channelProvenance,
    _replace_method_id: existing.id,
    _replace_payment_id: paymentId,
    _replace_offer_id: acceptedOffer?.id || null,
    _save_card_offer_id: null,
    _saved_card_channel_id: acceptedOffer?.channel_id || null,
    _replace_expected_state_hash: stateHash,
  };

  if (session) {
    // D3: Rebind session to exact source-payment business for PIN step
    const { data: casResult } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'replace_card_pin', p_session_data: { ...session.session_data, ...replaceData },
      p_business_id: businessId,
    });
    if (!casResult?.success) {
      await sendText(from, '⚠️ Could not start card replacement.\n👉 Try again.');
      return;
    }
  } else {
    const { data: sessionResult, error: sessionRpcErr } = await supabase.rpc('establish_saved_card_session', {
      p_canon_phone: canonPhone,
      p_business_id: businessId,
      p_current_step: 'replace_card_pin',
      p_session_data: replaceData,
    });
    if (sessionRpcErr || !sessionResult) {
      await sendText(from, '⚠️ Could not start card replacement.\n👉 Try again.');
      return;
    }
    if (!await chooseCardPinChat(chooseChat, sessionResult)) {
      await sendPinButtonInstead(supabase, chooseChat!, from, canonPhone, businessId, 'replace', cardLabelOf(auth.brand, auth.last4), sessionResult);
      return;
    }
  }

  await sendText(from, paystackReplacePinText(cardLabelOf(existing.card_brand, existing.card_last4), cardLabelOf(auth.brand, auth.last4)));
}

/** True when no choice is needed, or the PIN chat is now the chat on the shared number. */
async function chooseCardPinChat(chooseChat: ChooseCardPinChat | undefined, established: unknown): Promise<boolean> {
  if (!chooseChat) return true;
  const sessionId = (established as { session_id?: unknown } | null)?.session_id;
  if (typeof sessionId !== 'string') return false;
  try {
    if (await chooseChat.bind(sessionId)) return true;
    logger.warn('[SAVED-CARD] PIN chat could not be chosen — sending the button');
  } catch (err) {
    logger.warn('[SAVED-CARD] PIN chat choice failed — sending the button', { err });
  }
  return false;
}

/** The PIN chat could not be chosen: no typed question; the "Set my PIN" button instead. */
async function sendPinButtonInstead(
  supabase: SupabaseClient, chooseChat: ChooseCardPinChat, from: string, canonPhone: string,
  businessId: string, offerType: 'save' | 'replace', cardLabel: string, established: unknown,
): Promise<void> {
  const sessionId = (established as { session_id?: unknown } | null)?.session_id;
  const prompt = await buildStripePinButtonPrompt(supabase, offerType, cardLabel, canonPhone, businessId);
  await chooseChat.sendButtons({ to: from, body: prompt.text,
    buttons: [{ id: `${CARD_PIN_SET_PREFIX}${typeof sessionId === 'string' ? sessionId : ''}`, title: prompt.title }] });
}

// ═══════════════════════════════════════════════════════
// #353: Stripe consent detection + offer (Option A — native Checkout consent)
//
// After canonical payment finalization, checks if the customer opted in
// to save their card via Stripe's native Save Card checkbox.
// If consented: records evidence, downgrades redisplay, sends PIN activation.
// No redundant WhatsApp "Save card?" question for Stripe.
// ═══════════════════════════════════════════════════════

/**
 * Build the Stripe PIN-activation prompt with its single "Not now" button,
 * localized the same way as the Paystack Save card offer (body with the card
 * label protected, Waaiio-owned button title translated, id kept exact).
 * Falls back to English on any localization failure.
 */
export async function buildStripeActivationPrompt(
  supabase: SupabaseClient,
  offerType: string,
  cardLabel: string,
  paymentId: string,
  customerPhone: string,
  businessId: string,
): Promise<{ text: string; buttons: Array<{ id: string; title: string }> }> {
  // Owner 2026-12-01: the create question names the shop and says it is not the bank PIN.
  const shop = offerType === 'save' ? await shopName(supabase, businessId) : null;
  let text = offerType === 'save'
    ? (shop
      ? `Create a 4-digit PIN for your saved card at ${shop}. This is a Waaiio PIN, not your bank PIN.`
      : `🔒 You chose to save ${cardLabel} for faster checkout. Create your 4-digit *Waaiio PIN* to activate it.`)
    : `🔒 You chose to save ${cardLabel}. Enter your existing *Waaiio PIN* to update your saved card.`;
  const buttons = [{ id: `${STRIPE_PIN_NOT_NOW_PREFIX}${paymentId}`, title: 'Not now' }];
  try {
    const { resolveProactiveLocalization } = await import('@/lib/payments/proactive-localization');
    const l10n = await resolveProactiveLocalization(supabase, customerPhone, businessId);
    if (l10n.language !== 'en') {
      const localizedText = await l10n.translate(text, shop ? [shop, 'Waaiio'] : [cardLabel]);
      const localizedTitle = await l10n.translate(buttons[0].title);
      text = localizedText;
      buttons[0] = { ...buttons[0], title: localizedTitle };
    }
  } catch { /* fail closed to English */ }
  return { text, buttons };
}

/**
 * Owner 2026-12-01: on a shared number a typed PIN question is sent only into the shop's
 * own chat there. With another shop's chat open the customer first gets a button; the tap
 * opens the shop's chat and only then asks.
 */
export async function buildStripePinButtonPrompt(
  supabase: SupabaseClient,
  offerType: string,
  cardLabel: string,
  customerPhone: string,
  businessId: string,
): Promise<{ text: string; title: string }> {
  const shop = (await shopName(supabase, businessId)) || 'this business';
  let text = offerType === 'save'
    ? `🔒 You chose to save ${cardLabel} for faster checkout.`
    : `🔒 You chose to save ${cardLabel}.`;
  let title = `Set my PIN for ${shop}`;
  try {
    const { resolveProactiveLocalization } = await import('@/lib/payments/proactive-localization');
    const l10n = await resolveProactiveLocalization(supabase, customerPhone, businessId);
    if (l10n.language !== 'en') {
      text = await l10n.translate(text, [cardLabel]);
      title = await l10n.translate(title, [shop]);
    }
  } catch { /* fail closed to English */ }
  return { text, title: truncTitle(title) };
}

/**
 * True when a PIN question for this shop may be typed now: the number is not a shared
 * number, or the shop's PIN chat is the chat open there, or no chat is open and the
 * shop's PIN chat could be chosen. Any doubt answers false (send the button).
 */
export async function stripePinChatReady(
  supabase: SupabaseClient,
  args: { channelId: string; canonPhone: string; businessId: string; pinSessionId: string | null },
): Promise<boolean> {
  const { data: channel, error } = await supabase.from('whatsapp_channels').select('channel_type').eq('id', args.channelId).maybeSingle();
  if (error) return false;
  if (channel?.channel_type !== 'shared') return true;
  const phone = args.canonPhone.replace(/^\+/, '');
  // A shop that blocked the customer (or is suspended or unreadable) gets no chat opened here.
  if (await cardPinChatRefused(supabase, phone, args.businessId)) return false;
  const { data: conversation, error: conversationError } = await supabase.rpc('get_shared_conversation', {
    p_phone: phone, p_channel_id: args.channelId,
  });
  if (conversationError) return false;
  const open = (conversation as { session?: { id?: string; business_id?: string | null } | null } | null)?.session;
  if (open?.business_id) return open.business_id === args.businessId && open.id === args.pinSessionId;
  if (!args.pinSessionId) return false;
  const { data: chosen, error: chooseError } = await supabase.rpc('select_shared_conversation', {
    p_phone: phone, p_channel_id: args.channelId, p_session_id: args.pinSessionId,
    p_expected_version: (conversation as { version?: number } | null)?.version ?? 0,
  });
  return !chooseError && chosen === true;
}

/**
 * The Stripe PIN activation message: the typed question when its chat is ready, else the
 * button. Both are worded before the PIN chat is (re)made, which drops the chat's language.
 */
export async function stripeActivationMessage(
  supabase: SupabaseClient,
  args: { canonPhone: string; businessId: string; channelId: string; pinSessionId: string | null },
  ask: { text: string; buttons: Array<{ id: string; title: string }> },
  button: { text: string; title: string },
): Promise<{ text: string; buttons: Array<{ id: string; title: string }> }> {
  if (!args.pinSessionId) return ask;
  let ready = false;
  try {
    ready = await stripePinChatReady(supabase, args);
  } catch (err) {
    logger.warn('[STRIPE-SAVED-CARD-OFFER] PIN chat check failed — sending the button', { err });
  }
  return ready ? ask : { text: button.text, buttons: [{ id: `${CARD_PIN_SET_PREFIX}${args.pinSessionId}`, title: button.title }] };
}

/**
 * Ask the PIN question of a card PIN chat again, after the customer tapped "Set my PIN".
 * The same words as when it was first asked.
 */
export async function askSavedCardPin(
  supabase: SupabaseClient,
  session: { business_id: string | null; current_step: string; session_data: Record<string, unknown> },
  from: string,
  sendText: (to: string, text: string) => Promise<void>,
  sendButtons: (msg: { to: string; body: string; buttons: Array<{ id: string; title: string }> }) => Promise<unknown>,
): Promise<boolean> {
  const d = session.session_data || {};
  const canonPhone = canonicalSavedCardPhone(from);
  if (!canonPhone || !session.business_id) return false;
  if (d._save_card_gateway === 'stripe') {
    const offerId = d._save_card_offer_id as string | undefined;
    const paymentId = d._save_card_payment_id as string | undefined;
    if (!offerId || !paymentId) return false;
    const { data: offer, error } = await supabase.from('payment_saved_card_offers')
      .select('offer_type, card_display').eq('id', offerId).maybeSingle();
    if (error || !offer) return false;
    const prompt = await buildStripeActivationPrompt(supabase, offer.offer_type as string,
      (offer.card_display as string) || 'your card', paymentId, canonPhone, session.business_id);
    await sendButtons({ to: from, body: prompt.text, buttons: prompt.buttons });
    return true;
  }
  if (session.current_step === 'replace_card_pin') {
    const [{ data: method, error: methodError }, { data: payment, error: paymentError }] = await Promise.all([
      supabase.from('saved_payment_methods').select('card_brand, card_last4').eq('id', d._replace_method_id as string).maybeSingle(),
      supabase.from('payments').select('metadata').eq('id', d._replace_payment_id as string).maybeSingle(),
    ]);
    const auth = ((payment?.metadata as Record<string, unknown> | null)?._card_authorization || null) as Record<string, unknown> | null;
    if (methodError || paymentError || !method || !auth) return false;
    await sendText(from, paystackReplacePinText(cardLabelOf(method.card_brand, method.card_last4), cardLabelOf(auth.brand, auth.last4)));
    return true;
  }
  const auth = d._save_card_auth as Record<string, unknown> | undefined;
  if (!auth) return false;
  await sendText(from, paystackSavePinText(auth));
  return true;
}

export async function checkStripeConsentAndOffer(
  supabase: SupabaseClient,
  paymentId: string,
  customerPhone: string,
  businessId: string,
  sender: { sendText: (opts: { to: string; text: string; messageCategory?: string }) => Promise<unknown> } | null,
): Promise<'skipped' | 'pending' | 'retryable'> {
  const logPrefix = '[STRIPE-SAVED-CARD-OFFER]';

  const canonPhone = canonicalSavedCardPhone(customerPhone);
  if (!canonPhone) return 'retryable';

  // K7: fail-closed payment read
  const { data: payment, error: payErr } = await supabase.from('payments')
    .select('id, status, gateway, gateway_reference, metadata, business_id')
    .eq('id', paymentId).single();
  if (payErr || !payment) {
    logger.error(`${logPrefix} Payment read failed`, { payErr });
    return 'retryable';
  }
  if (payment.status !== 'success' || payment.gateway !== 'stripe') return 'skipped';
  if (payment.business_id !== businessId) return 'retryable';

  const meta = (payment.metadata || {}) as Record<string, unknown>;
  if (meta.payment_origin === 'byo' || meta.payment_origin === 'connect') return 'skipped';

  // The saved-payment adapter marks reuse on the canonical payment before
  // dispatch. Its PaymentIntent has no Checkout save-card consent to extract:
  // the card is already saved, so this completed payment needs no card setup.
  if (meta.saved_method === true) return 'skipped';

  // Compatibility check
  const { isCompatibleForSavedCard } = await import('./saved-card-compat');
  const compat = await isCompatibleForSavedCard(supabase, businessId, 'stripe');
  if (!compat.compatible) return ['gateway_mismatch', 'stripe_connect_not_supported', 'stripe_byo_not_supported'].includes(compat.reason || '') ? 'skipped' : 'retryable';

  // Extract Stripe evidence
  const { extractStripeSavedCardEvidence } = await import('./stripe-saved-card');
  const evidence = await extractStripeSavedCardEvidence(payment.gateway_reference);
  if (!evidence) return 'retryable';

  // Check consent: allow_redisplay=always means customer checked Save Card
  if (!evidence.consented) {
    logger.info(`${logPrefix} Customer did not consent to save card`, { paymentId });
    return 'skipped';
  }

  const cardLabel = `${(evidence.cardBrand || 'Card').toUpperCase()} ****${evidence.cardLast4}`;

  // Step 1: Record consent evidence in payment metadata (durable, before any mutation)
  const { error: consentWriteErr } = await supabase.from('payments').update({
    metadata: {
      ...meta,
      stripe_save_consent: true,
      stripe_pm_id: evidence.paymentMethodId,
      stripe_customer_id: evidence.customerId,
      stripe_pi_id: evidence.paymentIntentId,
      stripe_card_display: cardLabel,
    },
  }).eq('id', paymentId);

  if (consentWriteErr) {
    logger.error(`${logPrefix} Consent evidence write failed — cannot proceed`, { consentWriteErr });
    return 'retryable';
  }

  // Step 2: Check for existing saved method
  const phoneN = canonPhone.slice(1);
  const { data: existing, error: existingError } = await supabase.from('saved_payment_methods')
    .select('id, stripe_payment_method_id')
    .in('customer_phone', [canonPhone, phoneN])
    .eq('is_active', true).eq('gateway', 'stripe').maybeSingle();

  if (existingError) return 'retryable';
  const offerType = existing ? 'replace' : 'save';
  const isExactSameMethod = existing?.stripe_payment_method_id === evidence.paymentMethodId;

  if (isExactSameMethod) {
    logger.info(`${logPrefix} Same Stripe PM already saved — no action`, { paymentId });
    return 'skipped';
  }

  // Step 3: Exact originating channel from payment metadata (no business-current fallback)
  const channelId = (meta._inbound_channel_id as string) || null;
  if (!channelId) {
    logger.error(`${logPrefix} No _inbound_channel_id in payment metadata — fail closed`, { paymentId });
    return 'retryable';
  }

  // Step 4: Create provider-consented offer FIRST (before redisplay mutation)
  const { data: offerResult } = await supabase.rpc('create_provider_consented_offer', {
    p_payment_id: paymentId,
    p_customer_phone: canonPhone,
    p_business_id: businessId,
    p_offer_type: offerType,
    p_consent_source: 'provider_checkout',
    p_consented_at: new Date().toISOString(),
    p_card_display: cardLabel,
    p_current_method_id: existing?.id || null,
    p_channel_id: channelId,
  });

  if (!offerResult) return 'retryable';
  if ((offerResult as Record<string, unknown>).already_exists) {
    logger.info(`${logPrefix} Offer already exists for payment`, { paymentId });
    return 'pending';
  }

  const offerId = (offerResult as Record<string, unknown>).offer_id as string;

  // Step 5: Downgrade PM redisplay to prevent Checkout PIN bypass
  const { downgradeAllowRedisplay } = await import('./stripe-saved-card');
  const downgraded = await downgradeAllowRedisplay(evidence.paymentMethodId);

  if (!downgraded) {
    // Redisplay fence failed — create cleanup operation bound to exact offer
    logger.warn(`${logPrefix} Redisplay downgrade failed — creating cleanup operation`, { paymentId, offerId });
    await supabase.from('provider_cleanup_operations').insert({
      customer_phone: canonPhone,
      gateway: 'stripe',
      provider_account_scope: 'platform',
      operation_type: 'set_allow_redisplay_limited',
      provider_object_id: evidence.paymentMethodId,
      source_event: 'redisplay_downgrade',
      source_offer_id: offerId,
    }).select().maybeSingle();
    // Do NOT proceed to PIN activation — fence not proven
    return 'retryable';
  }

  // Localize before Step 6: establishing the PIN session replaces session_data,
  // which would drop the customer's detected language.
  const activationPrompt = await buildStripeActivationPrompt(supabase, offerType, cardLabel, paymentId, canonPhone, businessId);
  const pinButtonPrompt = await buildStripePinButtonPrompt(supabase, offerType, cardLabel, canonPhone, businessId);

  // Step 6: Establish bot session for PIN entry using normalized digits-only phone
  const pinSessionData = {
    _inbound_channel_id: channelId,
    _save_card_pending: true,
    _save_card_business_id: businessId,
    _save_card_gateway: 'stripe',
    _save_card_payment_id: paymentId,
    _save_card_offer_id: offerId,
    _saved_card_channel_id: channelId,
    _save_card_auth: {
      // Stripe-specific credential evidence (NOT authorization_code — that's Paystack)
      stripe_payment_method_id: evidence.paymentMethodId,
      stripe_customer_id: evidence.customerId,
      card_last4: evidence.cardLast4,
      card_brand: evidence.cardBrand,
      card_exp_month: evidence.cardExpMonth,
      card_exp_year: evidence.cardExpYear,
    },
  };

  let pinSessionId: string | null = null;
  try {
    const { data: sessionResult, error: sessionErr } = await supabase.rpc('establish_saved_card_session', {
      p_canon_phone: canonPhone,
      p_business_id: businessId,
      p_current_step: 'save_card_pin',
      p_session_data: pinSessionData,
    });

    if (sessionErr || !sessionResult) {
      logger.error(`${logPrefix} establish_saved_card_session failed`, { sessionErr });
      // Offer stays 'accepted' — can be retried
      return 'retryable';
    }
    const established = (sessionResult as { session_id?: unknown }).session_id;
    pinSessionId = typeof established === 'string' ? established : null;
  } catch (sessionErr) {
    logger.error(`${logPrefix} Session creation for PIN activation failed`, { sessionErr });
    return 'retryable';
  }

  // Step 7: Fenced activation delivery — claim then send via shared helper
  try {
    const { data: claimed, error: claimActivationErr } = await supabase.rpc('claim_exact_activation_delivery', {
      p_offer_id: offerId,
    });

    if (claimActivationErr) {
      logger.error(`${logPrefix} claim_exact_activation_delivery RPC error`, { offerId, claimActivationErr: claimActivationErr.message });
      return 'retryable';
    }

    if (!claimed) {
      logger.info(`${logPrefix} Activation claim failed — may already be claimed/sent`, { offerId });
      return 'retryable';
    }

    const activationClaimToken = (claimed as Record<string, unknown>).claim_token as string;

    // Shared number: unless the shop's PIN chat is the open chat (or could be opened), the button comes first.
    const activationMessage = await stripeActivationMessage(supabase,
      { canonPhone, businessId, channelId, pinSessionId }, activationPrompt, pinButtonPrompt);

    const { sendWithFencedDelivery } = await import('./saved-card-delivery');
    const outcome = await sendWithFencedDelivery({
      supabase,
      offerId,
      claimToken: activationClaimToken,
      customerPhone: canonPhone,
      businessId,
      channelId,
      messageText: activationMessage.text,
      buttons: activationMessage.buttons,
      markStarted: (id, token) => supabase.rpc('mark_activation_send_started', { p_offer_id: id, p_claim_token: token }),
      // complete_activation_delivery (M395) takes exactly 2 args — no p_customer_phone
      complete: (id, token) => supabase.rpc('complete_activation_delivery', { p_offer_id: id, p_claim_token: token }),
      releasePreEmission: (id, token) => supabase.rpc('release_activation_pre_emission', { p_offer_id: id, p_claim_token: token }),
    });

    if (outcome === 'delivered') {
      // Mark activation prompt sent for legacy tracking
      await supabase.from('payment_saved_card_offers')
        .update({ activation_prompt_sent_at: new Date().toISOString() })
        .eq('id', offerId);
    }
  } catch (sendErr) {
    logger.error(`${logPrefix} Activation delivery failed — offer stays accepted for recovery`, { sendErr, offerId, channelId });
  }
  return 'pending';
}
