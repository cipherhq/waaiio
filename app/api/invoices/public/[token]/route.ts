import { NextResponse, type NextRequest } from 'next/server';
import { RETURN_LINK_COLUMNS, shopReturnLink } from '@/lib/merchants/return-link';
import { createServiceClient } from '@/lib/supabase/service';
import { isStagingWhatsAppRouting, loadStagingDesignatedChannel } from '@/lib/channels/staging-whatsapp-routing';
import { LEGACY_SHARED_ROUTING_PRIORITY } from '@/lib/channels/shared-routing-priority';
import { PRICING_TIERS, type SubscriptionTier } from '@/lib/constants';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const rl = await rateLimitResponseAsync(getRateLimitKey(_request, 'public-invoice'), 30, 60_000);
  if (rl) return rl;

  try {
    const { token } = await params;
    const supabase = createServiceClient();

    const { data: invoice } = await supabase
      .from('invoices')
      .select(`
        id, reference_code, customer_name, customer_phone, customer_email, customer_address,
        status, subtotal, tax_rate, tax_amount, tax_snapshot, discount_type, discount_value, discount_amount,
        total_amount, amount_paid, currency, issue_date, due_date, notes, terms,
        paid_at, created_at, business_id,
        invoice_items(id, description, quantity, unit_price, amount, sort_order)
      `)
      .eq('token', token)
      .single();

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    // Check token expiry
    if ((invoice as Record<string, unknown>).token_expires_at) {
      const expiresAt = new Date((invoice as Record<string, unknown>).token_expires_at as string);
      if (expiresAt < new Date()) {
        return NextResponse.json({ error: 'This invoice link has expired' }, { status: 410 });
      }
    }

    // Fetch business name + tier (no sensitive data)
    const { data: biz } = await supabase
      .from('businesses')
      .select(`name, phone, logo_url, subscription_tier, assigned_channel_id, whatsapp_channel_id, ${RETURN_LINK_COLUMNS}`)
      .eq('id', invoice.business_id)
      .single();

    // Resolve WhatsApp channel phone (not business owner's personal phone)
    let whatsappPhone: string | null = null;
    const channelId = biz?.assigned_channel_id || biz?.whatsapp_channel_id;
    if (channelId) {
      const { data: ch } = await supabase.from('whatsapp_channels').select('phone_number').eq('id', channelId).eq('is_active', true).maybeSingle();
      if (ch?.phone_number) whatsappPhone = ch.phone_number;
    }
    if (!whatsappPhone) {
      const { data: dedicated } = await supabase.from('whatsapp_channels').select('phone_number')
        .eq('business_id', invoice.business_id).eq('channel_type', 'dedicated').eq('is_active', true).maybeSingle();
      if (dedicated?.phone_number) whatsappPhone = dedicated.phone_number;
    }
    if (!whatsappPhone) {
      // Staging: only the designated shared number.
      const { data: shared } = isStagingWhatsAppRouting()
        ? { data: await loadStagingDesignatedChannel(supabase) }
        : await supabase.from('whatsapp_channels').select('phone_number')
          .eq('channel_type', 'shared').eq('is_active', true).eq('shared_routing_priority', LEGACY_SHARED_ROUTING_PRIORITY).limit(1).maybeSingle();
      if (shared?.phone_number) whatsappPhone = shared.phone_number;
    }

    // Mark as viewed on first view
    if (invoice.status === 'sent') {
      await supabase
        .from('invoices')
        .update({ status: 'viewed', viewed_at: new Date().toISOString() })
        .eq('id', invoice.id)
        .eq('status', 'sent');
    }

    // Sort items by sort_order
    const items = (invoice.invoice_items || []).sort(
      (a: { sort_order: number }, b: { sort_order: number }) => a.sort_order - b.sort_order
    );

    return NextResponse.json({
      id: invoice.id,
      reference_code: invoice.reference_code,
      customer_name: invoice.customer_name,
      customer_email: invoice.customer_email,
      customer_address: invoice.customer_address,
      status: invoice.status === 'sent' ? 'viewed' : invoice.status, // reflect the update we just made
      subtotal: invoice.subtotal,
      tax_rate: invoice.tax_rate,
      tax_snapshot: invoice.tax_snapshot,
      tax_amount: invoice.tax_amount,
      discount_type: invoice.discount_type,
      discount_value: invoice.discount_value,
      discount_amount: invoice.discount_amount,
      total_amount: invoice.total_amount,
      amount_paid: invoice.amount_paid,
      currency: invoice.currency,
      issue_date: invoice.issue_date,
      due_date: invoice.due_date,
      notes: invoice.notes,
      terms: invoice.terms,
      paid_at: invoice.paid_at,
      business_name: biz?.name || '',
      business_phone: whatsappPhone || biz?.phone || null,
      return_link: shopReturnLink(biz),
      logo_url: biz?.logo_url || null,
      show_logo: (biz?.subscription_tier || 'free') !== 'free',
      whitelabel: PRICING_TIERS[(biz?.subscription_tier || 'free') as SubscriptionTier]?.whitelabel === true,
      items,
    });
  } catch {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
