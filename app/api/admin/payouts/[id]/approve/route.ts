import { getMerchantAccountingHold } from '@/lib/payouts/accounting-hold';
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { payoutApprovedEmail, payoutPaidEmail } from '@/lib/email/templates';
import { formatPayoutAmount } from '@/lib/payouts/format-amount';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { classifyPaystackError, classifyStripeError } from '@/lib/payments/payout-classification';
import { figuresRefused, payoutFigures, type FiguresResult } from '@/lib/payouts/one-sum';
import { logAdminAudit } from '@/lib/admin-audit';
import { checkVerificationLimit } from '@/lib/payouts/verification-limit';
import { parsePayoutClaimIdentity, parsePayoutClaimSnapshot, verifyPayoutClaimSnapshot, PAYOUT_PROVIDER_TIMEOUT_MS } from '@/lib/payouts/claim-snapshot';
import { authorizeWeekCloseQaMutation, currentWeekCloseQaAdmin, readWeekCloseQaPin, weekCloseQaPayoutMatches, WEEK_CLOSE_QA_FLAG } from '@/lib/payouts/week-close-qa';

const paystackSecretKey = process.env.PAYSTACK_SECRET_KEY || '';
const stripeSecretKey = process.env.STRIPE_SECRET_KEY || '';

const ALLOWED_TRANSFER_METHODS = ['paystack_transfer', 'stripe_transfer', 'manual_bank'] as const;
type TransferMethod = typeof ALLOWED_TRANSFER_METHODS[number];

// FIN-002: Only these methods initiate automated provider transfers.
const AUTOMATED_TRANSFER_METHODS = new Set(['paystack_transfer', 'stripe_transfer']);

// FIN-002: Provider response classification is in lib/payments/payout-classification.ts
// Shared between Admin and cron to prevent classification drift.

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  // FIN-001: Payout kill switch
  const qaPin = readWeekCloseQaPin('approve', id);
  if (process.env.ENABLE_PAYOUTS !== 'true' && !qaPin) {
    return NextResponse.json({ error: 'Payouts are currently disabled' }, { status: 503 });
  }

  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }

  const serviceClient = createServiceClient();
  const body = await request.json();
  const { transfer_method, reference, notes, stepUpId } = body;

  // FIN-001: Strict transfer-method allowlist
  if (!transfer_method || !ALLOWED_TRANSFER_METHODS.includes(transfer_method as TransferMethod)) {
    return NextResponse.json({
      error: `transfer_method must be one of: ${ALLOWED_TRANSFER_METHODS.join(', ')}`,
    }, { status: 400 });
  }

  // ── Fetch and validate payout ──
  const { data: payout } = await serviceClient
    .from('business_payouts')
    .select('*, payout_account_id')
    .eq('id', id)
    .single();

  if (!payout) {
    return NextResponse.json({ error: 'Payout not found' }, { status: 404 });
  }
  if ((qaPin || (Array.isArray(payout.flags) && payout.flags.some((flag: { type?: string }) => flag?.type === WEEK_CLOSE_QA_FLAG)))
    && (!qaPin || reference || !weekCloseQaPayoutMatches(qaPin, payout, transfer_method))) {
    return NextResponse.json({ error: 'Staging test payout is unavailable for this operation' }, { status: 403 });
  }
  try {
    if (await getMerchantAccountingHold(serviceClient, payout.business_id)) {
      return NextResponse.json({ error: 'Settlement is held pending accounting reconciliation', code: 'merchant_accounting_held' }, { status: 409 });
    }
  } catch {
    return NextResponse.json({ error: 'Unable to verify accounting reconciliation state' }, { status: 503 });
  }


  if (!['pending', 'approved', 'held'].includes(payout.status)) {
    return NextResponse.json({ error: 'Payout cannot be approved in current status' }, { status: 400 });
  }

  // Prevent automated claims of manually-approved payouts:
  // A manual_bank payout that is already approved must use confirm-settlement, not re-approve with an automated method.
  if (payout.status === 'approved' && payout.transfer_method === 'manual_bank' && AUTOMATED_TRANSFER_METHODS.has(transfer_method)) {
    return NextResponse.json({
      error: 'This payout was approved for manual bank transfer. Use confirm-settlement to complete it, or reject and re-create for automated transfer.',
    }, { status: 409 });
  }

  // Block payouts with adjustment linkage flags that require resolution
  const payoutFlags = Array.isArray(payout.flags) ? payout.flags : [];
  const hasLinkageFlag = payoutFlags.some(
    (f: { type?: string }) => f.type === 'adjustment_link_pending' || f.type === 'adjustment_link_failed' || f.type === 'currency_review',
  );
  if (hasLinkageFlag) {
    return NextResponse.json({
      error: 'This payout has an adjustment linkage flag and cannot be approved until the linkage is resolved. See issue #620.',
    }, { status: 409 });
  }

  // M466: Reject payouts with NULL or missing currency (legacy unapprovable)
  if (!payout.currency) {
    return NextResponse.json({
      error: 'Cannot approve payout: missing authoritative currency. Legacy payouts require manual reconciliation.',
    }, { status: 400 });
  }

  // ── Business verification ──
  const { data: bizCheck } = await serviceClient
    .from('businesses')
    .select('verification_level, payout_limit_monthly, country_code')
    .eq('id', payout.business_id)
    .single();

  // M466: Use authoritative payout currency, not country-inferred currency
  const bizCurrency = payout.currency;

  if (bizCheck?.verification_level === 'unverified') {
    return NextResponse.json({
      error: 'Cannot approve payout: business is unverified. Request verification first.',
    }, { status: 400 });
  }

  // ── Monthly verification-tier limit check ──
  const payoutAmountMinor = Math.round(Number(payout.net_amount) * 100);
  const limitCheck = await checkVerificationLimit(serviceClient, payout.business_id, payoutAmountMinor, id, payout.currency);
  if (!limitCheck.allowed) {
    return NextResponse.json({
      error: `Cannot approve payout: ${limitCheck.reason}`,
      limit: limitCheck.limit,
      used: limitCheck.used,
      remaining: limitCheck.remaining,
    }, { status: 409 });
  }

  // ── Resolve effective payout account (read-only before step-up) ──
  let candidateAccountId: string | null = null;
  if (!payout.payout_account_id) {
    const { data: candidates } = await serviceClient
      .from('payout_accounts')
      .select('id')
      .eq('business_id', payout.business_id)
      .eq('is_active', true)
      .not('verified_at', 'is', null);

    if (!candidates || candidates.length !== 1) {
      return NextResponse.json({
        error: 'Cannot approve payout: no payout account configured for this business.',
      }, { status: 400 });
    }

    candidateAccountId = candidates[0].id;
  }

  const effectiveAccountId = payout.payout_account_id || candidateAccountId;

  // ── Payout account verification (against effective account) ──

  const { data: payoutAcct } = await serviceClient
    .from('payout_accounts')
    .select('id, business_id, is_active, verified_at, gateway')
    .eq('id', effectiveAccountId!)
    .maybeSingle();

  if (!payoutAcct) {
    return NextResponse.json({ error: 'Cannot approve payout: payout account not found.' }, { status: 400 });
  }

  if (payoutAcct.business_id !== payout.business_id) {
    logger.error('Security violation: payout account business_id mismatch', {
      payout_id: id,
      payout_business_id: payout.business_id,
      account_business_id: payoutAcct.business_id,
    });
    return NextResponse.json({ error: 'Security violation: payout account does not belong to this business.' }, { status: 403 });
  }

  if (!payoutAcct.is_active) {
    return NextResponse.json({ error: 'Cannot approve payout: payout account is inactive.' }, { status: 400 });
  }

  if (!payoutAcct.verified_at) {
    return NextResponse.json({ error: 'Cannot approve payout: payout account has not been verified.' }, { status: 400 });
  }

  // ── Gateway / transfer-method alignment ──
  // FIN-002: The payout account's gateway must match the requested transfer method.
  // Checked immediately after account validation, before any destination or balance queries.
  if (AUTOMATED_TRANSFER_METHODS.has(transfer_method)) {
    const expectedGateway = transfer_method === 'paystack_transfer' ? 'paystack' : 'stripe';
    if (payoutAcct.gateway !== expectedGateway) {
      return NextResponse.json({
        error: `Transfer method ${transfer_method} requires a ${expectedGateway} payout account, but the account gateway is ${payoutAcct.gateway || 'unknown'}.`,
      }, { status: 400 });
    }
  }

  // ── Amount check, read-only, before step-up (one sum, refund fix PR 4) ──
  // The payout may not be more than the shop is owed without it. The same
  // check runs again inside the database, under the shop lock, when the payout
  // is approved or claimed (F44); this one only avoids spending a step-up on a
  // payout that would be refused.
  let figures: FiguresResult;
  try {
    figures = await payoutFigures(serviceClient, payout.business_id, payout.currency, id);
  } catch (err) {
    logger.error('[PAYOUT] Figures check failed during approval', { payout_id: id, business_id: payout.business_id, ...safeLogErrorContext(err) });
    return NextResponse.json({ error: 'Failed to load payout figures' }, { status: 500 });
  }
  if (figuresRefused(figures)) {
    return NextResponse.json({ error: `Cannot approve: payout figures refused (${figures.refused})`, code: 'figures_refused', reason: figures.refused }, { status: 409 });
  }
  const owedWithout = Number(figures.owed_now_without_payout);
  if (!Number.isFinite(owedWithout)) {
    // Fail closed: a figure that cannot be read never lets a payout through.
    return NextResponse.json({ error: 'Cannot approve: payout figures unavailable', code: 'figures_refused', reason: 'figures_unavailable' }, { status: 409 });
  }
  if (Number(payout.net_amount) > owedWithout + 0.01) {
    return NextResponse.json({
      error: `Payout amount (${payout.net_amount}) exceeds what the shop is owed (${owedWithout.toFixed(2)}). Cannot approve.`,
      code: 'over_owed_now',
    }, { status: 409 });
  }

  // ═══════════════════════════════════════════════════════════
  // Provider config and destination pre-checks (read-only)
  // ═══════════════════════════════════════════════════════════

  // Provider config pre-checks
  if (transfer_method === 'paystack_transfer' && !paystackSecretKey) {
    return NextResponse.json({ error: 'Paystack is not configured for transfers' }, { status: 400 });
  }
  if (transfer_method === 'stripe_transfer' && !stripeSecretKey) {
    return NextResponse.json({ error: 'Stripe is not configured for transfers' }, { status: 400 });
  }

  // Destination details pre-check — before step-up and claim
  if (transfer_method === 'paystack_transfer') {
    const { data: payoutAccount } = await serviceClient
      .from('payout_accounts')
      .select('bank_code, account_number, account_name')
      .eq('id', effectiveAccountId!)
      .single();

    if (!payoutAccount?.bank_code || !payoutAccount?.account_number) {
      return NextResponse.json({ error: 'Payout account missing required bank details for Paystack transfer' }, { status: 400 });
    }
    if (typeof payoutAccount.account_name !== 'string' || payoutAccount.account_name.trim().length === 0) {
      return NextResponse.json({ error: 'Payout account missing account_name for Paystack transfer' }, { status: 400 });
    }
  } else if (transfer_method === 'stripe_transfer') {
    const { data: payoutAccount } = await serviceClient
      .from('payout_accounts')
      .select('stripe_account_id')
      .eq('id', effectiveAccountId!)
      .single();

    if (!payoutAccount?.stripe_account_id) {
      return NextResponse.json({ error: 'Payout account missing Stripe destination account' }, { status: 400 });
    }
  }

  // SEC-005 Layer 4: Consume operation-bound step-up authorization
  // Placed AFTER all read-only validation so the step-up is not burned on a request
  // that would have failed precondition checks anyway.
  try {
    await consumeStepUp(admin, stepUpId, 'payout_approve', id, { transfer_method, reference: reference ?? null, notes: notes ?? null });
  } catch (err) {
    const msg = err instanceof StepUpError ? err.message : 'Step-up authorization required';
    return NextResponse.json({ error: msg, code: 'step_up_required' }, { status: 403 });
  }

  // ═══════════════════════════════════════════════════════════
  // Manual methods: no claim, no provider call
  // ═══════════════════════════════════════════════════════════

  if (!AUTOMATED_TRANSFER_METHODS.has(transfer_method)) {
    if (qaPin && (effectiveAccountId !== qaPin.accountId || !await currentWeekCloseQaAdmin(request, admin) || !await authorizeWeekCloseQaMutation(serviceClient, qaPin))) {
      return NextResponse.json({ error: 'Staging test payout scope changed' }, { status: 409 });
    }
    // Manual bank transfer: approve only — settlement confirmed separately
    // via /api/admin/payouts/[id]/confirm-settlement with required transfer_reference.
    // The database takes the shop lock and checks owed now (M571, F44).
    const { data: manual, error: manualErr } = await serviceClient.rpc('svc_approve_manual_payout_exact', {
      p_payout_id: id, p_admin_id: admin.id, p_expected_account_id: effectiveAccountId,
      p_reference: reference || null, p_notes: notes || null,
    });
    if (manualErr) {
      logger.error('[PAYOUT] Manual approve failed', { payout_id: id, ...safeLogErrorContext(manualErr) });
      return NextResponse.json({ error: 'Failed to approve payout' }, { status: 500 });
    }
    const manualStatus = (manual as { status?: string; reason?: string } | null)?.status;
    if (manualStatus === 'already_approved') {
      return NextResponse.json({ success: true, status: 'approved', already_approved: true });
    }
    if (manualStatus === 'stopped') {
      return NextResponse.json({ error: 'This payout was stopped because a refund changed what the shop is owed. It will be rebuilt.', code: 'payout_stopped' }, { status: 409 });
    }
    if (manualStatus === 'refused') {
      const reason = (manual as { reason?: string }).reason ?? 'refused';
      return NextResponse.json({ error: `Cannot approve: ${reason}`, code: 'approve_refused', reason }, { status: 409 });
    }
    if (manualStatus !== 'approved') {
      return NextResponse.json({ error: 'Payout status has changed — cannot approve manual payout' }, { status: 409 });
    }

    // The approval and its audit have already committed. Notification failures
    // cannot turn a committed approval into an apparent failure.
    try {
      if (!qaPin) await notifyPayout(serviceClient, payout, 'approved', transfer_method, reference);
    } catch (err) {
      logger.error('[PAYOUT] Approval notification failed', { payout_id: id, ...safeLogErrorContext(err) });
    }
    return NextResponse.json({ success: true, status: 'approved' });
  }

  // ═══════════════════════════════════════════════════════════
  // FIN-002: Atomic claim — immediately before first provider side effect
  // PostgreSQL generates claim_token and provider_idempotency_key
  // ═══════════════════════════════════════════════════════════

  const { data: claimResult, error: claimError } = await serviceClient.rpc(
    'svc_claim_payout_for_transfer_exact',
    {
      p_payout_id: id,
      p_transfer_method: transfer_method,
      p_approved_by: admin.id,
      p_expected_account_id: effectiveAccountId,
      p_expected_amount: Number(payout.net_amount),
      p_expected_currency: bizCurrency,
      p_expected_country: bizCheck?.country_code ?? null,
      p_expected_gateway: null,
    },
  );

  if (claimError) {
    logger.withContext({ op: 'payout.claim', payoutId: id, ...safeLogErrorContext(claimError) })
      .error('[PAYOUT] Claim RPC failed');
    return NextResponse.json({ error: 'Failed to claim payout for processing' }, { status: 500 });
  }

  if (!claimResult) {
    // The claim also refuses (inside the shop lock) a payout that a refund has
    // stopped or that is more than the shop is owed now (M571, F44).
    const { data: after } = await serviceClient.from('business_payouts')
      .select('status, stopped_by_refund_id, stopped_by_outside_event_id').eq('id', id).single();
    if (after?.stopped_by_refund_id || after?.stopped_by_outside_event_id) {
      return NextResponse.json({ error: 'This payout was stopped because a refund changed what the shop is owed. It will be rebuilt.', code: 'payout_stopped' }, { status: 409 });
    }
    if (after?.status === 'rejected') {
      return NextResponse.json({ error: 'This payout was rejected and cannot be approved.', code: 'payout_rejected' }, { status: 409 });
    }
    if (after && ['pending', 'approved', 'held'].includes(after.status)) {
      // Still claimable, so the claim refused it: more than the shop is owed
      // now, or the shop's figures need checking (M571).
      return NextResponse.json({ error: 'Cannot send: the current payout, verification limit, destination, or figures need checking.', code: 'claim_refused_owed_now' }, { status: 409 });
    }
    return NextResponse.json({
      error: 'Payout is already being processed or has been completed',
      status: 'already_claimed',
    }, { status: 409 });
  }

  const claimScope = {
    payoutId: id, businessId: payout.business_id, accountId: effectiveAccountId!, netAmount: Number(payout.net_amount),
    currency: bizCurrency, transferMethod: transfer_method as 'paystack_transfer' | 'stripe_transfer',
    countryCode: bizCheck?.country_code ?? undefined,
  };
  const snapshot = parsePayoutClaimSnapshot(claimResult, claimScope);
  if (!snapshot) {
    const token = parsePayoutClaimIdentity(claimResult, claimScope);
    if (token) await transitionReviewRequired(serviceClient, id, token, logger);
    // Do not mutate an unrecognized claim. No provider request was made.
    return NextResponse.json({ error: 'Payout claim could not be verified. No transfer was requested by this attempt — requires reconciliation.', code: 'claim_unverified' }, { status: 409 });
  }
  const claimToken = snapshot.claim_token;
  const providerKey = snapshot.provider_key;
  const currentClaim = async () => {
    if (await verifyPayoutClaimSnapshot(serviceClient, snapshot)) return true;
    await transitionReviewRequired(serviceClient, id, claimToken, logger);
    return false;
  };
  const claimChanged = () => NextResponse.json({ error: 'Payout claim or destination changed. No transfer was requested by this attempt — requires review.', code: 'claim_destination_changed' }, { status: 409 });

  // ── Provider call — only the successful claimant reaches here ──

  try {
    let gatewayTransferCode: string | null = null;

    if (transfer_method === 'paystack_transfer') {
      // Create transfer recipient — pre-transfer step, no money movement
      if (!await currentClaim()) return claimChanged();
      const recipientRes = await fetch('https://api.paystack.co/transferrecipient', {
        method: 'POST',
        signal: AbortSignal.timeout(PAYOUT_PROVIDER_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${paystackSecretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'nuban',
          name: snapshot.account_name,
          account_number: snapshot.account_number,
          bank_code: snapshot.bank_code,
          currency: snapshot.currency,
        }),
      });

      // FIN-002: Classify recipient creation response with body validation
      if (!recipientRes.ok) {
        const classification = await classifyPaystackError(recipientRes);
        if (classification === 'conclusive_rejection') {
          await transitionFailed(serviceClient, id, claimToken, logger);
          return NextResponse.json({ error: 'Failed to create Paystack transfer recipient' }, { status: 400 });
        }
        await transitionReviewRequired(serviceClient, id, claimToken, logger);
        return NextResponse.json({ error: 'Paystack recipient creation uncertain — requires review' }, { status: 500 });
      }

      let recipientData: Record<string, unknown>;
      try { recipientData = await recipientRes.json(); }
      catch { await transitionReviewRequired(serviceClient, id, claimToken, logger); return NextResponse.json({ error: 'Malformed provider response — requires review' }, { status: 500 }); }

      if (!recipientData.status || !(recipientData.data as Record<string, unknown>)?.recipient_code) {
        // Valid response but no recipient — conclusive pre-transfer failure
        await transitionFailed(serviceClient, id, claimToken, logger);
        return NextResponse.json({ error: 'Failed to create Paystack transfer recipient' }, { status: 400 });
      }

      // Recheck after asynchronous recipient creation, before irreversible transfer.
      if (!await currentClaim()) return claimChanged();
      const transferRes = await fetch('https://api.paystack.co/transfer', {
        method: 'POST',
        signal: AbortSignal.timeout(PAYOUT_PROVIDER_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${paystackSecretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          source: 'balance',
          amount: snapshot.amount_minor,
          recipient: (recipientData.data as Record<string, unknown>).recipient_code,
          reference: providerKey,
          reason: `Payout for period ${payout.period_start} to ${payout.period_end}`,
        }),
      });

      // FIN-002: Classify transfer response with body validation
      if (!transferRes.ok) {
        const classification = await classifyPaystackError(transferRes);
        if (classification === 'conclusive_rejection') {
          await transitionFailed(serviceClient, id, claimToken, logger);
          return NextResponse.json({ error: 'Paystack transfer rejected' }, { status: 400 });
        }
        await transitionReviewRequired(serviceClient, id, claimToken, logger);
        return NextResponse.json({ error: 'Paystack transfer outcome uncertain — requires review' }, { status: 500 });
      }

      let transferData: Record<string, unknown>;
      try { transferData = await transferRes.json(); }
      catch { await transitionReviewRequired(serviceClient, id, claimToken, logger); return NextResponse.json({ error: 'Malformed provider response — requires review' }, { status: 500 }); }

      if (!transferData.status || !(transferData.data as Record<string, unknown>)?.transfer_code) {
        // 200 but missing expected fields — ambiguous
        await transitionReviewRequired(serviceClient, id, claimToken, logger);
        return NextResponse.json({ error: 'Paystack transfer response missing expected data — requires review' }, { status: 500 });
      }

      gatewayTransferCode = (transferData.data as Record<string, unknown>).transfer_code as string;

    } else if (transfer_method === 'stripe_transfer') {
      if (!await currentClaim()) return claimChanged();
      const stripeRes = await fetch('https://api.stripe.com/v1/transfers', {
        method: 'POST',
        signal: AbortSignal.timeout(PAYOUT_PROVIDER_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${stripeSecretKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': providerKey,
        },
        body: new URLSearchParams({
          amount: String(snapshot.amount_minor),
          currency: snapshot.currency.toLowerCase(),
          destination: snapshot.stripe_account_id!,
          description: `Payout for period ${payout.period_start} to ${payout.period_end}`,
        }),
      });

      // FIN-002: Classify Stripe error with body validation
      if (!stripeRes.ok) {
        const classification = await classifyStripeError(stripeRes);
        if (classification === 'conclusive_rejection') {
          await transitionFailed(serviceClient, id, claimToken, logger);
          return NextResponse.json({ error: 'Stripe transfer rejected' }, { status: 400 });
        }
        await transitionReviewRequired(serviceClient, id, claimToken, logger);
        return NextResponse.json({ error: 'Stripe transfer outcome uncertain — requires review' }, { status: 500 });
      }

      let stripeData: Record<string, unknown>;
      try { stripeData = await stripeRes.json(); }
      catch { await transitionReviewRequired(serviceClient, id, claimToken, logger); return NextResponse.json({ error: 'Malformed provider response — requires review' }, { status: 500 }); }

      if (!stripeData.id) {
        // 200 but no transfer ID — ambiguous
        await transitionReviewRequired(serviceClient, id, claimToken, logger);
        return NextResponse.json({ error: 'Stripe response missing transfer ID — requires review' }, { status: 500 });
      }

      gatewayTransferCode = stripeData.id as string;
    }

    // FIN-002: Token-guarded submission — persists provider transfer code
    const { data: submitResult, error: submitErr } = await serviceClient.rpc(
      'mark_payout_provider_submitted',
      {
        p_payout_id: id,
        p_claim_token: claimToken,
        p_gateway_transfer_code: gatewayTransferCode,
      },
    );

    if (submitErr || !submitResult?.length) {
      logger.withContext({ op: 'payout.submit-transition', payoutId: id })
        .error('[PAYOUT] Provider submitted but finalization failed — payout remains processing');
      return NextResponse.json({ error: 'Payout transfer submitted but finalization failed — requires review' }, { status: 500 });
    }

    await logAndNotify(serviceClient, id, payout, admin, 'processing', transfer_method, gatewayTransferCode, reference);
    return NextResponse.json({ success: true, status: 'processing' });

  } catch (error) {
    // Ambiguous outcome — network timeout, connection reset
    logger.withContext({ op: 'payout.approve', payoutId: id, ...safeLogErrorContext(error) })
      .error('[PAYOUT] Provider call failed with uncertain outcome');
    await transitionReviewRequired(serviceClient, id, claimToken, logger);
    return NextResponse.json({ error: 'Payout requires manual review — provider outcome uncertain' }, { status: 500 });
  }
}

/** Token-guarded transition to failed (conclusive rejection). */
async function transitionFailed(
  client: ReturnType<typeof createServiceClient>,
  payoutId: string,
  claimToken: string,
  log: typeof logger,
) {
  const { data, error } = await client.rpc('mark_payout_transfer_failed', {
    p_payout_id: payoutId, p_claim_token: claimToken,
  });
  if (error || !data?.length) {
    log.withContext({ op: 'payout.fail-transition', payoutId })
      .error('[PAYOUT] Failed to mark transfer failed');
  }
}

/** Token-guarded transition to review_required (ambiguous outcome). */
async function transitionReviewRequired(
  client: ReturnType<typeof createServiceClient>,
  payoutId: string,
  claimToken: string,
  log: typeof logger,
) {
  try {
    const { data, error } = await client.rpc('mark_payout_review_required', {
      p_payout_id: payoutId, p_claim_token: claimToken,
    });
    if (!error && data?.length) return;
  } catch {
    // An unavailable transition cannot authorize another provider request.
  }
  log.withContext({ op: 'payout.review-transition', payoutId })
    .error('[PAYOUT] Review transition not confirmed — reconciliation required');
}

/**
 * Non-blocking audit log, email notification, and in-app notification.
 */
async function logAndNotify(
  client: ReturnType<typeof createServiceClient>,
  payoutId: string,
  payout: Record<string, unknown>,
  admin: { id: string },
  finalStatus: string,
  transferMethod: string,
  gatewayTransferCode: string | null,
  reference?: string,
) {
  await logAdminAudit({
    actorId: admin.id,
    action: 'approve_payout',
    entityType: 'business_payout',
    entityId: payoutId,
    details: {
      business_id: payout.business_id,
      amount: payout.net_amount,
      transfer_method: transferMethod,
      gateway_transfer_code: gatewayTransferCode,
    },
  });

  await notifyPayout(client, payout, finalStatus, transferMethod, reference);
}

async function notifyPayout(
  client: ReturnType<typeof createServiceClient>,
  payout: Record<string, unknown>,
  finalStatus: string,
  transferMethod: string,
  reference?: string,
) {
  const { data: biz } = await client
    .from('businesses')
    .select('name, owner_id, country_code')
    .eq('id', payout.business_id as string)
    .single();

  if (biz) {
    const amountStr = formatPayoutAmount(Number(payout.net_amount), payout.currency);

    const { data: ownerProfile } = await client
      .from('profiles')
      .select('email')
      .eq('id', biz.owner_id)
      .single();

    if (ownerProfile?.email) {
      const email = finalStatus === 'paid'
        ? payoutPaidEmail(biz.name, amountStr, reference || '')
        : payoutApprovedEmail(biz.name, amountStr, transferMethod);
      sendEmail({ to: ownerProfile.email, ...email }).catch(() => {});
    }

    try {
      await client.from('notifications').insert({
        business_id: payout.business_id,
        type: 'payment',
        channel: 'email',
        status: 'sent',
        subject: finalStatus === 'paid' ? `Payout sent — ${amountStr}` : `Payout approved — ${amountStr}`,
        body: finalStatus === 'paid'
          ? `Your payout of ${amountStr} for ${biz.name} has been sent to your bank account.`
          : `Your payout of ${amountStr} for ${biz.name} has been approved and is being processed.`,
        sent_at: new Date().toISOString(),
      });
    } catch { /* non-critical */ }
  }
}
