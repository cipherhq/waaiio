import { logger } from '@/lib/logger';
import { quoteAcceptanceDigest } from '@/lib/tax/quote-acceptance';
import { queueMerchantAlert } from '@/lib/merchant-notifications/alerts';
import { notifyOwnerGeneric } from '@/lib/bot/flows/shared/notify-owner';
import { createNotification } from '@/lib/bot/flows/shared/notifications';
import { initializePayment } from '@/lib/bot/flows/shared/payment';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { stripPlus } from '@/lib/utils/phone';
import type { SupabaseClient } from '@supabase/supabase-js';
import { customerFeeLinesInstead } from '@/lib/payments/customerFeeDisplay';

/**
 * Handle a quote accept/reject button postback from WhatsApp.
 *
 * Uses atomic RPCs (accept_order_quote_atomic / reject_order_quote_atomic)
 * with the Meta-verified WhatsApp `from` as the trusted customer identity.
 * All financial values and cart data are derived from the database, never caller input.
 */
export async function handleQuoteResponse(
  supabase: SupabaseClient,
  sendText: (to: string, text: string) => Promise<void>,
  from: string,
  quoteId: string,
  action: 'accept' | 'reject',
  expectedDigest?: string,
  /**
   * #536: sends the payment link for a freshly accepted quote. A paying
   * customer is never stopped by the daily reply limit; every other reply
   * here goes through `sendText` and stays limited.
   */
  sendPaymentText: (to: string, text: string) => Promise<void> = sendText,
): Promise<void> {
  try {
    if (action === 'reject') {
      const { data: result, error } = await supabase.rpc('reject_order_quote_atomic', {
        p_quote_id: quoteId,
        p_customer_phone: from,
      });

      if (error) {
        logger.error('[QUOTE-RESPONSE] reject RPC error:', error.message);
        await sendText(from, '⚠️ Something went wrong.\n👉 Please try again.');
        return;
      }

      if (!result?.rejected) {
        const reason = result?.reason || 'unknown';
        if (reason === 'identity_mismatch') {
          await sendText(from, 'This quote was sent to a different number. Please use the original number.');
        } else if (reason === 'already_accepted') {
          await sendText(from, 'This quote has already been accepted.');
        } else if (reason === 'expired') {
          await sendText(from, '⏰ This quote has expired.');
        } else {
          await sendText(from, 'This quote is no longer available.');
        }
        return;
      }

      await sendText(from, 'Price declined. Thank you for considering!');

      // Notify business owner of rejection: email + dashboard only, no WhatsApp (#1193 Q17 = A).
      try {
        const businessId = result.business_id as string;
        const customerName = result.customer_name || result.customer_phone || 'customer';
        const { data: biz } = await supabase.from('businesses').select('country_code').eq('id', businessId).single();
        const cc = (biz?.country_code || 'NG') as CountryCode;
        const body = `Price declined by ${customerName}. Estimated: ${formatCurrency(result.estimated_subtotal, cc)}. Your price: ${formatCurrency(result.quoted_amount, cc)}.`;
        await createNotification(supabase, { businessId, type: 'quote_declined', channel: 'system', subject: 'Price declined', body, metadata: { quote_id: quoteId } });
        await notifyOwnerGeneric({ supabase, businessId, subject: 'Price declined', emailHtml: `<p>${escapeHtml(body)}</p>`, whatsappText: body });
      } catch (err) {
        logger.error('[QUOTE-RESPONSE] Owner reject notification failed:', err);
      }
      return;
    }

    // ── Accept ──
    // Never substitute freshly read terms for the terms displayed in the button.
    // The digest binds that message; the RPC compares this exact snapshot under
    // its row lock, closing a concurrent change between this read and commit.
    const { data: quote, error: quoteError } = await supabase.from('quote_requests')
      .select('tax_snapshot, customer_phone').eq('id', quoteId).single();
    if (quoteError || !quote) {
      await sendText(from, 'This quote is no longer available.');
      return;
    }
    if (!quote.customer_phone || stripPlus(quote.customer_phone) !== stripPlus(from)) {
      await sendText(from, 'This quote was sent to a different number. Please use the original number.');
      return;
    }
    const snapshot = quote.tax_snapshot ?? null;
    if ((snapshot !== null && !expectedDigest) ||
      (expectedDigest && quoteAcceptanceDigest(quoteId, snapshot) !== expectedDigest)) {
      await sendText(from, 'This price has changed. Please ask the business to send the current quote and review it before accepting.');
      return;
    }
    const { data: result, error } = await supabase.rpc('accept_order_quote_atomic', {
      p_quote_id: quoteId,
      p_customer_phone: from,
      p_expected_tax_snapshot: snapshot,
    });

    if (error) {
      if (error.message?.includes('tax_terms_changed')) {
        await sendText(from, 'This price has changed. Please ask the business to send the current quote and review it before accepting.');
        return;
      }
      // Check for insufficient stock exception
      if (error.message?.includes('insufficient_stock')) {
        const items = error.message.split(':').slice(1).join(':');
        await sendText(from, `Sorry, the following items are out of stock: ${items}. Please contact the business.`);
        return;
      }
      logger.error('[QUOTE-RESPONSE] accept RPC error:', error.message);
      await sendText(from, '⚠️ Something went wrong.\n👉 Please try again.');
      return;
    }

    if (!result?.accepted) {
      const reason = result?.reason || 'unknown';
      if (reason === 'identity_mismatch') {
        await sendText(from, 'This quote was sent to a different number. Please use the original number.');
      } else if (reason === 'already_rejected') {
        await sendText(from, 'This quote has already been declined.');
      } else if (reason === 'expired') {
        await sendText(from, '⏰ This quote has expired. Please request a new one.');
      } else {
        await sendText(from, 'This quote is no longer available.');
      }
      return;
    }

    // For both fresh and already_accepted: fall through to payment initialization.
    // initializePayment is idempotent — it reuses existing pending payments and
    // won't create duplicates. This recovers payment if acceptance committed but
    // payment init failed/crashed on a previous attempt.

    // Fetch business details for payment + notifications
    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, phone, country_code, owner_id, profiles:owner_id (phone)')
      .eq('id', result.business_id as string)
      .single();

    const cc = (biz?.country_code || 'NG') as CountryCode;
    const total = (result.total as number) || 0;
    const depositAmount = (result.deposit_amount as number) || 0;
    const balanceAmount = (result.balance_amount as number) || 0;
    const orderId = result.order_id as string;
    const referenceCode = result.reference_code as string;
    const customerPhone = result.customer_phone as string;

    // If order already has a successful payment, just inform — don't re-initialize
    if (result.already_accepted) {
      const { data: successPay } = await supabase
        .from('payments')
        .select('id')
        .eq('order_id', orderId)
        .eq('status', 'success')
        .limit(1)
        .maybeSingle();
      if (successPay) {
        await sendText(from, `Your order *${referenceCode}* is already paid and being processed.`);
        return;
      }
    }

    // Initialize payment and send link to customer
    // initializePayment is idempotent: reuses existing pending payment if amount/currency/gateway match
    const paymentAmount = depositAmount > 0 ? depositAmount : total;
    if (paymentAmount > 0 && customerPhone) {
      // Look up user_id for payment initialization
      const phoneP = customerPhone.startsWith('+') ? customerPhone : `+${customerPhone}`;
      const phoneN = stripPlus(customerPhone);
      const { data: profileByPlus } = await supabase
        .from('profiles')
        .select('id')
        .eq('phone', phoneP)
        .limit(1)
        .maybeSingle();
      const profile = profileByPlus || (await supabase
        .from('profiles')
        .select('id')
        .eq('phone', phoneN)
        .limit(1)
        .maybeSingle()).data;

      const paymentResult = await initializePayment(supabase, {
        orderId,
        userId: profile?.id || undefined,
        amount: paymentAmount,
        referenceCode,
        businessName: biz?.name || 'Shop',
        phone: customerPhone,
        countryCode: cc,
        businessId: biz?.id,
      });

      if (paymentResult) {
        const depositPct = depositAmount > 0 ? Math.round(depositAmount / total * 100) : 0;
        // F15: the line being paid now (the deposit, or the total) becomes Price / Fees / Total to
        // pay when this payment carries a line (none today); otherwise it is unchanged. Named
        // explicitly, because a 50% deposit and its balance are the same amount.
        const fmt = (n: number) => formatCurrency(n, cc);
        const fee = paymentResult.customerFee;
        const messageLines = depositAmount > 0
          ? [
              '✅ *Price Accepted!*',
              '',
              `🛒 ${biz?.name || 'Shop'}`,
              `🔑 Ref: *${referenceCode}*`,
              ...customerFeeLinesInstead(`💰 Deposit (${depositPct}%): *${formatCurrency(depositAmount, cc)}*`, 'en', fee, fmt),
              `💵 Balance due: *${formatCurrency(balanceAmount, cc)}*`,
              '',
              '💳 Pay deposit now 👇',
              paymentResult.url,
              '',
              'Balance will be requested when your order is ready.',
            ]
          : [
              '✅ *Price Accepted!*',
              '',
              `🛒 ${biz?.name || 'Shop'}`,
              `🔑 Ref: *${referenceCode}*`,
              ...customerFeeLinesInstead(`💰 Total: *${formatCurrency(total, cc)}*`, 'en', fee, fmt),
              '',
              '💳 Pay here 👇',
              paymentResult.url,
            ];

        const messageText = messageLines.join('\n');

        // Only a fresh acceptance is exempt from the daily limit; a re-tap of
        // an already accepted quote re-sends the link as an ordinary reply.
        await (result.already_accepted ? sendText : sendPaymentText)(from, messageText);
      } else {
        // Payment init failed but order exists
        await sendText(from, `✅ *Price Accepted!*\n\n🔑 Order: *${referenceCode}*\n💰 Total: *${formatCurrency(total, cc)}*\n\nPlease contact the business for payment details.`);
      }
    } else if (total === 0) {
      // Free order
      await sendText(from, `✅ *Order Confirmed!*\n\n🔑 Ref: *${referenceCode}*\n\nNo payment required.`);
    }

    // Notify business owner of acceptance (skip on retry — owner was already notified)
    if (result.already_accepted) {
      return;
    }
    // #1193 Q17 = A (Owner 2026-11-29): a paid template alert as a new order (Sales box). Same key
    // as the #511 order capture, so the later paid/confirmed order does not alert again (F31).
    try {
      await queueMerchantAlert(supabase, {
        businessId: result.business_id as string, kind: 'new_order', eventKey: `new:orders:${orderId}`,
        source: { table: 'orders', id: orderId },
        title: 'Price accepted', reference: referenceCode || 'Order',
        detail: `A customer accepted your price of ${formatCurrency(total, cc)}. Open your dashboard to manage this order.`,
      });
    } catch (err) {
      logger.error('[QUOTE-RESPONSE] Owner accept notification failed:', err);
    }
  } catch (err) {
    logger.error('[QUOTE-RESPONSE] Error:', err);
    await sendText(from, '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.');
  }
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
