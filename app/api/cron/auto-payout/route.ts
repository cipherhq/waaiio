import { getMerchantAccountingHold } from '@/lib/payouts/accounting-hold';
import { NextResponse } from 'next/server';
import { type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createCronLogger } from '@/lib/observability/cron';
import { getCurrencyCode, getPaymentGatewayForCountry, type CountryCode } from '@/lib/constants';
import { loadCountries } from '@/lib/countries';
import { sendSwitchOnEmails } from '@/lib/payouts/refund-emails';
import { logAdminAudit } from '@/lib/admin-audit';
import { loadPlatformSettings } from '@/lib/platformSettings';
import { classifyPaystackError, isEligiblePaystackAccount, type PayoutAccountRow } from '@/lib/payments/payout-classification';
import { checkVerificationLimit } from '@/lib/payouts/verification-limit';
import { parsePayoutClaimIdentity, parsePayoutClaimSnapshot, verifyPayoutClaimSnapshot, PAYOUT_PROVIDER_TIMEOUT_MS } from '@/lib/payouts/claim-snapshot';
import { decideAutoPayoutOutcome } from '@/lib/payouts/auto-payout-decision';
import { createPrecedingWeekResolver } from '@/lib/payouts/period';
import {
  createPayoutFromSum, figuresRefused, heldSaleCurrencies, minimumPayout, nextCoveredRange, payoutFigures, QUIET_REASONS,
} from '@/lib/payouts/one-sum';

/**
 * GET /api/cron/auto-payout
 *
 * Runs every Monday at 12:00 UTC via cron (vercel.json; Owner decision 2026-11-05, #796).
 * Creates this week's payouts from the one sum (the database works out every
 * amount and refuses with a reason; refund fix PR 4) and sends the ones that
 * pass every check. A payout the database creates held is never sent here.
 *
 * Safety checks before auto-approval:
 * - Business is older than 7 days (cooling period)
 * - Business has a verified payout account
 * - No unusual transaction velocity
 * - Payout amount under auto-approve limit
 *
 * Payouts that fail safety checks are created as "pending" for admin review.
 * Approved payouts are sent via Paystack Transfer API (NG/GH).
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const AUTO_APPROVE_LIMIT_NGN = 500_000; // ₦500,000 max auto-approve
const AUTO_APPROVE_LIMIT_USD = 1_000;   // $1,000 max auto-approve

const paystackSecretKey = process.env.PAYSTACK_SECRET_KEY || '';
// Stripe auto-payout is disabled in this PR — requires a reconciliation webhook
// to transition processing → paid. Stripe businesses get pending for manual review.

/**
 * Execute an automated payout transfer via the appropriate provider.
 * Returns 'transferred' | 'held' to indicate whether the transfer was initiated.
 * Uses the same FIN-002 atomic claim/classify/submit pattern as the admin approve route.
 */
async function executeAutoTransfer(
  supabase: ReturnType<typeof createServiceClient>,
  payoutId: string,
  net: number,
  biz: { id: string; country_code: string },
  payoutAccount: PayoutAccountRow,
  periodStartStr: string,
  periodEndStr: string,
): Promise<'transferred' | 'held'> {
  // Resolve the authoritative gateway for this country (DB-backed via loadCountries).
  // The payout account's gateway must match the country's authoritative provider.
  let countryGateway: string;
  try {
    countryGateway = getPaymentGatewayForCountry(biz.country_code as CountryCode);
  } catch {
    // loadCountries() not loaded or country unknown — cannot determine provider
    return 'held';
  }

  // Only Paystack NUBAN transfers (NG/GH) are supported in this PR.
  // Other Paystack markets use different recipient types (not nuban).
  // Stripe auto-payout requires a reconciliation webhook (transfer → paid).
  // All other combinations get pending for manual review.
  const NUBAN_COUNTRIES = new Set(['NG', 'GH']);
  const usePaystack = countryGateway === 'paystack'
    && NUBAN_COUNTRIES.has(biz.country_code)
    && isEligiblePaystackAccount(payoutAccount) && paystackSecretKey;

  if (!usePaystack) return 'held';

  const transferMethod = 'paystack_transfer' as const;

  // Atomic claim — PostgreSQL generates token and provider key
  const { data: claimResult, error: claimErr } = await supabase.rpc('svc_claim_payout_for_transfer_exact', {
    p_payout_id: payoutId, p_transfer_method: transferMethod, p_approved_by: null,
    p_expected_account_id: payoutAccount.id, p_expected_amount: net,
    p_expected_currency: getCurrencyCode(biz.country_code as CountryCode),
    p_expected_country: biz.country_code, p_expected_gateway: countryGateway,
  });

  if (claimErr) {
    logger.withContext({ op: 'auto-payout.claim', businessId: biz.id, ...safeLogErrorContext(claimErr) })
      .error('[AUTO-PAYOUT] Claim RPC error');
    return 'held';
  }

  if (!claimResult) {
    logger.debug(`[AUTO-PAYOUT] Payout ${payoutId} already claimed, skipping`);
    return 'held';
  }

  const claimScope = {
    payoutId, businessId: biz.id, accountId: payoutAccount.id, netAmount: net,
    currency: getCurrencyCode(biz.country_code as CountryCode), transferMethod,
    countryCode: biz.country_code, countryGateway,
  };
  const claimToken = parsePayoutClaimIdentity(claimResult, claimScope);
  if (!claimToken) {
    logger.withContext({ op: 'auto-payout.claim-response', businessId: biz.id }).error('[AUTO-PAYOUT] Claim response unverified; no transfer requested');
    return 'held';
  }

  const markFailed = async () => {
    const { data, error } = await supabase.rpc('mark_payout_transfer_failed', { p_payout_id: payoutId, p_claim_token: claimToken });
    if (error || !data?.length) {
      logger.withContext({ op: 'auto-payout.fail-transition', businessId: biz.id, rpcError: error?.message, rows: data?.length ?? 0 })
        .error('[AUTO-PAYOUT] Failed to mark transfer failed — payout may remain in processing');
    }
  };
  const markReview = async () => {
    try {
      const { data, error } = await supabase.rpc('mark_payout_review_required', { p_payout_id: payoutId, p_claim_token: claimToken });
      if (!error && data?.length) return;
    } catch {
      // An unavailable transition cannot authorize another provider request.
    }
    logger.withContext({ op: 'auto-payout.review-transition', businessId: biz.id })
      .error('[AUTO-PAYOUT] Review transition not confirmed — reconciliation required');
  };

  const snapshot = parsePayoutClaimSnapshot(claimResult, claimScope);
  if (!snapshot) {
    await markReview();
    return 'held';
  }
  const providerKey = snapshot.provider_key;
  const currentClaim = async () => {
    if (await verifyPayoutClaimSnapshot(supabase, snapshot)) return true;
    await markReview();
    return false;
  };

  try {
    let gatewayTransferCode: string | null = null;

    if (usePaystack) {
      // ── Paystack transfer ──
      // Create transfer recipient
      if (!await currentClaim()) return 'held';
      const recipientRes = await fetch('https://api.paystack.co/transferrecipient', {
        method: 'POST',
        signal: AbortSignal.timeout(PAYOUT_PROVIDER_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${paystackSecretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'nuban',
          name: snapshot.account_name,
          account_number: snapshot.account_number,
          bank_code: snapshot.bank_code,
          currency: snapshot.currency,
        }),
      });

      if (!recipientRes.ok) {
        const classification = await classifyPaystackError(recipientRes);
        if (classification === 'conclusive_rejection') await markFailed(); else await markReview();
        return 'held';
      }

      let recipientData: Record<string, unknown>;
      try { recipientData = await recipientRes.json(); }
      catch { await markReview(); return 'held'; }

      if (!recipientData.status || !(recipientData.data as Record<string, unknown>)?.recipient_code) {
        await markFailed();
        return 'held';
      }

      // Recheck after asynchronous recipient creation, before irreversible transfer.
      if (!await currentClaim()) return 'held';
      const transferRes = await fetch('https://api.paystack.co/transfer', {
        method: 'POST',
        signal: AbortSignal.timeout(PAYOUT_PROVIDER_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${paystackSecretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'balance',
          amount: snapshot.amount_minor,
          recipient: (recipientData.data as Record<string, unknown>).recipient_code,
          reference: providerKey,
          reason: `Waaiio payout: ${periodStartStr} to ${periodEndStr}`,
        }),
      });

      if (!transferRes.ok) {
        const classification = await classifyPaystackError(transferRes);
        if (classification === 'conclusive_rejection') await markFailed(); else await markReview();
        return 'held';
      }

      let transferData: Record<string, unknown>;
      try { transferData = await transferRes.json(); }
      catch { await markReview(); return 'held'; }

      if (!transferData.status || !(transferData.data as Record<string, unknown>)?.transfer_code) {
        await markReview();
        return 'held';
      }

      gatewayTransferCode = (transferData.data as Record<string, unknown>).transfer_code as string;
    }

    // Token-guarded submission
    const { data: submitResult, error: submitErr } = await supabase.rpc('mark_payout_provider_submitted', {
      p_payout_id: payoutId,
      p_claim_token: claimToken,
      p_gateway_transfer_code: gatewayTransferCode,
    });

    if (submitErr || !submitResult?.length) {
      logger.withContext({ op: 'auto-payout.submit-transition', businessId: biz.id })
        .error('[AUTO-PAYOUT] Provider submitted but finalization failed');
      return 'held';
    }

    logger.debug(`[AUTO-PAYOUT] ${transferMethod} transfer initiated for business ${biz.id}`);
    return 'transferred';

  } catch (err) {
    logger.withContext({ op: 'auto-payout.paystack', businessId: biz.id, ...safeLogErrorContext(err) })
      .error('[AUTO-PAYOUT] Paystack error — uncertain outcome');
    await markReview();
    return 'held';
  }
}

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  // FIN-001: Payout kill switch — must be explicitly enabled
  if (process.env.ENABLE_PAYOUTS !== 'true') {
    return NextResponse.json({ error: 'Payouts are currently disabled' }, { status: 503 });
  }

  await loadCountries(); // Ensure DB-backed country cache before authoritative helpers
  const cron = createCronLogger('auto-payout');
  cron.started();

  let generated = 0;
  let autoApproved = 0;
  let held = 0;
  let transferred = 0;
  // business_id is null only when a whole step could not run (the held-payouts read).
  const listed: { business_id: string | null; currency: string | null; reason: string }[] = [];

  try {
    const supabase = createServiceClient();
    const settings = await loadPlatformSettings({ useServiceClient: true });
    const COOLING_PERIOD_DAYS = settings.payout_cooling_period_days;
    const VELOCITY_THRESHOLD = settings.fraud_velocity_threshold;

    // Capture a single instant for all period calculations
    const now = new Date();
    const periodFor = createPrecedingWeekResolver(now);

    // Every active shop: Waaiio-held money is decided per sale by its fee row,
    // so a shop now on split is still paid its held money (created held).
    const { data: businesses, error: bizError } = await supabase
      .from('businesses')
      .select('id, name, created_at, country_code, verification_level, timezone, payout_mode')
      .eq('status', 'active');
    if (bizError) throw new Error(`[AUTO-PAYOUT] Businesses unreadable: ${bizError.message}`);

    const processedPeriods = new Set<string>();

    for (const biz of businesses ?? []) {
      // One shop's problem never stops the others (F29): it is listed with its reason.
      try {
        const currencies = await heldSaleCurrencies(supabase, biz.id);
        if (currencies.size === 0) continue;
        if (await getMerchantAccountingHold(supabase, biz.id)) {
          held++; listed.push({ business_id: biz.id, currency: null, reason: 'accounting_hold' }); continue;
        }
        const periodResult = periodFor(biz.timezone);
        if (!periodResult.success) {
          logger.error('[AUTO-PAYOUT] Invalid timezone — business skipped', { business_id: biz.id, timezone: biz.timezone, error: periodResult.error });
          listed.push({ business_id: biz.id, currency: null, reason: 'invalid_timezone' });
          continue;
        }
        const period = periodResult.period;
        processedPeriods.add(`${period.periodStart}:${period.periodEnd}`);

        const { data: accountRow, error: accountError } = await supabase.from('payout_accounts')
          .select('id, business_id, bank_code, account_number, account_name, gateway, verified_at, is_active, stripe_account_id')
          .eq('business_id', biz.id).eq('is_active', true).maybeSingle();
        // Fail closed: without a reliable account read the shop is not paid this run.
        if (accountError) { listed.push({ business_id: biz.id, currency: null, reason: 'account_read_failed' }); continue; }
        const payoutAccount = (accountRow ?? null) as PayoutAccountRow | null;

        let bizCurrency: string | undefined;
        try { bizCurrency = getCurrencyCode(biz.country_code as CountryCode); } catch { bizCurrency = undefined; }
        let bizGateway: string | null = null;
        try { bizGateway = getPaymentGatewayForCountry(biz.country_code as CountryCode); } catch { /* unknown country */ }

        for (const [currency, { oldest }] of currencies) {
          // Each currency on its own (F29): one currency's error never skips the shop's others.
          try {
            if (!currency) { listed.push({ business_id: biz.id, currency: null, reason: 'old_records' }); continue; }
            const figures = await payoutFigures(supabase, biz.id, currency);
            if (figuresRefused(figures)) { listed.push({ business_id: biz.id, currency, reason: figures.refused }); continue; }
            // N7 "shop owes money": listed; nothing owed either way is quiet.
            if (figures.owed_now <= 0) { if (figures.owed_now < 0) listed.push({ business_id: biz.id, currency, reason: 'shop_owes_money' }); continue; }
            const range = await nextCoveredRange(supabase, biz.id, currency, period, biz.timezone, oldest);
            if (!range.ok) continue;

            // The amount is decided by the database when the payout is created;
            // the checks use owed now, which is never less (erring towards holding).
            const estimate = figures.owed_now;
            const { count: paymentCount } = await supabase.from('payments').select('id', { count: 'exact', head: true })
              .eq('business_id', biz.id).eq('status', 'success').gte('created_at', range.coveredFrom).lt('created_at', range.coveredTo);
            const avgPerDay = (paymentCount ?? 0) / 7;
            const hasEligiblePaystackAccount = bizGateway === 'paystack' && payoutAccount != null && isEligiblePaystackAccount(payoutAccount);
            const bizAge = (now.getTime() - new Date(biz.created_at).getTime()) / (1000 * 60 * 60 * 24);
            const autoApproveLimit = bizCurrency === 'NGN' ? AUTO_APPROVE_LIMIT_NGN : AUTO_APPROVE_LIMIT_USD;
            const limitCheck = await checkVerificationLimit(supabase, biz.id, Math.round(estimate * 100), undefined, currency);
            // Auto-approval: Nigeria only, home currency, eligible Paystack account with configured keys.
            const AUTO_APPROVE_COUNTRIES = new Set(['NG']);
            const hasEligibleProvider = currency === bizCurrency && AUTO_APPROVE_COUNTRIES.has(biz.country_code)
              && hasEligiblePaystackAccount && paystackSecretKey !== '';
            const canAutoApprove = hasEligibleProvider && bizAge >= COOLING_PERIOD_DAYS && avgPerDay < VELOCITY_THRESHOLD
              && estimate <= autoApproveLimit && (biz.verification_level || 'unverified') !== 'unverified';

            const holdReasons: string[] = [];
            if (!payoutAccount) holdReasons.push('No payout account configured');
            if (payoutAccount && !hasEligiblePaystackAccount) holdReasons.push('Payout account not eligible for Paystack transfer');
            if (!hasEligibleProvider) holdReasons.push('No eligible provider for automated transfer');
            if (bizAge < COOLING_PERIOD_DAYS) holdReasons.push('Business too new (cooling period)');
            if (avgPerDay >= VELOCITY_THRESHOLD) holdReasons.push('High transaction velocity');
            if (estimate > autoApproveLimit) holdReasons.push('Amount exceeds auto-approve limit');
            if ((biz.verification_level || 'unverified') === 'unverified') holdReasons.push('Business not verified');

            const decision = decideAutoPayoutOutcome({ canAutoApprove, limitCheck, holdReasons });
            let status: 'pending' | 'held' = decision.status === 'held' ? 'held' : 'pending';
            const wantsTransfer = decision.status === 'approved';
            // Non-home-currency payouts require manual provider/limit verification.
            if (currency !== bizCurrency) {
              decision.structuredFlags.push({ type: 'currency_review', message: 'Payout currency requires manual provider/limit verification', severity: 'critical' });
              status = 'held';
            }

            const result = await createPayoutFromSum(supabase, {
              businessId: biz.id, currency, periodStart: range.periodStart, periodEnd: range.periodEnd,
              coveredFrom: range.coveredFrom, coveredTo: range.coveredTo, status, flags: decision.structuredFlags,
              payoutAccountId: payoutAccount?.id ?? null, autoGenerated: true,
              minimumAmount: minimumPayout(settings.minimum_payout, biz.country_code, currency),
            });
            if (!result.ok) {
              if (!QUIET_REASONS.has(result.reason)) listed.push({ business_id: biz.id, currency, reason: result.reason });
              continue;
            }
            generated++;
            // N7 "no active bank account": made (held), but it cannot be paid until one is added.
            if (!payoutAccount) listed.push({ business_id: biz.id, currency, reason: 'no_active_bank_account' });
            // A payout the database created held (first under the sum, money that
            // did not go through, a shop now on split) is never sent by this job.
            if (result.payout.status === 'pending' && wantsTransfer && payoutAccount) {
              autoApproved++;
              const sent = await executeAutoTransfer(supabase, result.payout.payout_id, result.payout.net_amount, biz,
                payoutAccount, range.periodStart, range.periodEnd);
              if (sent === 'transferred') transferred++; else held++;
            } else {
              held++;
            }
          } catch (err) {
            listed.push({ business_id: biz.id, currency: currency || null, reason: 'error' });
            Sentry.captureException(err, { tags: { cron: 'auto-payout' }, extra: { business_id: biz.id, currency } });
            logger.withContext({ op: 'auto-payout.currency', businessId: biz.id, currency, ...safeLogErrorContext(err) })
              .error('[AUTO-PAYOUT] Shop currency skipped after an error');
          }
        }
      } catch (err) {
        listed.push({ business_id: biz.id, currency: null, reason: 'error' });
        Sentry.captureException(err, { tags: { cron: 'auto-payout' }, extra: { business_id: biz.id } });
        logger.withContext({ op: 'auto-payout.shop', businessId: biz.id, ...safeLogErrorContext(err) })
          .error('[AUTO-PAYOUT] Shop skipped after an error');
      }
    }

    // ── Release held payouts whose blocking condition has expired ──
    // Held to pending through the database (shop lock and owed-now check). A
    // payout held for "first payout under the sum" or "money from a payout that
    // did not go through" waits for an admin's approval (F26, F31), and so does
    // a payout of a shop now on split (B22).
    let released = 0;
    const { data: heldPayouts, error: heldError } = await supabase
      .from('business_payouts')
      .select('id, business_id, currency, flags, hold_reason')
      .eq('status', 'held')
      .is('hold_reason', null);
    if (heldError) {
      // Nothing is released this run (fail closed); reported, not silent.
      listed.push({ business_id: null, currency: null, reason: 'held_payouts_read_failed' });
      Sentry.captureException(new Error(`held_payouts_read_failed: ${heldError.message}`), { tags: { cron: 'auto-payout.release' } });
    }
    const shopById = new Map((businesses ?? []).map(b => [b.id, b]));
    for (const hp of heldPayouts ?? []) {
      try {
        const shop = shopById.get(hp.business_id);
        if (!shop || shop.payout_mode !== 'platform_managed' || !hp.currency) continue;
        // A shop whose timezone cannot be read is never released (fail closed, as before).
        if (!periodFor(shop.timezone).success) continue;
        if (await getMerchantAccountingHold(supabase, hp.business_id)) continue;
        const hpFlags = Array.isArray(hp.flags) ? hp.flags : [];
        if (hpFlags.some((f: { type?: string }) => f.type === 'adjustment_link_failed' || f.type === 'adjustment_link_pending' || f.type === 'currency_review')) continue;
        let home: string | undefined;
        try { home = getCurrencyCode(shop.country_code as CountryCode); } catch { home = undefined; }
        if (hp.currency !== home) continue;
        const age = (now.getTime() - new Date(shop.created_at).getTime()) / (1000 * 60 * 60 * 24);
        const verified = !!shop.verification_level && shop.verification_level !== 'unverified';
        const { data: account, error: accountError } = await supabase.from('payout_accounts').select('id').eq('business_id', hp.business_id).eq('is_active', true).maybeSingle();
        if (accountError) { listed.push({ business_id: hp.business_id, currency: hp.currency, reason: 'account_read_failed' }); continue; }
        if (age < COOLING_PERIOD_DAYS || !verified || !account) continue;
        const { data: r, error } = await supabase.rpc('svc_release_held_payout', { p_payout_id: hp.id });
        if (error) throw new Error(error.message);
        const release = (r ?? {}) as { status?: string; reason?: string };
        if (release.status === 'released') released++;
        // The database kept it held (refused, stopped by a refund, changed meanwhile): listed with why.
        else listed.push({ business_id: hp.business_id, currency: hp.currency, reason: `release_${release.status ?? 'unknown'}${release.reason ? `:${release.reason}` : ''}` });
      } catch (err) {
        Sentry.captureException(err, { tags: { cron: 'auto-payout.release' }, extra: { payout_id: hp.id } });
      }
    }

    // R10: the run's W17 list is kept the way Generate keeps it (admin_audit_logs), so
    // Admin can show the latest one. No actor: the weekly job runs on its own. Written
    // before the switch-on emails, so a slow switch-on can never cut it. Never throws.
    await logAdminAudit({
      actorId: null, action: 'auto_payout_run', entityType: 'business_payout', entityId: null,
      details: { generated, auto_approved: autoApproved, transferred, held, released, needs_attention: listed },
    });

    // Switch-on (F62, B30): at most one email per owing shop and currency for the
    // refunds accepted while payouts were off; resumable, with its own deadline. Never throws.
    const switchOn = await sendSwitchOnEmails(supabase, { deadline: Date.now() + 15_000 });

    cron.completed({ processedCount: (businesses ?? []).length, successCount: generated, skippedCount: listed.length });

    // Build truthful period metadata: single field only when all agree
    const periodsArray = [...processedPeriods];
    const periodMeta = periodsArray.length === 1
      ? { period: `${periodsArray[0].split(':')[0]} to ${periodsArray[0].split(':')[1]}` }
      : periodsArray.length > 1
        ? { periods: periodsArray.map(p => ({ start: p.split(':')[0], end: p.split(':')[1] })) }
        : {};

    return NextResponse.json({
      message: 'Auto-payout complete',
      ...periodMeta,
      generated,
      autoApproved,
      transferred,
      held,
      released,
      listed,
      switch_on_emails: switchOn,
    });
  } catch (error) {
    cron.failed(error, { successCount: generated });
    Sentry.captureException(error, { tags: { cron: 'auto-payout' } });
    return NextResponse.json({ error: 'Auto-payout failed' }, { status: 500 });
  }
}
