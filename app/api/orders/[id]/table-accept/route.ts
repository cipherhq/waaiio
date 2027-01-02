import { NextResponse, type NextRequest } from 'next/server';
import { tablePayEnabled } from '@/lib/table-pay/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

/**
 * POST /api/orders/[id]/table-accept { businessId } — staff "Accept" on an unpaid table order
 * (#1757 slice 2a; F14, Q26 B, C1 (2) way (iii)). Stored in its own field (table_accepted_at/_by),
 * once; the order stays "pending" until its bill is paid. Owner only (requireCapability, ordering,
 * manage_existing). No plan check: an open bill is still settled after Premium ends (F30).
 *
 * Inert in 2a: no page links here until slice 2b.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!tablePayEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 }); // switched off until release
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'table-accept'), 60, 60_000);
    if (rateLimit) return rateLimit;
    const { id: orderId } = await params;
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if (!isUuid(orderId) || !isUuid(body.businessId)) {
      return NextResponse.json({ error: 'orderId and businessId required' }, { status: 400 });
    }
    const businessId = body.businessId;
    const authSupabase = await createClient();
    const { data: { user } } = await authSupabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const service = createServiceClient();
    const guard = await requireCapability(authSupabase, service, {
      businessId, userId: user.id, capability: 'ordering', action: 'manage_existing',
    });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    const { data, error } = await service.rpc('svc_table_order_accept_727', {
      p_business_id: businessId, p_order_id: orderId, p_user_id: user.id,
    });
    if (error) {
      logger.error('[TABLE-ACCEPT] failed', { code: error.code });
      return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
    }
    const result = (data || {}) as Record<string, unknown>;
    switch (result.error) {
      case undefined:
        return NextResponse.json({ accepted: true, already: result.already === true });
      case 'not_found':
        return NextResponse.json({ error: 'Order not found' }, { status: 404 });
      case 'not_table_order':
        return NextResponse.json({ error: 'This is not a table order', code: 'not_table_order' }, { status: 400 });
      case 'not_pending':
        return NextResponse.json({ error: 'This order is no longer waiting', code: 'not_pending' }, { status: 409 });
      default:
        return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
    }
  } catch (err) {
    logger.error('[TABLE-ACCEPT] error', { message: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
  }
}
