import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpPresent } from '@/lib/admin-step-up-db';
import { AGENT_READ_ROLES, AGENT_WRITE_ROLE, UUID, agentDbError } from '@/lib/agents/admin';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

/**
 * GET /api/admin/agents/[id] — one agent: its shops (current and past, with plan, sales in the last
 * 30 days, paid to Waaiio, commission month and earned), its ledger and its payouts (#1614 F2).
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: [...AGENT_READ_ROLES] });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  const { data, error } = await createServiceClient().rpc('admin_agent_detail', { p_agent_id: id });
  if (error) {
    logger.withContext({ op: 'agents.detail', agentId: id, ...safeLogErrorContext(error) }).error('[AGENTS] Detail failed');
    return NextResponse.json({ error: 'Could not load the agent.' }, { status: 500 });
  }
  const detail = data as { agent: unknown } | null;
  if (!detail?.agent) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  return NextResponse.json(detail);
}

/**
 * PATCH /api/admin/agents/[id] { displayName, active, reason, stepUpId } — rename an agent or switch it
 * on/off (F1). Full admins only; step-up agent_manage bound to this agent and these inputs.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: AGENT_WRITE_ROLE });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  let body: { displayName?: unknown; active?: unknown; reason?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  if (typeof body.displayName !== 'string' || typeof body.active !== 'boolean' || typeof body.reason !== 'string') {
    return NextResponse.json({ error: 'Enter the name, on/off and a reason.' }, { status: 400 });
  }
  const { data, error } = await createServiceClient().rpc('admin_update_agent', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId,
    p_agent_id: id, p_display_name: body.displayName, p_active: body.active, p_reason: body.reason,
  });
  if (error) {
    const mapped = agentDbError(error.message);
    if (mapped) return mapped;
    logger.withContext({ op: 'agents.update', agentId: id, ...safeLogErrorContext(error) }).error('[AGENTS] Update failed');
    return NextResponse.json({ error: 'The agent was not changed. Please try again.' }, { status: 500 });
  }
  return NextResponse.json({ success: true, ...(data as Record<string, unknown>) });
}
