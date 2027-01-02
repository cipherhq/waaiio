import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { isTableToken, resolveTableCode, TABLE_CODE_GONE, tablePayEnabled } from '@/lib/table-pay/server';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const fail = (status: number, code: string, error: string) => NextResponse.json({ error, code }, { status, headers: NO_STORE });

type Item = { quantity: number; unit_price: number | string; variant_label: string | null; addons: unknown; products: { name: string } | null };
type OrderRow = {
  id: string; reference_code: string; table_orderer_first_name: string | null; total_amount: number | string;
  status: string; created_at: string; order_items: Item[] | null;
};

/** How long after settling a bill `?bill=<id>` can still show it (the "just settled" screen). */
export const SETTLED_BILL_WINDOW_MS = 15 * 60_000;

const money = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * GET /api/table/[token]/bill — the table's live bill for guests (#1757 slice 2a; F18, S9).
 *
 * Shows the table's open bill: each order with the orderer's first name as typed (Q12 A), its items
 * and amounts, what has been paid and what is left. No phone, email or other details. `?bill=<id>`
 * shows a bill of this same table (and shop) only while it is the open bill or was settled within
 * SETTLED_BILL_WINDOW_MS, so the page can say so; an older bill reads as no bill.
 *
 * Reading does not depend on the plan: open bills stay visible and payable after Premium ends (F30).
 * A replaced code or a switched-off table shows "no longer in use" (F10, F11). The rate limit lets
 * several guests poll every 5 seconds (F19, S9). Inert in 2a: no page links here until slice 2b.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  if (!tablePayEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 }); // switched off until release
  // Several guests at one table polling every 5 seconds share an address: 12 a minute each.
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'table-bill'), 120, 60_000);
  if (ipLimit) return ipLimit;

  try {
    const { token } = await params;
    if (!isTableToken(token)) return fail(404, 'CODE_INACTIVE', TABLE_CODE_GONE);
    const supabase = createServiceClient();
    const table = await resolveTableCode(supabase, token);
    if (!table || !table.codeActive || !table.tableOn) return fail(410, 'CODE_INACTIVE', TABLE_CODE_GONE);

    const billParam = request.nextUrl.searchParams.get('bill');
    const billId = billParam && /^[0-9a-f-]{36}$/i.test(billParam) ? billParam : null;
    let billQuery = supabase.from('table_bills')
      .select('id, status, total_amount, paid_amount, opened_at, closed_at')
      .eq('seating_resource_id', table.resourceId).eq('business_id', table.businessId);
    billQuery = billId ? billQuery.eq('id', billId) : billQuery.eq('status', 'open');
    const { data: found, error: billErr } = await billQuery.maybeSingle();
    if (billErr) return fail(500, 'ERROR', 'Something went wrong, please try again');
    // A past bill stays private: only the open bill, or one settled moments ago, is shown.
    const closedMs = found?.closed_at ? Date.parse(found.closed_at) : NaN;
    const bill = found && (found.status === 'open'
      || (Number.isFinite(closedMs) && Date.now() - closedMs <= SETTLED_BILL_WINDOW_MS)) ? found : null;

    const { data: shop } = await supabase.from('businesses')
      .select('name, country_code').eq('id', table.businessId).maybeSingle();
    const head = { tableName: table.tableName, shopName: shop?.name ?? null, countryCode: shop?.country_code ?? null };
    if (!bill) return NextResponse.json({ ...head, bill: null }, { headers: NO_STORE });

    const { data: orders, error: ordersErr } = await supabase.from('orders')
      .select('id, reference_code, table_orderer_first_name, total_amount, status, created_at, order_items(quantity, unit_price, variant_label, addons, products(name))')
      .eq('business_id', table.businessId).eq('table_bill_id', bill.id)
      .order('created_at', { ascending: true });
    if (ordersErr) return fail(500, 'ERROR', 'Something went wrong, please try again');

    const total = money(bill.total_amount);
    const paid = money(bill.paid_amount);
    return NextResponse.json({
      ...head,
      bill: {
        id: bill.id, status: bill.status, total, paid, left: money(Math.max(0, total - paid)),
        openedAt: bill.opened_at, closedAt: bill.closed_at,
      },
      orders: ((orders || []) as unknown as OrderRow[]).map(o => ({
        id: o.id,
        referenceCode: o.reference_code,
        firstName: o.table_orderer_first_name,
        status: o.status,
        total: money(o.total_amount),
        placedAt: o.created_at,
        items: (o.order_items || []).map(i => ({
          name: i.products?.name ?? null,
          variantLabel: i.variant_label,
          quantity: Number(i.quantity) || 0,
          unitPrice: money(i.unit_price),
          addons: Array.isArray(i.addons)
            ? (i.addons as Array<{ name?: unknown; quantity?: unknown; price?: unknown }>).map(a => ({
              name: typeof a.name === 'string' ? a.name : null,
              quantity: Number(a.quantity) || 1,
              price: money(a.price),
            }))
            : [],
        })),
      })),
    }, { headers: NO_STORE });
  } catch (err) {
    logger.withContext({ op: 'table-bill', ...safeLogErrorContext(err) }).error('[TABLE-PAY] bill read error');
    return fail(500, 'ERROR', 'Something went wrong, please try again');
  }
}
