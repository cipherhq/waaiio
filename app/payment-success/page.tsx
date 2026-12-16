import { ReturnToWhatsApp } from '@/components/ReturnToWhatsApp';
import { createServiceClient } from '@/lib/supabase/service';
import { isStagingWhatsAppRouting, loadStagingDesignatedChannel } from '@/lib/channels/staging-whatsapp-routing';
import { logger } from '@/lib/logger';
import { isWhiteLabel } from '@/lib/whitelabel';
import { resolvePaymentFromRef } from '@/lib/payments/payment-success-resolver';
import { reconcileAndConfirm, getConfirmationMessage, lateReturnTab } from '@/lib/payments/payment-success-helpers';
import { returnPageContent, lateDueDate, resolvedReturnPage } from '@/lib/payments/late-payment-words';

type ReturnParams = { ref?: string; type?: string; error?: string };

const UNAVAILABLE_HEADING = 'This payment link is no longer available';
// Owner-approved wording (2026-11-29). A link also stops opening once it has been paid.
const UNAVAILABLE_TEXT = "If you've already paid, please don't pay again. Check your WhatsApp chat, or ask there for help or a new link.";

/**
 * The number a shop left, while its 30-day receipt window is open (M610 svc_own_number_pass_digits, service_role
 * only). Null when there is none or it cannot be read: the caller fails closed.
 */
async function leftNumberDigits(db: ReturnType<typeof createServiceClient>, channelId: string, businessId: string): Promise<string | null> {
  const { data, error } = await db.rpc('svc_own_number_pass_digits', { p_channel_id: channelId, p_business_id: businessId });
  if (error) {
    logger.warn('[PAYMENT-SUCCESS] left own number could not be read', { channelId, businessId });
    return null;
  }
  return typeof data === 'string' && data.trim() !== '' ? data : null;
}

/** A pay link that did not open. Anything with a reference is a payment return, never this. */
function isUnavailableLink(params: ReturnParams): boolean {
  return !params.ref && params.error === 'link-expired';
}

export async function generateMetadata({ searchParams }: { searchParams: Promise<ReturnParams> }) {
  const params = await searchParams;
  if (isUnavailableLink(params)) return { title: UNAVAILABLE_HEADING, robots: 'noindex' };
  // F17: the tab title matches a late / under-review return page when there is one.
  let title = 'Payment Successful — Waaiio';
  if (params.ref) {
    const tab = await lateReturnTab(createServiceClient(), params.ref);
    if (tab) title = tab;
  }
  return { title, robots: 'noindex' };
}

export default async function PaymentSuccessPage({
  searchParams,
}: {
  searchParams: Promise<ReturnParams>;
}) {
  const params = await searchParams;
  let businessPhone: string | undefined;
  let confirmed = false;
  let bookingChannel: string | null = null;
  let isTicketing = false;
  let ticketCodes: string[] = [];
  let hasPhone = false;
  let subscriptionTier = 'free';
  let exactOriginFailed = false;
  // F17: non-null when the payment landed on a closed/under-review order (LW3/LW18).
  let lateRender: { mark: string; heading: string; body: string; tab: string } | null = null;
  let webOrderId: string | null = null;

  // Verify payment and trigger WhatsApp confirmation automatically
  if (params.ref) {
    try {
      const supabase = createServiceClient();
      // Resolve payment through canonical resolver:
      // 1. Exact gateway_reference (provider-neutral — works for cs_... Stripe sessions and all other providers)
      // 2. Booking reference_code fallback (provider-neutral — existing behavior)
      // 3. Legacy Stripe entity-reference fallback (for old sessions with WA-OR-xxxx, etc.)
      const { payment: resolvedPayment, path } = await resolvePaymentFromRef(supabase, params.ref);
      if (path) {
        logger.info('[PAYMENT-SUCCESS] Payment resolved via ' + path, { ref: params.ref });
      }
      const payment = resolvedPayment;

      if (payment) {
        const biz = payment.businesses as unknown as { phone: string; name: string; country_code?: string; subscription_tier?: string } | null;
        if (biz?.subscription_tier) subscriptionTier = biz.subscription_tier;

        // ── #230/#231: Exact-origin Return to WhatsApp resolution ──
        // WhatsApp-origin payments (where _confirmation_origin === 'whatsapp')
        // must return the customer to the EXACT channel that originated the
        // transaction, not a business-level fallback that may be a different
        // country's number. Uses _inbound_channel_id persisted by #219.
        const confirmationOrigin = (payment.metadata as Record<string, unknown> | null)?._confirmation_origin as string | undefined;
        const inboundChannelId = (payment.metadata as Record<string, unknown> | null)?._inbound_channel_id as string | undefined;
        const isWhatsAppOrigin = confirmationOrigin === 'whatsapp';

        if (isWhatsAppOrigin && inboundChannelId && payment.business_id) {
          // Exact-origin path: resolve the originating channel by ID
          const { data: originChannel } = await supabase
            .from('whatsapp_channels')
            .select('id, phone_number, is_active, business_id, channel_type')
            .eq('id', inboundChannelId)
            .maybeSingle();

          // A shop that left its own number keeps it for receipts for 30 days (M593). Leaving clears the row's
          // phone_number (M596), so the database gives the digits back only while that window is open (M610). The
          // button then opens the same chat the receipt arrived in (Owner 2026-12-10, S9 §28). After the window, for
          // another shop's number, or when it cannot be read, there are no digits and the page fails closed as before.
          const leftDigits = originChannel && !originChannel.is_active && originChannel.business_id === payment.business_id
            ? await leftNumberDigits(supabase, originChannel.id, payment.business_id)
            : null;
          const originPhone = originChannel?.is_active ? originChannel.phone_number : leftDigits;
          if (
            originChannel &&
            originPhone &&
            // Cross-tenant guard: channel must belong to this business or be shared
            (originChannel.business_id === payment.business_id || originChannel.channel_type === 'shared')
          ) {
            businessPhone = originPhone;
          } else {
            // Exact-origin channel missing, inactive, or cross-tenant mismatch.
            // Fail closed: show manual return message instead of wrong number.
            exactOriginFailed = true;
            logger.warn('[PAYMENT-SUCCESS] #230: exact-origin channel unavailable, failing closed', {
              inboundChannelId,
              businessId: payment.business_id,
              channelFound: !!originChannel,
              isActive: originChannel?.is_active,
              channelBusinessId: originChannel?.business_id,
            });
          }
        } else if (isWhatsAppOrigin && !inboundChannelId) {
          // WhatsApp-origin but no _inbound_channel_id persisted — fail closed
          exactOriginFailed = true;
          logger.warn('[PAYMENT-SUCCESS] #230: WhatsApp-origin payment missing _inbound_channel_id', {
            paymentId: payment.id,
          });
        } else {
          // Non-WhatsApp-origin (web or legacy): use existing business-level fallback chain
          if (payment.business_id) {
            // Try assigned channel first, then dedicated, then shared
            const { data: bizFull } = await supabase
              .from('businesses')
              .select('assigned_channel_id, whatsapp_channel_id')
              .eq('id', payment.business_id)
              .single();

            const channelId = bizFull?.assigned_channel_id || bizFull?.whatsapp_channel_id;
            if (channelId) {
              const { data: ch } = await supabase.from('whatsapp_channels').select('phone_number').eq('id', channelId).maybeSingle();
              if (ch?.phone_number) businessPhone = ch.phone_number;
            }
            if (!businessPhone) {
              const { data: dedicated } = await supabase.from('whatsapp_channels').select('phone_number')
                .eq('business_id', payment.business_id).eq('channel_type', 'dedicated').eq('is_active', true).maybeSingle();
              if (dedicated?.phone_number) businessPhone = dedicated.phone_number;
            }
            if (!businessPhone) {
              const cc = biz?.country_code || 'US';
              // Staging: only the designated shared number, whatever the country.
              const { data: shared } = isStagingWhatsAppRouting()
                ? { data: await loadStagingDesignatedChannel(supabase) }
                : await supabase.from('whatsapp_channels').select('phone_number')
                  .eq('channel_type', 'shared').eq('country_code', cc).eq('is_active', true).limit(1).maybeSingle();
              if (shared?.phone_number) businessPhone = shared.phone_number;
            }
          }
          if (!businessPhone) businessPhone = biz?.phone || undefined;
        }

        // ── Canonical Payment Authority: server-side reconciliation ──
        // Browser redirect alone is NOT proof of payment.
        const { reconcilePayment } = await import('@/lib/payments/reconcile');
        const { confirmed: isConfirmed, late } = await reconcileAndConfirm(supabase, payment.id, reconcilePayment);
        confirmed = isConfirmed;

        // F17: the payment landed on an order that was cancelled or is under review.
        // Show the shop's money is held / being looked into (LW3/LW18) instead of
        // "Payment Received!". Never confirmed and never a Return-to-WhatsApp success.
        if (!confirmed && late) {
          const orderId = (payment.order_id as string | undefined)
            || ((payment.metadata as Record<string, unknown> | null)?.order_id as string | undefined);
          let ref = '';
          if (orderId) {
            const { data: orderRow } = await supabase
              .from('orders')
              .select('reference_code')
              .eq('id', orderId)
              .maybeSingle();
            ref = (orderRow?.reference_code as string | undefined) || '';
          }
          lateRender = late.resolved
            ? { mark: '', ...resolvedReturnPage(biz?.name || 'the business') }
            : returnPageContent(late.kind, late.reason, {
              ref,
              biz: biz?.name || '',
              date: lateDueDate(late.createdAt),
            });
        }

        // Web order detection: if payment has an order with channel='web', show "View my order"
        {
          const oid = (payment.order_id as string | undefined)
            || ((payment.metadata as Record<string, unknown> | null)?.order_id as string | undefined);
          if (oid) {
            const { data: orderRow } = await supabase
              .from('orders')
              .select('id, channel')
              .eq('id', oid)
              .maybeSingle();
            if (orderRow?.channel === 'web') {
              webOrderId = orderRow.id;
            }
          }
        }

        // Fetch booking channel and ticket info for UI rendering
        if (confirmed && payment.booking_id) {
          try {
            const { data: bookingInfo } = await supabase
              .from('bookings')
              .select('channel, flow_type, guest_phone')
              .eq('id', payment.booking_id)
              .single();
            bookingChannel = bookingInfo?.channel || null;
            isTicketing = bookingInfo?.flow_type === 'ticketing';
            hasPhone = !!bookingInfo?.guest_phone;

            // Ticket links only for a return by the provider's own checkout session id.
            // Web tickets are always emailed too.
            if (isTicketing && path === 'gateway_reference' && params.ref.startsWith('cs_')) {
              const { data: tickets } = await supabase
                .from('event_tickets')
                .select('ticket_code')
                .eq('booking_id', payment.booking_id);
              ticketCodes = (tickets || []).map(t => t.ticket_code);
            }
          } catch (infoErr) {
            logger.error('[PAYMENT-SUCCESS] Failed to fetch booking info:', infoErr);
          }
        }
      }
    } catch (err) {
      logger.error('[PAYMENT-SUCCESS] Error:', err);
    }
  }

  if (isUnavailableLink(params)) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-gray-50 px-4 text-center">
        <div className="mx-auto max-w-sm">
          <h1 className="text-2xl font-bold text-gray-900">{UNAVAILABLE_HEADING}</h1>
          <p className="mt-3 text-sm text-gray-600 leading-relaxed">{UNAVAILABLE_TEXT}</p>
          {!isWhiteLabel(subscriptionTier) && (
            <p className="mt-4 text-xs text-gray-400">Powered by Waaiio</p>
          )}
        </div>
      </div>
    );
  }

  // F17: payment on a cancelled / under-review order. No "Payment Received!", no
  // success tick, no confirmation. The shop's money is safe and being handled by hand.
  if (lateRender) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-gray-50 px-4 text-center">
        <div className="mx-auto max-w-sm">
          <div className="text-5xl mb-4">{lateRender.mark}</div>
          <h1 className="text-2xl font-bold text-gray-900">{lateRender.heading}</h1>
          <p className="mt-3 text-sm text-gray-600 leading-relaxed whitespace-pre-line">
            {lateRender.body}
          </p>
          {!exactOriginFailed && <ReturnToWhatsApp phone={businessPhone} />}
          {!isWhiteLabel(subscriptionTier) && (
            <p className="mt-4 text-xs text-gray-400">Powered by Waaiio</p>
          )}
        </div>
      </div>
    );
  }

  const isWebChannel = bookingChannel === 'web';

  const confirmationMessage = getConfirmationMessage(confirmed, isWebChannel);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-gray-50 px-4 text-center">
      <div className="mx-auto max-w-sm">
        <div className="text-5xl mb-4">✅</div>
        <h1 className="text-2xl font-bold text-gray-900">Payment Received!</h1>
        <p className="mt-3 text-sm text-gray-600 leading-relaxed">
          {confirmationMessage}
        </p>
        {/* Show ticket link for web channel ticketing purchases */}
        {isWebChannel && isTicketing && ticketCodes.length > 0 && (
          <a
            href={`/tickets/${ticketCodes[0]}`}
            className="mt-4 inline-flex items-center justify-center gap-2 rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white transition hover:bg-purple-700"
          >
            <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z" />
            </svg>
            View Your Tickets
          </a>
        )}
        {/* Web order: show "View my order" instead of Return to WhatsApp */}
        {webOrderId && (
          <a
            href={`/order/${webOrderId}`}
            className="mt-4 inline-flex items-center justify-center gap-2 rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white transition hover:bg-purple-700"
          >
            View My Order
          </a>
        )}
        {/* #230/#231: exact-origin failed — show manual return instead of wrong number */}
        {!webOrderId && exactOriginFailed && (
          <p className="mt-4 text-sm text-gray-500">
            Please return to your WhatsApp conversation manually.
          </p>
        )}
        {/* Show "Return to WhatsApp" only when not a web order and not exact-origin-failed */}
        {!webOrderId && !exactOriginFailed && (!isWebChannel || hasPhone) && <ReturnToWhatsApp phone={businessPhone} />}
        {!isWhiteLabel(subscriptionTier) && (
          <p className="mt-4 text-xs text-gray-400">Powered by Waaiio</p>
        )}
      </div>
    </div>
  );
}
