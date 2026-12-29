/**
 * Paystack Pro/Premium (platform) subscription renewals.
 *
 * applyPaystackPlatformRenewal is the role-C renewal body that lived inline in the webhook route,
 * moved here unchanged so a paid invoice.update can run it too. It records one subscription_payments
 * evidence row keyed by the Paystack transaction reference (unique per gateway + reference), then
 * calls activate_paid_subscription, which extends the period and grants the included allowance
 * once per reference. So the same renewal reaching us as charge.success and invoice.update, in either
 * order or at once, gives one evidence row, one period extension and one grant.
 *
 * handlePaystackInvoiceEvent is the invoice.create / invoice.update entry. It matches the platform
 * subscription by the exact saved subscription code, re-verifies the transaction with Paystack and
 * uses only Paystack's verified figures. Anything it cannot tie to exactly one subscription is parked
 * for reconciliation; it never guesses a business.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { subscriptionRenewalReceiptEmail } from '@/lib/email/templates';
import { sendEmail } from '@/lib/email/client';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { billingPeriodEndFrom, ALL_BILLING_INTERVALS, type BillingInterval } from '@/lib/payments/billingInterval';

export type PlatformRenewalSub = { id: string; business_id: string; plan: string; billing_interval?: string | null };

export type RenewalResult = { ok: true } | { ok: false; status: 400 | 500; error: string };

/**
 * The role-C renewal body. `enforceMonthPrice` also checks month renewals, against the
 * checkout-bound subscriptions.amount/currency (the amount activate_paid_subscription enforces), so
 * a later list-price change never refuses a renewal at the price the shop signed up for. The
 * charge.success path passes false, which keeps its month behaviour unchanged (A11).
 */
export async function applyPaystackPlatformRenewal(
  supabase: SupabaseClient,
  input: {
    sub: PlatformRenewalSub;
    reference: string;
    paidAt: string;
    currency: string | undefined;
    amountMinor: number | undefined;
    enforceMonthPrice: boolean;
  },
): Promise<RenewalResult> {
  const { sub: platformSub, reference, paidAt, enforceMonthPrice } = input;
  // Renewal interval comes from the subscription row (a renewal charge carries no checkout
  // metadata). Interval-correct term end (F18/S12 slice 5): month = +30 days as before,
  // quarter/year = +3/+12 calendar months. An unknown stored value falls back to month.
  const renewalInterval: BillingInterval =
    (ALL_BILLING_INTERVALS as readonly string[]).includes((platformSub.billing_interval as string) ?? '')
      ? (platformSub.billing_interval as BillingInterval)
      : 'month';
  const periodStartDate = new Date(paidAt);
  const periodStartIso = periodStartDate.toISOString();
  const periodEndIso = billingPeriodEndFrom(periodStartDate, renewalInterval).toISOString();

  // NO pre-write of periods to subscriptions — activate_paid_subscription RPC
  // performs authoritative period synchronization after all validation succeeds.

  const renewalProviderTimestamp = new Date(paidAt).toISOString();

  // Resolve effective config version at provider payment time
  const { data: renewalConfig } = await supabase
    .from('platform_config_versions')
    .select('id')
    .lte('effective_from', renewalProviderTimestamp)
    .order('effective_from', { ascending: false })
    .limit(1)
    .single();

  if (!renewalConfig) {
    logger.error('[PAYSTACK-WEBHOOK] No config version found at renewal time', { renewalProviderTimestamp });
    return { ok: false, status: 500, error: 'Config version not found' };
  }

  // Require currency from provider — no defaults
  const renewalCurrency = input.currency?.toUpperCase();
  if (!renewalCurrency) {
    logger.error('[PAYSTACK-WEBHOOK] Missing provider currency for renewal', { reference });
    return { ok: false, status: 500, error: 'Missing provider currency' };
  }
  const chargeAmountKobo = input.amountMinor as number;
  if (!chargeAmountKobo || chargeAmountKobo <= 0) {
    logger.error('[PAYSTACK-WEBHOOK] Missing or invalid charge amount', { reference, amount: chargeAmountKobo });
    return { ok: false, status: 500, error: 'Missing or invalid provider amount' };
  }
  // O4 amount authority for non-month renewals: recompute the expected price and refuse on
  // mismatch; never trust a provider-reported amount blindly. Month is unchanged on the
  // charge.success path (A11); the invoice path checks month against the bound amount below.
  if (renewalInterval === 'month' && enforceMonthPrice) {
    const { data: bound, error: boundErr } = await supabase
      .from('subscriptions')
      .select('amount, currency')
      .eq('id', platformSub.id)
      .single();
    if (boundErr || !bound) {
      logger.error('[PAYSTACK-WEBHOOK] Could not read the subscription amount for renewal', { subscriptionId: platformSub.id });
      return { ok: false, status: 500, error: 'Subscription lookup failed' };
    }
    const boundMajor = Number(bound.amount);
    const boundCurrency = typeof bound.currency === 'string' ? bound.currency.toUpperCase() : '';
    if (!(boundMajor > 0) || Math.abs(chargeAmountKobo / 100 - boundMajor) > 0.01
      || (boundCurrency && boundCurrency !== renewalCurrency)) {
      logger.error('[PAYSTACK-WEBHOOK] Renewal amount/currency differs from the subscription', { businessId: platformSub.business_id, renewalInterval });
      return { ok: false, status: 400, error: 'amount_mismatch' };
    }
  } else if (renewalInterval !== 'month') {
    const { resolveExpectedPlanPrice } = await import('@/lib/payments/subscription-expected-price');
    const expected = await resolveExpectedPlanPrice(supabase, platformSub.business_id, platformSub.plan, renewalInterval);
    if (!expected.ok || renewalCurrency !== expected.currency || chargeAmountKobo !== expected.amountMinor) {
      logger.error('[PAYSTACK-WEBHOOK] Renewal amount/currency mismatch', { businessId: platformSub.business_id, renewalInterval });
      return { ok: false, status: 400, error: 'amount_mismatch' };
    }
  }

  // Persist payment evidence BEFORE calling activation RPC
  // Store amount in smallest unit (kobo) — NOT converted to naira
  const { data: renewalEvidence, error: renewalEvidenceErr } = await supabase.from('subscription_payments').insert({
    business_id: platformSub.business_id,
    subscription_id: platformSub.id,
    amount: chargeAmountKobo,
    currency: renewalCurrency,
    billing_interval: renewalInterval,
    gateway: 'paystack',
    gateway_reference: reference,
    provider_reference: reference,
    plan: platformSub.plan,
    action: 'renewal',
    status: 'success',
    config_version_id: renewalConfig.id,
    period_start: periodStartIso,
    period_end: periodEndIso,
  }).select('id').single();

  let renewalEvidenceId: string | null = null;
  if (renewalEvidenceErr) {
    const isDuplicate = renewalEvidenceErr.code === '23505'
      || renewalEvidenceErr.message?.includes('duplicate')
      || renewalEvidenceErr.message?.includes('unique');
    if (isDuplicate) {
      const { data: existing } = await supabase
        .from('subscription_payments')
        .select('id')
        .eq('subscription_id', platformSub.id)
        .eq('provider_reference', reference)
        .eq('gateway', 'paystack')
        .eq('status', 'success')
        .single();
      if (existing) {
        renewalEvidenceId = existing.id;
      } else {
        logger.error('[PAYSTACK-WEBHOOK] Duplicate renewal evidence but exact lookup failed:', renewalEvidenceErr);
        return { ok: false, status: 500, error: 'Conflicting renewal evidence for period' };
      }
    } else {
      logger.error('[PAYSTACK-WEBHOOK] Renewal evidence insert failed:', renewalEvidenceErr);
      return { ok: false, status: 500, error: 'Renewal evidence insert failed' };
    }
  } else if (!renewalEvidence) {
    logger.error('[PAYSTACK-WEBHOOK] Renewal evidence insert returned no data');
    return { ok: false, status: 500, error: 'Renewal evidence insert failed' };
  } else {
    renewalEvidenceId = renewalEvidence.id;
  }

  // Atomic activation: restores tier if downgraded + grants period allowance
  const { data: activationResult, error: activateErr } = await supabase.rpc(
    'activate_paid_subscription', { p_payment_id: renewalEvidenceId },
  );
  if (activateErr) {
    reportFailure(activateErr, { area: 'payment_webhook', op: 'paystack.renewal_activation_rpc', gateway: 'paystack' });
    logger.error('[PAYSTACK-WEBHOOK] Paid activation RPC error:', activateErr);
    return { ok: false, status: 500, error: 'Activation RPC failed' };
  }
  if (!activationResult || activationResult.activated !== true) {
    reportFailure(new Error('renewal activation not confirmed'), { area: 'payment_webhook', op: 'paystack.renewal_activation_unconfirmed', gateway: 'paystack' });
    logger.error('[PAYSTACK-WEBHOOK] Paid renewal activation not confirmed:', activationResult);
    return { ok: false, status: 500, error: 'Paid renewal activation not confirmed' };
  }

  // Send the renewal receipt once: a call the RPC answers as idempotent (this reference was
  // already applied, by a redelivery or by the other of charge.success / invoice.update) sends none.
  if (activationResult.idempotent === true) return { ok: true };

  // Send renewal receipt email to business owner
  try {
    const { data: biz } = await supabase
      .from('businesses')
      .select('name, owner_id')
      .eq('id', platformSub.business_id)
      .single();
    if (biz?.owner_id) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('email')
        .eq('id', biz.owner_id)
        .single();
      if (profile?.email) {
        const chargeAmountDisplay = chargeAmountKobo / 100;
        const { subject, html } = subscriptionRenewalReceiptEmail(
          biz.name,
          platformSub.plan,
          String(chargeAmountDisplay),
          renewalCurrency,
          new Date(periodEndIso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
        );
        await sendEmail({ to: profile.email, subject, html });
      }
    }
  } catch (emailErr) {
    logger.error('[PAYSTACK] Subscription renewal email error:', emailErr);
  }
  return { ok: true };
}

export type InvoiceOutcome = { status: 200 | 400 | 500; error?: string };

type VerifyFn = typeof import('@/lib/payments/paystack-recurring').verifyPaystackTransaction;

/**
 * Park a paid invoice we cannot apply, for a person to reconcile (one row per transaction/invoice),
 * and report it. Stored as status 'failed' with event_type 'unresolved_invoice_renewal' on purpose:
 * the retry-failed-charges cron reads only 'reconciliation_required' parks of the charge types, and
 * this one needs a person (it is not a charge the cron can finalize). The park write is checked; if
 * it fails, Paystack is asked to retry.
 */
async function park(
  supabase: SupabaseClient,
  key: string,
  detail: { reason: string; reference?: string; subscription_code?: string; invoice_code?: string; candidates?: number },
): Promise<boolean> {
  const { error } = await supabase.from('processed_webhook_events').upsert({
    event_id: `paystack-unresolved-${key}`,
    gateway: 'paystack',
    event_type: 'unresolved_invoice_renewal',
    status: 'failed',
    first_received_at: new Date().toISOString(),
    last_attempted_at: new Date().toISOString(),
    last_error: JSON.stringify(detail),
  }, { onConflict: 'event_id', ignoreDuplicates: true });
  if (error) {
    logger.error('[PAYSTACK-WEBHOOK] invoice renewal park failed', { key, error: error.message });
    return false;
  }
  reportFailure(new Error(`paid Paystack invoice not applied: ${detail.reason}`), { area: 'payment_webhook', op: 'paystack.invoice_renewal_parked', gateway: 'paystack' });
  logger.warn('[PAYSTACK-WEBHOOK] paid invoice parked for reconciliation', { key, ...detail });
  return true;
}

/**
 * invoice.create / invoice.update (HMAC already verified by the route).
 *
 * Both save the subscription's email_token in subscriptions.metadata (the cancel paths read it
 * there; M717 added the column) when the code matches exactly one platform subscription. The
 * token is never logged. Only a paid, successful invoice.update applies a renewal.
 */
export async function handlePaystackInvoiceEvent(
  supabase: SupabaseClient,
  event: 'invoice.create' | 'invoice.update',
  data: Record<string, unknown>,
  verify: VerifyFn,
): Promise<InvoiceOutcome> {
  const subscription = data.subscription as Record<string, unknown> | undefined;
  const subCode = typeof subscription?.subscription_code === 'string' ? subscription.subscription_code : '';
  const invoiceCode = typeof data.invoice_code === 'string' ? data.invoice_code : undefined;
  const transaction = data.transaction as Record<string, unknown> | undefined;
  const txRef = typeof transaction?.reference === 'string' && transaction.reference ? transaction.reference : '';
  const paid = data.paid === true && data.status === 'success';
  const renew = event === 'invoice.update' && paid;
  const emailToken = typeof subscription?.email_token === 'string' ? subscription.email_token : '';
  if (!subCode || (!renew && !emailToken)) return { status: 200 };

  const { data: rows, error: lookupErr } = await supabase
    .from('subscriptions')
    .select('id, business_id, plan, billing_interval, paystack_customer_code, metadata')
    .eq('paystack_subscription_code', subCode)
    .eq('gateway', 'paystack')
    .limit(2);
  if (lookupErr) {
    logger.error('[PAYSTACK-WEBHOOK] invoice subscription lookup failed', { subCode, error: lookupErr.message });
    return { status: 500, error: 'Subscription lookup failed' };
  }
  const matches = (rows ?? []) as Array<PlatformRenewalSub & { paystack_customer_code: string | null; metadata: Record<string, unknown> | null }>;

  // email_token: only on an exact single match, only when it changed. Never logged.
  if (emailToken && matches.length === 1 && matches[0].metadata?.email_token !== emailToken) {
    const { error: tokenErr } = await supabase
      .from('subscriptions')
      .update({ metadata: { ...(matches[0].metadata ?? {}), email_token: emailToken } })
      .eq('id', matches[0].id);
    if (tokenErr) {
      logger.error('[PAYSTACK-WEBHOOK] saving the subscription email token failed', { subscriptionId: matches[0].id, error: tokenErr.message });
      return { status: 500, error: 'Subscription update failed' };
    }
  }
  if (!renew) return { status: 200 };

  if (matches.length !== 1) {
    // Not one of ours (or ambiguous). A merchant's customer subscription on Waaiio's Paystack is
    // renewed by its own charge.success path, so it is left alone, not parked.
    if (matches.length === 0) {
      const { data: customerSub, error: customerErr } = await supabase
        .from('customer_subscriptions')
        .select('id')
        .eq('gateway_subscription_code', subCode)
        .limit(1);
      if (customerErr) return { status: 500, error: 'Subscription lookup failed' };
      if ((customerSub ?? []).length > 0) return { status: 200 };
    }
    const parked = await park(supabase, txRef || `invoice-${invoiceCode ?? subCode}`, {
      reason: matches.length === 0 ? 'no_subscription_for_code' : 'subscription_code_ambiguous',
      reference: txRef || undefined, subscription_code: subCode, invoice_code: invoiceCode, candidates: matches.length,
    });
    return parked ? { status: 200 } : { status: 500, error: 'Park failed' };
  }
  const sub = matches[0];

  if (!txRef) {
    const parked = await park(supabase, `invoice-${invoiceCode ?? subCode}`, {
      reason: 'paid_invoice_without_transaction_reference', subscription_code: subCode, invoice_code: invoiceCode,
    });
    return parked ? { status: 200 } : { status: 500, error: 'Park failed' };
  }

  // Server-side re-verification: only Paystack's verified figures are used, never the invoice body's.
  const verified = await verify(txRef);
  if (verified.status === 'pending' || verified.status === 'indeterminate') {
    return { status: 500, error: 'Transaction not confirmed yet' };
  }
  if (verified.status !== 'success') {
    const parked = await park(supabase, txRef, { reason: `verify_${verified.status}`, reference: txRef, subscription_code: subCode, invoice_code: invoiceCode });
    return parked ? { status: 200 } : { status: 500, error: 'Park failed' };
  }
  if ((verified.reference && verified.reference !== txRef)
    || (sub.paystack_customer_code && verified.customerCode && verified.customerCode !== sub.paystack_customer_code)) {
    const parked = await park(supabase, txRef, { reason: 'verified_transaction_does_not_match_subscription', reference: txRef, subscription_code: subCode, invoice_code: invoiceCode });
    return parked ? { status: 200 } : { status: 500, error: 'Park failed' };
  }
  if (!verified.paidAt) {
    logger.error('[PAYSTACK-WEBHOOK] Missing provider payment timestamp for renewal', { reference: txRef });
    return { status: 500, error: 'Missing provider timestamp' };
  }

  const result = await applyPaystackPlatformRenewal(supabase, {
    sub,
    reference: txRef,
    paidAt: verified.paidAt,
    currency: verified.reportedCurrency,
    amountMinor: verified.amountMinor,
    enforceMonthPrice: true,
  });
  if (result.ok) return { status: 200 };
  if (result.status === 400) {
    const parked = await park(supabase, txRef, { reason: result.error, reference: txRef, subscription_code: subCode, invoice_code: invoiceCode });
    return parked ? { status: 400, error: result.error } : { status: 500, error: 'Park failed' };
  }
  return { status: result.status, error: result.error };
}
