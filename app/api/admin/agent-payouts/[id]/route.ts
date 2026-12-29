import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpPresent } from '@/lib/admin-step-up-db';
import { AGENT_WRITE_ROLE, UUID, agentDbError } from '@/lib/agents/admin';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

/**
 * PATCH /api/admin/agent-payouts/[id] { transferReference, stepUpId } — mark an agent payout paid AFTER
 * the money was actually sent (F9, custody policy: approval alone never means paid). Money out: the
 * step-up (agent_payout_mark_paid, bound to the payout and the transfer reference) is never passkey-
 * waived and is consumed inside the database with M712's approved→paid CAS and the audit row. When two
 * admins mark the same payout at once, one wins; the other is told it was already marked paid.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: AGENT_WRITE_ROLE });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  let body: { transferReference?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  if (typeof body.transferReference !== 'string') {
    return NextResponse.json({ error: 'Enter the transfer reference (3–200 characters).' }, { status: 400 });
  }
  const { data, error } = await createServiceClient().rpc('admin_mark_agent_payout_paid', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId,
    p_payout_id: id, p_transfer_reference: body.transferReference,
  });
  if (error) {
    const mapped = agentDbError(error.message);
    if (mapped) return mapped;
    logger.withContext({ op: 'agents.payout_mark_paid', payoutId: id, ...safeLogErrorContext(error) }).error('[AGENTS] Mark paid failed');
    return NextResponse.json({ error: 'The payout was not marked paid. Please try again.' }, { status: 500 });
  }
  const r = data as { success?: boolean; replayed?: boolean; reason?: string; status?: string; transfer_reference?: string; paid_at?: string };
  if (r?.success && r.replayed) {
    return NextResponse.json({ error: 'This payout was already marked paid.', code: 'already_paid',
      transferReference: r.transfer_reference, paidAt: r.paid_at }, { status: 409 });
  }
  if (!r?.success) {
    return NextResponse.json({ error: 'Only a payout waiting to be paid can be marked paid.', code: r?.reason ?? 'not_approved' }, { status: 409 });
  }
  return NextResponse.json({ success: true, status: r.status, transferReference: r.transfer_reference, paidAt: r.paid_at });
}
