import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { BILLING_PURPOSES } from '@/lib/messaging/reply-fair-use';
import { REPLY_ADMIN_ROLES, REPLY_ALERT_WORDS } from '@/lib/messaging/reply-admin';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/admin/businesses/[id]/replies
 *
 * One shop's fair-use replies this month for admins (R-A2, Q10, §18): the counts and price the shop sees,
 * never-counted replies by purpose (so misuse of a purpose is visible), the shop's price history, and this
 * month's config-fault alerts for its country. Read-only; admin with aal2 (requirePlatformAdmin).
 * The tables have no app grants, so the read is service role, after the role check.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: [...REPLY_ADMIN_ROLES] });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 });

  const service = createServiceClient();
  const { data: biz, error: bizErr } = await service.from('businesses')
    .select('id, name, country_code').eq('id', id).maybeSingle();
  if (bizErr) {
    logger.warn('[ADMIN-REPLIES] Shop read failed:', bizErr.message);
    return NextResponse.json({ error: 'Could not load replies.' }, { status: 500 });
  }
  if (!biz) return NextResponse.json({ error: 'Not found.' }, { status: 404 });

  const now = new Date();
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const country = (biz as { country_code?: string | null }).country_code ?? '';

  const [status, overrides, alerts, ...purposeCounts] = await Promise.all([
    service.rpc('svc_business_reply_status', { p_business_id: id }),
    service.from('business_reply_rate_overrides')
      .select('id, currency_code, rate_minor, reason, starts_at, ends_at, created_by, created_at, removed_at, removed_by, removed_reason')
      .eq('business_id', id).order('created_at', { ascending: false }).limit(20),
    service.from('reply_fair_use_alerts').select('kind, country_code, first_seen_at')
      .eq('period_start', periodStart).in('country_code', ['', country]),
    ...BILLING_PURPOSES.map(purpose => service.from('message_send_attempts')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', id).eq('reply_allowance', 'exempt').eq('billing_purpose', purpose)
      // A released reply was given back (its exempt count too), so it is left out here as well.
      .in('financial_disposition', ['reserved', 'charged'])
      .gte('created_at', periodStart)),
  ]);
  const failed = [status, overrides, alerts, ...purposeCounts].find(r => r.error);
  if (failed?.error) {
    logger.warn('[ADMIN-REPLIES] Read failed:', failed.error.message);
    return NextResponse.json({ error: 'Could not load replies.' }, { status: 500 });
  }

  const exemptByPurpose: Record<string, number> = {};
  BILLING_PURPOSES.forEach((purpose, i) => {
    const n = purposeCounts[i].count ?? 0;
    if (n > 0) exemptByPurpose[purpose] = n;
  });

  return NextResponse.json({
    business: biz,
    periodStart,
    status: status.data ?? null,
    exemptByPurpose,
    overrides: overrides.data ?? [],
    alerts: ((alerts.data ?? []) as { kind: string; country_code: string; first_seen_at: string }[])
      .map(a => ({ ...a, words: REPLY_ALERT_WORDS[a.kind] ?? a.kind })),
  });
}
