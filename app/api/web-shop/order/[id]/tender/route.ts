import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { launchManagedCard, prepareManagedCardClosure } from '@/lib/shop/web-bank-card';
import { managedRequestAllowed, bankRpc, managedAccess, managedBankAdmissionEnabled, managedScope, uuidPattern } from '@/lib/shop/web-bank-service';
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!managedRequestAllowed(request)) return reply({ error: 'Invalid request' }, 403);
  const { id } = await params;
  const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'web-bank-tender'), 10, 60_000);
  if (limited) return limited;
  if (!uuidPattern.test(id)) return reply({ error: 'Order not found' }, 404);
  const body = await request.json().catch(() => ({}));
  try {
    const service = createServiceClient();
    const access = await managedAccess(service, request, id);
    if (access.kind !== 'managed') return reply({ error: 'Order not found' }, 404);
    if (!managedBankAdmissionEnabled()) return reply({ error: 'Payment method changes are temporarily unavailable' }, 409);
    if (body.revision !== access.status.revision || !['switch_to_bank', 'switch_to_card', 'pay_card'].includes(body.action)) {
      return reply({ error: 'Your payment details have changed. Reload and try again.' }, 409);
    }
    if (body.action === 'pay_card') {
      if (typeof body.requestId !== 'string' || !uuidPattern.test(body.requestId)) return reply({ error: 'Invalid payment request' }, 400);
      const paymentUrl = await launchManagedCard(service, access, body.requestId);
      return paymentUrl ? reply({ paymentUrl }) : reply({ error: 'Payment is unavailable or still being checked. Please check your order shortly.' }, 409);
    }
    if (body.action === 'switch_to_bank' && !(await prepareManagedCardClosure(service, access))) {
      return reply({ error: 'Card payment is still being checked. Please try again shortly.' }, 409);
    }
    const toCard = body.action === 'switch_to_card';
    if (toCard && body.noFundsSent !== true) return reply({ error: 'Confirm that you have not sent funds' }, 409);
    const result = await bankRpc<{ switched?: boolean; offer_id?: string; error?: string } | null>(service, 'customer_decision', {
      ...managedScope(access.tender, access.digest), p_revision: body.revision,
      p_offer: toCard ? access.status.offer_id : null, p_action: body.action, p_no_funds_sent: toCard ? true : null,
    });
    if (!result || result.error) return reply({ error: 'This payment method cannot be changed. Check your order and try again.' }, 409);
    return reply({ changed: true });
  } catch { return reply({ error: 'Please try again' }, 503); }
}
