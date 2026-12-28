import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { resolveCustomerFeeForPayment } from '@/lib/payments/customerFeeWriter';

/**
 * GET /api/pay-link/[token]/fee?amount=… — Public, no auth.
 *
 * What the pay page shows before the pay button when the payment carries the payment fee passed on
 * to the customer (F15, F28 of #1598@r6): the fee and the total to pay, as two amounts only (S9:
 * never a rate, a threshold or a country's setting). On an open-amount link the page asks again as
 * the customer types; on a fixed link the link's own amount is used and `amount` is ignored.
 *
 * Worked out by `resolveCustomerFeeForPayment`, the same resolver `POST /api/pay-link/pay` charges
 * with, so the figure shown and the figure charged come from one place; the pay route still
 * re-works it and refuses a total the page did not show (F17). With no line (every link today) the
 * answer is `{}` and the page is unchanged.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const rl = await rateLimitResponseAsync(getRateLimitKey(request, 'pay-link-fee'), 60, 60_000);
  if (rl) return rl;

  const { token } = await params;
  if (!token || token.length > 16) {
    return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
  }

  const supabase = createServiceClient();
  const { data: link } = await supabase
    .from('payment_links')
    .select('amount, business_id, expires_at, max_uses, uses_count, businesses!inner(status)')
    .eq('token', token)
    .eq('is_active', true)
    .maybeSingle();
  if (!link) return NextResponse.json({ error: 'Payment link not found' }, { status: 404 });
  if (link.expires_at && new Date(link.expires_at) < new Date()) return NextResponse.json({});
  if (link.max_uses && (link.uses_count ?? 0) >= link.max_uses) return NextResponse.json({});
  // The pay route's other refusals, so the page never shows a fee for a payment it would refuse:
  // a business that is not active, and a shop that uses itemized tax (or whose tax setting cannot
  // be read).
  const status = (link.businesses as unknown as { status?: string } | null)?.status;
  if (status !== 'active') return NextResponse.json({});
  const { data: taxSettings, error: taxSettingsError } = await supabase.from('merchant_tax_settings')
    .select('enabled').eq('business_id', link.business_id).maybeSingle();
  if (taxSettingsError || taxSettings?.enabled) return NextResponse.json({});

  const asked = Number(request.nextUrl.searchParams.get('amount'));
  const goods = link.amount ? Number(link.amount) : asked;
  // The pay route's own bounds: anything it would refuse has no fee to show.
  if (!Number.isFinite(goods) || goods <= 0 || goods > 10_000_000) return NextResponse.json({});

  const line = await resolveCustomerFeeForPayment(supabase, {
    businessId: link.business_id,
    goodsMajor: goods,
    transactionCategory: 'payment',
  });
  if (line.fee == null) return NextResponse.json({});
  return NextResponse.json({
    amount: goods,
    payment_fee: line.fee,
    total_to_pay: Math.round((goods + line.fee) * 100) / 100,
  });
}
