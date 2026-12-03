/**
 * The two answers to W16 (B9, refund fix PR 5) for an approved bank payout
 * whose confirm the database refused because a refund changed what the shop
 * is owed: "I already sent it" (svc_record_payout_sent: paid with the
 * reference, the shortfall comes out of the next payouts, N6) and "I have not
 * sent it" (svc_cancel_unsent_payout: stopped, then rebuilt for its dates).
 * Each consumes its own step-up inside the database function (canonical keys
 * attestation and reference / reason), so the route only checks it is present.
 */
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import type { PlatformAdmin } from '@/lib/admin-auth';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { rebuildStoppedPayouts } from '@/lib/payouts/rebuild';
import { sendHeldBackDebtEmails } from '@/lib/payouts/refund-emails';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

/** Owner-approved words (wording card B7a-g, 2026-12-03). */
const KNOWN: Record<string, [number, string]> = {
  attestation_required: [400, 'Tick the box to confirm.'],
  transfer_reference_required: [400, 'Enter the transfer reference (up to 100 characters).'],
  reason_required: [400, 'Enter a reason (up to 500 characters).'],
  payout_not_found: [404, 'Payout not found.'],
  payout_not_approved_bank: [409, 'This payout has changed. Reload the page.'],
  merchant_accounting_held: [409, 'This shop is on accounting hold.'],
  payout_confirm_would_pass: [409, 'No refund changed this payout. Use Confirm Settlement.'],
};

/** The route checks the admin (requirePlatformAdmin) and passes it in. */
export async function answerChangedBankPayout(request: NextRequest, admin: PlatformAdmin, id: string, answer: 'sent' | 'not_sent'): Promise<NextResponse> {
  if (process.env.ENABLE_PAYOUTS !== 'true') {
    return NextResponse.json({ error: 'Payouts are currently disabled' }, { status: 503 });
  }

  let body: { reference?: unknown; reason?: unknown; attestation?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (body.attestation !== true) return NextResponse.json({ error: KNOWN.attestation_required[1], code: 'attestation_required' }, { status: 400 });
  const text = answer === 'sent' ? body.reference : body.reason;
  if (typeof text !== 'string' || !text.trim()) {
    const code = answer === 'sent' ? 'transfer_reference_required' : 'reason_required';
    return NextResponse.json({ error: KNOWN[code][1], code }, { status: 400 });
  }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;

  const service = createServiceClient();
  const common = { p_payout_id: id, p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId, p_attestation: true };
  const { data, error } = answer === 'sent'
    ? await service.rpc('svc_record_payout_sent', { ...common, p_reference: text })
    : await service.rpc('svc_cancel_unsent_payout', { ...common, p_reason: text });
  if (error) {
    const stepUp = stepUpDbError(error.message);
    if (stepUp) return stepUp;
    const known = Object.keys(KNOWN).find(k => (error.message || '').includes(k));
    if (known) return NextResponse.json({ error: KNOWN[known][1], code: known }, { status: KNOWN[known][0] });
    logger.withContext({ op: `payout.${answer}`, payoutId: id, ...safeLogErrorContext(error) }).error('[PAYOUT] Changed bank payout answer failed');
    return NextResponse.json({ error: 'The answer was not saved. Please try again.' }, { status: 500 });
  }

  // Refunds whose debt email waited only for this answer (F62): W13/N32 after "sent", none after "not sent".
  await sendHeldBackDebtEmails(service, id, answer);
  if (answer === 'sent') {
    const r = (data ?? {}) as { status?: string; shortfall?: number };
    // N6 is shown by the admin screen with this shortfall.
    return NextResponse.json({ success: true, status: 'paid', shortfall: Number(r.shortfall ?? 0) });
  }
  // Not sent: the payout is stopped (marked with the refund or outside event that
  // changed it); a correct one is rebuilt for its dates now, as after a refund.
  const { data: stopped } = await service.from('business_payouts')
    .select('stopped_by_refund_id, stopped_by_outside_event_id').eq('id', id).single();
  const rebuilt = stopped?.stopped_by_refund_id
    ? await rebuildStoppedPayouts(service, { refundId: stopped.stopped_by_refund_id })
    : stopped?.stopped_by_outside_event_id
      ? await rebuildStoppedPayouts(service, { eventId: stopped.stopped_by_outside_event_id })
      : [];
  return NextResponse.json({ success: true, status: 'rejected', rebuilt });
}
