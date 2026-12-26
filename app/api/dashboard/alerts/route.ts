import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/logger';

/**
 * The shop the owner has selected in the dashboard switcher.
 * Set by POST /api/dashboard/switch-business (httpOnly, path '/') and read by
 * app/dashboard/layout.tsx, which resolves the same way: the cookie's shop when
 * the owner still has it, otherwise their newest one.
 */
const SELECTED_BUSINESS_COOKIE = 'waaiio_business_id';

type BusinessScope =
  /** The owner's shop to read or write. */
  | { kind: 'ok'; businessId: string }
  /** The owner has no active or pending shop at all. */
  | { kind: 'none' }
  /** A business id was asked for that this owner does not own. */
  | { kind: 'forbidden' }
  /**
   * The shop lookup itself failed, so we do not know what this owner has.
   * Distinct from 'none' on purpose: an owner with nothing to see and an owner
   * we could not check for must never look the same on a surface whose whole
   * job is to raise attention (Owner decision 2026-12-25, "say we couldn't
   * check"). Never collapse this back into 'none' or into an empty list.
   */
  | { kind: 'unavailable' };

/**
 * Resolve which of the owner's shops this request is about.
 *
 * Only ids that came back from a query filtered on `owner_id = user.id` are ever
 * used, so a business id in the query string, body or cookie is matched against
 * that list and never trusted on its own. An explicitly requested id that is not
 * the owner's is refused rather than quietly swapped for another shop.
 */
async function resolveBusinessScope(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  requestedBusinessId: string | null,
  cookieBusinessId: string | null,
): Promise<BusinessScope> {
  const { data: businesses, error: businessesError } = await supabase
    .from('businesses')
    .select('id')
    .eq('owner_id', userId)
    .in('status', ['active', 'pending'])
    .order('created_at', { ascending: false });

  if (businessesError) {
    logger.error('[ALERTS] business lookup error:', businessesError);
    return { kind: 'unavailable' };
  }

  const ownedIds = (businesses || []).map(b => b.id as string);

  if (requestedBusinessId) {
    return ownedIds.includes(requestedBusinessId)
      ? { kind: 'ok', businessId: requestedBusinessId }
      : { kind: 'forbidden' };
  }

  if (ownedIds.length === 0) return { kind: 'none' };

  // The selected shop, when the owner still has it; otherwise their newest one,
  // exactly as the dashboard layout falls back for a stale cookie.
  if (cookieBusinessId && ownedIds.includes(cookieBusinessId)) {
    return { kind: 'ok', businessId: cookieBusinessId };
  }

  return { kind: 'ok', businessId: ownedIds[0] };
}

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { searchParams } = new URL(request.url);

    const scope = await resolveBusinessScope(
      supabase,
      user.id,
      searchParams.get('business_id'),
      request.cookies.get(SELECTED_BUSINESS_COOKIE)?.value ?? null,
    );

    if (scope.kind === 'forbidden') {
      return NextResponse.json({ error: 'Business not found or access denied' }, { status: 403 });
    }
    // 503, not the catch block's 500: the check failed rather than this route, and
    // the client is expected to keep polling. The dashboard tells the owner we
    // could not check instead of showing them an empty, reassuring list.
    if (scope.kind === 'unavailable') {
      return NextResponse.json({ error: 'could_not_check' }, { status: 503 });
    }
    if (scope.kind === 'none') return NextResponse.json({ alerts: [] });

    const page = parseInt(searchParams.get('page') || '1');
    const showAll = searchParams.get('all') === 'true';
    const perPage = 20;
    const from = (page - 1) * perPage;
    const to = from + perPage - 1;

    let query = supabase
      .from('alerts')
      .select('id, type, severity, title, message, is_read, created_at', { count: 'exact' })
      .eq('business_id', scope.businessId);

    // Default: unread + last 7 days (for bell/banner). all=true: everything (for alerts page).
    if (!showAll) {
      query = query
        .eq('is_read', false)
        .gte('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
    }

    const { data: alerts, count } = await query
      .order('created_at', { ascending: false })
      .range(from, to);

    const response = NextResponse.json({ alerts: alerts || [], total: count || 0 });
    response.headers.set('Cache-Control', 'private, max-age=30, stale-while-revalidate=60');
    // The shop served depends on the selected-business cookie while the URL stays
    // the same, so any cached entry has to be keyed on the cookie too.
    //
    // In practice the Cache-Control above is very probably never delivered:
    // middleware.ts:388-389 sets `Cache-Control: no-store` on every /api/ path,
    // and this one is inside the middleware matcher. Two independent reviews of
    // #1582 found the framework lets middleware's directive win while preserving
    // `Vary` — confirmed by code trace and a probe route locally, NOT verified in
    // production, where the hosting platform performs that merge. So treat the
    // 30-second window as unproven, not as a fact: this header is defence in
    // depth, and becomes the load-bearing protection the moment anyone narrows
    // that middleware rule or the platform's merge changes. Do not delete it
    // because the directive beside it looks inert.
    response.headers.set('Vary', 'Cookie');
    return response;
  } catch (error) {
    logger.error('[ALERTS] GET error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const alertIds = body.alertIds as string[];

    // Verify business ownership, for the shop the owner has selected
    const requestedBusinessId =
      (typeof body.businessId === 'string' ? body.businessId : null)
      || (typeof body.business_id === 'string' ? body.business_id : null)
      || request.nextUrl.searchParams.get('business_id');

    const scope = await resolveBusinessScope(
      supabase,
      user.id,
      requestedBusinessId,
      request.cookies.get(SELECTED_BUSINESS_COOKIE)?.value ?? null,
    );

    if (scope.kind === 'forbidden') {
      return NextResponse.json({ error: 'Business not found or access denied' }, { status: 403 });
    }
    // Was a 403 'No business found', which states something false about the shop
    // when it is the check that failed, not the shop that is missing.
    if (scope.kind === 'unavailable') {
      return NextResponse.json({ error: 'could_not_check' }, { status: 503 });
    }
    if (scope.kind === 'none') return NextResponse.json({ error: 'No business found' }, { status: 403 });

    if (!Array.isArray(alertIds) || alertIds.length === 0) {
      return NextResponse.json({ error: 'alertIds required' }, { status: 400 });
    }

    const { error } = await supabase
      .from('alerts')
      .update({ is_read: true })
      .in('id', alertIds)
      .eq('business_id', scope.businessId);

    if (error) {
      logger.error('[ALERTS] PATCH error:', error);
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error('[ALERTS] PATCH error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
