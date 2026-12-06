import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { canonicalCustomerPhone } from '@/lib/customer-suspension';
import { givingBookingIds, hiddenShopIds, seesGiving } from '@/lib/admin-giving-scope';

const cors = adminCorsHeaders(null, 'GET, OPTIONS');

export async function OPTIONS() {
  return NextResponse.json({}, { headers: cors });
}

export async function GET(request: NextRequest) {
  const origin = request.headers.get('origin');
  const headers = adminCorsHeaders(origin, 'GET, OPTIONS');
  const admin = await requirePlatformAdmin(request, { requiredRole: ['admin', 'support', 'operations'] });
  if (!admin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403, headers });
  }

  const supabase = createServiceClient();
  // Owner 2026-12-06: support and operations get no Giving-category bookings,
  // payments or donors here, no donation at any shop, and nothing whose shop is
  // unknown (fails closed); admin still gets them. Those reads must succeed.
  const hideGiving = !seesGiving(admin.role);
  const unavailable = () => NextResponse.json({ error: 'Unable to load customer data' }, { status: 500, headers });

  // Fetch all data using service client (bypasses RLS)
  const [bookingsRes, paymentsRes] = await Promise.all([
    supabase
      .from('bookings')
      .select('id, user_id, business_id, guest_name, guest_phone, guest_email, status, total_amount, deposit_amount, created_at')
      .order('created_at', { ascending: false }),
    supabase
      .from('payments')
      // campaign_id is read to leave donations out for roles that do not see Giving; it is never returned.
      .select('user_id, business_id, booking_id, campaign_id, amount, currency, status, created_at')
      .order('created_at', { ascending: false }),
  ]);

  // A failed read is an error, never an empty customer list.
  if (bookingsRes.error || paymentsRes.error) {
    return NextResponse.json({ error: 'Unable to load customer data' }, { status: 500, headers });
  }
  let bookings: Array<(typeof bookingsRes.data)[number] & { canonical_phone?: string | null }> = bookingsRes.data || [];
  let payments = paymentsRes.data || [];

  // Resolve business IDs from payments via bookings
  const bookingIdSet = new Set(payments.filter(p => !p.business_id && p.booking_id).map(p => p.booking_id));
  let bookingBizMap = new Map<string, string>();
  if (bookingIdSet.size > 0) {
    const { data: bkgs, error: bkgsError } = await supabase
      .from('bookings')
      .select('id, business_id')
      .in('id', [...bookingIdSet]);
    if (hideGiving && bkgsError) return unavailable();
    bookingBizMap = new Map((bkgs || []).map(b => [b.id, b.business_id]));
  }

  // Enrich payments with business_id from bookings
  for (const p of payments) {
    if (!p.business_id && p.booking_id) {
      p.business_id = bookingBizMap.get(p.booking_id) || null;
    }
  }

  // Collect all business IDs
  const allBizIds = new Set<string>();
  for (const b of bookings) if (b.business_id) allBizIds.add(b.business_id);
  for (const p of payments) if (p.business_id) allBizIds.add(p.business_id);

  let { data: businesses } = allBizIds.size > 0
    ? await supabase.from('businesses').select('id, name, country_code').in('id', [...allBizIds])
    : { data: [] };
  if (hideGiving) {
    // Every shop id is checked, 100 at a time (no server row cap); a failed read is a 500.
    // Donations at any shop go too: giving bookings (a giving service), their
    // payments, and campaign payments. A booking that cannot be read counts as giving.
    let hidden: Set<string>;
    let givingBookings: Set<string>;
    try {
      [hidden, givingBookings] = await Promise.all([
        hiddenShopIds(supabase, [...allBizIds]),
        givingBookingIds(supabase, [...bookings.map(b => b.id), ...payments.map(p => p.booking_id)]),
      ]);
    } catch { return unavailable(); }
    const visible = (shop: string | null | undefined) => !!shop && !hidden.has(shop);
    bookings = bookings.filter(b => visible(b.business_id) && !givingBookings.has(b.id));
    payments = payments.filter(p => visible(p.business_id) && !p.campaign_id && !(p.booking_id && givingBookings.has(p.booking_id)));
    businesses = (businesses || []).filter(b => visible(b.id));
  }

  // Collect all user IDs
  const allUserIds = new Set<string>();
  for (const b of bookings) if (b.user_id) allUserIds.add(b.user_id);
  for (const p of payments) if (p.user_id) allUserIds.add(p.user_id);

  const { data: profiles } = allUserIds.size > 0
    ? await supabase.from('profiles').select('id, first_name, last_name, email, phone').in('id', [...allUserIds])
    : { data: [] };

  // #1103: the canonical WhatsApp number (E.164 digits) that suspension uses.
  // A local-format guest phone is read in its business's country.
  const bizCountry = new Map((businesses || []).map(b => [b.id, b.country_code as string | null]));
  for (const b of bookings) b.canonical_phone = canonicalCustomerPhone(b.guest_phone, bizCountry.get(b.business_id));

  return NextResponse.json({
    bookings,
    payments: payments.map(({ campaign_id: _campaign, ...p }) => { void _campaign; return p; }),
    businesses: businesses || [],
    profiles: (profiles || []).map(p => ({ ...p, canonical_phone: canonicalCustomerPhone(p.phone) })),
  }, { headers });
}
