/**
 * Terminal effect manifest client — typed wrappers for Phase A v15 RPCs.
 *
 * All functions accept a SupabaseClient (service_role) and return structured results.
 * These are thin wrappers; the DB RPCs enforce all authority/state-machine invariants.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

// ─── Payment context for determining applicable effects ───

interface PaymentContext {
  id: string;
  booking_id?: string | null;
  reservation_id?: string | null;
  order_id?: string | null;
  invoice_id?: string | null;
  campaign_id?: string | null;
}

/**
 * Determine the applicable Stage-3 effects for a payment based on its entity type
 * and available context (customer phone, email, sender, capabilities).
 */
export function computeApplicableEffects(
  payment: PaymentContext,
  opts: {
    hasCustomerPhone: boolean;
    hasGuestEmail?: boolean;
    hasDonationEmail?: boolean;
    hasSender?: boolean;
    /** True when the payment originated from WhatsApp AND the durable inbound channel is missing. */
    whatsappOriginMissingChannel?: boolean;
    hasLoyalty?: boolean;
    hasReferral?: boolean;
    hasMembership?: boolean;
    hasFeedback?: boolean;
    isTicketing?: boolean;
    skipLoyalty?: boolean;
    skipAutomation?: boolean;
    amountPaid?: number;
    /** M394/Phase 2D: Durable direct order bank transfer — suppresses owner WA/email, receipt, loyalty WA */
    isDirectOrderTransfer?: boolean;
    /** M394/Phase 2D: Customer email available for direct order bank transfer */
    hasCustomerEmail?: boolean;
    /** Web shop (#1201 step 2, Q9): a code-confirmed email for a web order's emailed receipt. */
    hasWebOrderEmail?: boolean;
    /** #1760 S16a: a Scan to Pay payment (payment link, no entity). */
    isScanToPay?: boolean;
    /** #1760 S16a: the Scan to Pay customer typed an email for their receipt. */
    hasScanToPayEmail?: boolean;
  },
): string[] {
  // #1760 S16a: the exact Scan to Pay step list. The payer's phone, a sender and capabilities never
  // add a step, so nothing can message the customer on WhatsApp. owner_notif_whatsapp stays (the
  // database requires it for every non-direct payment) and completes with no send.
  if (opts.isScanToPay) {
    const scanEffects = ['owner_notif_whatsapp', 'owner_notif_email', 'owner_notif_inapp'];
    if (opts.hasScanToPayEmail) scanEffects.push('customer_order_email');
    return scanEffects;
  }

  const effects: string[] = [];

  const effectiveSender = opts.hasSender || !!opts.whatsappOriginMissingChannel;
  const isDirect = !!opts.isDirectOrderTransfer;

  // Required external
  if (effectiveSender) {
    effects.push('customer_whatsapp');
  }
  // M394/Phase 2D: Direct order bank transfers do NOT gain owner WhatsApp/email
  if (!isDirect) {
    effects.push('owner_notif_whatsapp');
    effects.push('owner_notif_email');
  }
  if (payment.campaign_id && opts.hasDonationEmail) effects.push('donation_receipt_email');

  // Required internal
  // M394/Phase 2D: Direct order transfers INCLUDE owner_notif_inapp (transfer_confirmed)
  if (payment.booking_id || payment.reservation_id || payment.campaign_id || isDirect) {
    effects.push('owner_notif_inapp');
  }
  if (payment.invoice_id || payment.campaign_id) {
    effects.push('session_deactivation');
  }
  if (opts.hasLoyalty && !opts.skipLoyalty) effects.push('loyalty_award');
  if (opts.isTicketing) {
    effects.push('ticket_inventory_finalization');
    effects.push('ticket_row_creation');
  }

  // Optional
  if (opts.hasCustomerPhone) effects.push('crm_visit_increment');
  if (opts.hasCustomerPhone && opts.hasReferral) effects.push('referral_generation');
  if (opts.hasCustomerPhone && opts.hasMembership) effects.push('membership_tier_assignment');
  if (opts.hasCustomerPhone && opts.hasFeedback) effects.push('feedback_marker');
  // M394/Phase 2D: Direct order transfers do NOT gain receipt PDF or loyalty WhatsApp
  if (!isDirect && opts.hasCustomerPhone && (opts.amountPaid || 0) > 0) {
    effects.push('receipt_pdf_generation');
    if (effectiveSender) effects.push('receipt_pdf_delivery');
  }
  if (!isDirect && opts.hasLoyalty && !opts.skipLoyalty && effectiveSender) {
    effects.push('customer_loyalty_whatsapp');
  }
  if (opts.hasCustomerPhone && !opts.skipAutomation) {
    effects.push('automation_rule_handoff');
    effects.push('automation_sequences');
  }
  if (payment.booking_id && opts.hasGuestEmail && !opts.isTicketing) effects.push('customer_booking_email');
  if (opts.isTicketing && effectiveSender) effects.push('ticket_delivery_whatsapp');
  if (opts.isTicketing && opts.hasGuestEmail) effects.push('ticket_delivery_email');
  // M394/Phase 2D: customer_order_email for direct order transfers only
  // Web shop: the same effect carries the emailed receipt of a paid web order (Owner Q9 and
  // 2026-12-17 wording). A web card payment is never a direct transfer, so it is pushed once.
  if ((isDirect && opts.hasCustomerEmail) || (!isDirect && opts.hasWebOrderEmail)) effects.push('customer_order_email');

  return effects;
}

// ─── Closed Stage-3 catalog (must match DB canonical mapping in migration 385) ───

interface EffectSpec {
  key: string;
  category: 'required_internal' | 'required_external' | 'optional';
  execution_class: 'internal' | 'external';
  provider_channel: string | null;
}

export const STAGE3_EFFECT_CATALOG: Record<string, EffectSpec> = {
  loyalty_award:                  { key: 'loyalty_award',                  category: 'required_internal',  execution_class: 'internal', provider_channel: null },
  ticket_inventory_finalization:  { key: 'ticket_inventory_finalization',  category: 'required_internal',  execution_class: 'internal', provider_channel: null },
  ticket_row_creation:            { key: 'ticket_row_creation',            category: 'required_internal',  execution_class: 'internal', provider_channel: null },
  session_deactivation:           { key: 'session_deactivation',           category: 'required_internal',  execution_class: 'internal', provider_channel: null },
  owner_notif_inapp:              { key: 'owner_notif_inapp',              category: 'required_internal',  execution_class: 'internal', provider_channel: null },
  customer_whatsapp:              { key: 'customer_whatsapp',              category: 'required_external',  execution_class: 'external', provider_channel: 'meta_whatsapp' },
  owner_notif_whatsapp:           { key: 'owner_notif_whatsapp',           category: 'required_external',  execution_class: 'external', provider_channel: 'meta_whatsapp' },
  owner_notif_email:              { key: 'owner_notif_email',              category: 'required_external',  execution_class: 'external', provider_channel: 'resend' },
  donation_receipt_email:         { key: 'donation_receipt_email',         category: 'required_external',  execution_class: 'external', provider_channel: 'resend' },
  customer_loyalty_whatsapp:      { key: 'customer_loyalty_whatsapp',      category: 'optional',           execution_class: 'external', provider_channel: 'meta_whatsapp' },
  receipt_pdf_generation:         { key: 'receipt_pdf_generation',         category: 'optional',           execution_class: 'internal', provider_channel: 'supabase_storage' },
  receipt_pdf_delivery:           { key: 'receipt_pdf_delivery',           category: 'optional',           execution_class: 'external', provider_channel: 'meta_whatsapp' },
  customer_booking_email:         { key: 'customer_booking_email',         category: 'optional',           execution_class: 'external', provider_channel: 'resend' },
  ticket_delivery_whatsapp:       { key: 'ticket_delivery_whatsapp',       category: 'optional',           execution_class: 'external', provider_channel: 'meta_whatsapp' },
  ticket_delivery_email:          { key: 'ticket_delivery_email',          category: 'optional',           execution_class: 'external', provider_channel: 'resend' },
  referral_generation:            { key: 'referral_generation',            category: 'optional',           execution_class: 'internal', provider_channel: null },
  crm_visit_increment:            { key: 'crm_visit_increment',            category: 'optional',           execution_class: 'internal', provider_channel: null },
  automation_rule_handoff:        { key: 'automation_rule_handoff',        category: 'optional',           execution_class: 'internal', provider_channel: null },
  automation_sequences:           { key: 'automation_sequences',           category: 'optional',           execution_class: 'internal', provider_channel: null },
  membership_tier_assignment:     { key: 'membership_tier_assignment',     category: 'optional',           execution_class: 'internal', provider_channel: null },
  feedback_marker:                { key: 'feedback_marker',                category: 'optional',           execution_class: 'internal', provider_channel: null },
  customer_order_email:           { key: 'customer_order_email',           category: 'optional',           execution_class: 'external', provider_channel: 'resend' },  // M394
};

// ─── Manifest initialization ───

export async function initializeManifest(
  supabase: SupabaseClient,
  paymentId: string,
  claimToken: string,
  applicableEffects: string[],
): Promise<{ ok: boolean; alreadyInitialized?: boolean; error?: string }> {
  const specs = applicableEffects.map(key => {
    const spec = STAGE3_EFFECT_CATALOG[key];
    if (!spec) throw new Error(`Unknown effect key: ${key}`);
    return spec;
  });

  const { data, error } = await supabase.rpc('initialize_terminal_effects', {
    p_payment_id: paymentId,
    p_claim_token: claimToken,
    p_effect_keys: specs.map(s => s.key),
    p_categories: specs.map(s => s.category),
    p_execution_classes: specs.map(s => s.execution_class),
    p_provider_channels: specs.map(s => s.provider_channel),
  });

  if (error) return { ok: false, error: error.message };
  if (data?.error) return { ok: false, error: data.error };
  if (!data?.initialized) return { ok: false, error: 'initialization_not_confirmed' };
  return { ok: true, alreadyInitialized: data?.already_initialized === true };
}

// ─── Effect reservation ───

export async function reserveEffect(
  supabase: SupabaseClient,
  paymentId: string,
  effectKey: string,
  masterClaimToken: string,
): Promise<{ ok: boolean; effectToken?: string; error?: string }> {
  const { data, error } = await supabase.rpc('reserve_terminal_effect', {
    p_payment_id: paymentId,
    p_effect_key: effectKey,
    p_master_claim_token: masterClaimToken,
  });

  if (error) return { ok: false, error: error.message };
  if (!data?.reserved) return { ok: false, error: data?.reason };
  return { ok: true, effectToken: data.effect_token };
}

// ─── Completion RPCs ───

export async function completeInternal(
  supabase: SupabaseClient, paymentId: string, effectKey: string, effectToken: string,
): Promise<{ ok: boolean }> {
  const { data, error } = await supabase.rpc('complete_internal_effect', {
    p_payment_id: paymentId, p_effect_key: effectKey, p_effect_token: effectToken,
  });
  return { ok: !error && (data?.completed === true) };
}

export async function completeExternal(
  supabase: SupabaseClient, paymentId: string, effectKey: string, effectToken: string,
): Promise<{ ok: boolean }> {
  const { data, error } = await supabase.rpc('complete_external_effect', {
    p_payment_id: paymentId, p_effect_key: effectKey, p_effect_token: effectToken,
  });
  return { ok: !error && (data?.completed === true) };
}

export async function failExternal(
  supabase: SupabaseClient, paymentId: string, effectKey: string,
  effectToken: string, reason: string,
): Promise<{ ok: boolean }> {
  const { data, error } = await supabase.rpc('fail_external_effect', {
    p_payment_id: paymentId, p_effect_key: effectKey,
    p_effect_token: effectToken, p_failure_reason: reason,
  });
  return { ok: !error && (data?.failed === true) };
}

export async function markIndeterminate(
  supabase: SupabaseClient, paymentId: string, effectKey: string, effectToken: string,
): Promise<{ ok: boolean }> {
  const { data, error } = await supabase.rpc('mark_effect_indeterminate', {
    p_payment_id: paymentId, p_effect_key: effectKey, p_effect_token: effectToken,
  });
  return { ok: !error && (data?.marked === true) };
}

export async function skipOptional(
  supabase: SupabaseClient, paymentId: string, effectKey: string,
  effectToken: string, reason: string,
): Promise<{ ok: boolean }> {
  const { data, error } = await supabase.rpc('skip_optional_effect', {
    p_payment_id: paymentId, p_effect_key: effectKey,
    p_effect_token: effectToken, p_suppression_reason: reason,
  });
  return { ok: !error && (data?.skipped === true) };
}

/**
 * Terminalize an optional effect that was frozen before its channel became
 * unavailable. This is deliberately distinct from driveExternalEffect:
 * no provider emission is attempted and the row is durably marked skipped.
 */
export async function skipOptionalEffect(
  supabase: SupabaseClient,
  paymentId: string,
  effectKey: string,
  masterClaimToken: string,
  reason: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await reserveEffect(supabase, paymentId, effectKey, masterClaimToken);
  if (!res.ok) {
    if (res.error === 'effect_not_in_manifest' || res.error === 'already_terminal') return { ok: true };
    return res;
  }
  const skipped = await skipOptional(supabase, paymentId, effectKey, res.effectToken!, reason);
  return skipped.ok ? { ok: true } : { ok: false, error: 'skip_optional_failed' };
}

// ─── Emission fence ───

export async function beginExternalEmission(
  supabase: SupabaseClient, paymentId: string, effectKey: string,
  masterClaimToken: string, effectToken: string,
): Promise<{ ok: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('begin_terminal_external_emission', {
    p_payment_id: paymentId, p_effect_key: effectKey,
    p_master_claim_token: masterClaimToken, p_effect_token: effectToken,
  });
  if (error) return { ok: false, error: error.message };
  return { ok: data?.authorized === true, error: data?.reason };
}

// ─── Rule-action seal ───

/**
 * Seal the payment's rule-action manifest. Concurrent losers and lost RPC
 * responses converge by reading the durable winner manifest.
 * The caller MUST NOT re-evaluate current rules after a seal — use frozen rows only.
 */
export async function sealRuleActions(
  supabase: SupabaseClient,
  paymentId: string,
  actions: Array<{ rule_id: string; action_type: string; action_payload: object; action_fingerprint: string }>,
): Promise<{ ok: boolean; alreadySealed?: boolean; actionCount?: number }> {
  const { data, error } = await supabase.rpc('seal_payment_rule_actions', {
    p_payment_id: paymentId,
    p_actions: actions,
  });

  if (error) {
    // A unique loser and a lost RPC response have the same safe recovery:
    // observe the durable header, then execute the winner's frozen rows.
    const manifest = await readRuleActionManifest(supabase, paymentId);
    if (!manifest.ok || !manifest.exists) return { ok: false };
    return { ok: true, alreadySealed: true, actionCount: manifest.actionCount };
  }
  return {
    ok: data?.sealed === true,
    alreadySealed: data?.already_sealed === true,
    actionCount: data?.action_count,
  };
}

export async function readRuleActionManifest(
  supabase: SupabaseClient,
  paymentId: string,
): Promise<{ ok: boolean; exists: boolean; actionCount?: number; error?: string }> {
  const { data, error } = await supabase
    .from('payment_rule_action_manifests')
    .select('action_count')
    .eq('payment_id', paymentId)
    .maybeSingle();
  if (error) return { ok: false, exists: false, error: error.message };
  if (!data) return { ok: true, exists: false };
  return { ok: true, exists: true, actionCount: data.action_count };
}

export interface FrozenRuleAction {
  id: string;
  rule_id: string;
  action_type: string;
  action_payload: Record<string, unknown>;
  status: 'pending' | 'sending' | 'completed' | 'failed' | 'indeterminate';
}

/**
 * Read the frozen rule-action rows for execution (Phase 2).
 * NEVER re-reads bot_rules — uses only the sealed manifest.
 */
export async function readFrozenRuleActions(
  supabase: SupabaseClient,
  paymentId: string,
): Promise<{ ok: boolean; rows: FrozenRuleAction[]; error?: string }> {
  const { data, error } = await supabase
    .from('payment_rule_action_executions')
    .select('id, rule_id, action_type, action_payload, status')
    .eq('payment_id', paymentId);
  if (error) return { ok: false, rows: [], error: error.message };
  return { ok: true, rows: (data || []) as FrozenRuleAction[] };
}

/**
 * Advance a rule action through its lifecycle via the SECURITY DEFINER RPC.
 * Legal transitions: pending→sending, pending→completed, sending→completed,
 * sending→indeterminate, pending→failed.
 */
export async function advanceRuleAction(
  supabase: SupabaseClient,
  paymentId: string,
  ruleId: string,
  targetStatus: 'sending' | 'completed' | 'indeterminate' | 'failed',
): Promise<{ ok: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('advance_rule_action', {
    p_payment_id: paymentId,
    p_rule_id: ruleId,
    p_target_status: targetStatus,
  });
  if (error) return { ok: false, error: error.message };
  return { ok: data?.advanced === true, error: data?.reason };
}

// ─── High-level effect lifecycle drivers ───

/**
 * Drive an internal effect through reserve → execute → complete.
 * If the effect doesn't exist in the manifest, returns ok:true (no-op for legacy/optional absence).
 */
export async function driveInternalEffect(
  supabase: SupabaseClient,
  paymentId: string,
  effectKey: string,
  masterClaimToken: string,
  executeFn: () => Promise<void>,
): Promise<{ ok: boolean; error?: string }> {
  const res = await reserveEffect(supabase, paymentId, effectKey, masterClaimToken);
  if (!res.ok) {
    // already_terminal is fine (idempotent), effect_not_in_manifest means not applicable
    if (res.error === 'effect_not_in_manifest' || res.error === 'already_terminal') return { ok: true };
    return res;
  }
  try {
    await executeFn();
    const completeRes = await completeInternal(supabase, paymentId, effectKey, res.effectToken!);
    if (!completeRes.ok) return { ok: false, error: 'complete_internal_failed' };
    return { ok: true };
  } catch (err) {
    const spec = STAGE3_EFFECT_CATALOG[effectKey];

    // Optional internal effects must never hold payment confirmation open.
    // Once reserved, terminalize a failed optional effect as skipped using the
    // same fenced effect token. Required internal effects remain fail-closed.
    if (spec?.category === 'optional') {
      const skipped = await skipOptional(
        supabase,
        paymentId,
        effectKey,
        res.effectToken!,
        'optional_internal_effect_failed',
      );
      if (skipped.ok) return { ok: true };
      return { ok: false, error: 'skip_optional_failed' };
    }

    // Required internal mutation failed — keep claimed so reconciliation can retry.
    return { ok: false, error: String(err) };
  }
}

/**
 * Drive an external effect through reserve → emission fence → provider call → complete/indeterminate.
 */
export async function driveExternalEffect(
  supabase: SupabaseClient,
  paymentId: string,
  effectKey: string,
  masterClaimToken: string,
  providerFn: () => Promise<boolean>, // returns true on success, false on failure
  beforeEmission?: () => Promise<boolean>,
): Promise<{ ok: boolean; error?: string }> {
  // DVA-only optional preflight. On denial no effect reservation or emission is attempted.
  if (beforeEmission && !await beforeEmission()) return { ok: false, error: 'recipient_not_authorized' };
  const res = await reserveEffect(supabase, paymentId, effectKey, masterClaimToken);
  if (!res.ok) {
    if (res.error === 'effect_not_in_manifest' || res.error === 'already_terminal') return { ok: true };
    return res;
  }
  // An optional recipient check immediately before the existing fence. If it
  // changed after reservation there is still definite proof no send occurred.
  if (beforeEmission && !await beforeEmission()) {
    await failExternal(supabase, paymentId, effectKey, res.effectToken!, 'recipient_not_authorized');
    return { ok: false, error: 'recipient_not_authorized' };
  }
  // Emission fence
  const emission = await beginExternalEmission(supabase, paymentId, effectKey, masterClaimToken, res.effectToken!);
  if (!emission.ok) {
    // Pre-emission failure
    await failExternal(supabase, paymentId, effectKey, res.effectToken!, emission.error || 'emission_denied');
    return { ok: false, error: emission.error };
  }
  // The existing emission fence is already durable. Recheck after it returns,
  // immediately before the provider call. A denied recipient must not be sent
  // to or retried by resetting the post-fence effect.
  if (beforeEmission && !await beforeEmission()) {
    const quarantined = await markIndeterminate(supabase, paymentId, effectKey, res.effectToken!);
    return { ok: false, error: quarantined.ok ? 'recipient_not_authorized' : 'mark_indeterminate_failed' };
  }
  try {
    const success = await providerFn();
    if (success) {
      const completeRes = await completeExternal(supabase, paymentId, effectKey, res.effectToken!);
      if (!completeRes.ok) return { ok: false, error: 'complete_external_failed' };
    } else {
      const indRes = await markIndeterminate(supabase, paymentId, effectKey, res.effectToken!);
      if (!indRes.ok) return { ok: false, error: 'mark_indeterminate_failed' };
    }
    return { ok: true };
  } catch {
    // Post-emission error: indeterminate (provider may have received the call)
    const indRes = await markIndeterminate(supabase, paymentId, effectKey, res.effectToken!);
    if (!indRes.ok) return { ok: false, error: 'mark_indeterminate_after_throw_failed' };
    return { ok: true }; // indeterminate is a valid terminal state
  }
}

/**
 * Bridge an already-recorded durable subsystem outcome into the manifest.
 * No provider callback is invoked here: the named subsystem owns its own
 * emission fence and this function only mirrors that durable terminal state.
 */
export async function bridgeExternalEffect(
  supabase: SupabaseClient,
  paymentId: string,
  effectKey: string,
  masterClaimToken: string,
  outcome: 'completed' | 'failed' | 'indeterminate',
  reason: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await reserveEffect(supabase, paymentId, effectKey, masterClaimToken);
  if (!res.ok) {
    if (res.error === 'effect_not_in_manifest' || res.error === 'already_terminal') return { ok: true };
    return res;
  }
  if (outcome === 'failed') {
    const failed = await failExternal(supabase, paymentId, effectKey, res.effectToken!, reason);
    return failed.ok ? { ok: true } : { ok: false, error: 'durable_bridge_failed' };
  }
  const emission = await beginExternalEmission(supabase, paymentId, effectKey, masterClaimToken, res.effectToken!);
  if (!emission.ok) return { ok: false, error: emission.error };
  if (outcome === 'completed') {
    const completed = await completeExternal(supabase, paymentId, effectKey, res.effectToken!);
    return completed.ok ? { ok: true } : { ok: false, error: 'durable_bridge_complete_failed' };
  }
  const marked = await markIndeterminate(supabase, paymentId, effectKey, res.effectToken!);
  return marked.ok ? { ok: true } : { ok: false, error: 'durable_bridge_indeterminate_failed' };
}

// ─── Termination ───

export async function terminatePaymentConfirmation(
  supabase: SupabaseClient, paymentId: string, claimToken: string, reason: string,
): Promise<{ ok: boolean; alreadyTerminated?: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('terminate_payment_confirmation', {
    p_payment_id: paymentId, p_claim_token: claimToken, p_terminal_reason: reason,
  });
  if (error) return { ok: false, error: error.message };
  if (data?.terminated === true) {
    return { ok: true, alreadyTerminated: data?.already_terminated === true };
  }
  return { ok: false, error: data?.reason };
}
