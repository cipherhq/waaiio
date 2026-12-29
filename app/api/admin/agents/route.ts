import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpPresent } from '@/lib/admin-step-up-db';
import { AGENT_READ_ROLES, AGENT_WRITE_ROLE, agentDbError } from '@/lib/agents/admin';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

/**
 * GET /api/admin/agents — every agent with shops, paying shops this month, and earned / paid /
 * awaiting payment / unpaid per currency (#1614 F2), plus each country's agent-pay switch (read only;
 * switching a country on is an Owner action, not on this screen). Admin and finance.
 */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: [...AGENT_READ_ROLES] });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const service = createServiceClient();
  const [{ data: agents, error }, { data: settings, error: settingsError }] = await Promise.all([
    service.rpc('admin_agent_overview'),
    service.from('agent_commission_settings').select('country_code, enabled, currency'),
  ]);
  if (error || settingsError) {
    logger.withContext({ op: 'agents.list', ...safeLogErrorContext(error ?? settingsError) }).error('[AGENTS] List failed');
    return NextResponse.json({ error: 'Could not load agents.' }, { status: 500 });
  }
  return NextResponse.json({ agents: agents ?? [], countries: settings ?? [] });
}

/**
 * POST /api/admin/agents { code, displayName, countryCode, stepUpId } — create an agent (F1).
 * Full admins only. The step-up (agent_manage, no target, bound to the three inputs) is consumed by
 * the database function with the insert and the audit row.
 */
export async function POST(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: AGENT_WRITE_ROLE });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  let body: { code?: unknown; displayName?: unknown; countryCode?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  if (typeof body.code !== 'string' || typeof body.displayName !== 'string' || typeof body.countryCode !== 'string') {
    return NextResponse.json({ error: 'Enter the agent ID, name and country.' }, { status: 400 });
  }
  const { data, error } = await createServiceClient().rpc('admin_create_agent', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId,
    p_code: body.code, p_display_name: body.displayName, p_country_code: body.countryCode,
  });
  if (error) {
    const mapped = agentDbError(error.message);
    if (mapped) return mapped;
    logger.withContext({ op: 'agents.create', ...safeLogErrorContext(error) }).error('[AGENTS] Create failed');
    return NextResponse.json({ error: 'The agent was not created. Please try again.' }, { status: 500 });
  }
  return NextResponse.json({ success: true, ...(data as Record<string, unknown>) });
}
