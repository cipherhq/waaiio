import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { COUNTRIES, formatCurrencyCode } from '@/lib/constants';
import { orderPanelText, lateDueDate, LU6, REFUNDED_STATUS, isResolvedLateState, type LateCustody, type LateReason } from '@/lib/payments/late-payment-words';

/**
 * Late payment part 4 (L4): the shop's order panel (F37, LW11) and Acknowledge (F38).
 *
 * GET  /api/orders/[id]/late-payment?businessId=…  → the panel for the order's newest
 *      late or payment-review case, or { panel: null }. The text is built here, so the
 *      custody stays server-side (the shop never reads custody, M601 column grant).
 * POST /api/orders/[id]/late-payment  { businessId }  → marks the open case seen by the
 *      shop (svc_late_payment_acknowledge, audited event; the case stays open).
 *
 * Internal review (P2) is admins only and never shown here.
 *
 * A resolved case (closed by hand or refunded) shows only its status (LU6 or
 * "Refunded", F30), never LW11's custody sentence: telling the shop to refund after
 * the case is settled could cause a second refund on the shop's own account.
 */
type Row = {
  id: string; kind: 'late' | 'payment_review'; reason: LateReason; custody: LateCustody;
  amount: number | string; currency: string; state: string; created_at: string;
};

async function authorize(request: NextRequest, businessId: unknown) {
  if (typeof businessId !== 'string' || !businessId) {
    return { error: NextResponse.json({ error: 'businessId required' }, { status: 400 }) };
  }
  const authSupabase = await createClient();
  const { data: { user } } = await authSupabase.auth.getUser();
  if (!user) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  const service = createServiceClient();
  const guard = await requireCapability(authSupabase, service, {
    businessId, userId: user.id, capability: 'ordering', action: 'manage_existing',
  });
  if (!guard.allowed) return { error: NextResponse.json(guard.denial, { status: guard.status }) };
  return { user, service, businessId };
}

async function findCase(service: ReturnType<typeof createServiceClient>, orderId: string, businessId: string) {
  return service.from('late_payments')
    .select('id, kind, reason, custody, amount, currency, state, created_at')
    .eq('order_id', orderId).eq('business_id', businessId)
    .in('kind', ['late', 'payment_review'])
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: orderId } = await params;
    const auth = await authorize(request, request.nextUrl.searchParams.get('businessId'));
    if ('error' in auth) return auth.error;
    const { data, error } = await findCase(auth.service, orderId, auth.businessId);
    if (error) {
      logger.error('[LATE-PAYMENT-PANEL] Read failed', { code: error.code });
      return NextResponse.json({ error: 'Could not load the payment details' }, { status: 500 });
    }
    if (!data) return NextResponse.json({ panel: null });
    const row = data as Row;
    const { data: ack, error: ackErr } = await auth.service.from('late_payment_events')
      .select('id').eq('late_payment_id', row.id).eq('role', 'shop').eq('reason', 'acknowledged').limit(1);
    if (ackErr) {
      logger.error('[LATE-PAYMENT-PANEL] Event read failed', { code: ackErr.code });
      return NextResponse.json({ error: 'Could not load the payment details' }, { status: 500 });
    }
    const locale = Object.values(COUNTRIES).find((c) => c.currencyCode === row.currency)?.currencyLocale;
    const amount = formatCurrencyCode(Number(row.amount), row.currency, locale);
    const open = row.state === 'open' || row.state === 'refund_started';
    const resolved = isResolvedLateState(row.state);
    return NextResponse.json({
      panel: {
        text: resolved ? null : orderPanelText(row.kind, row.reason, row.custody, { amount, date: lateDueDate(row.created_at) }),
        status: row.state === 'closed_by_hand' ? LU6 : row.state === 'refunded' ? REFUNDED_STATUS : null,
        canAcknowledge: open && ((ack as unknown[] | null)?.length ?? 0) === 0,
        acknowledged: ((ack as unknown[] | null)?.length ?? 0) > 0,
      },
    });
  } catch (err) {
    logger.error('[LATE-PAYMENT-PANEL] Error', { error: (err as Error).message });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'late-payment-ack'), 20, 60_000);
    if (rateLimit) return rateLimit;
    const { id: orderId } = await params;
    const body = await request.json().catch(() => ({}));
    const auth = await authorize(request, body?.businessId);
    if ('error' in auth) return auth.error;
    const { data, error } = await findCase(auth.service, orderId, auth.businessId);
    if (error) return NextResponse.json({ error: 'Could not acknowledge. Please try again.' }, { status: 500 });
    if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const { data: result, error: ackErr } = await auth.service.rpc('svc_late_payment_acknowledge', {
      p_record_id: (data as Row).id, p_actor: auth.user.id, p_role: 'shop', p_business_id: auth.businessId,
    });
    if (ackErr) {
      logger.error('[LATE-PAYMENT-PANEL] Acknowledge failed', { code: ackErr.code });
      return NextResponse.json({ error: 'Could not acknowledge. Please try again.' }, { status: 500 });
    }
    return NextResponse.json({ success: true, result: (result as { status?: string } | null)?.status ?? null });
  } catch (err) {
    logger.error('[LATE-PAYMENT-PANEL] Error', { error: (err as Error).message });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
