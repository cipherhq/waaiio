import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { managedOffers } from '@/lib/shop/web-bank-merchant';
import { logger } from '@/lib/logger';

/**
 * GET /api/dashboard/pending-transfers?business_id=xxx&status=pending
 * List pending transfers for a business (owner-only).
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const businessId = request.nextUrl.searchParams.get('business_id');
    if (!businessId) {
      return NextResponse.json({ error: 'business_id is required' }, { status: 400 });
    }

    // Verify ownership
    const { data: business } = await supabase
      .from('businesses')
      .select('id')
      .eq('id', businessId)
      .eq('owner_id', user.id)
      .maybeSingle();

    if (!business) {
      return NextResponse.json({ error: 'Business not found or access denied' }, { status: 403 });
    }

    const status = request.nextUrl.searchParams.get('status') || 'pending';
    const service = createServiceClient();

    let query = service
      .from('pending_transfers')
      .select(
        'id, customer_phone, customer_name, expected_amount, currency, reference_code, ' +
        'proof_type, proof_text, proof_image_url, status, expires_at, created_at, ' +
        'booking_id, order_id, invoice_id, reservation_id, campaign_id, ' +
        'ocr_result, verified_by_ocr, proof_submitted_at, proof_protected',
      )
      .eq('business_id', businessId)
      .order('created_at', { ascending: false });

    if (status !== 'all') {
      query = query.eq('status', status);
    }

    const { data: transfers, error } = await query;

    if (error) {
      logger.error('[PENDING_TRANSFERS] GET error:', error.message);
      return NextResponse.json({ error: 'Failed to fetch transfers' }, { status: 500 });
    }

    // Own-number 7-day hold (M595): the exact time each held transfer goes away; null when not held.
    const rows = (transfers || []) as unknown as Record<string, unknown>[];
    let heldUntil = new Map<string, string>();
    if (rows.some((t) => t.status === 'pending')) {
      const { data: held, error: heldErr } = await service.rpc('svc_own_number_held_transfers', { p_business_id: businessId });
      if (heldErr) {
        logger.error('[PENDING_TRANSFERS] held read error:', heldErr.message);
        return NextResponse.json({ error: 'Failed to fetch transfers' }, { status: 500 });
      }
      heldUntil = new Map(((held ?? []) as { transfer_id: string; held_until: string }[]).map((h) => [h.transfer_id, h.held_until]));
    }

    const offers = await managedOffers(service, businessId, rows.filter(t => t.order_id).map(t => t.id as string));
    const byTransfer = new Map(offers.map(o => [o.transfer_id, { offerId: o.id, revision: o.revision, proofId: o.accepted_proof_id, state: o.state }]));
    return NextResponse.json({ transfers: rows.map((t) => ({ ...t, held_until: heldUntil.get(t.id as string) ?? null,
      ...(byTransfer.has(t.id as string) ? { managedBank: byTransfer.get(t.id as string) } : {}),
    })) }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    logger.error('[PENDING_TRANSFERS] GET error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
