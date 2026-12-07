/**
 * Owner 2026-12-06 ("Yes, include it"; "Also block those"; "Smart hide";
 * "No, keep tickets visible"): the generic POST /api/admin/query gives support
 * and operations no donation data, at any shop, and keeps every other row,
 * Giving-category shops' tickets, alerts and ordinary bookings included. Runs
 * the real handler through the real requirePlatformAdmin, with Supabase stood
 * in at its boundary. The stand-in evaluates the `.or()` filters the route
 * sends with SQL NULL rules, so counts are checked too.
 *
 * Hidden for support and operations:
 * - every campaign;
 * - bookings and recurring subscriptions for a giving service, at any shop;
 * - at a shop that has or had crowdfunding (Giving-category shops by default):
 *   type='payment' notifications with no booking (how send-confirmation.ts
 *   writes donation notices today);
 * - notifications about a giving booking;
 * - bot sessions in a crowdfunding step.
 * Admin and finance are unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readdirSync, readFileSync } from 'node:fs';

const f = vi.hoisted(() => ({
  role: 'support', fail: '' as string,
  tables: {} as Record<string, any[]>,
  ors: [] as string[],
  authClient: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: f.authClient }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: () => {}, warn: () => {}, info: () => {} }) } }));

import { POST } from '@/app/api/admin/query/route';
import { CROWDFUNDING_STEPS, MAX_QUERY_FILTER_IDS } from '@/lib/admin-giving-scope';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CHURCH = uuid(1), SALON = uuid(2), CAFE = uuid(3);
const GIVE_SVC = uuid(11), CUT_SVC = uuid(12), CHURCH_SVC = uuid(13);
const BK_CUT = uuid(21), BK_GIVE = uuid(22), BK_CHURCH = uuid(23), BK_CHURCH_VISIT = uuid(25);
const VISIT_SVC = uuid(14);

/** One `.or()` condition, with SQL NULL rules (a comparison with NULL is not true). */
function holds(row: any, cond: string): boolean {
  const m = cond.match(/^(\w+(?:->>\w+)?)\.(not\.)?(is|in|neq|eq)\.(.*)$/);
  if (!m) throw new Error(`unexpected or() condition ${cond}`);
  const [, col, not, op, raw] = m;
  const [base, key] = col.split('->>');
  const v = (key ? row[base]?.[key] : row[col]) ?? null;
  if (op === 'is') return not ? v !== null : v === null;
  if (v === null) return false;
  if (op === 'in') { const list = raw.replace(/^\(|\)$/g, '').split(','); return not ? !list.includes(String(v)) : list.includes(String(v)); }
  if (op === 'neq') return String(v) !== raw;
  return String(v) === raw;
}
const splitTop = (s: string) => { const out: string[] = []; let depth = 0, cur = ''; for (const ch of s) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch; } if (cur) out.push(cur); return out; };

function makeQuery(table: string) {
  const q: any = { cols: '*', head: false, conds: [] as Array<(r: any) => boolean>, from: 0, to: Infinity, max: 1000 };
  q.select = (cols: string, opts?: { head?: boolean }) => { q.cols = cols; q.head = !!opts?.head; return q; };
  q.eq = (k: string, v: unknown) => { q.conds.push((r: any) => r[k] === v); return q; };
  q.in = (k: string, v: unknown[]) => { q.conds.push((r: any) => v.includes(r[k])); return q; };
  q.gte = (k: string, v: any) => { q.conds.push((r: any) => r[k] >= v); return q; };
  q.or = (expr: string) => { f.ors.push(`${table}:${expr}`); const parts = splitTop(expr); q.conds.push((r: any) => parts.some(p => holds(r, p))); return q; };
  q.order = () => q;
  q.limit = (n: number) => { q.max = n; return q; };
  q.range = (a: number, b: number) => { q.from = a; q.to = b; return q; };
  for (const w of ['insert', 'update', 'upsert', 'delete']) q[w] = () => { throw new Error(`write ${w}`); };
  q.then = (resolve: any) => {
    const rows = (f.tables[table] || []).filter((r: any) => q.conds.every((c: any) => c(r)));
    const picked = rows.slice(q.from, Math.min(q.to + 1, rows.length)).slice(0, Math.min(q.max, 1000))
      .map((r: any) => q.cols === '*' ? { ...r } : Object.fromEntries(q.cols.split(',').map((c: string) => [c.trim(), r[c.trim()]])));
    const error = f.fail === table ? { message: 'internal' } : null;
    return Promise.resolve(q.head ? { data: null, count: rows.length, error } : { data: picked, count: null, error }).then(resolve);
  };
  return q;
}

beforeEach(() => {
  f.role = 'support'; f.fail = ''; f.ors = [];
  f.tables = {
    businesses: [
      { id: CHURCH, name: 'Grace Chapel', category: 'church' },
      { id: SALON, name: 'Ayodeji', category: 'salon' },
      { id: CAFE, name: 'Cafe', category: 'restaurant' },
    ],
    // The salon has crowdfunding switched on; the cafe never had it.
    business_capabilities: [
      { id: uuid(31), business_id: SALON, capability: 'crowdfunding', is_enabled: true },
      { id: uuid(32), business_id: CAFE, capability: 'chat', is_enabled: true },
    ],
    services: [
      { id: GIVE_SVC, business_id: SALON, service_type: 'giving' },
      { id: CUT_SVC, business_id: SALON, service_type: 'booking' },
      { id: CHURCH_SVC, business_id: CHURCH, service_type: 'giving' },
      { id: VISIT_SVC, business_id: CHURCH, service_type: 'booking' },
    ],
    bookings: [
      { id: BK_CUT, business_id: SALON, service_id: CUT_SVC, status: 'confirmed', created_at: '2026-12-01' },
      { id: BK_GIVE, business_id: SALON, service_id: GIVE_SVC, status: 'confirmed', created_at: '2026-12-01' },
      { id: BK_CHURCH, business_id: CHURCH, service_id: CHURCH_SVC, status: 'confirmed', created_at: '2026-12-01' },
      // An ordinary booking at the church (a pastoral visit): not a donation.
      { id: BK_CHURCH_VISIT, business_id: CHURCH, service_id: VISIT_SVC, status: 'confirmed', created_at: '2026-12-01' },
      { id: uuid(24), business_id: CAFE, service_id: null, status: 'confirmed', created_at: '2026-12-01' },
    ],
    notifications: [
      // Donation notice, as send-confirmation.ts writes it: type 'payment', no booking.
      { id: 'n-donation', business_id: SALON, booking_id: null, type: 'payment', body: 'New donation of 10 from Donor Dee' },
      { id: 'n-cut', business_id: SALON, booking_id: BK_CUT, type: 'payment', body: 'Payment received: Haircut' },
      { id: 'n-give', business_id: SALON, booking_id: BK_GIVE, type: 'payment', body: 'Payment received: Tithe from Tither Tee' },
      { id: 'n-reminder', business_id: SALON, booking_id: null, type: 'reminder_24h', body: 'Reminder' },
      { id: 'n-cafe', business_id: CAFE, booking_id: null, type: 'payment', body: 'Payment received at the cafe' },
      // An ordinary order payment notice at the crowdfunding salon (createPaymentNotification): it stays.
      { id: 'n-order', business_id: SALON, booking_id: null, type: 'payment', metadata: { payment_id: uuid(41) }, body: 'Order paid' },
      { id: 'n-church', business_id: CHURCH, booking_id: null, type: 'system', body: 'Grace Chapel news' },
      // The church has no capability rows: crowdfunding is on there by default, so this is a donation notice.
      { id: 'n-church-donation', business_id: CHURCH, booking_id: null, type: 'payment', body: 'New donation of 50 from Church Donor' },
      { id: 'n-church-give', business_id: CHURCH, booking_id: BK_CHURCH, type: 'payment', body: 'Payment received: Tithe' },
    ],
    support_tickets: [
      { id: 't-church', business_id: CHURCH, subject: 'Bot not replying', status: 'open' },
      { id: 't-salon', business_id: SALON, subject: 'Change hours', status: 'open' },
    ],
    campaigns: [{ id: 'c1', business_id: SALON, name: 'Roof fund', raised: 500, goal: 1000 }],
    customer_subscriptions: [
      { id: 's-give', business_id: SALON, service_id: GIVE_SVC, customer_id: 'u1', amount: 10 },
      { id: 's-cut', business_id: SALON, service_id: CUT_SVC, customer_id: 'u1', amount: 30 },
    ],
    alerts: [
      { id: 'a-platform', business_id: null, title: 'Platform notice' },
      { id: 'a-church', business_id: CHURCH, title: 'Church alert' },
    ],
    bot_sessions: [
      { id: 'b-donate', business_id: SALON, customer_phone: '+447000000777', current_step: 'enter_donation_amount', is_active: true },
      { id: 'b-book', business_id: SALON, customer_phone: '+447000000888', current_step: 'select_service', is_active: true },
      { id: 'b-idle', business_id: SALON, customer_phone: '+447000000999', current_step: null, is_active: true },
    ],
  };
  f.authClient.mockReset().mockReturnValue({
    from: (t: string) => makeQuery(t),
    auth: {
      getClaims: async () => ({ data: { claims: { sub: 'actor', session_id: 'session', aal: 'aal2' } } }),
      getUser: async () => ({ data: { user: { id: 'actor', email: 'staff@example.invalid', app_metadata: { role: f.role } } } }),
    },
    rpc: () => ({ maybeSingle: async () => ({ data: { session_exists: true }, error: null }) }),
  });
});

const query = async (body: Record<string, unknown>) => {
  const res = await POST(new NextRequest('https://staging.waaiio.com/api/admin/query', {
    method: 'POST', headers: { Origin: 'https://admin-staging.waaiio.com', 'Content-Type': 'application/json', Authorization: 'Bearer test' },
    body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
};
const ids = (r: { body: any }) => (r.body.data as any[]).map(x => x.id).sort();

for (const role of ['support', 'operations']) describe(`${role}: no donation rows, everything else stays`, () => {
  beforeEach(() => { f.role = role; });

  it('a church\'s support ticket is visible; so is the salon\'s (no shop-wide filter)', async () => {
    expect(ids(await query({ table: 'support_tickets' }))).toEqual(['t-church', 't-salon']);
    expect((await query({ table: 'support_tickets', select: 'id', count: 'exact' })).body.count).toBe(2);
    expect(f.ors.filter(o => o.startsWith('support_tickets:'))).toEqual([]);
  });

  it('notifications: no donation notice (church or crowdfunding shop) and no giving-booking notice; the church\'s other notices stay', async () => {
    const r = await query({ table: 'notifications' });
    expect(r.status).toBe(200);
    expect(ids(r)).toEqual(['n-cafe', 'n-church', 'n-cut', 'n-order', 'n-reminder']);
    expect(JSON.stringify(r.body)).not.toMatch(/Donor|Tither|Tithe|booking_id/);
    expect((await query({ table: 'notifications', select: 'id', count: 'exact' })).body.count).toBe(5);
  });

  it('bookings: no giving booking at any shop (the church\'s included); the church\'s ordinary booking stays; counts agree', async () => {
    expect(ids(await query({ table: 'bookings' }))).toEqual([BK_CUT, uuid(24), BK_CHURCH_VISIT].sort());
    expect((await query({ table: 'bookings', select: 'id', count: 'exact' })).body.count).toBe(3);
  });

  it('campaigns: none (every campaign is crowdfunding)', async () => {
    expect((await query({ table: 'campaigns' })).body).toEqual({ data: [], count: null });
    expect((await query({ table: 'campaigns', select: 'id', count: 'exact' })).body).toEqual({ data: null, count: 0 });
  });

  it('customer subscriptions: no recurring giving', async () => {
    expect(ids(await query({ table: 'customer_subscriptions' }))).toEqual(['s-cut']);
  });

  it('alerts stay, a church\'s included', async () => {
    expect(ids(await query({ table: 'alerts' }))).toEqual(['a-church', 'a-platform']);
  });

  it('a shop that switched crowdfunding off, or only ever ran a campaign, keeps its old donation notices hidden', async () => {
    f.tables.business_capabilities[0].is_enabled = false;
    expect(ids(await query({ table: 'notifications' }))).toEqual(['n-cafe', 'n-church', 'n-cut', 'n-order', 'n-reminder']);
    f.tables.business_capabilities = [];
    f.tables.campaigns = [{ id: 'c-old', business_id: SALON, name: 'Old fund', deleted_at: '2026-01-01' }];
    expect(ids(await query({ table: 'notifications' }))).toEqual(['n-cafe', 'n-church', 'n-cut', 'n-order', 'n-reminder']);
  });

  it('a failed read for the Giving rule is a 503, never unfiltered rows', async () => {
    f.fail = 'business_capabilities';
    expect((await query({ table: 'notifications' })).status).toBe(503);
  });

  it(`past ${MAX_QUERY_FILTER_IDS} ids the route refuses (503) instead of sending a partial filter`, async () => {
    for (let i = 0; i < MAX_QUERY_FILTER_IDS; i++) f.tables.services.push({ id: uuid(1000 + i), business_id: SALON, service_type: 'giving' });
    expect((await query({ table: 'bookings' })).status).toBe(503);
  });
});

describe('operations: bot sessions', () => {
  it('no session in a crowdfunding step; other sessions stay', async () => {
    f.role = 'operations';
    expect(ids(await query({ table: 'bot_sessions' }))).toEqual(['b-book', 'b-idle']);
    expect(f.ors.some(o => o.startsWith('bot_sessions:current_step.is.null,current_step.not.in.('))).toBe(true);
  });
});

for (const role of ['admin', 'finance']) describe(`${role}: unchanged`, () => {
  beforeEach(() => { f.role = role; });
  it('gets every row, with no Giving filter sent', async () => {
    expect(ids(await query({ table: 'notifications' }))).toEqual(['n-cafe', 'n-church', 'n-church-donation', 'n-church-give', 'n-cut', 'n-donation', 'n-give', 'n-order', 'n-reminder']);
    expect(ids(await query({ table: 'bookings' }))).toHaveLength(5);
    expect(ids(await query({ table: 'campaigns' }))).toEqual(['c1']);
    expect(f.ors).toEqual([]);
  });
});

describe('the rule itself', () => {
  it('the crowdfunding steps are exactly the crowdfunding flow\'s step ids', () => {
    const src = readFileSync('lib/bot/flows/crowdfunding.flow.ts', 'utf8');
    const stepIds = [...src.matchAll(/^  id: '([a-z_]+)',$/gm)].map(m => m[1]);
    expect([...CROWDFUNDING_STEPS].sort()).toEqual([...new Set(stepIds)].sort());
  });

  it('the notification types are still the five in migration 001 (a new type needs a look at the donation rule)', () => {
    const dir = 'supabase/migrations';
    const sql = readdirSync(dir).filter(n => n.endsWith('.sql')).map(n => readFileSync(`${dir}/${n}`, 'utf8')).join('\n');
    expect(sql).toMatch(/CREATE TYPE notification_type AS ENUM \('booking_confirmation', 'reminder_24h', 'reminder_2h', 'payment', 'system'\)/);
    // e.g. crowdfunding.flow.ts inserts 'transfer_proof_received' with a donor's name; it cannot be stored today.
    expect(sql).not.toMatch(/ALTER TYPE\s+(public\.)?notification_type/i);
    expect(sql).not.toMatch(/notifications[\s\S]{0,80}ALTER COLUMN type/i);
  });

  it('ordinary payment notices carry metadata.payment_id (pins payment-notification.ts)', () => {
    const src = readFileSync('lib/payments/payment-notification.ts', 'utf8');
    expect(src).toMatch(/type: 'payment'/);
    expect(src).toMatch(/metadata: \{ payment_id: opts\.paymentId \}/);
  });

  it('donation notices are written with type payment and no booking (pins send-confirmation.ts)', () => {
    const src = readFileSync('lib/payments/send-confirmation.ts', 'utf8');
    const notices = [...src.matchAll(/createNotification\(([\s\S]{0,400}?)New donation of/g)];
    expect(notices.length).toBeGreaterThanOrEqual(2);
    for (const [call] of notices) {
      expect(call).toMatch(/'payment'/);
      expect(call).not.toMatch(/booking_?[iI]d:\s*[a-zA-Z]/);
    }
  });
});
