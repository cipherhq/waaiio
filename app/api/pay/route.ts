import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { paymentIdFromRef } from '@/lib/payments/pay-link-code';
import { payLinkStatesOn, resolvePayLink } from '@/lib/payments/pay-link-state';
import { payLinkStatePage } from '@/lib/payments/pay-link-state-page';

/**
 * GET /api/pay?ref=<code>
 *
 * Short payment URL redirect. The code is payments.id in 22 characters; links that carry the
 * 36-character id also open. Looks up the payment by its id,
 * finds the gateway checkout URL, and redirects the customer.
 * Used to shorten long Stripe/Paystack checkout URLs in WhatsApp messages.
 * While the pay_link_states setting is on, a link that is paid, closed or timed out says so here
 * instead of opening.
 *
 * All redirects use explicit HTTP 302 (Found) for maximum browser/webview
 * compatibility, especially WhatsApp in-app browser and Nigerian mobile networks.
 */
export async function GET(request: NextRequest) {
  // Rate limit: 30 lookups per IP per minute
  const rlResponse = await rateLimitResponseAsync(getRateLimitKey(request, 'pay-lookup'), 30, 60_000);
  if (rlResponse) return rlResponse;

  const ref = request.nextUrl.searchParams.get('ref');
  if (!ref || ref.length < 6) {
    return NextResponse.redirect(new URL('/', request.url), 302);
  }

  // A link opens exactly one payment, by its id, while it is pending
  let payment: { gateway: string; metadata: unknown } | null = null;
  const paymentId = paymentIdFromRef(ref);
  if (paymentId) {
    const supabase = createServiceClient();
    if (await payLinkStatesOn(supabase)) {
      const result = await resolvePayLink(supabase, paymentId);
      if (result.kind === 'closed') return payLinkStatePage(result);
      if (result.kind === 'open') payment = result.payment;
    } else {
      const { data, error } = await supabase
        .from('payments')
        .select('gateway, metadata')
        .eq('id', paymentId)
        .eq('status', 'pending')
        .maybeSingle();
      if (error) {
        logger.withContext({ op: 'pay-link.lookup', ...safeLogErrorContext(error) }).error('[PAY-LINK] Payment lookup failed');
      } else {
        payment = data;
      }
    }
  }

  if (payment) {
    const meta = (payment.metadata || {}) as Record<string, unknown>;

    // Use stored checkout URL if available (works for all gateways)
    const storedUrl = meta.checkout_url as string;
    if (storedUrl) {
      const ALLOWED_DOMAINS = ['paystack.com', 'checkout.paystack.com', 'stripe.com', 'checkout.stripe.com', 'js.stripe.com', 'checkout.flutterwave.com', 'squareup.com', 'sandbox.paypal.com', 'paypal.com', 'waaiio.com', 'www.waaiio.com'];
      try {
        const urlObj = new URL(storedUrl);
        if (!ALLOWED_DOMAINS.some(d => urlObj.hostname === d || urlObj.hostname.endsWith('.' + d))) {
          return NextResponse.json({ error: 'Invalid redirect' }, { status: 400 });
        }
      } catch {
        return NextResponse.json({ error: 'Invalid URL' }, { status: 400 });
      }
      return NextResponse.redirect(storedUrl, 302);
    }

    // Fallback: reconstruct gateway URL
    if (payment.gateway === 'stripe') {
      const stripeSessionId = meta.stripe_session_id as string;
      if (stripeSessionId) {
        const key = process.env.STRIPE_SECRET_KEY || '';
        if (key) {
          const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/${stripeSessionId}`, {
            headers: { Authorization: `Bearer ${key}` },
          });
          const session = await res.json();
          if (session.url) {
            return NextResponse.redirect(session.url, 302);
          }
        }
      }
    }

    // Paystack fallback: use stored access_code (the correct checkout identifier).
    // Never fabricate checkout.paystack.com/<gateway_reference> — gateway_reference
    // is the transaction reference, not the access code.
    if (payment.gateway === 'paystack') {
      const accessCode = meta.access_code as string;
      if (accessCode) {
        return NextResponse.redirect(`https://checkout.paystack.com/${accessCode}`, 302);
      }
      // No stored checkout URL and no access code — cannot safely redirect to provider
      return NextResponse.redirect(new URL('/payment-success?error=link-expired', request.url), 302);
    }
  }

  return NextResponse.redirect(new URL('/payment-success?error=link-expired', request.url), 302);
}
