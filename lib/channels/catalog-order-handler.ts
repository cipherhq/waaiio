/**
 * Catalog order handler — shared between webhook route and tests (#256).
 *
 * Extracted from app/api/webhook/meta-cloud/route.ts so the production
 * binding/suspension behavior can be tested directly without Next.js
 * route export restrictions.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import type { ResolvedChannel } from '@/lib/channels/channel-resolver';
import { logger } from '@/lib/logger';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { getFlowCopy, fillFlowCopy } from '@/lib/bot/flows/flow-localization';
import { createWhatsAppUser } from '@/lib/bot/flows/shared/user';
import { getCurrencyForCountry } from '@/lib/channels/catalog';
import { initializePayment } from '@/lib/bot/flows/shared/payment';
import type { CountryCode } from '@/lib/constants';
import { customerFeeLinesInstead, type CustomerFeeAmounts } from '@/lib/payments/customerFeeDisplay';

export async function handleCatalogOrder(
  supabase: SupabaseClient,
  resolved: ResolvedChannel,
  msg: { order?: { catalog_id: string; text?: string; product_items: Array<{ product_retailer_id: string; quantity: number; item_price: number; currency: string }> }; id?: string },
  source: string,
  msgLog: ReturnType<typeof logger.withContext>,
  sender: MessageSender,
) {
  const outbound = sender;
  const orderData = msg.order;
  if (!orderData?.product_items?.length) return;

  const catalogId = orderData.catalog_id;
  const customerNote = orderData.text || '';
  const items = orderData.product_items;

  // Find the business by catalog_id
  const { data: biz } = await supabase
    .from('businesses')
    .select('id, name, country_code, payment_gateway, status')
    .eq('whatsapp_catalog_id', catalogId)
    .single();

  if (!biz || biz.status !== 'active') {
    msgLog.error('[META-WEBHOOK] No active business found for catalog:', catalogId);
    try {
      // Platform-scoped: no known business, send neutral guidance
      if (outbound.sendPlatformText) {
        await outbound.sendPlatformText({ to: source, text: getFlowCopy('en', 'notification.catalog_unavailable') });
      }
    } catch { /* ignore */ }
    return;
  }

  // S-1 (#256): Bind the catalog-resolved business before business-attributable responses
  if (outbound.bindBusiness) outbound.bindBusiness(biz.id);

  // Create or find user profile for the WhatsApp customer
  const phone = source.startsWith('+') ? source : `+${source}`;
  const userId = await createWhatsAppUser(supabase, source, '', '');
  if (!userId) {
    msgLog.error('[META-WEBHOOK] Failed to create/find user for catalog order');
    try {
      await outbound.sendText({ to: source, text: getFlowCopy('en', 'notification.catalog_error') });
    } catch { /* ignore */ }
    return;
  }

  // Atomic RPC: validates products, uses DB prices, locks inventory, creates order + items
  const { data: result, error: rpcError } = await supabase.rpc('create_catalog_order_atomic', {
    p_business_id: biz.id,
    p_user_id: userId,
    p_delivery_phone: phone,
    p_meta_message_id: msg.id || '',
    p_customer_note: customerNote,
    p_items: items.map(i => ({ product_id: i.product_retailer_id, quantity: i.quantity })),
  });

  if (rpcError) {
    msgLog.error('[META-ORDER] Atomic order failed:', rpcError.message);
    try {
      await outbound.sendText({ to: source, text: getFlowCopy('en', 'notification.catalog_order_error') });
    } catch { /* ignore */ }
    return;
  }

  if (!result.success) {
    if (result.reason === 'duplicate') { msgLog.info('[META-ORDER] Duplicate order skipped:', msg.id); return; }
    if (result.reason === 'no_valid_items') {
      const outOfStock: string[] = result.out_of_stock || [];
      const noItemsMsg = outOfStock.length > 0 ? fillFlowCopy('en', 'notification.catalog_out_of_stock', { items: outOfStock.join(', ') }) : getFlowCopy('en', 'notification.catalog_none_available');
      try { await outbound.sendText({ to: source, text: noItemsMsg }); } catch { /* ignore */ }
      return;
    }
    msgLog.error('[META-ORDER] Order rejected:', result.reason);
    return;
  }

  const orderId = result.order_id as string;
  const totalAmount = result.total_amount as number;
  const referenceCode = result.reference_code as string;
  const orderItems: Array<{ product_name: string; quantity: number; unit_price: number }> = result.items || [];
  const outOfStock: string[] = result.out_of_stock || [];
  const currency = getCurrencyForCountry(biz.country_code || 'NG');
  const itemLines = orderItems.map(oi => `  ${oi.product_name} x${oi.quantity} - ${currency} ${oi.unit_price * oi.quantity}`).join('\n');
  let paymentLine = '';
  /** F15: the payment fee and total to pay, when this order's payment carries a line (none today). */
  let paymentFee: CustomerFeeAmounts | undefined;

  if (totalAmount > 0) {
    try {
      const paymentResult = await initializePayment(supabase, {
        orderId, userId, amount: totalAmount, referenceCode, businessName: biz.name, phone,
        businessId: biz.id, countryCode: (biz.country_code || 'NG') as CountryCode,
        inboundChannelId: resolved.channel.id, confirmationOrigin: 'whatsapp', transactionCategory: 'ordering',
      });
      paymentFee = paymentResult?.customerFee;
      paymentLine = paymentResult?.url ? `\nPay here:\n${paymentResult.url}`
        : '\n' + getFlowCopy('en', 'notification.catalog_contact_business');
    } catch (payErr) {
      msgLog.error('[META-WEBHOOK] Payment init failed for catalog order:', payErr);
      paymentLine = '\n' + getFlowCopy('en', 'notification.catalog_contact_business');
    }
  }

  const outOfStockNote = outOfStock.length > 0
    ? `\n\n_Note: ${outOfStock.join(', ')} ${outOfStock.length === 1 ? 'was' : 'were'} out of stock and removed from your order._`
    : '';
  const l10n = await resolveProactiveLocalization(supabase, source, biz.id);
  const copyLang = l10n.language;
  const confirmationMsg = [
    getFlowCopy(copyLang, 'notification.catalog_order_received'), '', `*${biz.name}*`, '', itemLines, '',
    ...(result.tax_snapshot ? [`Before tax: ${currency} ${result.tax_snapshot.netAmount / 100}`, `Tax: ${currency} ${result.tax_snapshot.taxAmount / 100}`] : []),
    // F15: with the fees, the price, fees and total to pay replace the total line (none today).
    ...customerFeeLinesInstead(`*Total: ${currency} ${totalAmount}*`, copyLang, paymentFee, (n) => `${currency} ${n}`),
    `Ref: *${referenceCode}*`,
    customerNote ? `Note: ${customerNote}` : '', paymentLine, outOfStockNote, '',
    totalAmount > 0 ? getFlowCopy(copyLang, 'notification.catalog_payment_pending') : getFlowCopy(copyLang, 'notification.catalog_order_confirmed'),
  ].filter(Boolean).join('\n');

  try { await outbound.sendText({ to: source, text: confirmationMsg }); }
  catch (sendErr) { msgLog.error('[META-WEBHOOK] Failed to send catalog order confirmation:', sendErr); }
  msgLog.debug('[META-ORDER] Catalog order created:', referenceCode, 'total:', totalAmount);
}
