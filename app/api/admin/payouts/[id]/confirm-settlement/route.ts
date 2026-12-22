import { getMerchantAccountingHold } from '@/lib/payouts/accounting-hold';
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { payoutPaidEmail } from '@/lib/email/templates';
import { formatPayoutAmount } from '@/lib/payouts/format-amount';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logAdminAudit } from '@/lib/admin-audit';
import { authorizeWeekCloseQaMutation, currentWeekCloseQaAdmin, readWeekCloseQaPin, weekCloseQaPayoutMatches, WEEK_CLOSE_QA_FLAG } from '@/lib/payouts/week-close-qa';

/**
 * POST /api/admin/payouts/[id]/confirm-settlement
 *
 * Confirms that a manual bank transfer has been completed.
 * Transitions payout from 'approved' (with transfer_method='manual_bank')
 * to 'paid', requiring a non-empty transfer_reference as settlement evidence.
 *
 * This is the second step of the manual payout flow:
 *   1. Admin approves via /approve with transfer_method=manual_bank → status=approved
 *   2. Admin confirms settlement here with transfer_reference → status=paid
 *
 * Automated transfers (paystack_transfer, stripe_transfer) do not use this
 * endpoint — their settlement is confirmed by provider webhooks.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  // FIN-001: Payout kill switch — must be explicitly enabled
  const qaPin = readWeekCloseQaPin('confirm', id);
  if (process.env.ENABLE_PAYOUTS !== 'true' && !qaPin) {
    return NextResponse.json({ error: 'Payouts are currently disabled' }, { status: 503 });
  }

  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }

  const serviceClient = createServiceClient();
  const body = await request.json();
  const { transfer_reference, attestation, notes, stepUpId } = body;

  // ── Require non-empty transfer reference ──
  if (!transfer_reference || typeof transfer_reference !== 'string' || transfer_reference.trim().length === 0) {
    return NextResponse.json({
      error: 'transfer_reference is required to confirm settlement',
    }, { status: 400 });
  }

  // DB column: business_payouts.transfer_reference VARCHAR(100)
  if (transfer_reference.trim().length > 100) {
    return NextResponse.json({
      error: 'transfer_reference must be 100 characters or fewer',
    }, { status: 400 });
  }

  // ── Require explicit attestation ──
  if (attestation !== true) {
    return NextResponse.json({
      error: 'Explicit attestation (attestation: true) is required to confirm that the bank transfer has been completed',
    }, { status: 400 });
  }

  // ── Fetch and validate payout ──
  const { data: payout } = await serviceClient
    .from('business_payouts')
    .select('id, business_id, net_amount, currency, status, transfer_method, payout_account_id, notes, flags, period_start, period_end, covered_from, covered_to, hold_reason')
    .eq('id', id)
    .single();

  if (!payout) {
    return NextResponse.json({ error: 'Payout not found' }, { status: 404 });
  }
  if ((qaPin || (Array.isArray(payout.flags) && payout.flags.some((flag: { type?: string }) => flag?.type === WEEK_CLOSE_QA_FLAG)))
    && (!qaPin || !weekCloseQaPayoutMatches(qaPin, payout, 'manual_bank', transfer_reference.trim()))) {
    return NextResponse.json({ error: 'Staging test payout or transfer proof is unavailable' }, { status: 403 });
  }
  try {
    if (await getMerchantAccountingHold(serviceClient, payout.business_id)) {
      return NextResponse.json({ error: 'Settlement is held pending accounting reconciliation', code: 'merchant_accounting_held' }, { status: 409 });
    }
  } catch {
    return NextResponse.json({ error: 'Unable to verify accounting reconciliation state' }, { status: 503 });
  }


  // Only approved manual_bank payouts can be confirmed
  if (payout.status !== 'approved') {
    return NextResponse.json({
      error: `Payout status is '${payout.status}' — only 'approved' payouts can be confirmed`,
    }, { status: 400 });
  }

  if (payout.transfer_method !== 'manual_bank') {
    return NextResponse.json({
      error: `Payout transfer_method is '${payout.transfer_method}' — only manual_bank payouts use this endpoint. Automated transfers are confirmed by provider webhooks.`,
    }, { status: 400 });
  }

  // ── Business verification (defense in depth) ──
  const { data: bizCheck } = await serviceClient
    .from('businesses')
    .select('id, verification_level')
    .eq('id', payout.business_id)
    .single();

  if (!bizCheck) {
    return NextResponse.json({ error: 'Business not found' }, { status: 404 });
  }

  if (bizCheck.verification_level === 'unverified') {
    return NextResponse.json({
      error: 'Cannot confirm settlement: business is unverified',
    }, { status: 400 });
  }

  // SEC-005 Layer 4: Consume operation-bound step-up authorization
  // Placed after read-only validation so the token is not burned on a failing request.
  try {
    await consumeStepUp(admin, stepUpId, 'payout_confirm_settlement', id, {
      transfer_reference: transfer_reference.trim(),
      attestation: true,
    });
  } catch (err) {
    const msg = err instanceof StepUpError ? err.message : 'Step-up authorization required';
    return NextResponse.json({ error: msg, code: 'step_up_required' }, { status: 403 });
  }

  // ── Atomic settlement: advisory lock + balance check + CAS + audit ──
  // Uses confirm_manual_settlement RPC which:
  // 1. Acquires advisory lock (serializes against finalize_refund_execution)
  // 2. Computes authoritative balance from platform_fees UNDER the lock
  // 3. Verifies balance sufficiency
  // 4. Transitions approved → paid
  // 5. Inserts audit log
  // All in one transaction — if any step fails, everything rolls back.
  if (qaPin && (!await currentWeekCloseQaAdmin(request, admin) || !await authorizeWeekCloseQaMutation(serviceClient, qaPin, transfer_reference.trim()))) {
    return NextResponse.json({ error: 'Staging test payout scope changed' }, { status: 409 });
  }
  const { data: rpcResult, error: rpcError } = await serviceClient.rpc(
    'confirm_manual_settlement',
    {
      p_payout_id: id,
      p_transfer_ref: transfer_reference.trim(),
      p_attestation: true,
      p_admin_id: admin.id,
    },
  );

  if (rpcError) {
    const msg: string = rpcError.message || '';
    if (msg.includes('payout_not_found')) {
      return NextResponse.json({ error: 'Payout not found' }, { status: 404 });
    }
    if (msg.includes('ineligible_status') || msg.includes('ineligible_method') || msg.includes('cas_conflict')) {
      return NextResponse.json({
        error: 'Payout status has changed — cannot confirm settlement. Refresh and try again.',
      }, { status: 409 });
    }
    if (msg.includes('attestation_required')) {
      return NextResponse.json({ error: 'Attestation is required' }, { status: 400 });
    }
    if (msg.includes('transfer_reference_required')) {
      return NextResponse.json({ error: 'Transfer reference is required' }, { status: 400 });
    }
    if (msg.includes('currency_reconciliation_required')) {
      // A currency problem, not a change in what the shop is owed: not the
      // "already sent?" question.
      return NextResponse.json({ error: msg, code: 'confirm_refused_currency' }, { status: 409 });
    }
    if (msg.includes('insufficient_balance') || msg.includes('payout_exceeds_owed_now') || msg.includes('payout_figures_refused')) {
      // The shop is owed less than this payout now (a refund changed it), or its
      // figures cannot be worked out. The admin is then asked whether the bank
      // transfer was already sent (W16; the answer routes come in a later step).
      return NextResponse.json({ error: msg, code: 'confirm_refused_owed_now' }, { status: 409 });
    }
    return NextResponse.json({
      error: 'Settlement confirmation failed. The payout remains approved. Please retry.',
    }, { status: 500 });
  }

  if (!rpcResult || (Array.isArray(rpcResult) && rpcResult.length === 0)) {
    return NextResponse.json({
      error: 'Settlement confirmation returned no result. Please check payout status.',
    }, { status: 500 });
  }

  // The QA transfer was a verified sandbox simulation, not a real bank settlement.
  if (qaPin) return NextResponse.json({ success: true, status: 'paid', sandbox_simulation: true });

  // ── Notification (non-blocking) ──
  const { data: biz } = await serviceClient
    .from('businesses')
    .select('name, owner_id, country_code')
    .eq('id', payout.business_id)
    .single();

  if (biz) {
    const amountStr = formatPayoutAmount(Number(payout.net_amount), payout.currency);

    const { data: ownerProfile } = await serviceClient
      .from('profiles')
      .select('email')
      .eq('id', biz.owner_id)
      .single();

    if (ownerProfile?.email) {
      const email = payoutPaidEmail(biz.name, amountStr, transfer_reference.trim());
      sendEmail({ to: ownerProfile.email, ...email }).catch(() => {});
    }

    try {
      await serviceClient.from('notifications').insert({
        business_id: payout.business_id,
        type: 'payment',
        channel: 'email',
        status: 'sent',
        subject: `Payout completed — ${amountStr}`,
        body: `Your payout of ${amountStr} for ${biz.name} has been sent to your bank account. Reference: ${transfer_reference.trim()}`,
        sent_at: new Date().toISOString(),
      });
    } catch { /* non-critical */ }
  }

  return NextResponse.json({ success: true, status: 'paid' });
}
