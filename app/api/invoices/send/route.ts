import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { authorizedInvoiceDocumentSender, invoiceSendable, invoiceTokenValid, sendInvoiceNotice } from '@/lib/channels/invoice-template';
import { canonicalPublicOrigin } from '@/lib/url';
import { sendEmail } from '@/lib/email/client';
import { invoiceEmail } from '@/lib/email/templates';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { formatDisplayDate } from '@/lib/bot/format-date';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { generateInvoicePdf, type InvoicePdfData } from '@/lib/pdf/invoice-pdf-generator';
import { type CountryCode, type SubscriptionTier } from '@/lib/constants';
import { isBusinessWhiteLabel } from '@/lib/whitelabel';
import { loadPlatformSettings } from '@/lib/platformSettings';

function generateToken(): string {
  const tokenBytes = new Uint8Array(48);
  crypto.getRandomValues(tokenBytes);
  return Array.from(tokenBytes, b =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[b % 62]
  ).join('');
}

function formatAmount(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
  } catch {
    return `${currency} ${amount.toLocaleString()}`;
  }
}

export async function POST(request: NextRequest) {
  const rl = await rateLimitResponseAsync(getRateLimitKey(request, 'invoice-send'), 20, 60_000);
  if (rl) return rl;

  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const { invoice_id, channel } = body;

    if (!invoice_id) {
      return NextResponse.json({ error: 'invoice_id is required' }, { status: 400 });
    }

    const sendVia = channel ?? 'whatsapp';
    if (sendVia !== 'whatsapp' && sendVia !== 'email') {
      return NextResponse.json({ error: 'channel must be whatsapp or email' }, { status: 400 });
    }

    // Fetch invoice with items
    const { data: loadedInvoice } = await supabase
      .from('invoices')
      .select('*, invoice_items(*)')
      .eq('id', invoice_id)
      .single();

    let invoice = loadedInvoice;
    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }
    // ── Capability enforcement: invoice/create_new ──
    const service = createServiceClient();
    const guard = await requireCapability(supabase, service, {
      businessId: invoice.business_id, userId: user.id, capability: 'invoice', action: 'create_new',
    });
    if (!guard.allowed) {
      return NextResponse.json(guard.denial, { status: guard.status });
    }
    if (!invoiceSendable(invoice.status)) {
      return NextResponse.json({ error: 'This invoice is no longer eligible to send.' }, { status: 409 });
    }

    // Get business details
    const { data: biz } = await service
      .from('businesses')
      .select('id, name, owner_id, country_code, logo_url, subscription_tier, is_whitelabel')
      .eq('id', invoice.business_id)
      .single();

    if (!biz) return NextResponse.json({ error: 'Business data unavailable' }, { status: 500 });

    // Check conversation limit before sending WhatsApp
    const { checkConversationLimit } = await import('@/lib/bot/conversation-guard');
    const convLimit = await checkConversationLimit(service, invoice.business_id);
    if (!convLimit.allowed) {
      return NextResponse.json({ error: `Monthly conversation limit reached (${convLimit.used}/${convLimit.limit}). Upgrade for more.` }, { status: 403 });
    }
    const appUrl = sendVia === 'whatsapp' ? canonicalPublicOrigin() : (process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com');
    const settings = await loadPlatformSettings({ useServiceClient: true });

    // Pin the reviewed tax terms before any provider call. Failed or uncertain
    // delivery remains retryable without falsely changing draft status to sent.
    const { data: frozenInvoice, error: freezeError } = await service.rpc('freeze_invoice_tax_terms_980', {
      p_business_id: invoice.business_id, p_invoice_id: invoice.id,
      p_expected_snapshot: body.expected_tax_snapshot ?? null,
    });
    if (freezeError || !frozenInvoice) {
      return NextResponse.json({ error: 'Invoice terms changed. Refresh and review the saved totals before sending.' }, { status: 409 });
    }
    invoice = frozenInvoice;
    if (!invoiceSendable(invoice.status)) {
      return NextResponse.json({ error: 'This invoice is no longer eligible to send.' }, { status: 409 });
    }

    const sendStartedAt = Date.now();
    const previousToken = invoice.token ?? null;
    const previousExpiry = invoice.token_expires_at ?? null;
    const existingTokenIsUsable = typeof previousToken === 'string' && previousToken.length > 0
      && (!previousExpiry || Date.parse(previousExpiry) > sendStartedAt);
    // Preserve existing live links. When replacing an expired/missing token, only one concurrent preparation wins.
    const token = existingTokenIsUsable ? previousToken : generateToken();
    if (sendVia === 'whatsapp' && !invoiceTokenValid(token)) {
      return NextResponse.json({ error: 'The existing invoice link cannot be sent safely. Please contact support.' }, { status: 409 });
    }
    // Resending the same valid token extends its expiry under the existing invoice settings.
    // Compare the old token AND expiry so two simultaneous preparations cannot rotate/overwrite the winner.
    const expiresAt = new Date(sendStartedAt + settings.invoice_expiry_days * 24 * 60 * 60 * 1000).toISOString();
    const tokenUpdate = service.from('invoices').update({
      token, token_expires_at: expiresAt, sent_via: sendVia,
    }).eq('id', invoice_id).eq('business_id', invoice.business_id).eq('status', invoice.status);
    const tokenMatch = previousToken === null ? tokenUpdate.is('token', null) : tokenUpdate.eq('token', previousToken);
    const expiryMatch = previousExpiry === null ? tokenMatch.is('token_expires_at', null) : tokenMatch.eq('token_expires_at', previousExpiry);
    const { data: tokenRow, error: tokenPersistError } = await expiryMatch.select('id,token,token_expires_at').maybeSingle();

    if (tokenPersistError) {
      logger.error('[INVOICE] Failed to persist invoice link before send');
      return NextResponse.json({ error: 'Could not prepare invoice link. No message was sent.' }, { status: 500 });
    }
    if (!tokenRow || tokenRow.token !== token || Date.parse(tokenRow.token_expires_at) !== Date.parse(expiresAt)) {
      return NextResponse.json({ error: 'Invoice link changed. Refresh and try again; no message was sent.' }, { status: 409 });
    }
    invoice = { ...invoice, token, token_expires_at: tokenRow.token_expires_at };

    const invoiceUrl = `${appUrl}/invoice/${token}`;
    const formattedAmount = formatAmount(invoice.total_amount, invoice.currency);
    const dueDate = invoice.due_date
      ? formatDisplayDate(invoice.due_date, 'brief-year', 'en', biz.country_code || 'NG')
      : 'On receipt';

    let waMessageId: string | null = null;
    let waDeliveryStatus: 'accepted' | 'failed' | 'skipped' = 'skipped';
    let waTrackingUpdateFailed = false;
    let waDeliveryUncertain = false;

    // Send via WhatsApp
    if (sendVia === 'whatsapp' && invoice.customer_phone) {
      const message = [
        `\ud83e\uddf3 *Invoice from ${biz.name}*`,
        '',
        `\ud83d\udccc Ref: *${invoice.reference_code}*`,
        `\ud83d\udcb0 Amount: *${formattedAmount}*`,
        `\ud83d\udcc5 Due: ${dueDate}`,
        '',
        `View & pay \ud83d\udc47`,
        invoiceUrl,
      ].join('\n');

      const waOutcome = await sendInvoiceNotice({
        auth: supabase, db: service, userId: user.id, invoice, businessName: biz.name,
        businessCountry: biz.country_code ?? null, formattedAmount, dueDate, invoiceUrl, signal: request.signal,
      }, message);
      waDeliveryUncertain = waOutcome.status === 'uncertain';
      waMessageId = waOutcome.status === 'accepted' ? waOutcome.messageId : null;
      waDeliveryStatus = waMessageId ? 'accepted' : 'failed';

      // Record the latest attempt status while retaining the last acknowledged WAMID
      // when a resend fails and therefore has no new message ID.
      try {
        const { error: waUpdateErr } = await service
          .from('invoices')
          .update({
            ...(waMessageId ? { wa_message_id: waMessageId } : {}),
            wa_delivery_status: waDeliveryStatus,
          })
          .eq('id', invoice_id).eq('business_id', invoice.business_id);

        if (waUpdateErr) throw waUpdateErr;
      } catch (waUpdateErr) {
        waTrackingUpdateFailed = true;
        logger.error('[INVOICE] Failed to record WA delivery status', safeLogErrorContext(waUpdateErr));
      }

      // Send PDF attachment (non-blocking — don't fail the whole send if PDF fails)
      try {
        if (waOutcome.status === 'accepted') {
          const cc = (biz.country_code || 'NG') as CountryCode;
          const tier = (biz.subscription_tier || 'free') as SubscriptionTier;
          const isPaidTier = isBusinessWhiteLabel(tier) || tier !== 'free';

          const pdfData: InvoicePdfData = {
            businessName: biz.name,
            referenceCode: invoice.reference_code,
            issueDate: invoice.issue_date,
            dueDate: invoice.due_date,
            customerName: invoice.customer_name,
            customerPhone: invoice.customer_phone,
            customerEmail: invoice.customer_email,
            customerAddress: null,
            items: (invoice.invoice_items || []).map((item: any) => ({
              description: item.description,
              quantity: item.quantity,
              unitPrice: item.unit_price,
              amount: item.amount,
            })),
            subtotal: invoice.subtotal || invoice.total_amount,
            taxSnapshot: invoice.tax_snapshot,
            taxRate: invoice.tax_rate || 0,
            taxAmount: invoice.tax_amount || 0,
            discountType: invoice.discount_type || null,
            discountValue: invoice.discount_value || 0,
            discountAmount: invoice.discount_amount || 0,
            totalAmount: invoice.total_amount,
            amountPaid: invoice.amount_paid || 0,
            currency: invoice.currency || 'USD',
            notes: invoice.notes || null,
            terms: invoice.terms || null,
            status: invoice.status,
            countryCode: cc,
            whitelabel: biz.is_whitelabel === true || isPaidTier,
            logoUrl: isPaidTier ? (biz.logo_url || null) : null,
          };

          // Slice 5B: Resolve deterministic PDF labels for customer language
          if (invoice.customer_phone) {
            const { resolvePdfLabels } = await import('@/lib/pdf/localize-pdf');
            const invoicePdfLabels = await resolvePdfLabels(supabase, invoice.customer_phone, invoice.business_id, 'invoice', 'email');
            if (invoicePdfLabels) (pdfData as any).labels = invoicePdfLabels;
          }
          const pdfBuffer = await generateInvoicePdf(pdfData);

          // Upload PDF to storage and get signed URL
          // Every sent attachment has its own immutable object. A concurrent render must never replace a
          // file whose signed URL has already been shared with a recipient.
          const pdfPath = `invoices/${invoice.business_id}/${invoice.id}/${crypto.randomUUID()}.pdf`;
          const upload = await service.storage.from('customer-reports').upload(pdfPath, pdfBuffer, {
            contentType: 'application/pdf',
            upsert: false,
          });
          if (upload.error || upload.data?.path !== pdfPath) throw new Error('Invoice attachment upload not confirmed');

          const { data: signedUrl, error: signedUrlError } = await service.storage
            .from('customer-reports')
            .createSignedUrl(pdfPath, 3600);

          if (!signedUrlError && signedUrl?.signedUrl) {
            const authorized = await authorizedInvoiceDocumentSender(waOutcome.prepared);
            if (authorized) await authorized.sender.sendDocument({
              to: waOutcome.prepared.phone,
              noRetry: true,
              currentEmissionAllowed: authorized.currentEmissionAllowed,
              documentUrl: signedUrl.signedUrl,
              filename: `${invoice.reference_code}.pdf`,
              caption: `Invoice ${invoice.reference_code} from ${biz.name}`,
              // A document, not a template: WhatsApp does not charge it (#1075).
              messageCategory: 'service',
              billingPurpose: 'bill_sent',
            });
          }
        }
      } catch {
        logger.warn('[INVOICE] PDF attachment failed');
      }
    }

    // Send via email
    let emailDeliveryStatus: 'accepted' | 'failed' | 'skipped' = 'skipped';
    if (sendVia === 'email' && invoice.customer_email) {
      // Slice 5B: Resolve customer language for invoice email
      let invLabels: undefined | import('@/lib/email/localize-email').InvoiceEmailLabels;
      let invWrapperLabels: undefined | import('@/lib/email/localize-email').EmailWrapperLabels;
      if (invoice.customer_phone) {
        try {
          const { resolveEmailLocalization, translateLabels, DEFAULT_INVOICE_LABELS, DEFAULT_WRAPPER_LABELS } = await import('@/lib/email/localize-email');
          const l10n = await resolveEmailLocalization(supabase, invoice.customer_phone, invoice.business_id);
          if (l10n.language !== 'en') {
            invLabels = await translateLabels(DEFAULT_INVOICE_LABELS, l10n, [biz.name, invoice.reference_code]) as unknown as typeof DEFAULT_INVOICE_LABELS;
            const { localizeWrapperLabels } = await import('@/lib/email/localize-email');
            invWrapperLabels = await localizeWrapperLabels(l10n);
          }
        } catch { /* fail closed to English */ }
      }
      const emailContent = invoiceEmail({
        businessName: biz.name,
        referenceCode: invoice.reference_code,
        totalAmount: formattedAmount,
        dueDate,
        customerName: invoice.customer_name,
        items: (invoice.invoice_items || []).map((item: { description: string; quantity: number; unit_price: number; amount: number }) => ({
          description: item.description,
          quantity: item.quantity,
          unitPrice: item.unit_price,
          amount: item.amount,
        })),
        invoiceUrl,
        currency: invoice.currency,
        labels: invLabels,
        wrapperLabels: invWrapperLabels,
      });

      try {
        const emailResult = await sendEmail({
          to: invoice.customer_email,
          ...emailContent,
        });
        // sendEmail returns { success: false } on provider error instead of throwing
        emailDeliveryStatus = emailResult.success ? 'accepted' : 'failed';
        if (!emailResult.success) {
          logger.error('[INVOICE] Email send failed:', emailResult);
        }
      } catch (emailErr) {
        emailDeliveryStatus = 'failed';
        logger.error('[INVOICE] Email send exception:', emailErr);
      }
    }

    // Mark invoice as sent ONLY after at least one delivery channel succeeded.
    // "accepted" means provider acknowledged the send — not proof of delivery.
    // Guard: only transition draft → sent. If the invoice advanced to viewed,
    // paid, overdue, or cancelled while delivery was in progress, preserve that
    // status rather than regressing it.
    const anyChannelAccepted = waDeliveryStatus === 'accepted' || emailDeliveryStatus === 'accepted';
    let invoiceStatusUpdateFailed = false;
    if (anyChannelAccepted) {
      try {
        const { error: statusUpdateErr } = await service
          .from('invoices')
          .update({
            status: 'sent',
            sent_at: new Date().toISOString(),
          })
          .eq('id', invoice_id).eq('business_id', invoice.business_id)
          .eq('status', 'draft');

        if (statusUpdateErr) throw statusUpdateErr;
      } catch (statusUpdateErr) {
        // The provider already accepted the send; surface a warning rather than a
        // failure response that could prompt the user to send the invoice again.
        invoiceStatusUpdateFailed = true;
        logger.error('[INVOICE] Delivery accepted but failed to persist invoice status', safeLogErrorContext(statusUpdateErr));
      }
    }

    // Create in-app notification with truthful status
    try {
      const notifStatus = anyChannelAccepted ? 'sent' : 'failed';
      await service.from('notifications').insert({
        business_id: invoice.business_id,
        type: 'system',
        channel: sendVia,
        status: notifStatus,
        subject: anyChannelAccepted
          ? `Invoice sent — ${invoice.reference_code}`
          : waDeliveryUncertain ? `Invoice delivery needs review — ${invoice.reference_code}` : `Invoice delivery failed — ${invoice.reference_code}`,
        body: anyChannelAccepted
          ? `Invoice ${invoice.reference_code} for ${formattedAmount} was sent to ${invoice.customer_name} via ${sendVia}.`
          : waDeliveryUncertain ? `WhatsApp delivery of invoice ${invoice.reference_code} could not be confirmed. Check before resending.`
            : `Invoice ${invoice.reference_code} could not be delivered. WhatsApp: ${waDeliveryStatus}, Email: ${emailDeliveryStatus}.`,
        sent_at: new Date().toISOString(),
      });
    } catch { /* non-critical */ }

    return NextResponse.json({
      success: anyChannelAccepted,
      invoice_url: invoiceUrl,
      wa_message_id: waMessageId,
      wa_delivery_status: waDeliveryStatus,
      ...(waDeliveryUncertain ? { wa_delivery_uncertain: true, error: 'WhatsApp delivery is uncertain. Check with the recipient before choosing to resend.' } : {}),
      email_delivery_status: emailDeliveryStatus,
      persistence_warning: waTrackingUpdateFailed || invoiceStatusUpdateFailed,
      expires_at: expiresAt,
    });
  } catch (err) {
    logger.error('invoices/send error', safeLogErrorContext(err));
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
