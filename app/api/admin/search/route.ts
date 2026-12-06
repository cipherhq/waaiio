import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { canonicalCustomerPhone } from '@/lib/customer-suspension';
import { donationPaymentIds, givingBookingIds, hiddenShopIds, seesGiving } from '@/lib/admin-giving-scope';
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
 * lists and a row limit on every read, at most SEARCH_LIMIT results per group;
 * name matches are prefix-only except the business name; phone numbers are
 * matched in their stored forms and shown only as their last 4 digits (a
 * guest's result id is the Customers page key, which is their phone number).
 *
 * Support and operations get no Giving-category records, payments or donors
 * (Owner 2026-12-06): a guest, record or payment at a Giving-category shop or
 * an unknown shop, or that is a donation at any shop (a giving booking or a
 * campaign payment), is left out (fails closed), and an account counts as a
 * customer only through other activity at a known non-Giving shop. Shop checks
 * read every id, 100 at a time. Shops themselves stay searchable. Admin and finance
 * are unchanged.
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
    db.from('businesses').select('id,name,country_code').in('id', unique.slice(0, 100)).limit(100),
  );
  return new Map(list.map(b => [b.id, b]));
}

async function searchShops(db: Db, q: string): Promise<Result[]> {
  const esc = likeEscape(q);
  const fields = 'id,name,country_code,status,bot_code';
  const newest = { ascending: false } as const;
  // An exact bot code comes first, then prefix and name matches (newest first).
  const queries: PromiseLike<{ data: unknown; error: unknown }>[] = [
    db.from('businesses').select(fields).ilike('bot_code', esc).limit(SEARCH_LIMIT),
    db.from('businesses').select(fields).ilike('bot_code', `${esc}%`).order('created_at', newest).limit(SEARCH_LIMIT),
  ];
  if (q.length >= SEARCH_NAME_MIN_CHARS) queries.push(db.from('businesses').select(fields).ilike('name', `%${esc}%`).order('created_at', newest).limit(SEARCH_LIMIT));
  for (const form of phoneForms(q) ?? []) queries.push(db.from('businesses').select(fields).like('phone', `${likeEscape(form)}%`).order('created_at', newest).limit(SEARCH_LIMIT));
  const found = dedupe((await Promise.all(queries.map(rows<{ id: string; name: string | null; country_code: string | null; status: string | null; bot_code: string | null }>))).flat());
  return found.slice(0, SEARCH_LIMIT).map(b => ({
    group: 'shops', id: b.id, title: b.name || 'Unnamed shop',
    detail: [b.country_code, b.status, b.bot_code].filter(Boolean).join(' · ') || null,
  }));
}

async function searchCustomers(db: Db, q: string, hideGiving: boolean): Promise<Result[]> {
  const esc = likeEscape(q);
  const phones = phoneForms(q);
  const nameOk = q.length >= SEARCH_NAME_MIN_CHARS && !phones;
  const newest = { ascending: false } as const;
  type Profile = { id: string; first_name: string | null; last_name: string | null; email: string | null; phone: string | null };
  type Guest = { id: string; user_id: string | null; business_id: string | null; guest_name: string | null; guest_email: string | null; guest_phone: string | null };
  const profileFields = 'id,first_name,last_name,email,phone';
  const guestFields = 'id,user_id,business_id,guest_name,guest_email,guest_phone';
  // More guest rows than results: one guest can have many bookings.
  const GUEST_ROWS = SEARCH_LIMIT * 4;
  // Accounts read per match, newest first, then checked for being a customer
  // (results stay capped at 5). The check runs before the cap, so accounts that
  // are not customers do not use up result places.
  const PROFILE_ROWS = 20;
  const PROFILE_CANDIDATES = 40;
  // PostgREST answers at most 1,000 rows; a full batch may be cut short.
  const CHECK_ROWS = 999;

  const profileQueries: PromiseLike<{ data: unknown; error: unknown }>[] = [];
  const guestQueries: PromiseLike<{ data: unknown; error: unknown }>[] = [];
  if (!q.includes(' ')) {
    profileQueries.push(db.from('profiles').select(profileFields).ilike('email', `${esc}%`).order('created_at', newest).limit(PROFILE_ROWS));
    guestQueries.push(db.from('bookings').select(guestFields).ilike('guest_email', `${esc}%`).order('created_at', newest).limit(GUEST_ROWS));
  }
  if (nameOk) {
    const [first, ...rest] = q.split(' ');
    if (rest.length) {
      // "Ada Obi": first name prefix AND last name prefix.
      profileQueries.push(db.from('profiles').select(profileFields).ilike('first_name', `${likeEscape(first)}%`).ilike('last_name', `${likeEscape(rest.join(' '))}%`).order('created_at', newest).limit(PROFILE_ROWS));
    } else {
      profileQueries.push(db.from('profiles').select(profileFields).ilike('first_name', `${esc}%`).order('created_at', newest).limit(PROFILE_ROWS));
      profileQueries.push(db.from('profiles').select(profileFields).ilike('last_name', `${esc}%`).order('created_at', newest).limit(PROFILE_ROWS));
    }
    guestQueries.push(db.from('bookings').select(guestFields).ilike('guest_name', `${esc}%`).order('created_at', newest).limit(GUEST_ROWS));
  }
  for (const form of phones ?? []) {
    profileQueries.push(db.from('profiles').select(profileFields).like('phone', `${likeEscape(form)}%`).order('created_at', newest).limit(PROFILE_ROWS));
    guestQueries.push(db.from('bookings').select(guestFields).like('guest_phone', `${likeEscape(form)}%`).order('created_at', newest).limit(GUEST_ROWS));
  }
  const [matchedProfiles, guests] = await Promise.all([
    Promise.all(profileQueries.map(rows<Profile>)).then(r => dedupe(r.flat())),
    Promise.all(guestQueries.map(rows<Guest>)).then(r => dedupe(r.flat())),
  ]);

  // Customers only, as on the Customers page: an account counts only if it
  // has a booking (any status) or a successful payment, so accounts with
  // neither (staff, shop owners) are not returned. One read per table covers all candidates; if that read
  // comes back full it may be cut short (one customer with many rows), so the
  // accounts it did not show are then checked one by one.
  const candidates = matchedProfiles.slice(0, PROFILE_CANDIDATES);
  const ids = candidates.map(p => p.id);
  const customerIds = new Set<string>();
  type Activity = { id?: string; user_id: string; business_id?: string | null; booking_id?: string | null; campaign_id?: string | null };
  const ACTIVITY_FIELDS = { bookings: 'id,user_id,business_id', payments: 'id,user_id,business_id,booking_id,campaign_id' } as const;
  const activity = (table: 'bookings' | 'payments', list: string[], limit: number, from?: number) => {
    const query = db.from(table).select(hideGiving ? ACTIVITY_FIELDS[table] : 'user_id').in('user_id', list);
    const filtered = table === 'payments' ? query.eq('status', 'success') : query;
    return rows<Activity>(from === undefined ? filtered.limit(limit) : filtered.order('id', { ascending: true }).range(from, from + limit - 1));
  };
  // One account at a time, for roles that do not see Giving: read page after
  // page until a row that counts turns up, or the rows run out. Past
  // MAX_PAGES the account is not shown (fails closed).
  const MAX_PAGES = 20;
  const hasCountingRow = async (table: 'bookings' | 'payments', id: string) => {
    for (let page = 0; page < MAX_PAGES; page++) {
      const found = await activity(table, [id], CHECK_ROWS, page * CHECK_ROWS);
      if ((await counting(table, found)).length) return true;
      if (found.length < CHECK_ROWS) return false;
    }
    return false;
  };
  // The rows that make a customer: any row; for roles that do not see Giving,
  // only a row at a known shop that is not Giving, and not a donation (fails closed).
  const counting = async (table: 'bookings' | 'payments', found: Activity[]) => {
    if (!hideGiving) return found;
    const withId = found as Array<Activity & { id: string }>;
    const [hidden, donations] = await Promise.all([
      hiddenShopIds(db, found.map(r => r.business_id)),
      table === 'bookings' ? givingBookingIds(db, withId.map(r => r.id)) : donationPaymentIds(db, withId),
    ]);
    return withId.filter(r => !!r.business_id && !hidden.has(r.business_id) && !donations.has(r.id));
  };
  if (ids.length) {
    await Promise.all((['bookings', 'payments'] as const).map(async table => {
      const found = await activity(table, ids, CHECK_ROWS);
      for (const r of await counting(table, found)) customerIds.add(r.user_id);
      if (found.length < CHECK_ROWS) return;
      const unseen = ids.filter(id => !customerIds.has(id));
      // One row is enough unless Giving rows must be looked past.
      const one = await Promise.all(unseen.map(async id => hideGiving ? hasCountingRow(table, id) : (await activity(table, [id], 1)).length > 0));
      one.forEach((found, i) => { if (found) customerIds.add(unseen[i]); });
    }));
  }
  const profiles = candidates.filter(p => customerIds.has(p.id));

  // The same customer key the Customers page uses: user id, else the canonical
  // phone read in the shop's country, else the raw guest phone, else
  // `anon-<booking id>`. A guest's key is therefore their phone number, as on
  // that page; it is used only to open the record and is never displayed —
  // what is shown is the last 4 digits.
  const countries = await businessNames(db, guests.map(g => g.business_id || ''));
  const [hiddenGuestShops, givingGuests] = hideGiving
    ? await Promise.all([hiddenShopIds(db, guests.map(g => g.business_id)), givingBookingIds(db, guests.map(g => g.id))])
    : [null, null];
  const out = new Map<string, Result>();
  for (const p of profiles) {
    const name = [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'Customer';
    out.set(p.id, { group: 'customers', id: p.id, title: name, detail: [p.email, phoneTail(p.phone)].filter(Boolean).join(' · ') || null });
  }
  for (const g of guests) {
    if (hiddenGuestShops && (!g.business_id || hiddenGuestShops.has(g.business_id) || givingGuests?.has(g.id))) continue;
    const key = g.user_id || canonicalCustomerPhone(g.guest_phone, countries.get(g.business_id || '')?.country_code) || g.guest_phone || `anon-${g.id}`;
    if (out.has(key)) continue;
    out.set(key, { group: 'customers', id: key, title: g.guest_name || g.guest_email || 'Guest', detail: [g.guest_email, phoneTail(g.guest_phone)].filter(Boolean).join(' · ') || null });
  }
  return [...out.values()].slice(0, SEARCH_LIMIT);
}

async function searchRecords(db: Db, q: string, hideGiving: boolean): Promise<Result[]> {
  const esc = likeEscape(q);
  type Row = { id: string; reference_code: string | null; status: string | null; business_id: string | null; created_at: string | null };
  const fields = 'id,reference_code,status,business_id,created_at';
  const read = (table: string, pattern: string) =>
    rows<Row>(db.from(table).select(fields).ilike('reference_code', pattern).order('created_at', { ascending: false }).limit(SEARCH_LIMIT));
  // Exact references first (any kind), then prefix matches of all kinds
  // together, newest first.
  const [bExact, sExact, oExact, bookings, stays, orders] = await Promise.all([
    read('bookings', esc), read('reservations', esc), read('orders', esc),
    read('bookings', `${esc}%`), read('reservations', `${esc}%`), read('orders', `${esc}%`),
  ]);
  const tag = (list: Row[], kind: 'booking' | 'stay' | 'order') => list.map(r => ({ ...r, kind }));
  const prefix = [...tag(bookings, 'booking'), ...tag(stays, 'stay'), ...tag(orders, 'order')]
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  const candidates = [...new Map([
    ...tag(bExact, 'booking'), ...tag(sExact, 'stay'), ...tag(oExact, 'order'), ...prefix,
  ].map(r => [`${r.kind}:${r.id}`, r])).values()];
  const [hiddenShops, givingBookings] = hideGiving
    ? await Promise.all([hiddenShopIds(db, candidates.map(r => r.business_id)), givingBookingIds(db, candidates.filter(r => r.kind === 'booking').map(r => r.id))])
    : [null, null];
  const tagged = (hiddenShops
    ? candidates.filter(r => !!r.business_id && !hiddenShops.has(r.business_id) && !(r.kind === 'booking' && givingBookings?.has(r.id)))
    : candidates).slice(0, SEARCH_LIMIT);
  const shops = await businessNames(db, tagged.map(r => r.business_id || ''));
  return tagged.map(r => ({
    group: 'records', id: r.id, kind: r.kind, title: r.reference_code || r.id.slice(0, 8),
    detail: [r.kind === 'stay' ? 'Stay' : r.kind === 'order' ? 'Order' : 'Booking', shops.get(r.business_id || '')?.name, r.status].filter(Boolean).join(' · '),
  }));
}

/**
 * Finance's people match (O1): the accounts and guests whose email (prefix) or
 * name (prefix, 3+ characters) matches. Never a phone number.
 */
async function financePeople(db: Db, q: string): Promise<{ userIds: string[]; bookingIds: string[]; stayIds: string[] }> {
  const esc = likeEscape(q);
  const ROWS = SEARCH_LIMIT * 4;
  const people: PromiseLike<{ data: unknown; error: unknown }>[] = [];
  const guests: PromiseLike<{ data: unknown; error: unknown }>[] = [];
  // Stay guests too: a stay keeps the email given for it, which may not be the account's.
  const stayGuests: PromiseLike<{ data: unknown; error: unknown }>[] = [];
  if (!q.includes(' ')) {
    people.push(db.from('profiles').select('id').ilike('email', `${esc}%`).limit(ROWS));
    guests.push(db.from('bookings').select('id').ilike('guest_email', `${esc}%`).limit(ROWS));
    stayGuests.push(db.from('reservations').select('id').ilike('guest_email', `${esc}%`).limit(ROWS));
  }
  if (q.length >= SEARCH_NAME_MIN_CHARS && !phoneForms(q)) {
    const [first, ...rest] = q.split(' ');
    if (rest.length) people.push(db.from('profiles').select('id').ilike('first_name', `${likeEscape(first)}%`).ilike('last_name', `${likeEscape(rest.join(' '))}%`).limit(ROWS));
    else {
      people.push(db.from('profiles').select('id').ilike('first_name', `${esc}%`).limit(ROWS));
      people.push(db.from('profiles').select('id').ilike('last_name', `${esc}%`).limit(ROWS));
    }
    guests.push(db.from('bookings').select('id').ilike('guest_name', `${esc}%`).limit(ROWS));
    stayGuests.push(db.from('reservations').select('id').ilike('guest_name', `${esc}%`).limit(ROWS));
  }
  const [p, g, s] = await Promise.all([
    Promise.all(people.map(rows<{ id: string }>)), Promise.all(guests.map(rows<{ id: string }>)), Promise.all(stayGuests.map(rows<{ id: string }>)),
  ]);
  return { userIds: [...new Set(p.flat().map(r => r.id))], bookingIds: [...new Set(g.flat().map(r => r.id))], stayIds: [...new Set(s.flat().map(r => r.id))] };
}

/**
 * Payments at a known shop that is not Giving (the payment's shop, else its
 * linked booking, stay or order's shop), and not a donation at any shop.
 */
async function withoutGiving<T extends { id: string; business_id: string | null; booking_id?: string | null; order_id?: string | null; reservation_id?: string | null; campaign_id?: string | null }>(db: Db, payments: T[]): Promise<T[]> {
  const links: Array<[string, 'booking_id' | 'order_id' | 'reservation_id']> = [['bookings', 'booking_id'], ['orders', 'order_id'], ['reservations', 'reservation_id']];
  const linked = new Map<string, string | null>();
  for (const [table, key] of links) {
    const ids = [...new Set(payments.filter(p => !p.business_id && p[key]).map(p => p[key] as string))];
    if (ids.length) for (const r of await rows<{ id: string; business_id: string | null }>(db.from(table).select('id,business_id').in('id', ids).limit(ids.length))) linked.set(`${key}:${r.id}`, r.business_id);
  }
  const shopOf = (p: T) => p.business_id || links.map(([, key]) => p[key] && linked.get(`${key}:${p[key]}`)).find(Boolean) || null;
  const [hidden, donations] = await Promise.all([hiddenShopIds(db, payments.map(shopOf)), donationPaymentIds(db, payments)]);
  return payments.filter(p => { const shop = shopOf(p); return !!shop && !hidden.has(shop) && !donations.has(p.id); });
}

async function searchPayments(db: Db, q: string, records: Result[], finance: boolean, hideGiving: boolean): Promise<Result[]> {
  type Row = { id: string; amount: number | null; currency: string | null; status: string | null; gateway: string | null; business_id: string | null; booking_id?: string | null; order_id?: string | null; reservation_id?: string | null; campaign_id?: string | null };
  // Roles that do not see Giving also read the linked record, to find the shop when the payment has none.
  const fields = hideGiving ? 'id,amount,currency,status,gateway,business_id,booking_id,order_id,reservation_id,campaign_id' : 'id,amount,currency,status,gateway,business_id';
  const queries: PromiseLike<{ data: unknown; error: unknown }>[] = [
    db.from('payments').select(fields).eq('gateway_reference', q).limit(SEARCH_LIMIT),
  ];
  if (finance) {
    const { userIds, bookingIds, stayIds } = await financePeople(db, q);
    if (userIds.length) queries.push(db.from('payments').select(fields).in('user_id', userIds.slice(0, 100)).order('created_at', { ascending: false }).limit(SEARCH_LIMIT));
    if (bookingIds.length) queries.push(db.from('payments').select(fields).in('booking_id', bookingIds.slice(0, 100)).order('created_at', { ascending: false }).limit(SEARCH_LIMIT));
    if (stayIds.length) queries.push(db.from('payments').select(fields).in('reservation_id', stayIds.slice(0, 100)).order('created_at', { ascending: false }).limit(SEARCH_LIMIT));
  }
  const by = (kind: 'booking' | 'stay' | 'order') => records.filter(r => r.kind === kind).map(r => r.id);
  if (by('booking').length) queries.push(db.from('payments').select(fields).in('booking_id', by('booking')).limit(SEARCH_LIMIT));
  if (by('stay').length) queries.push(db.from('payments').select(fields).in('reservation_id', by('stay')).limit(SEARCH_LIMIT));
  if (by('order').length) queries.push(db.from('payments').select(fields).in('order_id', by('order')).limit(SEARCH_LIMIT));
  let found = dedupe((await Promise.all(queries.map(rows<Row>))).flat());
  // Donations are removed before the cut, so support still gets up to SEARCH_LIMIT results.
  if (hideGiving) found = await withoutGiving(db, found);
  found = found.slice(0, SEARCH_LIMIT);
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
    const hideGiving = !seesGiving(admin.role);
    const [shops, customers, records] = await Promise.all([
      groups.includes('shops') ? searchShops(db, q) : Promise.resolve([]),
      groups.includes('customers') ? searchCustomers(db, q, hideGiving) : Promise.resolve([]),
      // Payments are also found through matched references, except for finance (O1:
      // provider reference and customer name or email only).
      groups.includes('records') || (groups.includes('payments') && admin.role !== 'finance') ? searchRecords(db, q, hideGiving) : Promise.resolve([]),
    ]);
    const payments = groups.includes('payments') ? await searchPayments(db, q, records, admin.role === 'finance', hideGiving) : [];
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
