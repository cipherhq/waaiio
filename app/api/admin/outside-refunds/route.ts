import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { OUTSIDE_EVENT_STATES, possibleDouble } from '@/lib/payments/outside-refund-admin';

export const dynamic = 'force-dynamic';

const EVENT_COLUMNS = 'id, gateway, provider_refund_id, payment_id, business_id, currency, amount, taxed, state, matched_refund_id, recorded_refund_id, decided_by, decided_at, close_reason, reported_at, created_at';

type EventRow = {
  id: string; gateway: string; provider_refund_id: string; payment_id: string; business_id: string; currency: string;
  amount: number; taxed: boolean; state: string; matched_refund_id: string | null; recorded_refund_id: string | null;
  decided_by: string | null; decided_at: string | null; close_reason: string | null; reported_at: string | null; created_at: string;
};
type RefundRow = { id: string; payment_id: string; amount: number; status: string; provider_refund_id: string | null; created_at: string };

/**
 * GET /api/admin/outside-refunds?state=reported|deferred|matched|recorded|closed|all
 *
 * Provider refunds and disputes picked up on sales Waaiio holds (chargeback pickup
 * F10, F13, F15, S4). Newest first, default `reported`. Each event carries every
 * other event and every refund row on its payment, and the F13 possible-double
 * flag. Full admins only; the table is service_role only, so this route is the
 * admin app's only read.
 */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const state = request.nextUrl.searchParams.get('state') || 'reported';
  if (state !== 'all' && !(OUTSIDE_EVENT_STATES as readonly string[]).includes(state)) {
    return NextResponse.json({ error: 'Unknown state' }, { status: 400 });
  }
  try {
    const service = createServiceClient();
    let query = service.from('outside_refund_events').select(EVENT_COLUMNS).order('created_at', { ascending: false }).limit(200);
    if (state !== 'all') query = query.eq('state', state);
    const { data: listed, error } = await query;
    if (error) throw error;
    const events = (listed ?? []) as EventRow[];
    if (events.length === 0) return NextResponse.json({ events: [] });

    const paymentIds = [...new Set(events.map(e => e.payment_id))];
    const shopIds = [...new Set(events.map(e => e.business_id))];
    const [siblingsRes, refundsRes, shopsRes] = await Promise.all([
      service.from('outside_refund_events').select(EVENT_COLUMNS).in('payment_id', paymentIds),
      service.from('refunds').select('id, payment_id, amount, status, provider_refund_id, created_at').in('payment_id', paymentIds),
      service.from('businesses').select('id, name').in('id', shopIds),
    ]);
    if (siblingsRes.error) throw siblingsRes.error;
    if (refundsRes.error) throw refundsRes.error;
    if (shopsRes.error) throw shopsRes.error;
    const allEvents = (siblingsRes.data ?? []) as EventRow[];
    const refunds = (refundsRes.data ?? []) as RefundRow[];
    const shops = new Map(((shopsRes.data ?? []) as { id: string; name: string }[]).map(b => [b.id, b.name]));

    const deciderIds = [...new Set(events.map(e => e.decided_by).filter((x): x is string => !!x))];
    const deciders = new Map<string, string>();
    if (deciderIds.length) {
      const { data: profiles } = await service.from('profiles').select('id, first_name, last_name, email').in('id', deciderIds);
      for (const pr of (profiles ?? []) as { id: string; first_name?: string | null; last_name?: string | null; email?: string | null }[]) {
        deciders.set(pr.id, [pr.first_name, pr.last_name].filter(Boolean).join(' ') || pr.email || pr.id);
      }
    }

    const out = events.map(e => {
      const onPayment = allEvents.filter(x => x.payment_id === e.payment_id);
      const paymentRefunds = refunds.filter(r => r.payment_id === e.payment_id);
      return {
        ...e,
        amount: Number(e.amount),
        shop: shops.get(e.business_id) || e.business_id,
        decided_by_name: e.decided_by ? deciders.get(e.decided_by) || e.decided_by : null,
        warning: possibleDouble(onPayment, paymentRefunds),
        siblings: onPayment.filter(x => x.id !== e.id).map(x => ({ id: x.id, state: x.state, amount: Number(x.amount), provider_refund_id: x.provider_refund_id, created_at: x.created_at })),
        refunds: paymentRefunds.map(r => ({ id: r.id, amount: Number(r.amount), status: r.status, provider_refund_id: r.provider_refund_id, created_at: r.created_at })),
      };
    });
    return NextResponse.json({ events: out });
  } catch (error) {
    logger.withContext({ op: 'outside_refund.list', ...safeLogErrorContext(error) }).error('[OUTSIDE-REFUND] List failed');
    return NextResponse.json({ error: 'Provider refunds could not be read.' }, { status: 500 });
  }
}
