import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { payoutRejectedEmail } from '@/lib/email/templates';
import { formatPayoutAmount } from '@/lib/payouts/format-amount';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUpOrPasskeyWaiver, StepUpError } from '@/lib/admin-step-up';
import { logAdminAudit } from '@/lib/admin-audit';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }

  const serviceClient = createServiceClient();

  const body = await request.json();
  const { reason, stepUpId } = body;
  // N15 (refund fix PR 5): "Pay in a later payout once fixed" (false) or "Withhold
  // until an admin releases it (fraud)" (true). Absent = pay later, today's behaviour.
  const withhold: boolean | undefined = body.withhold;

  if (!reason) {
    return NextResponse.json({ error: 'Rejection reason is required' }, { status: 400 });
  }
  if (withhold !== undefined && typeof withhold !== 'boolean') {
    return NextResponse.json({ error: 'withhold must be true or false' }, { status: 400 });
  }

  // Fetch the payout BEFORE consuming step-up so we don't burn the token
  // if the payout doesn't exist or is in an invalid status
  const { data: payout } = await serviceClient
    .from('business_payouts')
    .select('id, business_id, net_amount, currency, status, transfer_method')
    .eq('id', id)
    .single();

  if (!payout) {
    return NextResponse.json({ error: 'Payout not found' }, { status: 404 });
  }

  if (!['pending', 'approved', 'held'].includes(payout.status)) {
    return NextResponse.json({ error: 'Payout cannot be rejected in current status' }, { status: 400 });
  }

  // Prevent rejecting a manual_bank payout that has been approved — the bank
  // transfer may already be in flight. Use confirm-settlement instead.
  if (payout.status === 'approved' && payout.transfer_method === 'manual_bank') {
    return NextResponse.json({
      error: 'This payout was approved for manual bank transfer and may be in flight. It cannot be rejected after approval. Contact support if the transfer failed.',
    }, { status: 409 });
  }

  // SEC-005 Layer 4: Consume operation-bound step-up authorization
  try {
    // The step-up is bound to the choice when one is given, so a grant prepared
    // for "pay later" cannot withhold; without a choice it is bound as before.
    await consumeStepUpOrPasskeyWaiver(admin, stepUpId, 'payout_reject', id, withhold === undefined ? { reason } : { reason, withhold });
  } catch (err) {
    const msg = err instanceof StepUpError ? err.message : 'Step-up authorization required';
    return NextResponse.json({ error: msg, code: 'step_up_required' }, { status: 403 });
  }

  // Atomic reject (M573 svc_reject_payout_choice): shop lock, the unchanged
  // reject (eligible status, rejected, adjustments released), then, when
  // withholding, the withheld marks (left out of the figures until released, F65).
  // Who-rejected is tracked in the admin audit log (logAdminAudit below).
  const { data: rpcResult, error: rpcError } = await serviceClient.rpc(
    'svc_reject_payout_choice',
    {
      p_payout_id: id,
      p_reason: reason,
      p_withhold: withhold ?? false,
      p_admin_id: admin.id,
    },
  );

  if (rpcError) {
    const rpcMessage: string = rpcError.message || '';
    const rpcHas = (token: string) => rpcMessage.search(token) >= 0;

    if (rpcHas('payout_not_found')) {
      return NextResponse.json({ error: 'Payout not found' }, { status: 404 });
    }
    if (rpcHas('ineligible_status') || rpcHas('manual_settlement_in_flight')) {
      return NextResponse.json({ error: 'Payout status has changed — please refresh and try again' }, { status: 409 });
    }
    if (rpcHas('linkage_flag_blocks_rejection')) {
      return NextResponse.json({
        error: 'This payout has an unresolved adjustment linkage flag and cannot be rejected until linkage is resolved.',
      }, { status: 409 });
    }

    return NextResponse.json({ error: 'Failed to reject payout' }, { status: 500 });
  }

  if (!rpcResult || (Array.isArray(rpcResult) && rpcResult.length === 0) || !(rpcResult as { rejected_id?: string }).rejected_id) {
    return NextResponse.json({ error: 'Payout status has changed — please refresh and try again' }, { status: 409 });
  }

  // Audit log
  await logAdminAudit({
    actorId: admin.id,
    action: 'reject_payout',
    entityType: 'business_payout',
    entityId: id,
    details: {
      business_id: payout.business_id,
      amount: payout.net_amount,
      reason,
      adjustments_released: Array.isArray(rpcResult) ? rpcResult[0]?.adjustments_released : rpcResult?.adjustments_released,
      withheld: withhold === true,
    },
  });

  // Send rejection email to business owner (non-blocking)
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
      const email = payoutRejectedEmail(biz.name, amountStr, reason, withhold === true);
      sendEmail({ to: ownerProfile.email, ...email }).catch(() => {});
    }

    // Create in-app notification
    try {
      await serviceClient.from('notifications').insert({
        business_id: payout.business_id,
        type: 'payment',
        channel: 'email',
        status: 'sent',
        subject: `Payout rejected — ${amountStr}`,
        body: `Your payout of ${amountStr} for ${biz.name} was rejected. Reason: ${reason}`,
        sent_at: new Date().toISOString(),
      });
    } catch { /* non-critical */ }
  }

  return NextResponse.json({ success: true });
}
