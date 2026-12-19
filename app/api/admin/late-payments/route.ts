import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import {
  custodyLabel,
  kindLabel,
  lateDueDate,
  type LateCustody,
  type LateKind,
  type LateReason,
} from '@/lib/payments/late-payment-words';

/**
 * GET /api/admin/late-payments — read-only "Late payments" list (late payment
 * part 3, F21/F24/F22). A payment the provider says was paid but whose order
 * could not use it (late), that needs a person to check it (payment_review),
 * or that only Waaiio staff should see (internal_review). Admin and finance
 * only — the closest money-custody analog, the refunds-waiting queue, is
 * admin+finance (app/api/admin/payments/route.ts QUEUE_ROLES).
 *
 * CTO-16: the late tables are service_role SELECT-only; this route only reads
 * them (no `svc_` writer) and is NOT wired into api/admin/query (S6). Every
 * label the UI shows is rendered here on the server — custody (LU2) and kind
 * (LU5) — and the raw `custody` enum is never returned. F24: a Waaiio-held
 * total per currency, over every open/refund_started held case, not the page.
 * F22: late/payment_review never appear as a sale anywhere (they are `failed`);
 * an `internal_review` left `success` still shows and the row says so.
 *
 * Never writes, never moves money, never touches payout figures.
 */

const ROLES = ['admin', 'finance'] as const;
// PostgREST answers at most 1,000 rows, so read LIMIT + 1 = 1,000 to see a cut.
const LIMIT = 999;

// Columns service_role may read (M601 grants service_role SELECT on all).
const LIST_FIELDS =
  'id, payment_id, business_id, order_id, kind, reason, custody, provider, provider_fee, ' +
  'waaiio_share_taken, amount, currency, state, close_result, closed_at, created_at, ' +
  'shop_notice_sent_at, customer_notice_sent_at, admin_email_sent_at, customer_notice_route';

type LateRow = {
  id: string;
  payment_id: string;
  business_id: string;
  order_id: string | null;
  kind: LateKind;
  reason: LateReason;
  custody: LateCustody;
  provider: string;
  provider_fee: string | number | null;
  waaiio_share_taken: string | number | null;
  amount: string | number;
  currency: string;
  state: string;
  close_result: string | null;
  closed_at: string | null;
  created_at: string;
  shop_notice_sent_at: string | null;
  customer_notice_sent_at: string | null;
  admin_email_sent_at: string | null;
  customer_notice_route?: 'l4' | 'dva' | 'none_stranger';
};

type DvaNoticeRow = {
  late_payment_id: string;
  w11a_due_at: string | null;
  w11a_sent_at: string | null;
  w11a_outcome: string | null;
  w11b_due_at: string | null;
  w11b_sent_at: string | null;
  w11b_outcome: string | null;
  w22b_due_at: string | null;
  w22b_sent_at: string | null;
  w30_created_at: string | null;
};

function customerDelivery(due: string | null, sent: string | null, outcome: string | null): string {
  if (sent) return 'Told (email)';
  if (!due || outcome === 'not_due') return 'N/A';
  if (outcome === 'resolved_first') return 'Not confirmed (resolved before a send was confirmed)';
  if (outcome === 'expired' || outcome === 'not_told') return 'Not told';
  return 'In progress';
}

function dvaDelivery(row: LateRow, notice?: DvaNoticeRow) {
  if (!notice) return { customer: 'Not told', customer_return: 'N/A', shop: 'Not told', admin: 'Not told' };
  return {
    customer: customerDelivery(notice.w11a_due_at, notice.w11a_sent_at, notice.w11a_outcome),
    customer_return: customerDelivery(notice.w11b_due_at, notice.w11b_sent_at, notice.w11b_outcome),
    shop: notice.w22b_sent_at ? 'Told (dashboard)' : !notice.w22b_due_at ? 'N/A'
      : row.state === 'open' || row.state === 'refund_started' ? 'In progress' : 'Not confirmed (resolved first)',
    admin: notice.w30_created_at ? 'Told (admin list)' : 'Not told',
  };
}

const headers = (request: NextRequest) => ({
  ...adminCorsHeaders(request.headers.get('origin'), 'GET, OPTIONS'),
  'Cache-Control': 'no-store',
  Vary: 'Origin',
});

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: headers(request) });
}

/** Sum money strings per currency in integer minor units, then format back to 2dp. */
function heldTotalsByCurrency(rows: Array<{ amount: string | number; currency: string }>): Record<string, string> {
  const cents = new Map<string, number>();
  for (const r of rows) {
    const n = typeof r.amount === 'number' ? r.amount : parseFloat(r.amount);
    if (!Number.isFinite(n)) continue;
    cents.set(r.currency, (cents.get(r.currency) || 0) + Math.round(n * 100));
  }
  const out: Record<string, string> = {};
  for (const [cur, c] of cents) out[cur] = (c / 100).toFixed(2);
  return out;
}

export async function GET(request: NextRequest) {
  const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: headers(request) });
  const admin = await requirePlatformAdmin(request, { requiredRole: [...ROLES] });
  if (!admin) return respond({ error: 'Unauthorized' }, 403);

  const offsetParam = request.nextUrl.searchParams.get('offset') ?? '0';
  if (!/^\d{1,6}$/.test(offsetParam)) return respond({ error: 'Invalid offset' }, 400);
  const offset = Number(offsetParam);

  try {
    const db = createServiceClient();

    // One page, newest first; LIMIT + 1 reads one extra row to detect a cut.
    const page = await db
      .from('late_payments')
      .select(LIST_FIELDS)
      .order('created_at', { ascending: false })
      .range(offset, offset + LIMIT); // inclusive → LIMIT + 1 rows
    if (page.error || !page.data) throw new Error('late_payments read failed');
    const all = page.data as unknown as LateRow[];
    const truncated = all.length > LIMIT;
    const rows = truncated ? all.slice(0, LIMIT) : all;

    const dvaIds = rows.filter(r => r.customer_notice_route && r.customer_notice_route !== 'l4').map(r => r.id);
    const dvaNotices = new Map<string,DvaNoticeRow>();
    if (dvaIds.length) {
      const notice = await db.from('dva_late_notices')
        .select('late_payment_id,w11a_due_at,w11a_sent_at,w11a_outcome,w11b_due_at,w11b_sent_at,w11b_outcome,w22b_due_at,w22b_sent_at,w30_created_at')
        .in('late_payment_id', dvaIds);
      if (notice.error) throw new Error('DVA notice lookup failed');
      for (const n of (notice.data || []) as DvaNoticeRow[]) dvaNotices.set(n.late_payment_id,n);
    }

    // Shop names and order references for the page (bounded fan-in reads).
    const bizIds = Array.from(new Set(rows.map((r) => r.business_id)));
    const orderIds = Array.from(new Set(rows.map((r) => r.order_id).filter((x): x is string => !!x)));
    const [shopsRes, ordersRes] = await Promise.all([
      bizIds.length
        ? db.from('businesses').select('id, name').in('id', bizIds)
        : Promise.resolve({ data: [] as Array<{ id: string; name: string | null }>, error: null }),
      orderIds.length
        ? db.from('orders').select('id, reference_code').in('id', orderIds)
        : Promise.resolve({ data: [] as Array<{ id: string; reference_code: string | null }>, error: null }),
    ]);
    if (shopsRes.error || ordersRes.error) throw new Error('late_payments lookups failed');
    const shopName = new Map((shopsRes.data || []).map((x) => [x.id, x.name]));
    const orderRef = new Map((ordersRes.data || []).map((x) => [x.id, x.reference_code]));

    // Event history for the page's records (append-only; small per record).
    const ids = rows.map((r) => r.id);
    const eventsByRecord = new Map<string, Array<Record<string, unknown>>>();
    if (ids.length) {
      const ev = await db
        .from('late_payment_events')
        .select('late_payment_id, at, role, from_state, to_state, reference, reason, evidence_date')
        .in('late_payment_id', ids)
        .order('at', { ascending: true });
      if (ev.error) throw new Error('late_payment_events read failed');
      for (const e of (ev.data || []) as Array<Record<string, unknown>>) {
        const key = e.late_payment_id as string;
        const list = eventsByRecord.get(key) || [];
        list.push({ at: e.at, role: e.role, from_state: e.from_state, to_state: e.to_state, reference: e.reference, reason: e.reason, evidence_date: e.evidence_date ?? null });
        eventsByRecord.set(key, list);
      }
    }

    // F24: Waaiio-held total per currency, over every open / refund_started held
    // case (not just this page). Bounded by how many cases Waaiio holds.
    const held = await db
      .from('late_payments')
      .select('amount, currency')
      .eq('custody', 'waaiio_held')
      .in('state', ['open', 'refund_started'])
      .limit(LIMIT);
    if (held.error) throw new Error('late_payments held total read failed');
    const waaiioHeldByCurrency = heldTotalsByCurrency((held.data || []) as Array<{ amount: string | number; currency: string }>);

    const data = rows.map((r) => ({
      id: r.id,
      payment_id: r.payment_id,
      business: shopName.get(r.business_id) || r.business_id,
      order: r.order_id ? orderRef.get(r.order_id) || r.order_id : null,
      kind: r.kind,
      kind_label: kindLabel(r.kind, r.reason),
      reason: r.reason,
      // LU2 custody label, rendered here (admin sees the "Not known" label; raw enum not returned).
      custody_label: custodyLabel(r.custody, { admin: true }),
      provider: r.provider,
      provider_fee: r.provider_fee,
      waaiio_share_taken: r.waaiio_share_taken,
      amount: r.amount,
      currency: r.currency,
      state: r.state,
      close_result: r.close_result,
      closed_at: r.closed_at,
      created_at: r.created_at,
      due_date: lateDueDate(r.created_at), // B13
      told: r.customer_notice_route && r.customer_notice_route !== 'l4' ? {
        shop: !!dvaNotices.get(r.id)?.w22b_sent_at,
        customer: !!dvaNotices.get(r.id)?.w11a_sent_at,
        admin: !!dvaNotices.get(r.id)?.w30_created_at,
      } : {
        shop: !!r.shop_notice_sent_at,
        customer: !!r.customer_notice_sent_at,
        admin: !!r.admin_email_sent_at,
      },
      ...(r.customer_notice_route && r.customer_notice_route !== 'l4'
        ? { notice_route: 'account_number', notice_delivery: dvaDelivery(r, dvaNotices.get(r.id)) } : {}),
      // F22: late / payment_review are `failed` and never a sale; an
      // internal_review keeps its real `success` payment, so the row says so.
      counts_as_sale: r.kind === 'internal_review',
      history: eventsByRecord.get(r.id) || [],
    }));

    return respond({ data, waaiioHeldByCurrency, truncated });
  } catch (err) {
    logger.error('[ADMIN-LATE-PAYMENTS] read failed', err);
    return respond({ error: 'Failed to load late payments' }, 500);
  }
}
