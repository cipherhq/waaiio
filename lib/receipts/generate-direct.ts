import { createServiceClient } from '@/lib/supabase/service';
import { generateReceiptPdf, generateHistoryPdf, generateAnnualStatementPdf } from '@/lib/pdf/receipt-generator';
import type { HistoryRow, ReceiptLineItem } from '@/lib/pdf/receipt-generator';
import { getEntityBalance } from '@/lib/payments/entity-balance';
import { loadTicketLine, ORDER_ITEMS_SELECT, toOrderLineItems, loadEntityReceiptTax } from '@/lib/receipts/line-items';
import { type CountryCode, type SubscriptionTier } from '@/lib/constants';
import { isBusinessWhiteLabel } from '@/lib/whitelabel';
import { logger } from '@/lib/logger';
import type { ReceiptTaxSource } from '@/lib/tax/receipt';
import { buildReceiptTax } from '@/lib/tax/receipt';

/**
 * Generate a receipt/history/annual PDF directly (no HTTP self-fetch).
 * Used by bot.service.ts and capability-selection.flow.ts.
 */
export async function generateDocumentDirect(
  userId: string,
  type: 'receipt' | 'history' | 'annual',
  phone: string,
  year?: number,
): Promise<{ url: string; filename: string } | null> {
  try {
    const supabase = createServiceClient();

    const { data: profile } = await supabase
      .from('profiles')
      .select('id, first_name, last_name, phone')
      .eq('id', userId)
      .single();

    if (!profile) return null;

    const customerName = [profile.first_name, profile.last_name].filter(Boolean).join(' ') || 'Customer';
    const customerPhone = profile.phone || phone;

    let pdfBuffer: Buffer;
    let docType: 'receipt' | 'history' | 'annual' = type;

    if (type === 'receipt') {
      const result = await buildReceipt(supabase, userId, customerName, customerPhone);
      if (!result) return null;
      pdfBuffer = result;
    } else if (type === 'history') {
      const result = await buildHistory(supabase, userId, customerName, customerPhone);
      if (!result) return null;
      pdfBuffer = result;
    } else {
      const targetYear = year || new Date().getFullYear() - 1;
      const result = await buildAnnual(supabase, userId, customerName, customerPhone, targetYear);
      if (!result) return null;
      pdfBuffer = result;
    }

    // Upload and sign
    const uuid = crypto.randomUUID();
    const filePath = `receipts/${userId}/${uuid}.pdf`;
    const filenameMap = { receipt: `receipt-${uuid.slice(0, 8)}.pdf`, history: `history-${uuid.slice(0, 8)}.pdf`, annual: `annual-statement-${uuid.slice(0, 8)}.pdf` };
    const filename = filenameMap[docType];

    const { error: uploadError } = await supabase.storage
      .from('customer-reports')
      .upload(filePath, pdfBuffer, { contentType: 'application/pdf', upsert: false });

    if (uploadError) {
      logger.error('[RECEIPTS] Upload error:', uploadError);
      return null;
    }

    const { data: signedUrlData, error: signError } = await supabase.storage
      .from('customer-reports')
      .createSignedUrl(filePath, 3600);

    if (signError || !signedUrlData?.signedUrl) {
      logger.error('[RECEIPTS] Signed URL error:', signError);
      return null;
    }

    return { url: signedUrlData.signedUrl, filename };
  } catch (err) {
    logger.error('[RECEIPTS] generateDocumentDirect error:', err);
    return null;
  }
}

async function buildReceipt(
  supabase: ReturnType<typeof createServiceClient>,
  userId: string,
  customerName: string,
  customerPhone: string,
): Promise<Buffer | null> {
  // Normalize phone for donation lookup (handle +xxx and xxx formats)
  const phoneVariants = customerPhone.startsWith('+')
    ? [customerPhone, customerPhone.slice(1)]
    : [customerPhone, `+${customerPhone}`];

  const [bookingRes, bookingByPhoneRes, chargeRes, paymentRes, orderRes, donationRes, invoiceRes] = await Promise.all([
    // #889: a pending booking is unpaid, so it never becomes a "receipt".
    supabase.from('bookings')
      .select('id, business_id, tax_snapshot, reference_code, date, status, total_amount, quantity, event_id, guest_name, created_at, services(name), businesses(name, country_code, subscription_tier, is_whitelabel, logo_url)')
      .eq('user_id', userId).in('status', ['completed', 'confirmed'])
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
    // Fallback: find by guest_phone (bot bookings may not link user_id correctly)
    supabase.from('bookings')
      .select('id, business_id, tax_snapshot, reference_code, date, status, total_amount, quantity, event_id, guest_name, created_at, services(name), businesses(name, country_code, subscription_tier, is_whitelabel, logo_url)')
      .or(`guest_phone.eq.${phoneVariants[0]},guest_phone.eq.${phoneVariants[1]}`)
      .in('status', ['completed', 'confirmed'])
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
    supabase.from('subscription_charges')
      // #889: subscription_charges has no reference_code (the select always failed); gateway_reference is the ref.
      .select('id, gateway_reference, amount, currency, status, created_at, businesses:business_id(name, country_code, subscription_tier, is_whitelabel, logo_url)')
      .eq('user_id', userId).eq('status', 'success')
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
    supabase.from('payments')
      .select('id, business_id, tax_allocation, gateway_reference, amount, currency, status, created_at, booking_id, order_id, invoice_id, businesses:business_id(name, country_code, subscription_tier, is_whitelabel, logo_url)')
      .eq('user_id', userId).eq('status', 'success').eq('dva_sale_visible', true)
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
    supabase.from('orders')
      .select(`id, business_id, tax_snapshot, reference_code, status, total_amount, created_at, businesses:business_id(name, country_code, subscription_tier, is_whitelabel, logo_url), ${ORDER_ITEMS_SELECT}`)
      .eq('user_id', userId).in('status', ['confirmed', 'processing', 'ready', 'delivered'])
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
    supabase.from('campaign_donations')
      // #889: the campaign column is title (name does not exist, so this query always failed).
      .select('id, reference_code, amount, currency, status, created_at, donor_name, campaigns:campaign_id(title, businesses:business_id(name, country_code, subscription_tier, is_whitelabel, logo_url))')
      .in('donor_phone', phoneVariants)
      .eq('status', 'success')
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
    supabase.from('invoices')
      .select('id, business_id, tax_snapshot, invoice_number, currency, total_amount, status, paid_at, created_at, customer_name, businesses:business_id(name, country_code, subscription_tier, is_whitelabel, logo_url)')
      .eq('customer_phone', customerPhone).eq('status', 'paid')
      .order('paid_at', { ascending: false }).limit(1).maybeSingle(),
  ]);

  const recentBooking = bookingRes.data;
  const recentBookingByPhone = bookingByPhoneRes.data;
  const recentCharge = chargeRes.data;
  const recentPayment = paymentRes.data;
  const recentOrder = orderRes.data;
  const recentDonation = donationRes.data;
  const recentInvoice = invoiceRes.data;

  // Log errors for debugging (non-blocking)
  if (bookingRes.error) logger.warn('[RECEIPTS] Booking query error:', bookingRes.error.message);
  if (bookingByPhoneRes.error) logger.warn('[RECEIPTS] Booking by phone query error:', bookingByPhoneRes.error.message);
  if (chargeRes.error) logger.warn('[RECEIPTS] Charge query error:', chargeRes.error.message);
  if (paymentRes.error) logger.warn('[RECEIPTS] Payment query error:', paymentRes.error.message);
  if (orderRes.error) logger.warn('[RECEIPTS] Order query error:', orderRes.error.message);
  if (donationRes.error) logger.warn('[RECEIPTS] Donation query error:', donationRes.error.message);

  type Candidate = { source: string; date: Date; data: any };
  const candidates: Candidate[] = [];
  if (recentBooking) candidates.push({ source: 'booking', date: new Date(recentBooking.created_at), data: recentBooking });
  if (recentBookingByPhone && recentBookingByPhone.id !== recentBooking?.id) candidates.push({ source: 'booking', date: new Date(recentBookingByPhone.created_at), data: recentBookingByPhone });
  if (recentCharge) candidates.push({ source: 'charge', date: new Date(recentCharge.created_at), data: recentCharge });
  if (recentPayment) candidates.push({ source: 'payment', date: new Date(recentPayment.created_at), data: recentPayment });
  if (recentOrder) candidates.push({ source: 'order', date: new Date(recentOrder.created_at), data: recentOrder });
  if (recentInvoice) candidates.push({ source: 'invoice', date: new Date(recentInvoice.paid_at || recentInvoice.created_at), data: recentInvoice });
  if (recentDonation) candidates.push({ source: 'donation', date: new Date(recentDonation.created_at), data: recentDonation });

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.date.getTime() - a.date.getTime());
  const best = candidates[0];
  const d = best.data;
  // For donations, business is nested under campaigns.businesses
  const biz = best.source === 'donation'
    ? (d.campaigns as any)?.businesses as { name: string; country_code?: string; subscription_tier?: string; is_whitelabel?: boolean | null; logo_url?: string } | null
    : d.businesses as { name: string; country_code?: string; subscription_tier?: string; is_whitelabel?: boolean | null; logo_url?: string } | null;
  const svc = d.services as { name: string } | null;
  const cc = (biz?.country_code || 'NG') as CountryCode;

  let serviceName = svc?.name || (best.source === 'charge' ? 'Subscription' : best.source === 'order' ? 'Order' : best.source === 'invoice' ? 'Invoice' : best.source === 'donation' ? ((d.campaigns as any)?.title || 'Donation') : 'Payment');
  // #889 (Owner decision 2026-11-11): the name the buyer gave comes first, then the account name.
  let buyerName: string | null = d.guest_name || d.donor_name || d.customer_name || null;
  let taxSnapshot = d.tax_snapshot;
  let taxSource: ReceiptTaxSource | undefined;
  if (best.source === 'payment' && (d.booking_id || d.order_id || d.invoice_id)) {
    const table = d.booking_id ? 'bookings' : d.order_id ? 'orders' : 'invoices';
    const linkedId = d.booking_id || d.order_id || d.invoice_id;
    let query = supabase.from(table).select(table === 'bookings' ? 'business_id, tax_snapshot, guest_name, services(name)' : 'business_id, tax_snapshot').eq('id', linkedId);
    if (d.business_id) query = query.eq('business_id', d.business_id);
    const { data: linked, error } = await query.single();
    if (error && d.tax_allocation != null) throw new Error('Unable to load original payment tax terms');
    if (linked) {
      const booking = linked as unknown as { guest_name?: string; services?: { name: string } | null; business_id?: string; tax_snapshot?: ReceiptTaxSource['snapshot'] };
      if (booking.services?.name) serviceName = booking.services.name;
      buyerName = buyerName || booking.guest_name || null;
      if (booking.tax_snapshot != null) {
        if (!d.business_id || booking.business_id !== d.business_id) throw new Error('Payment tax business does not match');
        taxSnapshot = booking.tax_snapshot;
      }
    }
  }

  // #889: what was bought, and for a part-paid booking what was paid and what is still owed.
  let amount = d.total_amount || d.amount || 0;
  let items: ReceiptLineItem[] = [];
  let totalDue: number | undefined;
  let balanceDue: number | undefined;
  if (best.source === 'order') items = toOrderLineItems(d.order_items);
  if (best.source === 'order' && taxSnapshot != null) {
    const total = Number(d.total_amount || 0);
    const balance = await getEntityBalance(supabase, { orderId: d.id, totalAmount: total });
    if (balance && balance.balanceDue > 0 && balance.netPaid > 0) {
      amount = balance.netPaid; totalDue = total; balanceDue = balance.balanceDue;
    }
  }
  if (best.source === 'booking') {
    if (d.event_id) {
      const ticket = await loadTicketLine(supabase, d);
      if (ticket.eventName) serviceName = ticket.eventName;
      items = ticket.items;
    }
    const total = Number(d.total_amount || 0);
    if (total > 0) {
      const balance = await getEntityBalance(supabase, { bookingId: d.id, totalAmount: total });
      // Nothing paid online yet (walk-in, pay at venue): print as before, without deposit lines.
      if (balance && balance.balanceDue > 0 && balance.netPaid > 0) {
        amount = balance.netPaid;
        totalDue = total;
        balanceDue = balance.balanceDue;
      }
    }
  }

  if (taxSnapshot != null) {
    if (d.currency && d.currency !== taxSnapshot.currency) throw new Error('Receipt currency does not match original tax snapshot');
    if (best.source === 'payment') {
      taxSource = { snapshot: taxSnapshot, ...(d.tax_allocation == null ? {} : { allocations: [d.tax_allocation] }) };
    } else if (best.source === 'booking' || best.source === 'order' || best.source === 'invoice') {
      taxSource = await loadEntityReceiptTax(supabase, { snapshot: taxSnapshot, businessId: d.business_id, entityId: d.id,
        entityColumn: best.source === 'booking' ? 'booking_id' : best.source === 'order' ? 'order_id' : 'invoice_id', paidAmount: Number(amount) });
    }
    if (taxSource) {
      items = buildReceiptTax(taxSource, Number(amount)).items;
      serviceName = items.length === 1 ? items[0].name : 'Purchase';
    }
  } else if (d.tax_allocation != null) {
    throw new Error('Original sale tax snapshot is missing');
  }

  const tier = (biz?.subscription_tier || 'free') as SubscriptionTier;
  return await generateReceiptPdf({
    businessName: biz?.name || 'Business',
    referenceCode: d.reference_code || d.gateway_reference || d.invoice_number || '-',
    date: d.date || d.created_at,
    serviceName,
    amount,
    paymentStatus: d.status,
    customerName: buyerName || customerName,
    customerPhone,
    countryCode: cc,
    whitelabel: isBusinessWhiteLabel(tier, biz?.is_whitelabel),
    logoUrl: biz?.logo_url || undefined,
    // #889: the payment's own currency where the row records it; otherwise the business country.
    currencyCode: d.currency || undefined,
    items,
    tax: taxSource,
    totalDue,
    balanceDue,
  });
}

async function buildHistory(
  supabase: ReturnType<typeof createServiceClient>,
  userId: string,
  customerName: string,
  customerPhone: string,
): Promise<Buffer | null> {
  // Normalize phone for donation lookup
  const histPhoneVariants = customerPhone.startsWith('+')
    ? [customerPhone, customerPhone.slice(1)]
    : [customerPhone, `+${customerPhone}`];

  const [{ data: bookings }, { data: charges }, { data: payments }, { data: invoices }, { data: orders }, { data: donations }] = await Promise.all([
    supabase.from('bookings')
      .select('id, reference_code, date, status, total_amount, created_at, services(name), businesses(name, country_code)')
      .eq('user_id', userId).in('status', ['completed', 'confirmed', 'pending'])
      .order('created_at', { ascending: false }).limit(50),
    supabase.from('subscription_charges')
      .select('reference_code, amount, status, created_at, services(name), businesses(name, country_code)')
      .eq('user_id', userId).eq('status', 'success')
      .order('created_at', { ascending: false }).limit(50),
    supabase.from('payments')
      .select('gateway_reference, amount, status, created_at, booking_id, businesses:business_id(name, country_code)')
      .eq('user_id', userId).eq('status', 'success').eq('dva_sale_visible', true)
      .order('created_at', { ascending: false }).limit(50),
    supabase.from('invoices')
      .select('invoice_number, total_amount, status, paid_at, created_at, businesses:business_id(name, country_code)')
      .eq('customer_phone', customerPhone).eq('status', 'paid')
      .order('paid_at', { ascending: false }).limit(50),
    supabase.from('orders')
      .select('reference_code, total_amount, status, created_at, businesses:business_id(name, country_code)')
      .eq('user_id', userId).in('status', ['confirmed', 'processing', 'ready', 'delivered'])
      .order('created_at', { ascending: false }).limit(50),
    supabase.from('campaign_donations')
      .select('reference_code, amount, status, created_at, campaigns:campaign_id(name, businesses:business_id(name, country_code))')
      .in('donor_phone', histPhoneVariants)
      .eq('status', 'success')
      .order('created_at', { ascending: false }).limit(50),
  ]);

  const rows: HistoryRow[] = [];
  let countryCode: CountryCode = 'NG';
  const bookingIds = new Set<string>();

  if (bookings) for (const b of bookings) {
    const biz = b.businesses as unknown as { name: string; country_code?: string } | null;
    const svc = b.services as unknown as { name: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    bookingIds.add((b as any).id);
    rows.push({ date: b.date || b.created_at, serviceName: svc?.name || 'Service', businessName: biz?.name || 'Business', referenceCode: b.reference_code || '-', amount: b.total_amount || 0, status: b.status });
  }
  if (orders) for (const o of orders) {
    const biz = o.businesses as unknown as { name: string; country_code?: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    rows.push({ date: o.created_at, serviceName: 'Order', businessName: biz?.name || 'Business', referenceCode: o.reference_code || '-', amount: o.total_amount || 0, status: o.status });
  }
  if (charges) for (const c of charges) {
    const biz = c.businesses as unknown as { name: string; country_code?: string } | null;
    const svc = c.services as unknown as { name: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    rows.push({ date: c.created_at, serviceName: svc?.name || 'Subscription', businessName: biz?.name || 'Business', referenceCode: c.reference_code || '-', amount: c.amount || 0, status: c.status });
  }
  if (payments) for (const p of payments) {
    if (p.booking_id && bookingIds.has(p.booking_id)) continue;
    const biz = p.businesses as unknown as { name: string; country_code?: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    rows.push({ date: p.created_at, serviceName: 'Payment', businessName: biz?.name || 'Business', referenceCode: p.gateway_reference || '-', amount: p.amount || 0, status: p.status });
  }
  if (invoices) for (const inv of invoices) {
    const biz = inv.businesses as unknown as { name: string; country_code?: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    rows.push({ date: inv.paid_at || inv.created_at, serviceName: 'Invoice', businessName: biz?.name || 'Business', referenceCode: inv.invoice_number || '-', amount: inv.total_amount || 0, status: inv.status });
  }
  if (donations) for (const don of donations) {
    const camp = don.campaigns as unknown as { name: string; businesses: { name: string; country_code?: string } | null } | null;
    const biz = camp?.businesses;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    rows.push({ date: don.created_at, serviceName: camp?.name || 'Donation', businessName: biz?.name || 'Business', referenceCode: don.reference_code || '-', amount: don.amount || 0, status: don.status });
  }

  if (rows.length === 0) return null;
  rows.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  return await generateHistoryPdf({ customerName, customerPhone, countryCode, rows: rows.slice(0, 50) });
}

async function buildAnnual(
  supabase: ReturnType<typeof createServiceClient>,
  userId: string,
  customerName: string,
  customerPhone: string,
  year: number,
): Promise<Buffer | null> {
  const startDate = `${year}-01-01`;
  const endDate = `${year}-12-31`;

  // Normalize phone for donation lookup
  const annualPhoneVariants = customerPhone.startsWith('+')
    ? [customerPhone, customerPhone.slice(1)]
    : [customerPhone, `+${customerPhone}`];

  const [{ data: bookings }, { data: charges }, { data: payments }, { data: invoices }, { data: orders }, { data: donations }] = await Promise.all([
    supabase.from('bookings')
      .select('id, reference_code, date, status, total_amount, created_at, services(name), businesses(name, country_code)')
      .eq('user_id', userId).in('status', ['completed', 'confirmed'])
      .gte('created_at', `${startDate}T00:00:00`).lte('created_at', `${endDate}T23:59:59`)
      .order('created_at', { ascending: true }).limit(200),
    supabase.from('subscription_charges')
      .select('reference_code, amount, status, created_at, services(name), businesses(name, country_code)')
      .eq('user_id', userId).eq('status', 'success')
      .gte('created_at', `${startDate}T00:00:00`).lte('created_at', `${endDate}T23:59:59`)
      .order('created_at', { ascending: true }).limit(200),
    supabase.from('payments')
      .select('gateway_reference, amount, status, created_at, booking_id, businesses:business_id(name, country_code)')
      .eq('user_id', userId).eq('status', 'success').eq('dva_sale_visible', true)
      .gte('created_at', `${startDate}T00:00:00`).lte('created_at', `${endDate}T23:59:59`)
      .order('created_at', { ascending: true }).limit(200),
    supabase.from('invoices')
      .select('invoice_number, total_amount, status, paid_at, created_at, businesses:business_id(name, country_code)')
      .eq('customer_phone', customerPhone).eq('status', 'paid')
      .gte('paid_at', `${startDate}T00:00:00`).lte('paid_at', `${endDate}T23:59:59`)
      .order('paid_at', { ascending: true }).limit(200),
    supabase.from('orders')
      .select('reference_code, total_amount, status, created_at, businesses:business_id(name, country_code)')
      .eq('user_id', userId).in('status', ['confirmed', 'processing', 'ready', 'delivered'])
      .gte('created_at', `${startDate}T00:00:00`).lte('created_at', `${endDate}T23:59:59`)
      .order('created_at', { ascending: true }).limit(200),
    supabase.from('campaign_donations')
      .select('reference_code, amount, status, created_at, campaigns:campaign_id(name, businesses:business_id(name, country_code))')
      .in('donor_phone', annualPhoneVariants)
      .eq('status', 'success')
      .gte('created_at', `${startDate}T00:00:00`).lte('created_at', `${endDate}T23:59:59`)
      .order('created_at', { ascending: true }).limit(200),
  ]);

  const rows: HistoryRow[] = [];
  let countryCode: CountryCode = 'NG';
  let businessName: string | undefined;
  const annualBookingIds = new Set<string>();

  if (bookings) for (const b of bookings) {
    const biz = b.businesses as unknown as { name: string; country_code?: string } | null;
    const svc = b.services as unknown as { name: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    if (biz?.name && !businessName) businessName = biz.name;
    annualBookingIds.add((b as any).id);
    rows.push({ date: b.date || b.created_at, serviceName: svc?.name || 'Service', businessName: biz?.name || 'Business', referenceCode: b.reference_code || '-', amount: b.total_amount || 0, status: b.status });
  }
  if (orders) for (const o of orders) {
    const biz = o.businesses as unknown as { name: string; country_code?: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    if (biz?.name && !businessName) businessName = biz.name;
    rows.push({ date: o.created_at, serviceName: 'Order', businessName: biz?.name || 'Business', referenceCode: o.reference_code || '-', amount: o.total_amount || 0, status: o.status });
  }
  if (charges) for (const c of charges) {
    const biz = c.businesses as unknown as { name: string; country_code?: string } | null;
    const svc = c.services as unknown as { name: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    if (biz?.name && !businessName) businessName = biz.name;
    rows.push({ date: c.created_at, serviceName: svc?.name || 'Subscription', businessName: biz?.name || 'Business', referenceCode: c.reference_code || '-', amount: c.amount || 0, status: c.status });
  }
  if (payments) for (const p of payments) {
    if (p.booking_id && annualBookingIds.has(p.booking_id)) continue;
    const biz = p.businesses as unknown as { name: string; country_code?: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    if (biz?.name && !businessName) businessName = biz.name;
    rows.push({ date: p.created_at, serviceName: 'Payment', businessName: biz?.name || 'Business', referenceCode: p.gateway_reference || '-', amount: p.amount || 0, status: p.status });
  }
  if (invoices) for (const inv of invoices) {
    const biz = inv.businesses as unknown as { name: string; country_code?: string } | null;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    if (biz?.name && !businessName) businessName = biz.name;
    rows.push({ date: inv.paid_at || inv.created_at, serviceName: 'Invoice', businessName: biz?.name || 'Business', referenceCode: inv.invoice_number || '-', amount: inv.total_amount || 0, status: inv.status });
  }
  if (donations) for (const don of donations) {
    const camp = don.campaigns as unknown as { name: string; businesses: { name: string; country_code?: string } | null } | null;
    const biz = camp?.businesses;
    if (biz?.country_code) countryCode = biz.country_code as CountryCode;
    if (biz?.name && !businessName) businessName = biz.name;
    rows.push({ date: don.created_at, serviceName: camp?.name || 'Donation', businessName: biz?.name || 'Business', referenceCode: don.reference_code || '-', amount: don.amount || 0, status: don.status });
  }

  if (rows.length === 0) return null;
  rows.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

  return await generateAnnualStatementPdf({ customerName, customerPhone, countryCode, year, businessName, rows });
}
