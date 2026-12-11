import { hasMerchantNotificationIntent } from '@/lib/merchant-notifications/compatibility';
import { queueMerchantAlert, type InlineMerchantAlert } from '@/lib/merchant-notifications/alerts';
import { raiseMerchantAlertNotice } from '@/lib/merchant-notifications/alert-notices';
import { isMerchantNotificationsEnabled } from '@/lib/merchant-notifications/types';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import { sendEmail } from '@/lib/email/client';
import { esc, escText } from '@/lib/email/escape';
import { newOrderEmail, newBookingOwnerEmail } from '@/lib/email/templates';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { shouldNotify, type NotificationType } from './notifications';
import type { PreBookingAnswerLine } from '@/lib/bookings/pre-booking-answers';
import { wrap } from '@/lib/email/layout';

interface OwnerInfo {
  ownerEmail: string | null;
  ownerPhone: string | null;
  isDedicated: boolean;
  // Notification preferences (from whatsapp_config)
  notifyEmail: boolean;
  notifySound: boolean;
  // Business metadata (for per-type notification_preferences)
  businessMetadata: Record<string, unknown> | null;
}

// ── Helper: fetch owner info + notification preferences ──
// IMPORTANT: Always prefer profile.phone (owner's personal phone) over biz.phone
// because biz.phone might be the WABA number (which can't receive WhatsApp messages
// since it's disconnected from the phone app once registered on the API).
async function fetchOwnerInfo(supabase: SupabaseClient, businessId: string): Promise<OwnerInfo | null> {
  const { data: biz, error: bizError } = await supabase
    .from('businesses')
    .select('phone, owner_id, wa_method, whatsapp_channel_id, subscription_tier, metadata, profiles:owner_id (email, phone)')
    .eq('id', businessId)
    .single();

  if (bizError || !biz) {
    if (bizError) logger.error('[NOTIFY-OWNER] Failed to fetch business:', bizError.message);
    return null;
  }

  const profile = biz.profiles as unknown as { email?: string; phone?: string } | null;
  const ownerEmail = profile?.email || null;
  let ownerPhone = (profile?.phone as string) || (biz.phone as string) || null;

  // If the business has a dedicated WABA channel, make sure we don't send to the WABA number
  if (ownerPhone && biz.whatsapp_channel_id) {
    const { data: channel } = await supabase
      .from('whatsapp_channels')
      .select('phone_number')
      .eq('id', biz.whatsapp_channel_id)
      .maybeSingle();
    if (channel?.phone_number) {
      const wabaDigits = channel.phone_number.replace(/\D/g, '');
      const ownerDigits = ownerPhone.replace(/\D/g, '');
      if (wabaDigits === ownerDigits) {
        ownerPhone = null;
      }
    }
  }

  const isDedicated = biz.wa_method && biz.wa_method !== 'shared';

  // Load notification preferences. WhatsApp owner alerts no longer read these columns:
  // they are paid template alerts sent only with a server-recorded agreement (#1193 S9).
  const { data: config } = await supabase
    .from('whatsapp_config')
    .select('notify_email_enabled, notify_sound_enabled, notify_whatsapp_enabled, notify_whatsapp_phone')
    .eq('business_id', businessId)
    .maybeSingle();

  const notifyEmail = config?.notify_email_enabled !== false; // default true
  const notifySound = config?.notify_sound_enabled !== false; // default true

  // F28 / Q7 = A: a merchant who had the old WhatsApp alerts on gets no paid alert until they
  // confirm, and is told once (W12 dashboard alert + email) the first time an alert would have gone.
  if (config?.notify_whatsapp_enabled && config.notify_whatsapp_phone && isMerchantNotificationsEnabled()) {
    void askExistingOptInToConfirm(supabase, businessId, config.notify_whatsapp_phone as string);
  }

  const businessMetadata = (biz.metadata as Record<string, unknown>) || null;

  return { ownerEmail, ownerPhone, isDedicated, notifyEmail, notifySound, businessMetadata };
}

async function askExistingOptInToConfirm(supabase: SupabaseClient, businessId: string, phone: string): Promise<void> {
  try {
    const { data: agreement } = await supabase.from('merchant_alert_agreements').select('id')
      .eq('business_id', businessId).eq('kind', 'own').is('revoked_at', null).limit(1).maybeSingle();
    if (agreement) return;
    const { data: price } = await supabase.rpc('svc_merchant_alert_price', { p_business_id: businessId });
    await raiseMerchantAlertNotice(supabase, businessId, 'existing_confirm', {
      number: phone, newPrice: price?.available ? { minor: price.cost_minor, currency: price.currency } : undefined,
    });
  } catch { /* best effort: email alerts continue either way */ }
}

interface CartItem {
  name: string;
  quantity: number;
  price: number;
  variant_label?: string;
}

interface NotifyOwnerOpts {
  supabase: SupabaseClient;
  sender: MessageSender;
  businessId: string;
  businessName: string;
  countryCode: CountryCode;
  referenceCode: string;
  customerName: string;
  items: CartItem[];
  totalAmount: number;
  deliveryAddress?: string;
  paymentPending?: boolean;
}

export async function notifyOwnerNewOrder(opts: NotifyOwnerOpts): Promise<void> {
  const { supabase, businessId, businessName, countryCode, referenceCode, customerName, items, totalAmount, deliveryAddress } = opts;

  const ownerInfo = await fetchOwnerInfo(supabase, businessId);
  if (!ownerInfo) return;

  const { ownerEmail, notifyEmail, businessMetadata } = ownerInfo;
  const notifType: NotificationType = 'new_order';
  const cc = countryCode || 'NG';
  const formattedTotal = formatCurrency(totalAmount, cc);
  const dashboardUrl = `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/dashboard/orders`;

  // Send email (if enabled + preference allows)
  if (notifyEmail && ownerEmail && shouldNotify(businessMetadata, notifType, 'email') && !await hasMerchantNotificationIntent(supabase, { businessId, channel: 'email', address: ownerEmail, event: 'sale', reference: referenceCode, sourceTable: 'orders' })) {
    const { subject, html } = newOrderEmail({
      businessName,
      referenceCode,
      customerName,
      items,
      totalAmount: formattedTotal,
      deliveryAddress,
      dashboardUrl,
    });
    sendEmail({ to: ownerEmail, subject, html }).catch(err =>
      logger.error('[NOTIFY-OWNER] Email error:', err),
    );
  }

  // WhatsApp: the #511 queue captures this event from the database and sends the approved
  // utility template to the owner's confirmed number and extra recipients (#1193 Q9 = A, F9, F31).
}

interface CustomOrderData {
  style_photo_url?: string | null;
  measurements?: Record<string, string>;
  design_notes?: string | null;
  deadline?: string | null;
}

interface NotifyQuoteOpts {
  supabase: SupabaseClient;
  sender: MessageSender;
  businessId: string;
  businessName: string;
  countryCode: CountryCode;
  customerName: string;
  customerPhone: string;
  items: CartItem[];
  addons?: Array<{ name: string; price: number; quantity?: number }>;
  estimatedSubtotal: number;
  deliveryZoneName?: string;
  customOrderData?: CustomOrderData;
  /** quote_requests.id: one inquiry alert per request (#1193 F31). */
  quoteId?: string;
}

export async function notifyOwnerNewQuoteRequest(opts: NotifyQuoteOpts): Promise<void> {
  const { supabase, businessId, businessName, countryCode, customerName, items, addons, estimatedSubtotal, deliveryZoneName, customOrderData } = opts;

  const ownerInfo = await fetchOwnerInfo(supabase, businessId);
  if (!ownerInfo) return;

  const { ownerEmail, notifyEmail } = ownerInfo;
  const cc = countryCode || 'NG';
  const formattedTotal = formatCurrency(estimatedSubtotal, cc);
  const dashboardUrl = `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/dashboard/orders/quotes`;

  if (notifyEmail && ownerEmail) {
    const itemLines = items.map(i => `${i.name} x${i.quantity}`).join(', ');
    let customHtml = '';
    if (customOrderData) {
      customHtml += '<h3>Custom Order Details</h3>';
      if (customOrderData.style_photo_url && /^https:\/\//i.test(String(customOrderData.style_photo_url))) {
        customHtml += `<p><strong>Style Photo:</strong> <a href="${esc(String(customOrderData.style_photo_url))}">View Photo</a></p>`;
      }
      if (customOrderData.measurements && Object.keys(customOrderData.measurements).length > 0) {
        customHtml += '<p><strong>Measurements:</strong></p><ul>';
        for (const [field, value] of Object.entries(customOrderData.measurements)) {
          customHtml += `<li>${escText(field)}: ${escText(value)}</li>`;
        }
        customHtml += '</ul>';
      }
      if (customOrderData.design_notes) {
        customHtml += `<p><strong>Design Notes:</strong> ${escText(customOrderData.design_notes)}</p>`;
      }
      if (customOrderData.deadline) {
        customHtml += `<p><strong>Deadline:</strong> ${escText(customOrderData.deadline)}</p>`;
      }
    }
    sendEmail({
      to: ownerEmail,
      subject: `New ${customOrderData ? 'Custom Order' : 'Price'} Request from ${customerName} - ${businessName}`,
      html: wrap(`
        <h2>New ${customOrderData ? 'Custom Order' : 'Price'} Request</h2>
        <p><strong>Customer:</strong> ${escText(customerName)}</p>
        <p><strong>Items:</strong> ${escText(itemLines)}</p>
        <p><strong>Estimated Subtotal:</strong> ${formattedTotal}</p>
        ${deliveryZoneName ? `<p><strong>Delivery Zone:</strong> ${escText(deliveryZoneName)}</p>` : ''}
        ${customHtml}
        <p><a href="${dashboardUrl}">Respond to this quote in your dashboard</a></p>
      `),
    }).catch(err => logger.error('[NOTIFY-OWNER] Quote email error:', err));
  }

  // WhatsApp (#1193 F9, F12 item 10): a price request is a new inquiry. Paid template alert to
  // the owner only, sent only if the owner switched inquiries on for WhatsApp.
  if (opts.quoteId) {
    await queueMerchantAlert(supabase, {
      businessId, kind: 'new_inquiry', eventKey: `quote:${opts.quoteId}`,
      title: customOrderData ? 'New custom order request' : 'New price request',
      reference: customerName || 'A customer',
      detail: `Estimated ${formattedTotal}. Open your dashboard to respond with a price.`,
    });
  }
}

interface NotifyBookingOpts {
  supabase: SupabaseClient;
  sender: MessageSender;
  businessId: string;
  businessName: string;
  countryCode: CountryCode;
  referenceCode: string;
  customerName: string;
  date: string;
  time: string;
  quantity: number;
  quantityLabel: string;
  amount?: number;
  /** The customer's pre-booking answers, already labelled (see lib/bookings/pre-booking-answers). */
  preBookingAnswers?: PreBookingAnswerLine[];
}

export async function notifyOwnerNewBooking(opts: NotifyBookingOpts): Promise<void> {
  const { supabase, businessId, businessName, countryCode, referenceCode, customerName, date, time, quantity, quantityLabel, amount } = opts;
  const preBookingAnswers = opts.preBookingAnswers || [];

  const ownerInfo = await fetchOwnerInfo(supabase, businessId);
  if (!ownerInfo) return;

  const { ownerEmail, notifyEmail, businessMetadata } = ownerInfo;
  const notifType: NotificationType = 'new_booking';
  const cc = countryCode || 'NG';
  const dashboardUrl = `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/dashboard/reservations`;

  if (notifyEmail && ownerEmail && shouldNotify(businessMetadata, notifType, 'email') && !await hasMerchantNotificationIntent(supabase, { businessId, channel: 'email', address: ownerEmail, event: 'booking', reference: referenceCode }) && !await hasMerchantNotificationIntent(supabase, { businessId, channel: 'email', address: ownerEmail, event: 'appointment', reference: referenceCode })) {
    const { subject, html } = newBookingOwnerEmail({
      businessName,
      referenceCode,
      customerName,
      date,
      time,
      quantity,
      quantityLabel,
      amount: amount ? formatCurrency(amount, cc) : undefined,
      preBookingAnswers,
      dashboardUrl,
    });
    sendEmail({ to: ownerEmail, subject, html }).catch(err =>
      logger.error('[NOTIFY-OWNER] Booking email error:', err),
    );
  }

  // WhatsApp: the #511 queue captures this event from the database and sends the approved
  // utility template to the owner's confirmed number and extra recipients (#1193 Q9 = A, F9, F31).
}

// ── Ticket Sale ──

interface NotifyTicketSaleOpts {
  supabase: SupabaseClient;
  sender: MessageSender;
  businessId: string;
  businessName: string;
  countryCode: CountryCode;
  referenceCode: string;
  customerName: string;
  eventName: string;
  quantity: number;
  ticketTypeName?: string;
  totalAmount: number;
}

export async function notifyOwnerNewTicketSale(opts: NotifyTicketSaleOpts): Promise<void> {
  const { supabase, businessId, businessName, countryCode, referenceCode, customerName, eventName, quantity, ticketTypeName, totalAmount } = opts;

  const ownerInfo = await fetchOwnerInfo(supabase, businessId);
  if (!ownerInfo) return;

  const { ownerEmail, notifyEmail } = ownerInfo;
  const cc = countryCode || 'NG';
  const formattedTotal = formatCurrency(totalAmount, cc);
  const dashboardUrl = `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/dashboard/tickets`;
  const ticketLabel = ticketTypeName ? `${quantity}x ${ticketTypeName}` : `${quantity} ticket${quantity > 1 ? 's' : ''}`;

  // Send email (if enabled)
  if (notifyEmail && ownerEmail) {
    sendEmail({
      to: ownerEmail,
      subject: `New Ticket Sale - ${eventName} - ${businessName}`,
      html: wrap(`
        <h2>New Ticket Sale!</h2>
        <p><strong>Event:</strong> ${escText(eventName)}</p>
        <p><strong>Customer:</strong> ${escText(customerName)}</p>
        <p><strong>Tickets:</strong> ${escText(ticketLabel)}</p>
        <p><strong>Total:</strong> ${formattedTotal}</p>
        <p><strong>Reference:</strong> ${escText(referenceCode)}</p>
        <p><a href="${dashboardUrl}">View ticket sales in your dashboard</a></p>
      `),
    }).catch(err => logger.error('[NOTIFY-OWNER] Ticket sale email error:', err));
  }

  // WhatsApp: the #511 queue captures this event from the database and sends the approved
  // utility template to the owner's confirmed number and extra recipients (#1193 Q9 = A, F9, F31).
}

// ── Donation ──

interface NotifyDonationOpts {
  paymentId?: string;
  supabase: SupabaseClient;
  sender: MessageSender;
  businessId: string;
  businessName: string;
  countryCode: CountryCode;
  referenceCode: string;
  donorName: string | null;
  amount: number;
  campaignTitle?: string;
}

export async function notifyOwnerNewDonation(opts: NotifyDonationOpts): Promise<void> {
  const { supabase, businessId, businessName, countryCode, referenceCode, donorName, amount, campaignTitle } = opts;

  const ownerInfo = await fetchOwnerInfo(supabase, businessId);
  if (!ownerInfo) return;

  const { ownerEmail, notifyEmail } = ownerInfo;
  const cc = countryCode || 'NG';
  const formattedAmount = formatCurrency(amount, cc);
  const displayName = donorName || 'Anonymous';
  const dashboardUrl = `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/dashboard/giving`;

  // Send email (if enabled)
  if (notifyEmail && ownerEmail && (!opts.paymentId || !await hasMerchantNotificationIntent(supabase, { businessId, channel: 'email', address: ownerEmail, event: 'payment', sourceTable: 'payments', sourceId: opts.paymentId }))) {
    sendEmail({
      to: ownerEmail,
      subject: `New Donation from ${displayName} - ${businessName}`,
      html: wrap(`
        <h2>New Donation!</h2>
        <p><strong>Donor:</strong> ${escText(displayName)}</p>
        <p><strong>Amount:</strong> ${formattedAmount}</p>
        ${campaignTitle ? `<p><strong>Campaign:</strong> ${escText(campaignTitle)}</p>` : ''}
        <p><strong>Reference:</strong> ${escText(referenceCode)}</p>
        <p><a href="${dashboardUrl}">View donations in your dashboard</a></p>
      `),
    }).catch(err => logger.error('[NOTIFY-OWNER] Donation email error:', err));
  }

  // WhatsApp: the #511 queue captures this event from the database and sends the approved
  // utility template to the owner's confirmed number and extra recipients (#1193 Q9 = A, F9, F31).
}

// ── Payment (tithes, fees, general) ──

interface NotifyPaymentOpts {
  paymentId?: string;
  supabase: SupabaseClient;
  sender: MessageSender;
  businessId: string;
  businessName: string;
  countryCode: CountryCode;
  referenceCode: string;
  customerName: string;
  amount: number;
  categoryName: string;
}

export async function notifyOwnerNewPayment(opts: NotifyPaymentOpts): Promise<void> {
  const { supabase, businessId, businessName, countryCode, referenceCode, customerName, amount, categoryName } = opts;

  const ownerInfo = await fetchOwnerInfo(supabase, businessId);
  if (!ownerInfo) return;

  const { ownerEmail, notifyEmail, businessMetadata } = ownerInfo;
  const notifType: NotificationType = 'payment_received';
  const cc = countryCode || 'NG';
  const formattedAmount = formatCurrency(amount, cc);
  const dashboardUrl = `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/dashboard/payments`;

  // Send email (if enabled + preference allows)
  if (notifyEmail && ownerEmail && shouldNotify(businessMetadata, notifType, 'email') && !await hasMerchantNotificationIntent(supabase, { businessId, channel: 'email', address: ownerEmail, event: 'payment', reference: referenceCode, sourceTable: 'payments', sourceId: opts.paymentId })) {
    sendEmail({
      to: ownerEmail,
      subject: `New Payment from ${customerName} - ${businessName}`,
      html: wrap(`
        <h2>New Payment!</h2>
        <p><strong>Customer:</strong> ${escText(customerName)}</p>
        <p><strong>Amount:</strong> ${formattedAmount}</p>
        <p><strong>Category:</strong> ${escText(categoryName)}</p>
        <p><strong>Reference:</strong> ${escText(referenceCode)}</p>
        <p><a href="${dashboardUrl}">View payments in your dashboard</a></p>
      `),
    }).catch(err => logger.error('[NOTIFY-OWNER] Payment email error:', err));
  }

  // WhatsApp: the #511 queue captures this event from the database and sends the approved
  // utility template to the owner's confirmed number and extra recipients (#1193 Q9 = A, F9, F31).
}

// ── Invoice Payment ──

interface NotifyInvoicePaymentOpts {
  paymentId?: string;
  supabase: SupabaseClient;
  sender: MessageSender;
  businessId: string;
  businessName: string;
  countryCode: CountryCode;
  referenceCode: string;
  customerName: string;
  amount: number;
  invoiceNumber: string;
}

export async function notifyOwnerNewInvoicePayment(opts: NotifyInvoicePaymentOpts): Promise<void> {
  const { supabase, businessId, businessName, countryCode, referenceCode, customerName, amount, invoiceNumber } = opts;

  const ownerInfo = await fetchOwnerInfo(supabase, businessId);
  if (!ownerInfo) return;

  const { ownerEmail, notifyEmail } = ownerInfo;
  const cc = countryCode || 'NG';
  const formattedAmount = formatCurrency(amount, cc);
  const dashboardUrl = `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/dashboard/invoices`;

  // Send email (if enabled)
  if (notifyEmail && ownerEmail && (!opts.paymentId || !await hasMerchantNotificationIntent(supabase, { businessId, channel: 'email', address: ownerEmail, event: 'payment', sourceTable: 'payments', sourceId: opts.paymentId }))) {
    sendEmail({
      to: ownerEmail,
      subject: `Invoice ${invoiceNumber} Paid - ${businessName}`,
      html: wrap(`
        <h2>Invoice Paid!</h2>
        <p><strong>Customer:</strong> ${escText(customerName)}</p>
        <p><strong>Amount:</strong> ${formattedAmount}</p>
        <p><strong>Invoice:</strong> ${escText(invoiceNumber)}</p>
        <p><strong>Reference:</strong> ${escText(referenceCode)}</p>
        <p><a href="${dashboardUrl}">View invoices in your dashboard</a></p>
      `),
    }).catch(err => logger.error('[NOTIFY-OWNER] Invoice payment email error:', err));
  }

  // WhatsApp: the #511 queue captures this event from the database and sends the approved
  // utility template to the owner's confirmed number and extra recipients (#1193 Q9 = A, F9, F31).
}

// ── Queue Check-in ──

interface NotifyQueueCheckinOpts {
  supabase: SupabaseClient;
  sender: MessageSender;
  businessId: string;
  businessName: string;
  customerName: string;
  queueNumber: number;
  /** queue_entries.id: one check-in alert per entry (#1193 F31). */
  entryId?: string;
}

export async function notifyOwnerNewQueueCheckin(opts: NotifyQueueCheckinOpts): Promise<void> {
  const { supabase, businessId, businessName, customerName, queueNumber } = opts;

  const ownerInfo = await fetchOwnerInfo(supabase, businessId);
  if (!ownerInfo) return;

  const { ownerEmail, notifyEmail } = ownerInfo;
  const dashboardUrl = `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/dashboard/queue`;

  // Send email (if enabled)
  if (notifyEmail && ownerEmail) {
    sendEmail({
      to: ownerEmail,
      subject: `New Queue Check-in #${queueNumber} - ${businessName}`,
      html: wrap(`
        <h2>New Queue Check-in!</h2>
        <p><strong>Customer:</strong> ${escText(customerName)}</p>
        <p><strong>Queue Number:</strong> #${queueNumber}</p>
        <p><a href="${dashboardUrl}">Manage queue in your dashboard</a></p>
      `),
    }).catch(err => logger.error('[NOTIFY-OWNER] Queue checkin email error:', err));
  }

  // WhatsApp (#1193 F9, F12 item 10): paid template alert to the owner only, sent only if the
  // owner switched queue check-ins on for WhatsApp.
  if (opts.entryId) {
    await queueMerchantAlert(supabase, {
      businessId, kind: 'new_queue_checkin', eventKey: `queue:${opts.entryId}`,
      title: 'New queue check-in', reference: `#${queueNumber}`,
      detail: `${customerName || 'A customer'} checked in. Open your dashboard to manage the queue.`,
    });
  }
}

/**
 * Generic owner notification — sends email + WhatsApp (if enabled).
 * For activities that don't have a dedicated notifyOwner* function.
 * Fire-and-forget pattern — never throws.
 */
export async function notifyOwnerGeneric(opts: {
  supabase: SupabaseClient;
  sender?: MessageSender;
  businessId: string;
  subject: string;
  emailHtml: string;
  /** Kept for callers; no longer sent (free-form WhatsApp owner alerts were removed, #1193 F29). */
  whatsappText: string;
  whatsappAlert?: Omit<InlineMerchantAlert, 'businessId'>;
}): Promise<void> {
  try {
    const info = await fetchOwnerInfo(opts.supabase, opts.businessId);
    if (!info) return;

    // Email
    if (info.notifyEmail && info.ownerEmail) {
      sendEmail({ to: info.ownerEmail, subject: opts.subject, html: wrap(opts.emailHtml) }).catch(err =>
        logger.error('[NOTIFY-OWNER] Generic email error:', err),
      );
    }

    // WhatsApp (#1193 F9, F12): only events on the approved list get a paid template alert
    // (today: refund requests). Other generic notices are email only; never free text (F29).
    if (opts.whatsappAlert) {
      await queueMerchantAlert(opts.supabase, { businessId: opts.businessId, ...opts.whatsappAlert });
    }
  } catch (err) {
    logger.error('[NOTIFY-OWNER] Generic notify error:', err);
  }
}
