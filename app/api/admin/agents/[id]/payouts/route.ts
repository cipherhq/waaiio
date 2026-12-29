import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpPresent } from '@/lib/admin-step-up-db';
import { AGENT_WRITE_ROLE, UUID, agentDbError } from '@/lib/agents/admin';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

/**
 * POST /api/admin/agents/[id]/payouts { currency, stepUpId } — gather the agent's unpaid balance in one
 * currency into a payout waiting to be paid (F9). This records an amount owed; it never means paid. The
 * step-up (agent_payout_generate, bound to the agent and currency) is consumed by the database function.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: AGENT_WRITE_ROLE });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  let body: { currency?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  if (typeof body.currency !== 'string' || !/^[A-Z]{3}$/.test(body.currency)) {
    return NextResponse.json({ error: 'Choose the currency.' }, { status: 400 });
  }
  const { data, error } = await createServiceClient().rpc('admin_generate_agent_payout', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId,
    p_agent_id: id, p_currency: body.currency,
  });
  if (error) {
    const mapped = agentDbError(error.message);
    if (mapped) return mapped;
    logger.withContext({ op: 'agents.payout_generate', agentId: id, ...safeLogErrorContext(error) }).error('[AGENTS] Payout generate failed');
    return NextResponse.json({ error: 'The payout was not created. Please try again.' }, { status: 500 });
  }
  const result = data as { created?: boolean; reason?: string; payout_id?: string; net_amount_minor?: number };
  if (!result?.created) {
    return NextResponse.json({ error: 'Nothing to pay in that currency.', code: result?.reason ?? 'nothing_payable' }, { status: 409 });
  }
  return NextResponse.json({ success: true, payoutId: result.payout_id, netAmountMinor: result.net_amount_minor });
}
