import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { seesGiving } from '@/lib/admin-giving-scope';
import { enrichPayments as enrich, readIn, visibleTo, type Payment } from '@/lib/admin/payments-list';
import { loadPaymentPanel, type PanelRole } from '@/lib/admin-payment-panel';
import {
  ADMIN_BUSINESS_LOOKUP_FIELDS,
  ADMIN_PAYMENT_CUSTOMER_FIELDS,
  ADMIN_PAYMENT_DETAIL_FIELDS,
  ADMIN_PAYMENT_LIST_FIELDS,
  ADMIN_REFUND_REQUEST_FIELDS,
  ADMIN_WAITING_REFUND_FIELDS,
} from '@/lib/admin-staff-read-fields';

/**
 * GET /api/admin/payments — read-only Payments for every staff role (admin
 * redesign F28, step 6 PR-5a; Owner Q1 "Name+email+phone; finance no phone").
 *
 * - List: the newest 999 payments with fixed fields, the shop and the linked
 *   reference; `?offset=` for more; `truncated` instead of a silent cap.
 *   Finance also gets the pending customer refund requests (view only, never
 *   the customer's phone).
 * - `?id=<uuid>`: one payment, plus its customer from the linked profile,
 *   booking or stay (name, email and phone; finance never gets a phone), and
 *   `panel` (step 6 PR-5b, r5 F22–F26): who holds the money, fees, what the
 *   shop gets, tax, refund words and, for admin and finance, the last payout.
 *   Worked out on the server (lib/admin-payment-panel.ts); metadata, fee_basis
 *   and tax_allocation are read for that and never returned.
 * - `?queue=waiting`: refunds waiting for Waaiio's approval, for admin and
 *   finance only (finance views; only a full admin decides, elsewhere).
 *
 * For support and operations, in the list and by id (Owner 2026-12-06, "Yes,
 * hide only donations"): no donation at any shop (a campaign payment, or a
 * giving booking's payment). Every other payment shows, at Giving-category
 * shops too. Admin and finance still get donations.
 *
 * Never returns metadata, fee_basis or tax_allocation, never calls the payout
 * figures function and never writes. Money actions stay on their own
 * admin-only routes.
 */

const ROLES = ['admin', 'support', 'finance', 'operations'] as const;
const QUEUE_ROLES = ['admin', 'finance'];
// PostgREST answers at most 1,000 rows, so read LIMIT + 1 = 1,000 to see a cut.
const LIMIT = 999;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Row = Record<string, unknown>;

const headers = (request: NextRequest) => ({
  ...adminCorsHeaders(request.headers.get('origin'), 'GET, OPTIONS'),
  'Cache-Control': 'no-store',
  Vary: 'Origin',
});

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: headers(request) });
}

export async function GET(request: NextRequest) {
  const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: headers(request) });
  const admin = await requirePlatformAdmin(request, { requiredRole: [...ROLES] });
  if (!admin) return respond({ error: 'Unauthorized' }, 403);
  const finance = admin.role === 'finance';
  const hideGiving = !seesGiving(admin.role);
  const params = request.nextUrl.searchParams;
  const idParam = params.get('id');
  const queue = params.get('queue');
  const offsetParam = params.get('offset') ?? '0';
  if (!/^\d{1,6}$/.test(offsetParam)) return respond({ error: 'Invalid offset' }, 400);
  if (idParam !== null && !UUID.test(idParam)) return respond({ error: 'Invalid id' }, 400);
  if (queue !== null && queue !== 'waiting') return respond({ error: 'Invalid queue' }, 400);
  if (queue && !QUEUE_ROLES.includes(admin.role)) return respond({ error: 'Admins and finance only' }, 403);

  try {
    const db = createServiceClient();

    if (queue) {
      const waiting = await db.from('refunds').select(ADMIN_WAITING_REFUND_FIELDS).eq('status', 'awaiting_approval').order('created_at', { ascending: true }).limit(LIMIT);
      if (waiting.error || !waiting.data) throw new Error('refunds read failed');
      const rows = waiting.data as unknown as Array<{ id: string; amount: number; business_id: string; payment_id: string; created_at: string }>;
      const [shops, currencies] = await Promise.all([
        readIn<{ id: string; name: string | null }>(db, 'businesses', ADMIN_BUSINESS_LOOKUP_FIELDS, rows.map(r => r.business_id)),
        readIn<{ id: string; currency: string | null }>(db, 'payments', 'id,currency', rows.map(r => r.payment_id)),
      ]);
      const names = new Map(shops.map(x => [x.id, x.name]));
      const cur = new Map(currencies.map(x => [x.id, x.currency]));
      return respond({ data: rows.map(r => ({ ...r, shop: names.get(r.business_id) || r.business_id, currency: cur.get(r.payment_id) ?? null })) });
    }

    if (idParam) {
      const one = await db.from('payments').select(ADMIN_PAYMENT_DETAIL_FIELDS).eq('id', idParam).limit(1);
      if (one.error || !one.data) throw new Error('payment read failed');
      if (one.data.length === 0) return respond({ error: 'Payment not found' }, 404);
      const payment = one.data[0] as unknown as Payment;
      const { rows, links } = await enrich(db, [payment]);
      // A donation is answered as not found for roles that do not see Giving.
      if (hideGiving && !(await visibleTo(db, rows, [payment])).length) return respond({ error: 'Payment not found' }, 404);
      // The customer: the linked profile, else the guest on the linked booking or stay.
      const guest = (payment.booking_id && links.b.get(payment.booking_id)) || (payment.reservation_id && links.s.get(payment.reservation_id)) || null;
      const userId = payment.user_id || (guest?.user_id as string | null) || (payment.order_id ? (links.o.get(payment.order_id)?.user_id as string | null) : null);
      const profile = userId ? (await readIn<{ id: string; first_name: string | null; last_name: string | null; email: string | null; phone: string | null }>(db, 'profiles', ADMIN_PAYMENT_CUSTOMER_FIELDS, [userId]))[0] : undefined;
      const name = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || (guest?.guest_name as string | null) || null;
      const email = profile?.email || (guest?.guest_email as string | null) || null;
      const phone = profile?.phone || (guest?.guest_phone as string | null) || null;
      const panel = await loadPaymentPanel(db, idParam, admin.role as PanelRole, (rows[0].business_id as string | null) ?? null);
      return respond({ data: { ...rows[0], customer: { name, email, ...(finance ? {} : { phone }) }, panel } });
    }

    const list = await db.from('payments').select(ADMIN_PAYMENT_LIST_FIELDS)
      .order('created_at', { ascending: false }).order('id', { ascending: false }).range(Number(offsetParam), Number(offsetParam) + LIMIT);
    if (list.error || !list.data) throw new Error('payments read failed');
    const payments = (list.data as unknown as Payment[]).slice(0, LIMIT);
    const { rows } = await enrich(db, payments);
    let refundRequests: unknown[] | undefined;
    if (finance) {
      const pending = await db.from('refund_requests').select(ADMIN_REFUND_REQUEST_FIELDS).in('status', ['pending', 'processing']).order('created_at', { ascending: false }).limit(LIMIT);
      if (pending.error || !pending.data) throw new Error('refund requests read failed');
      const reqs = pending.data as unknown as Array<{ payment_id: string } & Row>;
      const cur = new Map((await readIn<{ id: string; currency: string | null }>(db, 'payments', 'id,currency', reqs.map(r => r.payment_id))).map(x => [x.id, x.currency]));
      refundRequests = reqs.map(r => ({ ...r, currency: cur.get(r.payment_id) ?? null }));
    }
    const visible = hideGiving ? await visibleTo(db, rows, payments) : rows;
    return respond({ data: visible, limit: LIMIT, offset: Number(offsetParam), truncated: list.data.length > LIMIT, ...(refundRequests ? { refundRequests } : {}) });
  } catch (error) {
    logger.withContext({ op: 'admin.payments.read', step: error instanceof Error ? error.message : 'unknown' }).error('[ADMIN] Payments read failed');
    return respond({ error: 'Unable to load payments. Please retry.' }, 503);
  }
}
