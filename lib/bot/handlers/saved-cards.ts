import type { SupabaseClient } from '@supabase/supabase-js';
import type { BotSession } from '../bot-types';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { logger } from '@/lib/logger';
import { STRIPE_PIN_NOT_NOW_PREFIX } from '@/lib/payments/stripe-pin-not-now';

/**
 * Slice 5A: Build a localized sendText wrapper for saved-card messages.
 * Uses the session's _detected_language + business entitlement.
 * Falls back to raw sendText on any failure.
 */
async function buildLocalizedSend(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  session: BotSession,
): Promise<(to: string, text: string, protectedValues?: string[]) => Promise<void>> {
  const translate = await buildLocalizedTranslate(supabase, session);
  return async (to, text, protectedValues?) => sendText(to, await translate(text, protectedValues));
}

/** Same language resolution as buildLocalizedSend, for button bodies and titles. */
async function buildLocalizedTranslate(
  supabase: SupabaseClient,
  session: BotSession,
): Promise<(text: string, protectedValues?: string[]) => Promise<string>> {
  const identity = async (text: string) => text;
  const lang = (session.session_data?._detected_language as string) || '';
  if (!lang || lang === 'en' || !session.business_id) return identity;
  try {
    const { resolveProactiveLocalization } = await import('@/lib/payments/proactive-localization');
    const l10n = await resolveProactiveLocalization(supabase, session.whatsapp_number || '', session.business_id);
    if (l10n.language === 'en') return identity;
    return (text, protectedValues?) => l10n.translate(text, protectedValues);
  } catch {
    return identity;
  }
}

/**
 * #1065 Option A: true only when this session is the live Stripe
 * provider-checkout PIN step for exactly this payment and business.
 * Customer scope is inherent: the session was loaded for the sender's number.
 */
function isOwnStripePinActivation(session: BotSession, paymentId: string | null): boolean {
  const d = session.session_data || {};
  return session.current_step === 'save_card_pin'
    && d._save_card_gateway === 'stripe'
    && typeof d._save_card_payment_id === 'string'
    && (paymentId === null || d._save_card_payment_id === paymentId)
    && !!session.business_id
    && d._save_card_business_id === session.business_id;
}

/**
 * Handle "save card" command — D1: LOCATOR ONLY.
 * Finds the most recent eligible payment ID and delegates to startSavedCardFromPaymentId().
 * All auth/origin/compat/save-replace logic lives in the shared exact-payment helper.
 */
export async function handleSaveCard(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  from: string,
  session: BotSession | null,
  getProfile: () => Promise<{ id: string } | null>,
  bindBusiness?: (businessId: string) => void,
  /** The shop whose chat is open: only its payments may be used (Owner 2026-12-01). */
  openBusinessId?: string | null,
  chooseChat?: import('@/lib/payments/saved-card-offer').ChooseCardPinChat,
): Promise<void> {
  const { canonicalSavedCardPhone } = await import('@/lib/payments/saved-card-compat');
  const phoneP = canonicalSavedCardPhone(from);
  if (!phoneP) {
    await sendText(from, '⚠️ Invalid phone number. Cannot save card.');
    return;
  }
  // E3/F4: Customer-bound latest-payment locator — profile lookup owned by locator
  const paymentId = await findLatestSavedCardPaymentIdForPhone(supabase, phoneP, openBusinessId || null);
  if (!paymentId) {
    await sendText(from, 'No recent payment found. Make a payment first, then type *save card*.');
    return;
  }

  // D1: Delegate ALL authority/eligibility/session logic to the shared exact-payment helper
  const { startSavedCardFromPaymentId } = await import('@/lib/payments/saved-card-offer');
  await startSavedCardFromPaymentId(supabase, sendText, from, session, paymentId, bindBusiness, chooseChat);
}

/**
 * E3: Customer-bound latest-payment locator.
 * Searches ALL payment/customer families and picks the newest by created_at.
 * Fails closed on authority read errors (returns null rather than silently skipping).
 */
export async function findLatestSavedCardPaymentIdForPhone(
  supabase: SupabaseClient,
  canonPhone: string,
  /** When given, only this shop's payments. */
  businessId: string | null = null,
): Promise<string | null> {
  const phoneN = canonPhone.slice(1);
  type Candidate = { id: string; created_at: string };
  const candidates: Candidate[] = [];
  // Unconstrained generic: a structural bound on the Supabase builder type is too deep for tsc.
  const onlyShop = <T,>(query: T): T =>
    businessId ? (query as unknown as { eq(column: string, value: string): T }).eq('business_id', businessId) : query;

  // F3: Find newest successful PAYMENT by payments.created_at across ALL
  // customer-bound entities in each family (not newest entity).
  // Returns: candidate | 'absent' | 'error'
  async function findNewestPaymentInFamily(
    entityTable: string, phoneCol: string, paymentFk: string,
  ): Promise<Candidate | 'absent' | 'error'> {
    // Step 1: Get ALL entity IDs for this phone (not just the newest entity)
    const { data: entities, error: entErr } = await supabase
      .from(entityTable).select('id')
      .or(`${phoneCol}.eq.${sanitizeFilterValue(canonPhone)},${phoneCol}.eq.${sanitizeFilterValue(phoneN)}`);
    if (entErr) { logger.warn(`[SAVE-CARD-LOCATOR] ${entityTable} read error`, entErr.message); return 'error'; }
    if (!entities || entities.length === 0) return 'absent';

    // Step 2: Find the newest successful payment across ALL those entities
    const entityIds = entities.map(e => e.id);
    const { data: pay, error: payErr } = await onlyShop(supabase.from('payments')
      .select('id, created_at').in(paymentFk, entityIds).eq('status', 'success'))
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (payErr) { logger.warn(`[SAVE-CARD-LOCATOR] ${entityTable} payment read error`, payErr.message); return 'error'; }
    return pay as Candidate || 'absent';
  }

  // 1-4: Entity-linked payment families
  const families: Array<[string, string, string]> = [
    ['bookings', 'guest_phone', 'booking_id'],
    ['reservations', 'guest_phone', 'reservation_id'],
    ['invoices', 'customer_phone', 'invoice_id'],
    ['orders', 'delivery_phone', 'order_id'],
  ];

  for (const [table, col, fk] of families) {
    const result = await findNewestPaymentInFamily(table, col, fk);
    if (result === 'error') return null; // DB read error → fail closed
    if (result !== 'absent') candidates.push(result);
  }

  // 5. P3: Campaign donation — get ALL successful donation payment_ids, then newest payment
  {
    const { data: donations, error: donErr } = await supabase
      .from('campaign_donations').select('payment_id')
      .or(`donor_phone.eq.${sanitizeFilterValue(canonPhone)},donor_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .eq('status', 'success');
    if (donErr) { logger.warn('[SAVE-CARD-LOCATOR] donation read error', donErr.message); return null; }
    if (donations && donations.length > 0) {
      const donationPayIds = donations.map(d => d.payment_id).filter(Boolean);
      if (donationPayIds.length > 0) {
        const { data: pay, error: payErr } = await onlyShop(supabase.from('payments')
          .select('id, created_at').in('id', donationPayIds).eq('status', 'success'))
          .order('created_at', { ascending: false }).limit(1).maybeSingle();
        if (payErr) { logger.warn('[SAVE-CARD-LOCATOR] donation payment read error', payErr.message); return null; }
        if (pay) candidates.push(pay as Candidate);
      }
    }
  }

  // 6. F4: Direct profile → user_id → payment (fail closed on profile read error)
  {
    const { data: profile, error: profileErr } = await supabase.from('profiles')
      .select('id')
      .or(`phone.eq.${sanitizeFilterValue(canonPhone)},phone.eq.${sanitizeFilterValue(phoneN)}`)
      .limit(1).maybeSingle();
    if (profileErr) { logger.warn('[SAVE-CARD-LOCATOR] profile read error', profileErr.message); return null; }
    if (profile?.id) {
      const { data: pay, error: payErr } = await onlyShop(supabase.from('payments')
        .select('id, created_at').eq('user_id', profile.id).eq('status', 'success'))
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (payErr) { logger.warn('[SAVE-CARD-LOCATOR] user payment read error', payErr.message); return null; }
      if (pay) candidates.push(pay as Candidate);
    }
  }

  if (candidates.length === 0) return null;
  // Pick the newest by created_at
  candidates.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  return candidates[0].id;
}

/**
 * Handle "remove card" command — removes saved payment methods for the user.
 */
export async function handleRemoveCard(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  from: string,
  session: BotSession | null,
): Promise<void> {
  const { canonicalSavedCardPhone } = await import('@/lib/payments/saved-card-compat');
  const phoneP = canonicalSavedCardPhone(from);
  if (!phoneP) {
    await sendText(from, '⚠️ Invalid phone number.');
    return;
  }
  const phoneN = phoneP.slice(1);

  // #353: Remove saved card — dispatch by gateway
  // Paystack: hard DELETE (existing behavior, unchanged)
  // Stripe: soft revoke (is_active=false) + durable cleanup outbox for provider detach

  // Try Paystack first (existing behavior). At a merchant using its own Paystack account
  // only that merchant's card is removed; everywhere else only the shared card (#1065).
  const { resolvePaystackSavedCardScope, withSavedCardScope } = await import('@/lib/payments/saved-card-scope');
  const scope = session?.business_id ? await resolvePaystackSavedCardScope(supabase, session.business_id) : null;
  const unknownAccount = ['credential_lookup_error', 'gateway_resolution_error', 'gateway_resolution_failed',
    'ambiguous_credential_state', 'byo_paystack_credential_unavailable'];
  if (scope && !scope.eligible && unknownAccount.includes(scope.reason)) {
    // Account unknown (lookup failed): never fall back to deleting the shared card.
    await sendText(from, '⚠️ Could not check your saved card.\n👉 Please try again.');
    return;
  }
  const { data: paystackDeleted } = await withSavedCardScope(supabase
    .from('saved_payment_methods')
    .delete()
    .in('customer_phone', [phoneP, phoneN])
    .eq('is_active', true)
    .eq('gateway', 'paystack'), scope?.eligible ? scope : { byoBusinessId: null })
    .select('card_last4, card_brand');

  if (paystackDeleted && paystackDeleted.length > 0) {
    const card = paystackDeleted[0];
    await sendText(from, `✅ Card removed: ${((card.card_brand as string) || 'Card').toUpperCase()} ****${(card.card_last4 as string) || '****'}\n\n💳 You'll need to enter card details for future payments.`);
    return;
  }

  // Try Stripe: atomic revoke + cleanup enqueue via RPC
  const { data: stripeMethod } = await supabase
    .from('saved_payment_methods')
    .select('id, card_last4, card_brand, stripe_payment_method_id')
    .in('customer_phone', [phoneP, phoneN])
    .eq('is_active', true)
    .eq('gateway', 'stripe')
    .maybeSingle();

  if (stripeMethod) {
    // Atomic: revoke Waaiio authority + enqueue cleanup in one DB transaction
    const { data: revokeResult } = await supabase.rpc('atomic_stripe_revoke_and_enqueue', {
      p_method_id: stripeMethod.id,
      p_customer_phone: phoneP,
      p_provider_object_id: stripeMethod.stripe_payment_method_id || '',
    });

    const result = revokeResult as Record<string, unknown> | null;
    if (!result?.revoked) {
      // Revoke failed — do NOT tell customer card was removed
      await sendText(from, '⚠️ Could not remove card.\n👉 Please try again.');
      return;
    }

    await sendText(from, `✅ Card removed: ${((result.card_brand as string) || 'Card').toUpperCase()} ****${(result.card_last4 as string) || '****'}\n\n💳 You'll need to enter card details for future payments.`);
    return;
  }

  await sendText(from, 'No saved card found.');
}

/**
 * Handle save_card_pin and verify_card_pin steps — PIN creation for saved cards.
 */
export async function handleCardPinStep(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  from: string,
  session: BotSession,
  text: string,
  sendButtons?: (msg: { to: string; body: string; buttons: Array<{ id: string; title: string }> }) => Promise<unknown>,
): Promise<void> {
  let pin = text.trim();
  // #1065 Option A: the Stripe activation "Not now" button is exactly the typed
  // cancel below, but only for this session's own Stripe payment and business.
  // A stale, duplicate, cross-payment or cross-business tap changes nothing.
  if (pin.startsWith(STRIPE_PIN_NOT_NOW_PREFIX)) {
    if (!isOwnStripePinActivation(session, pin.slice(STRIPE_PIN_NOT_NOW_PREFIX.length))) {
      logger.warn('[SAVED-CARD-PIN] Ignored out-of-scope Not now tap', { sessionId: session.id });
      return;
    }
    pin = 'cancel';
  }
  // Slice 5A: localized send wrapper for PIN messages
  const localSend = await buildLocalizedSend(supabase, sendText, session);

  if (pin === 'cancel' || pin === 'exit') {
    const updatedData = { ...session.session_data };
    delete updatedData._save_card_pending;
    delete updatedData._save_card_business_id;
    delete updatedData._save_card_gateway;
    delete updatedData._save_card_auth;
    const { data: cancelled, error: cancelError } = await supabase.rpc('cancel_transaction_card_setup', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_payment_id: session.session_data._save_card_payment_id,
      p_customer_phone: from.startsWith('+') ? from : `+${from}`,
      p_business_id: session.business_id, p_session_data: updatedData,
    });
    if (cancelError || !cancelled?.success) {
      await localSend(from, 'Card setup is still processing. Please try again shortly.');
      return;
    }
    session.version = cancelled.version;
    await localSend(from, 'Card save cancelled.');
    await finishTransactionCardStep(supabase, session.session_data._save_card_payment_id, from, session.business_id);
    return;
  }

  if (!/^\d{4}$/.test(pin)) {
    if (sendButtons && isOwnStripePinActivation(session, null)) {
      // Keep the Stripe activation "Not now" button on the re-prompt (#1065).
      const translate = await buildLocalizedTranslate(supabase, session);
      await sendButtons({
        to: from.replace(/^\+/, ''),
        body: await translate('Please enter exactly *4 digits* for your Waaiio PIN:', ['4', 'Waaiio']),
        buttons: [{ id: `${STRIPE_PIN_NOT_NOW_PREFIX}${session.session_data._save_card_payment_id}`, title: await translate('Not now') }],
      });
      return;
    }
    await localSend(from, 'Please enter exactly *4 digits* for your Waaiio PIN:', ['4', 'Waaiio']);
    return;
  }

  const d = session.session_data;
  const auth = d._save_card_auth as Record<string, unknown>;
  const businessId = d._save_card_business_id as string;
  const gateway = d._save_card_gateway as string;
  const { canonicalSavedCardPhone } = await import('@/lib/payments/saved-card-compat');
  const phoneP = canonicalSavedCardPhone(from);
  if (!phoneP) {
    await localSend(from, 'Invalid phone number. Cannot save card.');
    return;
  }
  const phoneN = phoneP.slice(1);

  // F6: Re-read durable source payment at PIN completion (don't trust session cache alone)
  const paymentId = d._save_card_payment_id as string | undefined;
  // NULL = Waaiio shared-account card; set only for a merchant's own Paystack account (#1065).
  let cardByoBusinessId: string | null = null;
  if (paymentId) {
    const { data: sourcePayment } = await supabase.from('payments')
      .select('id, status, gateway, metadata')
      .eq('id', paymentId).eq('status', 'success').maybeSingle();
    if (!sourcePayment) {
      await localSend(from, 'The payment is no longer available. Please type *save card* again.');
      return;
    }
    if (sourcePayment.gateway !== 'paystack' && sourcePayment.gateway !== 'stripe') {
      await localSend(from, 'Card saving is not available for this payment method.');
      return;
    }
    const freshMeta = (sourcePayment.metadata || {}) as Record<string, unknown>;
    if (freshMeta.payment_origin === 'connect' || (freshMeta.payment_origin === 'byo' && sourcePayment.gateway !== 'paystack')) {
      await localSend(from, 'This payment cannot be used to save a card.');
      return;
    }
    if (freshMeta.payment_origin === 'byo') {
      // Own-account card: saved for the merchant whose Paystack account took this payment.
      const { resolvePaystackSavedCardScope, paystackPaymentMatchesSavedCardScope } = await import('@/lib/payments/saved-card-scope');
      const scope = await resolvePaystackSavedCardScope(supabase, businessId);
      if (!scope.eligible || scope.byoBusinessId === null || !paystackPaymentMatchesSavedCardScope(sourcePayment, businessId, scope)) {
        await localSend(from, 'This payment cannot be used to save a card.');
        return;
      }
      cardByoBusinessId = scope.byoBusinessId;
    }
    if (sourcePayment.gateway === 'paystack') {
      const freshAuth = freshMeta._card_authorization as Record<string, unknown> | undefined;
      if (!freshAuth?.authorization_code || !freshAuth?.email || freshAuth?.reusable !== true) {
        await localSend(from, 'Card authorization is no longer valid. Please type *save card* again.');
        return;
      }
    }
    // Stripe: consent evidence in metadata.stripe_save_consent, validated at offer creation time
  }

  // Guard: verify auth data exists for this gateway
  const hasValidAuth = gateway === 'stripe'
    ? !!(auth?.stripe_payment_method_id && auth?.stripe_customer_id)
    : !!(auth?.authorization_code);
  if (!hasValidAuth || !businessId) {
    // 1. Execute CAS first — before sending anything
    const { data: casPinResult, error: casPinError } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id,
      p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability',
      p_session_data: {},
    });
    // 2. RPC transport error — throw so the outer error boundary handles it
    if (casPinError) {
      logger.error('[SAVED_CARDS] PIN-failure reset CAS RPC error:', casPinError.message);
      throw casPinError;
    }
    // 3. CAS conflict — another message won the race; silent exit, ZERO sends
    if (!casPinResult?.success) {
      if (casPinResult?.reason === 'version_conflict') return;
      logger.error('[SAVED_CARDS] PIN reset CAS unexpected:', casPinResult?.reason);
      throw new Error(`CAS failure: ${casPinResult?.reason || 'unknown'}`);
    }
    // 4. CAS won — update local version then send the recovery message
    session.version = casPinResult.version;
    await localSend(from, 'Something went wrong. Please type *save card* again.');
    return;
  }

  // C6: Revalidate invariants before credential write — dispatch by gateway
  if (gateway !== 'paystack' && gateway !== 'stripe') {
    await localSend(from, 'Card saving is not available for this payment method.');
    return;
  }

  // Hash the PIN with SHA-256 + phone as salt (not reversible)
  const { createHash } = await import('crypto');
  const pinHash = createHash('sha256').update(`${pin}:${phoneP}`).digest('hex');

  // R6-B2: Track commit proven status across gateway paths
  let paystackCommitProven = false;
  let stripeCommitProven = false;

  if (gateway === 'paystack') {
    // ── Paystack first-save (existing behavior, unchanged) ──
    if (auth.reusable !== true) {
      await localSend(from, 'Your card is not reusable. Please try again after your next payment.');
      return;
    }
    const authEmail = (auth.email as string) || null;
    if (!authEmail) {
      const { data: casResetResult } = await supabase.rpc('update_session_cas', {
        p_session_id: session.id, p_expected_version: session.version ?? 0,
        p_current_step: 'select_capability', p_session_data: {},
      });
      if (casResetResult?.success) session.version = casResetResult.version;
      await localSend(from, 'Card authorization email is missing. Please try again after your next payment.');
      return;
    }

    const { error: insertError } = await supabase.from('saved_payment_methods').insert({
      business_id: businessId,
      customer_phone: phoneP,
      gateway,
      byo_business_id: cardByoBusinessId,
      authorization_code: auth.authorization_code as string,
      customer_code: (auth.customer_code as string) || null,
      authorization_email: authEmail,
      card_last4: (auth.last4 as string) || null,
      card_brand: (auth.brand as string) || null,
      card_exp_month: auth.exp_month ? Number(auth.exp_month) : null,
      card_exp_year: auth.exp_year ? Number(auth.exp_year) : null,
      card_type: (auth.card_type as string) || null,
      bank_name: (auth.bank as string) || null,
      is_active: true,
      pin_hash: pinHash,
      pin_attempts: 0,
      last_used_at: new Date().toISOString(),
    });

    if (insertError) {
      const cleanData = { ...session.session_data };
      delete cleanData._save_card_pending;
      delete cleanData._save_card_business_id;
      delete cleanData._save_card_gateway;
      delete cleanData._save_card_auth;
      const { data: casCleanResult } = await supabase.rpc('update_session_cas', {
        p_session_id: session.id, p_expected_version: session.version ?? 0,
        p_current_step: 'select_capability', p_session_data: cleanData,
      });
      if (!casCleanResult?.success) return;
      session.version = casCleanResult.version;

      if (insertError.code === '23505') {
        const { withSavedCardScope } = await import('@/lib/payments/saved-card-scope');
        const { data: existing } = await withSavedCardScope(supabase.from('saved_payment_methods')
          .select('authorization_code').in('customer_phone', [phoneP, phoneN]).eq('is_active', true).eq('gateway', 'paystack'),
        { byoBusinessId: cardByoBusinessId }).maybeSingle();
        if (existing?.authorization_code === (auth.authorization_code as string)) {
          await localSend(from, 'Your card is already saved.');
        } else {
          await localSend(from, 'A card is already saved. Type *save card* again to replace it.');
        }
      } else {
        logger.error('[SAVED_CARDS] first-save-insert-failed:', insertError.message);
        await localSend(from, 'Failed to save card. Please try again.');
      }
      return;
    }

    // I6: Paystack durable acknowledgement — checked commit
    // R6-B2: Track commitProven + exact method/version for fenced confirmation
    const offerId = d._save_card_offer_id as string | undefined;
    if (offerId) {
      const { withSavedCardScope } = await import('@/lib/payments/saved-card-scope');
      const savedMethod = await withSavedCardScope(supabase.from('saved_payment_methods')
        .select('id, credential_version').in('customer_phone', [phoneP, phoneN]).eq('is_active', true).eq('gateway', 'paystack'),
      { byoBusinessId: cardByoBusinessId }).maybeSingle();
      if (savedMethod?.data) {
        const savedMethodId = savedMethod.data.id as string;
        const credentialVersion = (savedMethod.data.credential_version || 1) as number;
        const { data: commitResult, error: commitError } = await supabase.rpc('commit_saved_card_offer', {
          p_offer_id: offerId, p_customer_phone: phoneP,
          p_method_id: savedMethodId,
          p_card_display: `${((auth.brand as string) || 'Card').toUpperCase()} ****${(auth.last4 as string) || '????'}`,
          p_credential_version: credentialVersion,
        });
        if (!commitError && commitResult) {
          paystackCommitProven = true;
        } else {
          // Durable reread: commit RPC failed — check if it actually committed
          const { data: offerReread } = await supabase.from('payment_saved_card_offers')
            .select('state, committed_method_id, committed_credential_version, committed_card_display')
            .eq('id', offerId)
            .single();
          if (offerReread?.state === 'committed'
              && offerReread.committed_method_id === savedMethodId
              && offerReread.committed_credential_version === credentialVersion) {
            paystackCommitProven = true;
          } else {
            logger.warn('[SAVED_CARDS] Paystack commit failed — credential saved but no Card Saved confirmation will be sent', { offerId, commitError: commitError?.message });
          }
        }
      }
    }
  } else if (gateway === 'stripe') {
    // ── Stripe first-save: commit saved credential ──
    const pmId = auth.stripe_payment_method_id as string;
    const custId = auth.stripe_customer_id as string;
    if (!pmId || !custId) {
      await localSend(from, 'Stripe card details are not available. Please try again after your next payment.');
      return;
    }

    // A different Stripe card is already saved: this payment's card replaces it, after the
    // customer's existing PIN is checked (Owner 2026-12-01).
    const { data: currentCard, error: currentCardError } = await supabase.from('saved_payment_methods')
      .select('id, stripe_payment_method_id, stripe_customer_id, credential_version, pin_locked_until')
      .in('customer_phone', [phoneP, phoneN]).eq('is_active', true).eq('gateway', 'stripe').maybeSingle();
    if (currentCardError) {
      await localSend(from, 'Could not check your saved card. Try again.');
      return;
    }
    if (currentCard && currentCard.stripe_payment_method_id && d._save_card_offer_id) {
      // Only an offer made to replace exactly this saved card asks for the existing PIN.
      const { data: offer, error: offerError } = await supabase.from('payment_saved_card_offers')
        .select('offer_type, current_method_id, state').eq('id', d._save_card_offer_id as string).maybeSingle();
      if (offerError) {
        await localSend(from, 'Could not check your saved card. Try again.');
        return;
      }
      // The saved card is already this payment's card while the offer is still open: an earlier
      // try replaced it but could not record the offer, so this PIN finishes that replacement.
      const replacing = currentCard.stripe_payment_method_id !== pmId || offer?.state === 'accepted';
      if (replacing && offer?.offer_type === 'replace' && (!offer.current_method_id || offer.current_method_id === currentCard.id)) {
        await replaceStripeCard(supabase, localSend, from, session, pin, phoneP, phoneN, businessId, currentCard, auth);
        return;
      }
    }

    const { error: insertError } = await supabase.from('saved_payment_methods').insert({
      business_id: businessId,
      customer_phone: phoneP,
      gateway: 'stripe',
      stripe_payment_method_id: pmId,
      stripe_customer_id: custId,
      card_last4: (auth.card_last4 as string) || null,
      card_brand: (auth.card_brand as string) || null,
      card_exp_month: auth.card_exp_month ? Number(auth.card_exp_month) : null,
      card_exp_year: auth.card_exp_year ? Number(auth.card_exp_year) : null,
      is_active: true,
      pin_hash: pinHash,
      pin_attempts: 0,
      last_used_at: new Date().toISOString(),
    });

    if (insertError) {
      const cleanData = { ...session.session_data };
      delete cleanData._save_card_pending;
      delete cleanData._save_card_business_id;
      delete cleanData._save_card_gateway;
      delete cleanData._save_card_auth;
      const { data: casCleanResult } = await supabase.rpc('update_session_cas', {
        p_session_id: session.id, p_expected_version: session.version ?? 0,
        p_current_step: 'select_capability', p_session_data: cleanData,
      });
      if (!casCleanResult?.success) return;
      session.version = casCleanResult.version;

      if (insertError.code === '23505') {
        await localSend(from, 'Your card is already saved.');
      } else {
        logger.error('[SAVED_CARDS] Stripe first-save-insert-failed:', insertError.message);
        await localSend(from, 'Failed to save card. Please try again.');
      }
      return;
    }

    // I6: Stripe durable acknowledgement — checked commit
    // R6-B2: Track commitProven + exact method/version for fenced confirmation
    const stripeOfferId = d._save_card_offer_id as string | undefined;
    if (stripeOfferId) {
      const savedMethod = await supabase.from('saved_payment_methods')
        .select('id, credential_version').in('customer_phone', [phoneP, phoneN]).eq('is_active', true).eq('gateway', 'stripe').maybeSingle();
      if (savedMethod?.data) {
        const savedMethodId = savedMethod.data.id as string;
        const credentialVersion = (savedMethod.data.credential_version || 1) as number;
        const { data: commitResult, error: commitError } = await supabase.rpc('commit_saved_card_offer', {
          p_offer_id: stripeOfferId, p_customer_phone: phoneP,
          p_method_id: savedMethodId,
          p_card_display: `${((auth.card_brand as string) || 'Card').toUpperCase()} ****${(auth.card_last4 as string) || '????'}`,
          p_credential_version: credentialVersion,
        });
        if (!commitError && commitResult) {
          stripeCommitProven = true;
        } else {
          // Durable reread: commit RPC failed — check if it actually committed
          const { data: offerReread } = await supabase.from('payment_saved_card_offers')
            .select('state, committed_method_id, committed_credential_version, committed_card_display')
            .eq('id', stripeOfferId)
            .single();
          if (offerReread?.state === 'committed'
              && offerReread.committed_method_id === savedMethodId
              && offerReread.committed_credential_version === credentialVersion) {
            stripeCommitProven = true;
          } else {
            logger.warn('[SAVED_CARDS] Stripe commit failed — credential saved but no Card Saved confirmation will be sent', { stripeOfferId, commitError: commitError?.message });
          }
        }
      }
    }
  }

  // R6-B2: Merge commitProven from gateway-specific paths
  const commitProven = gateway === 'paystack' ? paystackCommitProven : stripeCommitProven;

  const cardLabel = gateway === 'stripe'
    ? `${((auth.card_brand as string) || 'Card').toUpperCase()} ****${(auth.card_last4 as string) || '????'}`
    : `${((auth.brand as string) || 'Card').toUpperCase()} ****${(auth.last4 as string) || '????'}`;

  // Clear save data from session
  const cleanData = { ...session.session_data };
  delete cleanData._save_card_pending;
  delete cleanData._save_card_business_id;
  delete cleanData._save_card_gateway;
  delete cleanData._save_card_auth;
  await supabase.rpc('update_session_cas', {
    p_session_id: session.id, p_expected_version: session.version ?? 0,
    p_current_step: 'select_capability', p_session_data: cleanData,
  });

  // I6: Durable confirmation — committed → confirmed with fenced delivery
  // R5-B2: No sendText fallback for provider-consented offers — recovery worker handles retries
  // R5-B5: Use durable claim authority (customer_phone, business_id, channel_id) from claim, not session fields
  // R6-B2: Only enter confirmation if commitProven — zero Card Saved sends on commit failure
  const finalOfferId = d._save_card_offer_id as string | undefined;

  if (finalOfferId && commitProven) {
    // Provider-consented offer path — use fenced delivery, NO sendText fallback
    try {
      const { data: claimed, error: claimErr } = await supabase.rpc('claim_confirmation_delivery', {
        p_offer_id: finalOfferId,
      });

      if (claimErr) {
        logger.error('[SAVED_CARDS] Confirmation claim RPC error — offer stays committed for recovery', { finalOfferId, claimErr: claimErr.message });
      } else if (claimed) {
        // R5-B5: Extract durable authority from claim — do NOT use phoneP, businessId, or session fields
        const claim = claimed as Record<string, unknown>;
        const claimCustomerPhone = claim.customer_phone as string;
        const claimBusinessId = claim.business_id as string;
        const claimChannelId = claim.channel_id as string;
        const confirmClaimToken = claim.claim_token as string;
        // R7-B4: Fail closed if committed_card_display is missing — do not use session-derived fallback
        if (!claim.committed_card_display) {
          logger.error('[SAVED_CARDS] Confirmation claim missing committed_card_display — fail closed', { offerId: finalOfferId });
          // Do not send unverified card display. Offer stays committed for investigation.
          return;
        }
        const claimCardDisplay = claim.committed_card_display as string;

        let confirmationMsg = `💳 Card saved! *${claimCardDisplay}*\n\n🔒 Waaiio PIN set successfully. You'll need this Waaiio PIN when using your saved card.\n\nFor privacy, you can delete your PIN message from this chat. Type *remove card* anytime to delete this card.`;
        // Slice 5A: Localize presentation before fenced delivery — protect card display + brand
        try {
          const { resolveProactiveLocalization } = await import('@/lib/payments/proactive-localization');
          const l10n = await resolveProactiveLocalization(supabase, claimCustomerPhone, claimBusinessId);
          if (l10n.language !== 'en') {
            confirmationMsg = await l10n.translate(confirmationMsg, [claimCardDisplay, 'Waaiio']);
          }
        } catch { /* fail closed to English */ }

        if (!claimChannelId) {
          logger.warn('[SAVED_CARDS] Claim has no channel_id — releasing for recovery', { finalOfferId });
          const { data: released, error: relErr } = await supabase.rpc('release_confirmation_pre_emission', {
            p_offer_id: finalOfferId, p_claim_token: confirmClaimToken,
          });
          if (relErr || !released) {
            logger.error('[SAVED_CARDS] Channel-missing release unsuccessful', { relErr, released, finalOfferId });
          }
        } else {
          const { sendWithFencedDelivery } = await import('@/lib/payments/saved-card-delivery');
          const confirmOutcome = await sendWithFencedDelivery({
            supabase,
            offerId: finalOfferId,
            claimToken: confirmClaimToken,
            customerPhone: claimCustomerPhone,
            businessId: claimBusinessId,
            channelId: claimChannelId,
            messageText: confirmationMsg,
            markStarted: (id, token) => supabase.rpc('mark_confirmation_send_started', { p_offer_id: id, p_claim_token: token }),
            // complete_confirmation_delivery (M398) takes 3 args — includes p_customer_phone
            complete: (id, token) => supabase.rpc('complete_confirmation_delivery', { p_offer_id: id, p_claim_token: token, p_customer_phone: claimCustomerPhone }),
            releasePreEmission: (id, token) => supabase.rpc('release_confirmation_pre_emission', { p_offer_id: id, p_claim_token: token }),
          });
          if (confirmOutcome === 'delivered') await finishTransactionCardStep(supabase, d._save_card_payment_id, claimCustomerPhone, claimBusinessId);
        }
      } else {
        // Claim returned null — offer not committed, or already confirmed by another worker.
        // R5-B2: Do NOT fall back to sendText. Silent return. Recovery worker handles it.
        logger.warn('[SAVED_CARDS] Confirmation claim returned null — not committed or already confirmed', { finalOfferId });
      }
    } catch (confirmErr) {
      logger.error('[SAVED_CARDS] Fenced confirmation delivery failed — offer stays committed for recovery', { confirmErr });
    }
  } else if (finalOfferId && !commitProven) {
    // R6-B2: Commit not proven — zero Card Saved sends. Recovery will handle if commit actually succeeded.
    logger.warn('[SAVED_CARDS] Commit not proven — skipping confirmation delivery', { finalOfferId });
  } else {
    // Legacy path WITHOUT offer_id — Paystack saves that predate the offer lifecycle.
    // These don't have fenced delivery; sendText is acceptable here.
    const confirmationMsg = `💳 Card saved! *${cardLabel}*\n\n🔒 Waaiio PIN set successfully. You'll need this Waaiio PIN when using your saved card.\n\nFor privacy, you can delete your PIN message from this chat. Type *remove card* anytime to delete this card.`;
    try {
      await localSend(from, confirmationMsg, [cardLabel, 'Waaiio']);
      await finishTransactionCardStep(supabase, d._save_card_payment_id, from, businessId);
    } catch (confirmErr) {
      logger.error('[SAVED_CARDS] Legacy confirmation delivery failed', { confirmErr });
    }
  }
}

/**
 * Handle replace_card_pin step — PIN verification + CAS-protected credential replacement.
 */
export async function handleReplacementPinStep(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  from: string,
  session: BotSession,
  text: string,
): Promise<void> {
  const input = text.trim();
  // Slice 5A: localized send wrapper for replacement PIN messages
  const localSend = await buildLocalizedSend(supabase, sendText, session);
  const { canonicalSavedCardPhone } = await import('@/lib/payments/saved-card-compat');
  const phoneP = canonicalSavedCardPhone(from);
  if (!phoneP) {
    await localSend(from, 'Invalid phone number.');
    return;
  }
  const phoneN = phoneP.slice(1);
  const d = session.session_data;
  const methodId = d._replace_method_id as string;
  const paymentId = d._replace_payment_id as string;
  const expectedStateHash = d._replace_expected_state_hash as string;

  if (input === 'cancel' || input === 'exit') {
    // Clear replacement data via CAS
    const cleanData = { ...d };
    delete cleanData._replace_method_id;
    delete cleanData._replace_payment_id;
    delete cleanData._replace_expected_state_hash;
    const { data: casResult } = await supabase.rpc('cancel_transaction_card_setup', {
      p_session_id: session.id,
      p_expected_version: session.version ?? 0,
      p_payment_id: paymentId, p_customer_phone: phoneP, p_business_id: session.business_id,
      p_session_data: cleanData,
    });
    if (!casResult?.success) {
      await localSend(from, 'Card setup is still processing. Please try again shortly.');
      return;
    }
    session.version = casResult.version;
    await localSend(from, 'Card replacement cancelled. Your existing card is unchanged.');
    await finishTransactionCardStep(supabase, paymentId, from, session.business_id);
    return;
  }

  if (!/^\d{4}$/.test(input)) {
    await localSend(from, 'Please enter your *4-digit Waaiio PIN* to confirm replacement, or type *cancel*:', ['4', 'Waaiio']);
    return;
  }

  if (!methodId || !paymentId || !expectedStateHash) {
    // Corrupt session state — CAS reset
    const { data: casResult } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id,
      p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability',
      p_session_data: {},
    });
    if (casResult?.success) session.version = casResult.version;
    await localSend(from, 'Something went wrong. Please type *save card* again.');
    return;
  }

  // 1. Re-read method with customer-scoped authorization
  const businessId = session.business_id;

  const { data: method } = await supabase
    .from('saved_payment_methods')
    .select('id, authorization_code, customer_code, card_last4, card_brand, pin_hash, pin_attempts, pin_locked_until, gateway, byo_business_id')
    .eq('id', methodId)
    .in('customer_phone', [phoneP, phoneN])
    .eq('is_active', true)
    .maybeSingle();

  if (!method) {
    await localSend(from, 'Your saved card was removed during replacement. Type *save card* to save a new card.');
    // Clean session
    await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability', p_session_data: {},
    });
    return;
  }

  // 2. Re-read payment and extract fresh _card_authorization
  // Payment may be from a different business (global saved card)
  const { data: paymentRow } = await supabase
    .from('payments')
    .select('id, status, business_id, gateway, metadata')
    .eq('id', paymentId)
    .eq('status', 'success')
    .eq('gateway', 'paystack')
    .maybeSingle();

  if (!paymentRow) {
    await localSend(from, 'The payment is no longer available. Please try again after your next payment.');
    await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability', p_session_data: {},
    });
    return;
  }

  const meta = (paymentRow.metadata || {}) as Record<string, unknown>;
  // C7: Revalidate source origin + reusable + compatibility at PIN completion
  if (meta.payment_origin !== 'platform' && meta.payment_origin !== 'byo') {
    await localSend(from, 'This payment cannot be used to replace your card.');
    await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability', p_session_data: {},
    });
    return;
  }
  const newAuth = meta._card_authorization as Record<string, unknown> | undefined;
  if (!newAuth?.authorization_code || !newAuth?.customer_code || newAuth?.reusable !== true) {
    await localSend(from, 'The payment card cannot be saved. Please try again after your next payment.');
    await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability', p_session_data: {},
    });
    return;
  }

  // 3. Verify customer_code matches
  if (method.customer_code !== (newAuth.customer_code as string)) {
    logger.error('[SAVED_CARDS] replacement-pin-customer-code-mismatch', { methodId: method.id });
    await localSend(from, 'The new card belongs to a different account. Please type *remove card* first, then *save card*.');
    await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability', p_session_data: {},
    });
    return;
  }

  // 4. Verify expected state hash (CAS fence)
  const { createHash } = await import('crypto');
  const currentStateHash = createHash('sha256').update(`${method.id}:${method.authorization_code}:${method.customer_code}`).digest('hex');
  if (currentStateHash !== expectedStateHash) {
    // State changed since replacement was initiated — check if idempotent
    if (method.authorization_code === (newAuth.authorization_code as string)) {
      await localSend(from, 'Your saved card is already up to date.');
    } else {
      await localSend(from, 'Your card was already updated. Type *save card* again if needed.');
    }
    await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability', p_session_data: {},
    });
    return;
  }

  // F7+R5: Require businessId and re-resolve compatibility before credential UPDATE
  if (!businessId) {
    await localSend(from, 'Could not determine the business. Please try again.');
    await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability', p_session_data: {},
    });
    return;
  }
  // The new card and the card it replaces must be on the same Paystack account (#1065).
  const { resolvePaystackSavedCardScope, paystackPaymentMatchesSavedCardScope, withSavedCardScope } = await import('@/lib/payments/saved-card-scope');
  const scope = await resolvePaystackSavedCardScope(supabase, businessId);
  {
    if (!scope.eligible || !paystackPaymentMatchesSavedCardScope(paymentRow, businessId, scope)
      || (method.byo_business_id ?? null) !== scope.byoBusinessId) {
      await localSend(from, 'Card replacement is not available for this business\'s payment setup.');
      await supabase.rpc('update_session_cas', {
        p_session_id: session.id, p_expected_version: session.version ?? 0,
        p_current_step: 'select_capability', p_session_data: {},
      });
      return;
    }
  }

  // 5. Verify PIN using canonical savedPaymentAdapter.verifyPin()
  const { savedPaymentAdapter } = await import('@/lib/payments/saved-payment-adapter');
  const pinResult = await savedPaymentAdapter.verifyPin(supabase, methodId, businessId || '', phoneP, input);

  if (!pinResult.valid) {
    if (pinResult.locked) {
      await localSend(from, '🔒 Too many wrong attempts. Your card is locked for 30 minutes. Try again later.', ['30']);
    } else {
      await localSend(from, `❌ Wrong PIN. ${pinResult.attemptsRemaining} attempt${pinResult.attemptsRemaining === 1 ? '' : 's'} remaining.`, [String(pinResult.attemptsRemaining)]);
    }
    return; // Old card completely unchanged (PIN wrong/locked)
  }

  // Require authorization_email from the new payment
  const newAuthEmail = (newAuth.email as string) || null;
  if (!newAuthEmail) {
    await localSend(from, 'Card authorization email is missing. Please try again after your next payment.');
    await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability', p_session_data: {},
    });
    return;
  }

  // 6. CAS-protected conditional UPDATE (customer-scoped, no business_id fence; fenced to
  // the card's Paystack account so a shared card never becomes an own-account card or back)
  const { data: updateResult, error: updateError } = await withSavedCardScope(supabase
    .from('saved_payment_methods')
    .update({
      authorization_code: newAuth.authorization_code as string,
      customer_code: newAuth.customer_code as string,
      authorization_email: newAuthEmail,
      card_last4: (newAuth.last4 as string) || null,
      card_brand: (newAuth.brand as string) || null,
      card_exp_month: newAuth.exp_month ? Number(newAuth.exp_month) : null,
      card_exp_year: newAuth.exp_year ? Number(newAuth.exp_year) : null,
      card_type: (newAuth.card_type as string) || null,
      bank_name: (newAuth.bank as string) || null,
      pin_attempts: 0,
      pin_locked_until: null,
      last_used_at: new Date().toISOString(),
      // pin_hash NOT in SET → preserved
    })
    .eq('id', methodId)
    .in('customer_phone', [phoneP, phoneN])
    .eq('gateway', 'paystack')
    .eq('is_active', true)
    .eq('authorization_code', method.authorization_code!)
    .eq('customer_code', method.customer_code!), scope.eligible ? scope : { byoBusinessId: null })
    .select('id');

  if (updateError) {
    logger.error('[SAVED_CARDS] replacement-update-error:', updateError.message);
    await localSend(from, 'Failed to update your card. Please try again.');
    return;
  }

  if (!updateResult || updateResult.length === 0) {
    // Zero-row update — re-read and classify
    const { data: reRead } = await supabase
      .from('saved_payment_methods')
      .select('authorization_code')
      .eq('id', methodId)
      .eq('is_active', true)
      .maybeSingle();

    if (reRead?.authorization_code === (newAuth.authorization_code as string)) {
      // Idempotent success — same replacement already committed
      logger.info('[SAVED_CARDS] replacement-idempotent-success', { methodId });
    } else {
      // Stale conflict — another replacement won
      await localSend(from, 'Your card was already updated by another request. Type *save card* to check.');
      await supabase.rpc('update_session_cas', {
        p_session_id: session.id, p_expected_version: session.version ?? 0,
        p_current_step: 'select_capability', p_session_data: {},
      });
      return;
    }
  }

  // 7. Clean session via CAS
  const cleanData = { ...d };
  delete cleanData._replace_method_id;
  delete cleanData._replace_payment_id;
  delete cleanData._replace_expected_state_hash;
  const { data: cleanCas } = await supabase.rpc('update_session_cas', {
    p_session_id: session.id,
    p_expected_version: session.version ?? 0,
    p_current_step: 'select_capability',
    p_session_data: cleanData,
  });
  if (cleanCas?.success) session.version = cleanCas.version;

  const newLabel = `${((newAuth.brand as string) || 'Card').toUpperCase()} ****${(newAuth.last4 as string) || '????'}`;
  logger.info('[SAVED_CARDS] card-replaced', { businessId, methodId });

  // Durable replacement acknowledgement: committed → confirmed
  const replaceOfferId = d._replace_offer_id as string | undefined;
  if (replaceOfferId) {
    // Read credential_version for committed evidence binding
    const { data: updatedMethod } = await supabase.from('saved_payment_methods')
      .select('id, credential_version').eq('id', methodId).eq('is_active', true).maybeSingle();
    if (updatedMethod) {
      const { data: commitResult } = await supabase.rpc('commit_saved_card_offer', {
        p_offer_id: replaceOfferId, p_customer_phone: phoneP,
        p_method_id: updatedMethod.id,
        p_card_display: newLabel,
        p_credential_version: updatedMethod.credential_version || 1,
      });
      if (!commitResult) {
        logger.warn('[SAVED_CARDS] Replacement commit RPC failed — credential replaced but offer not committed');
        return;
      }
    } else return;
  }

  if (replaceOfferId) {
    const { data: claim, error: claimError } = await supabase.rpc('claim_confirmation_delivery', {
      p_offer_id: replaceOfferId,
    });
    if (claimError || !claim?.channel_id || !claim.committed_card_display) return;
    let acknowledgment = `💳 Card updated to *${claim.committed_card_display}*!\n\n🔒 Your existing Waaiio PIN still works. Type *remove card* anytime to remove.`;
    try {
      const { resolveProactiveLocalization } = await import('@/lib/payments/proactive-localization');
      const l10n = await resolveProactiveLocalization(supabase, claim.customer_phone, claim.business_id);
      if (l10n.language !== 'en') acknowledgment = await l10n.translate(acknowledgment, [claim.committed_card_display, 'Waaiio']);
    } catch { /* retain the acknowledged card label in English */ }
    const { sendWithFencedDelivery } = await import('@/lib/payments/saved-card-delivery');
    const outcome = await sendWithFencedDelivery({
      supabase, offerId: replaceOfferId, claimToken: claim.claim_token,
      customerPhone: claim.customer_phone, businessId: claim.business_id, channelId: claim.channel_id,
      messageText: acknowledgment,
      markStarted: (id, token) => supabase.rpc('mark_confirmation_send_started', { p_offer_id: id, p_claim_token: token }),
      complete: (id, token) => supabase.rpc('complete_confirmation_delivery', { p_offer_id: id, p_claim_token: token, p_customer_phone: claim.customer_phone }),
      releasePreEmission: (id, token) => supabase.rpc('release_confirmation_pre_emission', { p_offer_id: id, p_claim_token: token }),
    });
    if (outcome === 'delivered') await finishTransactionCardStep(supabase, paymentId, claim.customer_phone, claim.business_id);
    return;
  }
  try {
    await localSend(from, `💳 Card updated to *${newLabel}*!\n\n🔒 Your existing Waaiio PIN still works. Type *remove card* anytime to remove.`, [newLabel, 'Waaiio']);
    await finishTransactionCardStep(supabase, paymentId, from, businessId);
  } catch (confirmErr) {
    logger.error('[SAVED_CARDS] Replacement confirmation delivery failed', { confirmErr });
  }
}

/**
 * Stripe: the card of this payment replaces the customer's saved Stripe card. Same rules as
 * the Paystack replacement: the existing PIN must be right (wrong tries count and lock the
 * card), the old card stays unchanged until then, the PIN itself is kept, and the change is
 * fenced on the card being the one read. The old card is then detached at Stripe.
 */
async function replaceStripeCard(
  supabase: SupabaseClient,
  localSend: (to: string, text: string, protectedValues?: string[]) => Promise<void>,
  from: string,
  session: BotSession,
  pin: string,
  phoneP: string,
  phoneN: string,
  businessId: string,
  current: { id: string; stripe_payment_method_id: string; stripe_customer_id: string | null; credential_version: number | null; pin_locked_until: string | null },
  auth: Record<string, unknown>,
): Promise<void> {
  const d = session.session_data;
  const paymentId = d._save_card_payment_id as string | undefined;
  const offerId = d._save_card_offer_id as string | undefined;
  const resetSession = async () => {
    const { data } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'select_capability', p_session_data: {},
    });
    if (data?.success) session.version = data.version;
  };

  if (current.pin_locked_until && new Date(current.pin_locked_until) > new Date()) {
    await localSend(from, '🔒 Too many wrong attempts. Your card is locked for 30 minutes. Try again later.', ['30']);
    return;
  }
  const { savedPaymentAdapter } = await import('@/lib/payments/saved-payment-adapter');
  const pinResult = await savedPaymentAdapter.verifyPin(supabase, current.id, businessId, phoneP, pin);
  if (!pinResult.valid) {
    if (pinResult.locked) {
      await localSend(from, '🔒 Too many wrong attempts. Your card is locked for 30 minutes. Try again later.', ['30']);
    } else {
      await localSend(from, `❌ Wrong PIN. ${pinResult.attemptsRemaining} attempt${pinResult.attemptsRemaining === 1 ? '' : 's'} remaining.`, [String(pinResult.attemptsRemaining)]);
    }
    return; // Old card completely unchanged (PIN wrong/locked)
  }

  const newPm = auth.stripe_payment_method_id as string;
  const newCustomer = auth.stripe_customer_id as string;
  if (current.stripe_customer_id && current.stripe_customer_id !== newCustomer) {
    logger.error('[SAVED_CARDS] stripe-replacement-customer-mismatch', { methodId: current.id });
    await localSend(from, 'The new card belongs to a different account. Please type *remove card* first, then *save card*.');
    await resetSession();
    return;
  }

  // The PIN chat is taken before the card changes. A "cancel" that won first leaves this chat
  // changed, so nothing is replaced; a later "cancel" finds no PIN question to cancel.
  const pinStep = session.current_step;
  const cleanData = { ...d };
  delete cleanData._save_card_pending;
  delete cleanData._save_card_business_id;
  delete cleanData._save_card_gateway;
  delete cleanData._save_card_auth;
  delete cleanData._replaced_stripe_pm;
  const { data: claimed } = await supabase.rpc('update_session_cas', {
    p_session_id: session.id, p_expected_version: session.version ?? 0,
    p_current_step: 'select_capability', p_session_data: cleanData,
  });
  if (!claimed?.success) {
    logger.warn('[SAVED_CARDS] stripe-replacement-chat-changed', { methodId: current.id });
    return;
  }
  session.version = claimed.version;
  // Puts the PIN question back so the customer's next PIN tries again; `keep` holds what that
  // try still has to do.
  const reopenPinQuestion = async (keep: Record<string, unknown> = {}) => {
    const { data } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: pinStep, p_session_data: { ...d, ...keep },
    });
    if (data?.success) session.version = data.version;
    else logger.error('[SAVED_CARDS] stripe-replacement-reopen-failed', { methodId: current.id, keep });
  };
  // The replaced card is detached at Stripe by the provider cleanup worker, from this queue row.
  const queueDetach = async (oldPm: string): Promise<boolean> => {
    const { error } = await supabase.from('provider_cleanup_operations').insert({
      customer_phone: phoneP, gateway: 'stripe', provider_account_scope: 'platform', operation_type: 'detach',
      provider_object_id: oldPm, source_event: 'replacement', source_offer_id: offerId || null,
    });
    if (!error || error.code === '23505') return true;
    logger.error('[SAVED_CARDS] stripe-replacement-cleanup-enqueue-failed', { methodId: current.id, code: error.code });
    return false;
  };

  // An earlier try may already have put this card in place without recording the offer
  // (see the check in handleCardPinStep): then only the offer is left to record.
  let committedVersion = current.credential_version || 1;
  if (current.stripe_payment_method_id !== newPm) {
    const newVersion = committedVersion + 1;
    const { data: updated, error: updateError } = await supabase.from('saved_payment_methods')
      .update({
        stripe_payment_method_id: newPm,
        stripe_customer_id: newCustomer,
        card_last4: (auth.card_last4 as string) || null,
        card_brand: (auth.card_brand as string) || null,
        card_exp_month: auth.card_exp_month ? Number(auth.card_exp_month) : null,
        card_exp_year: auth.card_exp_year ? Number(auth.card_exp_year) : null,
        credential_version: newVersion,
        pin_attempts: 0,
        pin_locked_until: null,
        last_used_at: new Date().toISOString(),
        // pin_hash NOT in SET → preserved
      })
      .eq('id', current.id)
      .in('customer_phone', [phoneP, phoneN])
      .eq('gateway', 'stripe')
      .eq('is_active', true)
      .eq('stripe_payment_method_id', current.stripe_payment_method_id)
      .select('id, credential_version');
    if (updateError) {
      logger.error('[SAVED_CARDS] stripe-replacement-update-error:', updateError.message);
      await reopenPinQuestion();
      await localSend(from, 'Failed to update your card. Please try again.');
      return;
    }
    committedVersion = newVersion;
    if (!updated || updated.length === 0) {
      const { data: reRead } = await supabase.from('saved_payment_methods')
        .select('stripe_payment_method_id, credential_version').eq('id', current.id).eq('is_active', true).maybeSingle();
      if (reRead?.stripe_payment_method_id !== newPm) {
        await localSend(from, 'Your card was already updated by another request. Type *save card* to check.');
        return;
      }
      committedVersion = (reRead.credential_version as number) || newVersion;
      logger.info('[SAVED_CARDS] stripe-replacement-idempotent-success', { methodId: current.id });
    }

    // The old card's id is gone from the saved card now: until its detach is queued, the PIN
    // question keeps it, and the next right PIN queues it before the offer is recorded.
    if (!await queueDetach(current.stripe_payment_method_id)) {
      await reopenPinQuestion({ _replaced_stripe_pm: current.stripe_payment_method_id });
      await localSend(from, 'Something went wrong. Please try again.');
      return;
    }
  } else if (typeof d._replaced_stripe_pm === 'string' && d._replaced_stripe_pm !== newPm) {
    if (!await queueDetach(d._replaced_stripe_pm)) {
      await reopenPinQuestion();
      await localSend(from, 'Something went wrong. Please try again.');
      return;
    }
  }

  const newLabel = `${((auth.card_brand as string) || 'Card').toUpperCase()} ****${(auth.card_last4 as string) || '????'}`;
  logger.info('[SAVED_CARDS] stripe-card-replaced', { businessId, methodId: current.id });
  if (!offerId) {
    await localSend(from, `💳 Card updated to *${newLabel}*!\n\n🔒 Your existing Waaiio PIN still works. Type *remove card* anytime to remove.`, [newLabel, 'Waaiio']);
    await finishTransactionCardStep(supabase, paymentId, from, businessId);
    return;
  }
  const { data: committed, error: commitError } = await supabase.rpc('commit_saved_card_offer', {
    p_offer_id: offerId, p_customer_phone: phoneP, p_method_id: current.id,
    p_card_display: newLabel, p_credential_version: committedVersion,
  });
  if (commitError) {
    // The card is in place but the offer is not recorded: the PIN question is put back, and
    // the customer's next right PIN records it.
    logger.warn('[SAVED_CARDS] stripe-replacement-commit-error — PIN question put back', { offerId, code: commitError.code });
    await reopenPinQuestion();
    await localSend(from, 'Something went wrong. Please try again.');
    return;
  }
  if (!committed) {
    logger.warn('[SAVED_CARDS] Stripe replacement offer no longer open — card replaced but offer not committed', { offerId });
    return;
  }
  const { data: claim, error: claimError } = await supabase.rpc('claim_confirmation_delivery', { p_offer_id: offerId });
  if (claimError || !claim?.channel_id || !claim.committed_card_display) return;
  let acknowledgment = `💳 Card updated to *${claim.committed_card_display}*!\n\n🔒 Your existing Waaiio PIN still works. Type *remove card* anytime to remove.`;
  try {
    const { resolveProactiveLocalization } = await import('@/lib/payments/proactive-localization');
    const l10n = await resolveProactiveLocalization(supabase, claim.customer_phone, claim.business_id);
    if (l10n.language !== 'en') acknowledgment = await l10n.translate(acknowledgment, [claim.committed_card_display, 'Waaiio']);
  } catch { /* retain the acknowledged card label in English */ }
  const { sendWithFencedDelivery } = await import('@/lib/payments/saved-card-delivery');
  const outcome = await sendWithFencedDelivery({
    supabase, offerId, claimToken: claim.claim_token,
    customerPhone: claim.customer_phone, businessId: claim.business_id, channelId: claim.channel_id,
    messageText: acknowledgment,
    markStarted: (id, token) => supabase.rpc('mark_confirmation_send_started', { p_offer_id: id, p_claim_token: token }),
    complete: (id, token) => supabase.rpc('complete_confirmation_delivery', { p_offer_id: id, p_claim_token: token, p_customer_phone: claim.customer_phone }),
    releasePreEmission: (id, token) => supabase.rpc('release_confirmation_pre_emission', { p_offer_id: id, p_claim_token: token }),
  });
  if (outcome === 'delivered') await finishTransactionCardStep(supabase, paymentId, claim.customer_phone, claim.business_id);
}

async function finishTransactionCardStep(...args: Parameters<typeof import('@/lib/payments/transaction-followup').finishTransactionCardStep>): Promise<void> {
  const followup = await import('@/lib/payments/transaction-followup');
  await followup.finishTransactionCardStep(...args);
}
