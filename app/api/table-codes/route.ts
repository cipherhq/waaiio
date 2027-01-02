import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { hasTablePlan, newTableToken, tablePayEnabled } from '@/lib/table-pay/server';
import { logger } from '@/lib/logger';

const PREMIUM_GATE = 'Waaiio Pay tables and Charge are part of Premium.';
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

async function authorize(businessId: unknown, action: 'manage_existing' | 'create_new') {
  if (!isUuid(businessId)) return { error: NextResponse.json({ error: 'businessId required' }, { status: 400 }) };
  const authSupabase = await createClient();
  const { data: { user } } = await authSupabase.auth.getUser();
  if (!user) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  const service = createServiceClient();
  const guard = await requireCapability(authSupabase, service, { businessId, userId: user.id, capability: 'ordering', action });
  if (!guard.allowed) return { error: NextResponse.json(guard.denial, { status: guard.status }) };
  return { user, service, businessId };
}

/**
 * Table QR codes (#1757 slice 2a; F8–F10, F30, S9). Owner only (requireCapability, ordering).
 *
 * GET  /api/table-codes?businessId=…  → each table with its current code token (or null).
 * POST /api/table-codes { businessId, resourceId, replace? }
 *      → gives the table a code, or returns its current one; replace: true makes a new code and
 *        stops the old one at once, keeping the table's open bill (F10). Premium or the trial only:
 *        nothing new is created outside it (F30).
 *
 * Inert in 2a: no page links here until slice 2b.
 */
export async function GET(request: NextRequest) {
  if (!tablePayEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 }); // switched off until release
  try {
    const auth = await authorize(request.nextUrl.searchParams.get('businessId'), 'manage_existing');
    if (auth.error) return auth.error;
    const [tables, codes] = await Promise.all([
      auth.service.from('seating_resources').select('id, name, is_active')
        .eq('business_id', auth.businessId).order('sort_order').order('name'),
      auth.service.from('table_codes').select('seating_resource_id, token, created_at')
        .eq('business_id', auth.businessId).eq('is_active', true),
    ]);
    if (tables.error || codes.error) return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
    const byTable = new Map((codes.data || []).map(c => [c.seating_resource_id as string, c]));
    return NextResponse.json({
      premium: await hasTablePlan(auth.service, auth.businessId),
      tables: (tables.data || []).map(t => ({
        id: t.id, name: t.name, isActive: t.is_active !== false,
        token: (byTable.get(t.id as string)?.token as string | undefined) ?? null,
      })),
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    logger.error('[TABLE-CODES] list failed', { message: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  if (!tablePayEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 }); // switched off until release
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'table-codes'), 30, 60_000);
    if (rateLimit) return rateLimit;
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const auth = await authorize(body.businessId, 'create_new');
    if (auth.error) return auth.error;
    if (!isUuid(body.resourceId)) return NextResponse.json({ error: 'resourceId required' }, { status: 400 });
    if (!(await hasTablePlan(auth.service, auth.businessId))) {
      return NextResponse.json({ error: PREMIUM_GATE, code: 'PREMIUM_REQUIRED' }, { status: 403 });
    }
    const { data, error } = await auth.service.rpc('svc_table_code_issue_727', {
      p_business_id: auth.businessId, p_resource_id: body.resourceId, p_token: newTableToken(),
      p_user_id: auth.user.id, p_replace: body.replace === true,
    });
    if (error) {
      logger.error('[TABLE-CODES] issue failed', { code: error.code });
      return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
    }
    const result = (data || {}) as Record<string, unknown>;
    if (result.error === 'not_found') return NextResponse.json({ error: 'Table not found' }, { status: 404 });
    if (result.error || typeof result.token !== 'string') {
      return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
    }
    return NextResponse.json({ token: result.token, created: result.created === true, replaced: result.replaced === true },
      { status: result.created ? 201 : 200, headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    logger.error('[TABLE-CODES] issue error', { message: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
  }
}
