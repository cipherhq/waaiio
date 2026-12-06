import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { canonicalCustomerPhone } from '@/lib/customer-suspension';
import { isGivingCategory, seesGiving } from '@/lib/admin-giving-scope';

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
  // payments or donors here; admin still gets them. Those reads must then
  // succeed, or a donation could pass as "shop unknown".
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
      .select('user_id, business_id, booking_id, amount, currency, status, created_at')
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

  const { data: allBusinesses, error: businessesError } = allBizIds.size > 0
    ? await supabase.from('businesses').select('id, name, country_code, category').in('id', [...allBizIds])
    : { data: [], error: null };
  if (hideGiving && businessesError) return unavailable();
  let businesses = allBusinesses;
  if (hideGiving) {
    const giving = new Set((businesses || []).filter(b => isGivingCategory(b.category)).map(b => b.id));
    bookings = bookings.filter(b => !giving.has(b.business_id));
    payments = payments.filter(p => !p.business_id || !giving.has(p.business_id));
    businesses = (businesses || []).filter(b => !giving.has(b.id));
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
    payments,
    businesses: (businesses || []).map(({ category: _category, ...b }) => b),
    profiles: (profiles || []).map(p => ({ ...p, canonical_phone: canonicalCustomerPhone(p.phone) })),
  }, { headers });
}
