import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { canonicalCustomerPhone } from '@/lib/customer-suspension';
import {
  SEARCH_GROUPS_BY_ROLE,
  SEARCH_LIMIT,
  SEARCH_NAME_MIN_CHARS,
  cleanQuery,
  likeEscape,
  phoneForms,
  phoneTail,
  type SearchGroup,
  type StaffRole,
} from '@/lib/admin-search';

/**
 * POST /api/admin/search — read-only quick search for the admin top bar
 * (admin redesign step 4, requirements r5 F7–F10, S4, S12b).
 *
 * Body: { q } (2–64 characters). The groups searched depend on the signed-in
 * role and are enforced here (SEARCH_GROUPS_BY_ROLE); the admin app only
 * displays what comes back. POST keeps the search text out of URLs and
 * request logs, and the text is never logged. Only SELECTs with fixed field
 * lists and at most SEARCH_LIMIT rows per query; name matches are prefix-only
 * except the indexed business name; phone numbers are matched in their stored
 * forms and never returned in full.
 */

const ROLES = ['admin', 'support', 'operations', 'finance'] as const;

type Db = ReturnType<typeof createServiceClient>;
interface Result { group: SearchGroup; id: string; kind?: 'booking' | 'stay' | 'order'; title: string; detail: string | null }

const headers = (request: NextRequest) => ({
  ...adminCorsHeaders(request.headers.get('origin'), 'POST, OPTIONS'),
  'Cache-Control': 'no-store',
  Vary: 'Origin',
});

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: headers(request) });
}

async function rows<T>(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  const result = await query;
  if (result.error || !result.data) throw new Error('search read failed');
  return result.data as T[];
}

const dedupe = <T extends { id: string }>(items: T[]) => [...new Map(items.map(i => [i.id, i])).values()];

async function businessNames(db: Db, ids: string[]): Promise<Map<string, { name: string | null; country_code: string | null }>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const list = await rows<{ id: string; name: string | null; country_code: string | null }>(
    db.from('businesses').select('id,name,country_code').in('id', unique.slice(0, 100)),
  );
  return new Map(list.map(b => [b.id, b]));
}

async function searchShops(db: Db, q: string): Promise<Result[]> {
  const esc = likeEscape(q);
  const fields = 'id,name,country_code,status,bot_code';
  const queries: PromiseLike<{ data: unknown; error: unknown }>[] = [
    db.from('businesses').select(fields).ilike('bot_code', `${esc}%`).limit(SEARCH_LIMIT),
  ];
  if (q.length >= SEARCH_NAME_MIN_CHARS) queries.push(db.from('businesses').select(fields).ilike('name', `%${esc}%`).limit(SEARCH_LIMIT));
  for (const form of phoneForms(q) ?? []) queries.push(db.from('businesses').select(fields).like('phone', `${likeEscape(form)}%`).limit(SEARCH_LIMIT));
  const found = dedupe((await Promise.all(queries.map(rows<{ id: string; name: string | null; country_code: string | null; status: string | null; bot_code: string | null }>))).flat());
  return found.slice(0, SEARCH_LIMIT).map(b => ({
    group: 'shops', id: b.id, title: b.name || 'Unnamed shop',
    detail: [b.country_code, b.status, b.bot_code].filter(Boolean).join(' · ') || null,
  }));
}

async function searchCustomers(db: Db, q: string): Promise<Result[]> {
  const esc = likeEscape(q);
  const phones = phoneForms(q);
  const nameOk = q.length >= SEARCH_NAME_MIN_CHARS && !phones;
  type Profile = { id: string; first_name: string | null; last_name: string | null; email: string | null; phone: string | null };
  type Guest = { id: string; user_id: string | null; business_id: string | null; guest_name: string | null; guest_email: string | null; guest_phone: string | null };
  const profileFields = 'id,first_name,last_name,email,phone';
  const guestFields = 'id,user_id,business_id,guest_name,guest_email,guest_phone';

  const profileQueries: PromiseLike<{ data: unknown; error: unknown }>[] = [];
  const guestQueries: PromiseLike<{ data: unknown; error: unknown }>[] = [];
  if (q.includes('@') || /^[^\s]+$/.test(q)) {
    profileQueries.push(db.from('profiles').select(profileFields).ilike('email', `${esc}%`).limit(SEARCH_LIMIT));
    guestQueries.push(db.from('bookings').select(guestFields).ilike('guest_email', `${esc}%`).limit(SEARCH_LIMIT));
  }
  if (nameOk) {
    profileQueries.push(db.from('profiles').select(profileFields).ilike('first_name', `${esc}%`).limit(SEARCH_LIMIT));
    profileQueries.push(db.from('profiles').select(profileFields).ilike('last_name', `${esc}%`).limit(SEARCH_LIMIT));
    guestQueries.push(db.from('bookings').select(guestFields).ilike('guest_name', `${esc}%`).limit(SEARCH_LIMIT));
  }
  for (const form of phones ?? []) {
    profileQueries.push(db.from('profiles').select(profileFields).like('phone', `${likeEscape(form)}%`).limit(SEARCH_LIMIT));
    guestQueries.push(db.from('bookings').select(guestFields).like('guest_phone', `${likeEscape(form)}%`).limit(SEARCH_LIMIT));
  }
  const [profiles, guests] = await Promise.all([
    Promise.all(profileQueries.map(rows<Profile>)).then(r => dedupe(r.flat())),
    Promise.all(guestQueries.map(rows<Guest>)).then(r => dedupe(r.flat())),
  ]);

  // The same customer key the Customers page uses: user id, else the canonical
  // phone read in the shop's country, else the raw guest phone.
  const countries = await businessNames(db, guests.map(g => g.business_id || ''));
  const out = new Map<string, Result>();
  for (const p of profiles) {
    const name = [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'Customer';
    out.set(p.id, { group: 'customers', id: p.id, title: name, detail: [p.email, phoneTail(p.phone)].filter(Boolean).join(' · ') || null });
  }
  for (const g of guests) {
    const key = g.user_id || canonicalCustomerPhone(g.guest_phone, countries.get(g.business_id || '')?.country_code) || g.guest_phone;
    if (!key || out.has(key)) continue;
    out.set(key, { group: 'customers', id: key, title: g.guest_name || g.guest_email || 'Guest', detail: [g.guest_email, phoneTail(g.guest_phone)].filter(Boolean).join(' · ') || null });
  }
  return [...out.values()].slice(0, SEARCH_LIMIT);
}

async function searchRecords(db: Db, q: string): Promise<Result[]> {
  const pattern = `${likeEscape(q)}%`;
  type Row = { id: string; reference_code: string | null; status: string | null; business_id: string | null };
  const fields = 'id,reference_code,status,business_id';
  const [bookings, stays, orders] = await Promise.all([
    rows<Row>(db.from('bookings').select(fields).ilike('reference_code', pattern).limit(SEARCH_LIMIT)),
    rows<Row>(db.from('reservations').select(fields).ilike('reference_code', pattern).limit(SEARCH_LIMIT)),
    rows<Row>(db.from('orders').select(fields).ilike('reference_code', pattern).limit(SEARCH_LIMIT)),
  ]);
  const tagged = [
    ...bookings.map(r => ({ ...r, kind: 'booking' as const })),
    ...stays.map(r => ({ ...r, kind: 'stay' as const })),
    ...orders.map(r => ({ ...r, kind: 'order' as const })),
  ].slice(0, SEARCH_LIMIT);
  const shops = await businessNames(db, tagged.map(r => r.business_id || ''));
  return tagged.map(r => ({
    group: 'records', id: r.id, kind: r.kind, title: r.reference_code || r.id.slice(0, 8),
    detail: [r.kind === 'stay' ? 'Stay' : r.kind === 'order' ? 'Order' : 'Booking', shops.get(r.business_id || '')?.name, r.status].filter(Boolean).join(' · '),
  }));
}

async function searchPayments(db: Db, q: string, records: Result[]): Promise<Result[]> {
  type Row = { id: string; amount: number | null; currency: string | null; status: string | null; gateway: string | null; business_id: string | null };
  const fields = 'id,amount,currency,status,gateway,business_id';
  const queries: PromiseLike<{ data: unknown; error: unknown }>[] = [
    db.from('payments').select(fields).eq('gateway_reference', q).limit(SEARCH_LIMIT),
  ];
  const by = (kind: 'booking' | 'stay' | 'order') => records.filter(r => r.kind === kind).map(r => r.id);
  if (by('booking').length) queries.push(db.from('payments').select(fields).in('booking_id', by('booking')).limit(SEARCH_LIMIT));
  if (by('stay').length) queries.push(db.from('payments').select(fields).in('reservation_id', by('stay')).limit(SEARCH_LIMIT));
  if (by('order').length) queries.push(db.from('payments').select(fields).in('order_id', by('order')).limit(SEARCH_LIMIT));
  const found = dedupe((await Promise.all(queries.map(rows<Row>))).flat()).slice(0, SEARCH_LIMIT);
  const shops = await businessNames(db, found.map(p => p.business_id || ''));
  return found.map(p => ({
    group: 'payments', id: p.id,
    title: `${p.amount ?? '—'} ${p.currency ?? ''}`.trim(),
    detail: [shops.get(p.business_id || '')?.name, p.gateway, p.status].filter(Boolean).join(' · ') || null,
  }));
}

export async function POST(request: NextRequest) {
  const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: headers(request) });
  const admin = await requirePlatformAdmin(request, { requiredRole: [...ROLES] });
  if (!admin) return respond({ error: 'Unauthorized' }, 403);

  let raw: unknown;
  try { raw = await request.json(); } catch { return respond({ error: 'Invalid request' }, 400); }
  const q = cleanQuery((raw as { q?: unknown } | null)?.q);
  if (!q) return respond({ error: 'Type 2 to 64 characters' }, 400);

  const groups = SEARCH_GROUPS_BY_ROLE[admin.role as StaffRole] ?? [];
  try {
    const db = createServiceClient();
    const [shops, customers, records] = await Promise.all([
      groups.includes('shops') ? searchShops(db, q) : Promise.resolve([]),
      groups.includes('customers') ? searchCustomers(db, q) : Promise.resolve([]),
      groups.includes('records') || groups.includes('payments') ? searchRecords(db, q) : Promise.resolve([]),
    ]);
    const payments = groups.includes('payments') ? await searchPayments(db, q, records) : [];
    return respond({
      groups,
      results: {
        ...(groups.includes('shops') ? { shops } : {}),
        ...(groups.includes('customers') ? { customers } : {}),
        ...(groups.includes('records') ? { records } : {}),
        ...(groups.includes('payments') ? { payments } : {}),
      },
    });
  } catch {
    // Never log the search text or results.
    logger.withContext({ op: 'admin.search' }).error('[ADMIN] Search read failed');
    return respond({ error: 'Search is unavailable. Please retry.' }, 503);
  }
}
