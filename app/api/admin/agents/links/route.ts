import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpPresent } from '@/lib/admin-step-up-db';
import { AGENT_WRITE_ROLE, UUID, agentDbError } from '@/lib/agents/admin';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

/**
 * GET /api/admin/agents/links?shop=<shop id or link name> — find the shop to link, with its country and
 * current agent, so the admin confirms the exact shop before the step-up (which is bound to its id).
 */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: AGENT_WRITE_ROLE });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const shop = (request.nextUrl.searchParams.get('shop') ?? '').trim().toLowerCase();
  const column = UUID.test(shop) ? 'id' : SLUG.test(shop) ? 'slug' : null;
  if (!column) return NextResponse.json({ error: 'Enter the shop’s link name or ID.' }, { status: 400 });
  const service = createServiceClient();
  const { data: business, error } = await service.from('businesses')
    .select('id, name, slug, country_code, subscription_tier').eq(column, shop).maybeSingle();
  if (error) {
    logger.withContext({ op: 'agents.find_shop', ...safeLogErrorContext(error) }).error('[AGENTS] Shop lookup failed');
    return NextResponse.json({ error: 'Could not look up the shop.' }, { status: 500 });
  }
  if (!business) return NextResponse.json({ error: 'Shop not found.' }, { status: 404 });
  const { data: link } = await service.from('business_agents')
    .select('agent_id, assigned_at, clock_anchor, agents(code, display_name)')
    .eq('business_id', business.id).eq('active', true).maybeSingle();
  return NextResponse.json({ shop: business, currentAgent: link ?? null });
}

/**
 * POST /api/admin/agents/links { businessId, agentId | null, reason, stepUpId } — set, change or remove a
 * shop's agent (F1). Only a same-country, active agent. The old agent keeps what it already earned and the
 * shop's 24-month clock is carried over, never restarted. Step-up agent_manage bound to the shop.
 */
export async function POST(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: AGENT_WRITE_ROLE });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  let body: { businessId?: unknown; agentId?: unknown; reason?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  if (typeof body.businessId !== 'string' || !UUID.test(body.businessId)
      || !(body.agentId === null || (typeof body.agentId === 'string' && UUID.test(body.agentId)))
      || typeof body.reason !== 'string') {
    return NextResponse.json({ error: 'Choose the shop, the agent (or none) and enter a reason.' }, { status: 400 });
  }
  const { data, error } = await createServiceClient().rpc('admin_set_business_agent', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId,
    p_business_id: body.businessId, p_agent_id: body.agentId, p_reason: body.reason,
  });
  if (error) {
    const mapped = agentDbError(error.message);
    if (mapped) return mapped;
    logger.withContext({ op: 'agents.link', businessId: body.businessId, ...safeLogErrorContext(error) }).error('[AGENTS] Link failed');
    return NextResponse.json({ error: 'The shop’s agent was not changed. Please try again.' }, { status: 500 });
  }
  return NextResponse.json({ success: true, ...(data as Record<string, unknown>) });
}
