/**
 * M604: Waaiio Delivery PR-2 — checkout quotes and the address lock (requirements r3.1 PR-2: WD-F10–F21, WD-S3–S5,
 * FR13, AT-5, AT-6, AT-20e, AT-20h, OL-T3).
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database). The migration is applied
 * again in beforeAll: a re-run changes nothing. Called as the app calls it: service_role through the public.svc_
 * wrappers; the shop's browser as `authenticated` with a JWT subject. Nothing is mocked.
 *
 * Time: desk hours, the on-call day and "ready before the desk closes" are read in the city's time zone at now().
 * The suite moves the test city to the fixed-offset zone where it is midday now, so it passes at any hour.
 *
 *   catalog      RLS, grants, column grants, policies, definer functions and helpers
 *   eligibility  OL-T3 (OL1 outside Lagos, OL2 no on-call admin, OL3 goods cap, OL7 route/plan), customer blocks,
 *                prep time, AT-20h order kinds (branch, tax, part-paid, logistics, quote request)
 *   quotes       fee computed in SQL = PR-1 formula, 30-minute expiry, service area, max distance, FR13 caps,
 *                immutable rows, void, state, re-quote (W-D9)
 *   binding      attach (AT-20e: delivery_address = the quote's), AT-5 refusals, catalog orders unchanged
 *   lock         AT-6 every role refused after payment, admin correction with reason and audit
 *   rollback     the rollback removes exactly M604; M604 re-applies; a second run changes nothing
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { priceDelivery, type Tariff } from '@/lib/waaiio-delivery/tariff';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M604 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8');
const MIGRATION = read('supabase/migrations/604_waaiio_delivery_checkout_quotes.sql');
pg.types.setTypeParser(1700, Number);
pg.types.setTypeParser(20, Number);
let pool: pg.Pool;
type Row = Record<string, any>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async (sql: string, args: unknown[] = []) => (await q(sql, args))[0];

async function asRole<T = Row>(role: 'service_role' | 'authenticated' | 'anon', sql: string, args: unknown[] = [], sub?: string): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (sub) await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub, role })]);
    await c.query(`SET LOCAL ROLE ${role}`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const svc = async (fn: string, args: unknown[]) =>
  (await asRole<{ r: any }>('service_role', `SELECT public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, args))[0].r;

const ADMIN = randomUUID(), NOT_ADMIN = randomUUID();
const CENTRE = { lat: 6.5244, lng: 3.3792 };
const north = (lat: number, metres: number) => lat + metres / 111195;
let LAGOS = '';
let TZ = 'Etc/GMT';

/** The fixed-offset zone where it is 12:xx now (Etc/GMT-N is UTC+N). */
function middayZone(now = new Date()): string {
  const off = ((12 - now.getUTCHours() + 36) % 24) - 12;
  return off === 0 ? 'Etc/GMT' : off > 0 ? `Etc/GMT-${off}` : `Etc/GMT+${-off}`;
}

let serial = 0;
const phone = () => `23480${String(10_000_000 + Math.floor(Math.random() * 89_999_999)).slice(0, 8)}`;

/** An eligible Lagos shop on Waaiio's own Paystack (route B1): approved pickup at the centre, prep time set. */
async function shop(o: { tier?: string; trial?: boolean; country?: string; gateway?: string | null; payout?: string | null;
  prep?: number | null; pickup?: boolean; enabled?: boolean } = {}) {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m604.test`]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m604.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier,
      latitude, longitude, payment_gateway, payout_mode, feature_trial_ends_at)
    VALUES ($1, 'm604 shop', $2, $3, 'NG', '1 Test Road', 'Lagos', '+2348000001' || $4, 'active', $5, $6, $7, $8, $9, $10)`,
  [id, `m604-${id}`, owner, String(serial++ % 100).padStart(3, '0'), o.tier ?? 'growth', CENTRE.lat, CENTRE.lng,
    o.gateway === undefined ? null : o.gateway, o.payout ?? 'platform_managed', o.trial ? new Date(Date.now() + 7 * 86400_000) : null]);
  if (o.prep !== null) {
    await q(`INSERT INTO public.delivery_settings (business_id, prep_minutes) VALUES ($1, $2)`, [id, o.prep ?? 0]);
  }
  if (o.pickup !== false) {
    const x = await svc('svc_wd_submit_pickup', [id, owner, `place-${randomUUID()}`, '12 Allen Avenue, Ikeja, Lagos',
      CENTRE.lat, CENTRE.lng, 'Blue gate', null, CENTRE.lat, CENTRE.lng, 'NG', false]);
    await svc('svc_wd_decide_pickup', [ADMIN, x.id, 'approve', null, null]);
  }
  if (o.enabled !== false) {
    await q(`INSERT INTO public.waaiio_delivery_shop_settings (business_id, enabled, terms_version, terms_accepted_by, terms_accepted_at)
      VALUES ($1, true, 1, $2, now())`, [id, owner]);
  }
  if (o.country) await q('UPDATE public.businesses SET country_code = $2 WHERE id = $1', [id, o.country]);
  // Sign-up starts the 14-day feature trial; a shop "without the trial" has it in the past.
  if (o.trial === false) await q(`UPDATE public.businesses SET feature_trial_ends_at = now() - interval '1 day' WHERE id = $1`, [id]);
  return { id, owner };
}

const check = (businessId: string, p: string | null, goods = 500_000, order: string | null = null) =>
  svc('svc_wdq_checkout_check', [businessId, p, goods, order, new Date().toISOString()]);

const DROP = { lat: north(CENTRE.lat, 3000), lng: CENTRE.lng };
const quotePhone = new Map<string, string>();
async function quote(businessId: string, o: { session?: string | null; phone?: string; metres?: number; goods?: number;
  lat?: number; lng?: number; source?: string; formatted?: string; notes?: string | null } = {}) {
  const p = o.phone ?? phone();
  const r = await svc('svc_wdq_create_quote', [businessId, o.session === undefined ? randomUUID() : o.session, p,
    o.source ?? 'pin', o.lat ?? DROP.lat, o.lng ?? DROP.lng, o.formatted ?? '5 Bode Thomas Street, Surulere, Lagos, Nigeria',
    'Surulere', o.notes ?? null, o.metres ?? 4200, o.goods ?? 500_000]);
  if (r?.quote_id) quotePhone.set(r.quote_id, p);
  return r;
}
/** Attach as the payment path will: the order is the quote's customer's (orders save the phone as "+digits"). */
async function attach(quoteId: string, orderId: string, businessId: string) {
  const p = quotePhone.get(quoteId);
  if (p) await q(`UPDATE public.orders SET delivery_phone = $2 WHERE id = $1 AND delivery_phone IS NULL`, [orderId, `+${p}`]);
  return svc('svc_wdq_attach_quote', [quoteId, orderId, businessId]);
}

async function order(businessId: string, o: { total?: number; status?: string; cols?: Record<string, unknown>; raw?: boolean } = {}) {
  const id = randomUUID();
  const cols = { delivery_address: 'typed by customer', ...(o.cols ?? {}) };
  const names = Object.keys(cols);
  // raw: a taxed order's snapshot is checked by M531's trigger; only its presence matters here, so the fixture skips it.
  const run = o.raw ? replica : q;
  await run(`INSERT INTO public.orders (id, reference_code, business_id, user_id, status, total_amount${names.map(n => `, ${n}`).join('')})
    VALUES ($1, $2, $3, (SELECT owner_id FROM public.businesses WHERE id = $3), $4, $5${names.map((_, i) => `, $${i + 6}`).join('')})`,
  [id, `M4${id.slice(0, 8)}`, businessId, o.status ?? 'pending', o.total ?? 5000, ...Object.values(cols)]);
  return id;
}
/**
 * A bare payment row. Since M609 a payment of an order with a delivery record must carry its delivery part and binds
 * the quote on insert (its own suite, waaiio-delivery-609, proves that); these tests call M604's functions directly,
 * so the fixture is written with triggers off.
 */
async function payment(businessId: string, orderId: string, amount = 5000) {
  const id = randomUUID();
  await replica(`INSERT INTO public.payments (id, business_id, order_id, amount, gateway_reference) VALUES ($1, $2, $3, $4, $5)`,
    [id, businessId, orderId, amount, `m604-${id}`]);
  return id;
}

/** Superuser only: run one statement with triggers off (fixtures the app would build through other guarded paths). */
async function replica(sql: string, args: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

/** Superuser only: move a quote's clock back (the guard trigger forbids it to every app role). */
async function backdate(quoteId: string, minutes: number) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    await c.query(`UPDATE public.delivery_quotes SET created_at = created_at - make_interval(mins => $2),
      expires_at = expires_at - make_interval(mins => $2) WHERE id = $1`, [quoteId, minutes]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 10 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a604@test.example', '{"role":"admin"}'),
      ($2, 'c604@test.example', '{}') ON CONFLICT (id) DO NOTHING`, [ADMIN, NOT_ADMIN]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a604@test.example') ON CONFLICT (id) DO NOTHING`, [ADMIN]);
  TZ = middayZone();
  LAGOS = (await one(`UPDATE public.delivery_cities SET active = true, centre_lat = $1, centre_lng = $2, radius_km = 40,
    timezone = $3 WHERE slug = 'lagos' RETURNING id`, [CENTRE.lat, CENTRE.lng, TZ])).id;
  await q(`UPDATE public.delivery_operational_settings SET value = 'true' WHERE key = 'waaiio_delivery_enabled'`);
  await q(`INSERT INTO public.delivery_shop_terms (version, body, prohibited_items, owner_ok_ref, published_by, step_up_id)
    VALUES (1, $1, '{Cash,Weapons}', 'Owner chat 2026-12-09 test', $2, $3) ON CONFLICT (version) DO NOTHING`,
  ['Waaiio Delivery shop terms for the M604 test suite. Riders collect only from the confirmed pickup point.', ADMIN, randomUUID()]);
  await q(`DELETE FROM public.delivery_shop_terms WHERE version > 1`);
  await q(`INSERT INTO public.delivery_on_call_admins (city_id, day, admin_user_id, set_by)
    VALUES ($1, (now() AT TIME ZONE $2)::date, $3, $3) ON CONFLICT (city_id, day) DO UPDATE SET admin_user_id = EXCLUDED.admin_user_id`,
  [LAGOS, TZ, ADMIN]);
});
afterAll(async () => { await pool?.end(); });

const DEFINERS = ['wdq_checkout_check', 'wdq_create_quote', 'wdq_void_quotes', 'wdq_quote_state', 'wdq_requote', 'wdq_attach_quote',
  'wdq_use_quote', 'wdq_lock_delivery_order', 'wdq_admin_correct_dropoff', 'wdq_erase_customer'];
const HELPERS = ['wdq_quote_guard', 'wdq_correction_allowed', 'wdq_erasure_allowed', 'wdq_delivery_order_guard',
  'wdq_orders_address_guard', 'wdq_checkout_blockers'];

describe('catalog', () => {
  it('both tables have RLS; anon nothing; service_role reads only; the owner reads chosen columns of their own records', async () => {
    for (const t of ['delivery_quotes', 'waaiio_delivery_orders']) {
      const r = await one(`SELECT c.relrowsecurity AS rls,
          has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS anon_any,
          has_any_column_privilege('anon', c.oid, 'SELECT') AS anon_cols,
          has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS auth_table,
          has_any_column_privilege('authenticated', c.oid, 'INSERT,UPDATE') AS auth_write_cols,
          has_table_privilege('service_role', c.oid, 'SELECT') AS svc_select,
          has_table_privilege('service_role', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS svc_write
        FROM pg_class c WHERE c.oid = ('public.' || $1)::regclass`, [t]);
      expect({ t, ...r }).toEqual({ t, rls: true, anon_any: false, anon_cols: false, auth_table: false, auth_write_cols: false,
        svc_select: true, svc_write: false });
    }
    expect(await one(`SELECT has_any_column_privilege('authenticated', 'public.delivery_quotes', 'SELECT') AS v`)).toEqual({ v: false });
    const cols = await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'waaiio_delivery_orders'
      AND has_column_privilege('authenticated', 'public.waaiio_delivery_orders', column_name, 'SELECT') ORDER BY column_name`);
    expect(cols.map(r => r.column_name)).toEqual(['business_id', 'created_at', 'currency', 'dropoff_area', 'dropoff_formatted',
      'dropoff_notes', 'fee_minor', 'locked_at', 'order_id', 'pickup_address', 'road_tenths_km', 'status']);
    expect(await q(`SELECT tablename, policyname, cmd, roles::text AS roles FROM pg_policies WHERE schemaname = 'public'
      AND tablename IN ('delivery_quotes', 'waaiio_delivery_orders') ORDER BY 1, 2`)).toEqual([
      { tablename: 'waaiio_delivery_orders', policyname: 'waaiio_delivery_orders_owner_read', cmd: 'SELECT', roles: '{authenticated}' },
    ]);
  });

  it('definers are SECURITY DEFINER with an empty search_path for service_role only; helpers and wrappers as designed', async () => {
    const fns = await q(`SELECT n.nspname AS schema, p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'private' AND p.proname LIKE 'wdq\\_%') OR (n.nspname = 'public' AND p.proname LIKE 'svc\\_wdq\\_%') ORDER BY 1, 2`);
    expect(fns.filter(f => f.schema === 'private').map(f => f.name).sort()).toEqual([...DEFINERS, ...HELPERS].sort());
    expect(fns.filter(f => f.schema === 'public').map(f => f.name).sort()).toEqual(DEFINERS.map(n => `svc_${n}`).sort());
    for (const f of fns) {
      const want = f.schema === 'public' ? { definer: false, anon: false, auth: false, svc: true }
        : DEFINERS.includes(f.name) ? { definer: true, anon: false, auth: false, svc: true }
          : { definer: false, anon: false, auth: false, svc: false };
      expect({ name: f.name, definer: f.definer, anon: f.anon, auth: f.auth, svc: f.svc }).toEqual({ name: f.name, ...want });
      if (f.schema === 'private' && DEFINERS.includes(f.name)) expect(f.config).toEqual(['search_path=""']);
    }
    // The three guard triggers, and none whose name the M599 rollback test counts.
    expect(await q(`SELECT tgrelid::regclass::text AS t, tgname FROM pg_trigger WHERE NOT tgisinternal
      AND tgname IN ('delivery_quotes_guard', 'waaiio_delivery_orders_guard', 'orders_waaiio_delivery_address_guard') ORDER BY 2`)).toEqual([
      { t: 'delivery_quotes', tgname: 'delivery_quotes_guard' },
      { t: 'orders', tgname: 'orders_waaiio_delivery_address_guard' },
      { t: 'waaiio_delivery_orders', tgname: 'waaiio_delivery_orders_guard' },
    ]);
  });

  it('anon and authenticated cannot call the checkout functions', async () => {
    const s = await shop();
    for (const role of ['anon', 'authenticated'] as const) {
      await expect(asRole(role, `SELECT public.svc_wdq_checkout_check($1, '2348011111111', 1, NULL, now())`, [s.id], s.owner))
        .rejects.toThrow(/permission denied/);
      await expect(asRole(role, `SELECT private.wdq_create_quote($1, NULL, '2348011111111', 'pin', 6.5, 3.4, 'x', 'y', NULL, 100, 1)`,
        [s.id], s.owner)).rejects.toThrow(/permission denied/);
    }
  });
});

describe('eligibility (OL-T3, WD-F19)', () => {
  it('an eligible shop and customer: no blockers, the city area and the approved pickup are returned', async () => {
    const s = await shop();
    const r = await check(s.id, phone());
    expect(r).toMatchObject({ eligible: true, blockers: [], city: { name: 'Lagos', country_code: 'NG', radius_km: 40 },
      pickup: { lat: CENTRE.lat, lng: CENTRE.lng } });
  });

  it('OL1: no approved Lagos pickup, or the city switched off, hides the option', async () => {
    const s = await shop({ pickup: false });
    expect(await check(s.id, phone())).toEqual({ eligible: false, blockers: ['no_approved_pickup'] });
    const t = await shop();
    await q(`UPDATE public.delivery_cities SET active = false WHERE id = $1`, [LAGOS]);
    try {
      expect((await check(t.id, phone())).blockers).toEqual(['city_inactive']);
    } finally { await q(`UPDATE public.delivery_cities SET active = true WHERE id = $1`, [LAGOS]); }
  });

  it('OL2: no on-call admin today hides the option', async () => {
    const s = await shop();
    const saved = await one(`DELETE FROM public.delivery_on_call_admins WHERE city_id = $1 AND day = (now() AT TIME ZONE $2)::date RETURNING *`, [LAGOS, TZ]);
    try {
      expect((await check(s.id, phone())).blockers).toEqual(['no_on_call_admin']);
      expect(await quote(s.id)).toEqual({ refused: 'not_eligible', blockers: ['no_on_call_admin'] });
    } finally {
      await q(`INSERT INTO public.delivery_on_call_admins (city_id, day, admin_user_id, set_by) VALUES ($1, $2, $3, $3)`,
        [saved.city_id, saved.day, saved.admin_user_id]);
    }
  });

  it('OL3: goods over ₦100,000 hide the option; exactly ₦100,000 is allowed', async () => {
    const s = await shop();
    expect((await check(s.id, phone(), 10_000_000)).eligible).toBe(true);
    expect((await check(s.id, phone(), 10_000_001)).blockers).toEqual(['goods_over_cap']);
    expect(await quote(s.id, { goods: 10_000_001 })).toEqual({ refused: 'not_eligible', blockers: ['goods_over_cap'] });
  });

  it('OL7: only Waaiio-held Paystack in Nigeria on Pro, Premium or the trial', async () => {
    const own = await shop();
    await q(`INSERT INTO public.business_payment_credentials (business_id, gateway, is_active, verified_at, secret_key)
      VALUES ($1, 'paystack', true, now(), 'enc:m604-test')`, [own.id]);
    expect((await check(own.id, phone())).blockers).toEqual(['route_not_supported']);
    expect((await check((await shop({ payout: 'direct_split' })).id, phone())).blockers).toEqual(['route_not_supported']);
    expect((await check((await shop({ gateway: 'stripe' })).id, phone())).blockers).toEqual(['route_not_supported']);
    expect((await check((await shop({ country: 'GH' })).id, phone())).blockers).toEqual(['route_not_supported']);
    expect((await check((await shop({ gateway: 'paystack' })).id, phone())).eligible).toBe(true);
    expect((await check((await shop({ tier: 'free', trial: false })).id, phone())).blockers).toEqual(['plan']);
    expect((await check((await shop({ tier: 'free', trial: true })).id, phone())).eligible).toBe(true);
    expect((await check((await shop({ tier: 'business' })).id, phone())).eligible).toBe(true);
  });

  it('blocked or suspended customers, unknown numbers, no prep time, inactive or suspended shops are refused', async () => {
    const s = await shop();
    const blocked = phone(), suspended = phone();
    await q(`INSERT INTO public.blocked_phones (business_id, phone) VALUES ($1, $2)`, [s.id, `+${blocked}`]);
    await q(`INSERT INTO public.customer_suspensions (phone, reason, suspended_by) VALUES ($1, 'M604 test suspension', $2)`, [suspended, ADMIN]);
    expect((await check(s.id, blocked)).blockers).toEqual(['customer_blocked']);
    expect((await check(s.id, suspended)).blockers).toEqual(['customer_blocked']);
    expect((await check(s.id, '+234 801')).blockers).toEqual(['customer_unknown']);
    expect((await check(s.id, null)).blockers).toEqual(['customer_unknown']);
    expect((await check((await shop({ prep: null })).id, phone())).blockers).toEqual(['no_prep_time']);
    const t = await shop();
    await q(`UPDATE public.businesses SET status = 'suspended', messaging_suspended = true WHERE id = $1`, [t.id]);
    expect((await check(t.id, phone())).blockers).toEqual(['shop_not_active', 'messaging_suspended']);
  });

  it('AT-20h: branch, taxed, part-paid, logistics and price-request orders, and closed orders, are not served', async () => {
    const s = await shop();
    const p = phone();
    expect((await check(s.id, p, 500_000, await order(s.id))).blockers).toEqual([]);
    const branch = await one(`INSERT INTO public.business_locations (business_id, name, address) VALUES ($1, 'Branch', '2 Road') RETURNING id`, [s.id]);
    expect((await check(s.id, p, 500_000, await order(s.id, { cols: { location_id: branch.id } }))).blockers).toEqual(['branch_order']);
    expect((await check(s.id, p, 500_000, await order(s.id, { cols: { tax_snapshot: JSON.stringify({ taxAmount: 375 }) }, raw: true }))).blockers)
      .toEqual(['taxed_order']);
    expect((await check(s.id, p, 500_000, await order(s.id, { cols: { deposit_amount: 1000 } }))).blockers).toEqual(['part_paid_order']);
    expect((await check(s.id, p, 500_000, await order(s.id, { cols: { pickup_address: 'A', dropoff_address: 'B' } }))).blockers)
      .toEqual(['logistics_order']);
    expect((await check(s.id, p, 500_000, await order(s.id, { status: 'confirmed' }))).blockers).toEqual(['order_not_open']);
    const other = await shop();
    expect((await check(s.id, p, 500_000, await order(other.id))).blockers).toEqual(['order_not_found']);
  });
});

describe('quotes (WD-F10–F14, FR13)', () => {
  it('the fee is computed in SQL from the road distance with the PR-1 formula; the quote lasts 30 minutes', async () => {
    const s = await shop();
    const ctx = await svc('svc_wd_quote_context', [s.id, new Date().toISOString()]);
    const t = ctx.tariff as Tariff;
    const want = priceDelivery(t, 4200);
    if (!want.offered) throw new Error('tariff refuses 4.2 km');
    const r = await quote(s.id, { metres: 4200, notes: 'Blue gate, ask for Ada' });
    expect(r).toMatchObject({ fee_minor: want.feeMinor, road_tenths_km: 42, currency: 'NGN', area: 'Surulere',
      formatted: '5 Bode Thomas Street, Surulere, Lagos, Nigeria' });
    const row = await one(`SELECT *, extract(epoch FROM expires_at - created_at)::int AS life FROM public.delivery_quotes WHERE id = $1`, [r.quote_id]);
    expect(row).toMatchObject({ business_id: s.id, fee_minor: want.feeMinor, rider_pay_minor: want.riderPayMinor, life: 1800,
      dropoff_source: 'pin', dropoff_notes: 'Blue gate, ask for Ada', goods_minor: 500_000, order_id: null, voided_at: null,
      used_by_payment_id: null, maps_provider: 'google', tariff_version: (ctx.tariff as { version: number }).version });
  });

  it('outside the service area, beyond the maximum distance and bad input are refused and write nothing', async () => {
    const s = await shop();
    const session = randomUUID();
    const before = (await one(`SELECT count(*)::int AS n FROM public.delivery_quotes`)).n;
    expect(await quote(s.id, { session, lat: north(CENTRE.lat, 45_000) })).toEqual({ refused: 'outside_service_area' });
    expect(await quote(s.id, { session, metres: 1_000_000 })).toEqual({ refused: 'beyond_max_distance' });
    expect(await quote(s.id, { session, source: 'gps' })).toEqual({ refused: 'invalid_request' });
    expect(await quote(s.id, { session, metres: -1 })).toEqual({ refused: 'invalid_request' });
    expect(await quote(s.id, { session, formatted: ' ' })).toEqual({ refused: 'invalid_request' });
    expect((await one(`SELECT count(*)::int AS n FROM public.delivery_quotes`)).n).toBe(before);
  });

  it('FR13: at most 5 quotes per session and 20 per phone in 24 hours; a new quote voids the session\'s open one', async () => {
    const s = await shop();
    const session = randomUUID(), p = phone();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await quote(s.id, { session, phone: p })).quote_id);
    expect(await quote(s.id, { session, phone: p })).toEqual({ refused: 'quote_limit' });
    const open = await q(`SELECT id FROM public.delivery_quotes WHERE session_id = $1 AND voided_at IS NULL`, [session]);
    expect(open.map(r => r.id)).toEqual([ids[4]]);
    for (let i = 0; i < 15; i++) expect((await quote(s.id, { phone: p })).quote_id).toBeTruthy();
    expect(await quote(s.id, { phone: p })).toEqual({ refused: 'quote_limit' });
    expect((await quote(s.id)).quote_id).toBeTruthy(); // another phone is unaffected
  });

  it('a quote row is never edited or deleted by any role; void, state and re-quote behave', async () => {
    const s = await shop();
    const session = randomUUID();
    const r = await quote(s.id, { session });
    await expect(q(`UPDATE public.delivery_quotes SET fee_minor = 1 WHERE id = $1`, [r.quote_id])).rejects.toThrow(/cannot be edited/);
    await expect(q(`DELETE FROM public.delivery_quotes WHERE id = $1`, [r.quote_id])).rejects.toThrow(/never deleted/);
    await expect(asRole('service_role', `UPDATE public.delivery_quotes SET fee_minor = 1 WHERE id = $1`, [r.quote_id])).rejects.toThrow(/permission denied/);
    expect(await svc('svc_wdq_quote_state', [r.quote_id, s.id, session])).toMatchObject({ usable: true, fee_minor: r.fee_minor });
    expect(await svc('svc_wdq_quote_state', [r.quote_id, s.id, randomUUID()])).toEqual({ usable: false, reason: 'not_found' });
    expect(await svc('svc_wdq_quote_state', [r.quote_id, (await shop()).id, session])).toEqual({ usable: false, reason: 'not_found' });
    await backdate(r.quote_id, 31);
    expect(await svc('svc_wdq_quote_state', [r.quote_id, s.id, session])).toEqual({ usable: false, reason: 'expired' });
    // W-D9: the same point priced again with the current tariff; the expired one is void afterwards.
    const again = await svc('svc_wdq_requote', [r.quote_id, s.id, session, 500_000]);
    expect(again).toMatchObject({ fee_minor: r.fee_minor, road_tenths_km: r.road_tenths_km, area: r.area, formatted: r.formatted });
    expect(again.quote_id).not.toBe(r.quote_id);
    expect(await svc('svc_wdq_requote', [again.quote_id, s.id, randomUUID(), 500_000])).toEqual({ refused: 'not_found' });
    expect(await svc('svc_wdq_void_quotes', [s.id, session])).toBe(1);
    expect(await svc('svc_wdq_quote_state', [again.quote_id, s.id, session])).toEqual({ usable: false, reason: 'voided' });
    await expect(q(`UPDATE public.delivery_quotes SET voided_at = NULL WHERE id = $1`, [again.quote_id])).rejects.toThrow(/stays void/);
  });
});

describe('binding a quote to an order and a payment (AT-20e, AT-5)', () => {
  it('AT-20e: a new drop-off voids the old quote; only the new one attaches; delivery_address is the quote\'s and can\'t change', async () => {
    const s = await shop();
    const session = randomUUID(), p = phone();
    const a = await quote(s.id, { session, phone: p });
    const b = await quote(s.id, { session, phone: p, formatted: '9 Adeola Odeku Street, Victoria Island, Lagos, Nigeria', metres: 6100 });
    const o = await order(s.id);
    await expect(attach(a.quote_id, o, s.id)).rejects.toThrow(/wd_attach_refused: quote_voided/);
    expect(await attach(b.quote_id, o, s.id)).toMatchObject({ order_id: o, quote_id: b.quote_id,
      delivery_address: '9 Adeola Odeku Street, Victoria Island, Lagos, Nigeria' });
    expect(await one(`SELECT delivery_address FROM public.orders WHERE id = $1`, [o])).toEqual({
      delivery_address: '9 Adeola Odeku Street, Victoria Island, Lagos, Nigeria' });
    expect(await one(`SELECT dropoff_formatted, fee_minor, status, locked_at FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o]))
      .toEqual({ dropoff_formatted: '9 Adeola Odeku Street, Victoria Island, Lagos, Nigeria', fee_minor: b.fee_minor,
        status: 'awaiting_payment', locked_at: null });
    // The address on the order can't move away from the quote's, by anyone (bot free text, dashboard, service role).
    await expect(q(`UPDATE public.orders SET delivery_address = 'somewhere else' WHERE id = $1`, [o])).rejects.toThrow(/can't be changed/);
    // Second attach of either side refused.
    await expect(attach(b.quote_id, await order(s.id), s.id)).rejects.toThrow(/quote_has_order/);
    const c = await quote(s.id, { phone: p });
    await expect(attach(c.quote_id, o, s.id)).rejects.toThrow(/order_has_delivery/);
  });

  it('attach refuses another shop\'s quote or order, changed goods, an expired quote and an ineligible order', async () => {
    const s = await shop(), other = await shop();
    const p = phone();
    const r = await quote(s.id, { phone: p });
    await expect(attach(r.quote_id, await order(s.id), other.id)).rejects.toThrow(/quote_not_found/);
    await expect(attach(r.quote_id, await order(other.id), s.id)).rejects.toThrow(/order_not_found/);
    await expect(attach(r.quote_id, await order(s.id, { total: 5001 }), s.id)).rejects.toThrow(/goods_changed/);
    await expect(attach(r.quote_id, await order(s.id, { cols: { tax_snapshot: '{}' }, raw: true }), s.id))
      .rejects.toThrow(/taxed_order/);
    const late = await quote(s.id, { phone: p });
    await backdate(late.quote_id, 31);
    await expect(attach(late.quote_id, await order(s.id), s.id)).rejects.toThrow(/quote_expired/);
    // Nothing was written by any refusal.
    expect((await one(`SELECT count(*)::int AS n FROM public.waaiio_delivery_orders WHERE business_id = ANY($1)`, [[s.id, other.id]])).n).toBe(0);
  });

  it('AT-5: a payment binds only its own shop\'s, order\'s, live, unused quote at exactly the quoted fee', async () => {
    const s = await shop(), other = await shop();
    const r = await quote(s.id);
    const o = await order(s.id);
    await attach(r.quote_id, o, s.id);
    const pay = await payment(s.id, o);
    const use = (quoteId: string | null, biz: string, ord: string, pid: string, fee: number) =>
      svc('svc_wdq_use_quote', [quoteId, biz, ord, pid, fee]);
    await expect(use(null, s.id, o, pay, r.fee_minor)).rejects.toThrow(/no_quote/);
    await expect(use(r.quote_id, other.id, o, pay, r.fee_minor)).rejects.toThrow(/other_business/);
    await expect(use(r.quote_id, s.id, await order(s.id), pay, r.fee_minor)).rejects.toThrow(/other_order/);
    await expect(use(r.quote_id, s.id, o, pay, r.fee_minor - 100)).rejects.toThrow(/wd_quote_refused: amount/);
    await expect(use(r.quote_id, s.id, o, pay, r.fee_minor + 100)).rejects.toThrow(/wd_quote_refused: amount/);
    await expect(use(r.quote_id, s.id, o, await payment(other.id, o), r.fee_minor)).rejects.toThrow(/payment_mismatch/);
    await expect(use(r.quote_id, s.id, o, await payment(s.id, await order(s.id)), r.fee_minor)).rejects.toThrow(/payment_mismatch/);
    expect(await use(r.quote_id, s.id, o, pay, r.fee_minor)).toEqual({ quote_id: r.quote_id, fee_minor: r.fee_minor, currency: 'NGN' });
    await expect(use(r.quote_id, s.id, o, await payment(s.id, o), r.fee_minor)).rejects.toThrow(/wd_quote_refused: used/);
    // Expired and voided quotes are refused too.
    const late = await quote(s.id);
    const o2 = await order(s.id);
    await attach(late.quote_id, o2, s.id);
    await backdate(late.quote_id, 31);
    await expect(use(late.quote_id, s.id, o2, await payment(s.id, o2), late.fee_minor)).rejects.toThrow(/expired/);
    const session = randomUUID();
    const v = await quote(s.id, { session });
    await svc('svc_wdq_void_quotes', [s.id, session]);
    await expect(use(v.quote_id, s.id, o2, await payment(s.id, o2), v.fee_minor)).rejects.toThrow(/other_order|voided/);
  });

  // PR #1319 reviews: a quote attaches only to its own customer's order (B P3-1), and a quote tied to an order is no
  // longer reported usable (B P3-2).
  it('attach refuses another customer\'s order; a quote tied to an order is not usable any more', async () => {
    const s = await shop();
    const session = randomUUID();
    const r = await quote(s.id, { session });
    const stranger = await order(s.id, { cols: { delivery_phone: `+${phone()}` } });
    await expect(svc('svc_wdq_attach_quote', [r.quote_id, stranger, s.id])).rejects.toThrow(/wd_attach_refused: other_customer/);
    const nobody = await order(s.id);
    await expect(svc('svc_wdq_attach_quote', [r.quote_id, nobody, s.id])).rejects.toThrow(/wd_attach_refused: other_customer/);
    expect(await svc('svc_wdq_quote_state', [r.quote_id, s.id, session])).toMatchObject({ usable: true });
    const o = await order(s.id);
    await attach(r.quote_id, o, s.id);
    expect(await svc('svc_wdq_quote_state', [r.quote_id, s.id, session])).toEqual({ usable: false, reason: 'has_order' });
  });

  it('orders without Waaiio Delivery (catalog, bot, dashboard) change their address exactly as before', async () => {
    const s = await shop();
    const o = await order(s.id);
    await q(`UPDATE public.orders SET delivery_address = 'changed by the shop' WHERE id = $1`, [o]);
    expect((await one(`SELECT delivery_address FROM public.orders WHERE id = $1`, [o])).delivery_address).toBe('changed by the shop');
    expect((await one(`SELECT count(*)::int AS n FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o])).n).toBe(0);
  });
});

describe('the address lock after payment (AT-6, WD-F15/F16)', () => {
  async function paidOrder() {
    const s = await shop();
    const r = await quote(s.id, { notes: 'Blue gate' });
    const o = await order(s.id);
    await attach(r.quote_id, o, s.id);
    const pay = await payment(s.id, o);
    return { s, r, o, pay };
  }

  it('only the payment bound to the quote locks it; the lock is idempotent and permanent', async () => {
    const { s, r, o, pay } = await paidOrder();
    await expect(svc('svc_wdq_lock_delivery_order', [o, pay])).rejects.toThrow(/payment_not_bound/);
    await svc('svc_wdq_use_quote', [r.quote_id, s.id, o, pay, r.fee_minor]);
    await expect(svc('svc_wdq_lock_delivery_order', [o, await payment(s.id, o)])).rejects.toThrow(/payment_not_bound/);
    expect(await svc('svc_wdq_lock_delivery_order', [o, pay])).toEqual({ order_id: o, already: false });
    expect(await svc('svc_wdq_lock_delivery_order', [o, pay])).toEqual({ order_id: o, already: true });
    await expect(svc('svc_wdq_lock_delivery_order', [o, await payment(s.id, o)])).rejects.toThrow(/locked_by_other_payment/);
    await expect(svc('svc_wdq_lock_delivery_order', [randomUUID(), pay])).rejects.toThrow(/not_found/);
    expect(await one(`SELECT status, locked_by_payment_id FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o]))
      .toEqual({ status: 'paid', locked_by_payment_id: pay });
    await expect(q(`UPDATE public.waaiio_delivery_orders SET locked_at = NULL, status = 'awaiting_payment' WHERE order_id = $1`, [o]))
      .rejects.toThrow(/stays locked/);
  });

  it('AT-6: after payment no role changes the drop-off — owner, staff browser, service role, database owner', async () => {
    const { s, r, o, pay } = await paidOrder();
    await svc('svc_wdq_use_quote', [r.quote_id, s.id, o, pay, r.fee_minor]);
    await svc('svc_wdq_lock_delivery_order', [o, pay]);
    await expect(q(`UPDATE public.waaiio_delivery_orders SET dropoff_formatted = 'elsewhere' WHERE order_id = $1`, [o])).rejects.toThrow(/locked after payment/);
    await expect(q(`UPDATE public.waaiio_delivery_orders SET fee_minor = 1 WHERE order_id = $1`, [o])).rejects.toThrow(/not edited|locked/);
    await expect(q(`DELETE FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o])).rejects.toThrow(/never deleted/);
    await expect(q(`UPDATE public.orders SET delivery_address = 'elsewhere' WHERE id = $1`, [o])).rejects.toThrow(/can't be changed/);
    for (const role of ['service_role', 'authenticated', 'anon'] as const) {
      await expect(asRole(role, `UPDATE public.waaiio_delivery_orders SET dropoff_formatted = 'x' WHERE order_id = $1`, [o], s.owner))
        .rejects.toThrow(/permission denied/);
    }
    // The owner still reads the allowed columns of their own record, and nobody else's.
    expect(await asRole('authenticated', `SELECT dropoff_formatted, fee_minor, status FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o], s.owner))
      .toEqual([{ dropoff_formatted: r.formatted, fee_minor: r.fee_minor, status: 'paid' }]);
    expect(await asRole('authenticated', `SELECT order_id FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o], randomUUID())).toEqual([]);
    await expect(asRole('authenticated', `SELECT dropoff_lat FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o], s.owner))
      .rejects.toThrow(/permission denied/);
  });

  it('an admin corrects a locked drop-off with a reason; it is audited; nothing else may', async () => {
    const { s, r, o, pay } = await paidOrder();
    const fix = (admin: string, reason: string | null, order = o) =>
      svc('svc_wdq_admin_correct_dropoff', [admin, order, '5 Bode Thomas Street, Surulere (back gate)', 'Back gate', DROP.lat, DROP.lng + 0.0005, reason]);
    await expect(fix(ADMIN, 'customer called: back gate')).rejects.toThrow(/not_locked/);
    await svc('svc_wdq_use_quote', [r.quote_id, s.id, o, pay, r.fee_minor]);
    await svc('svc_wdq_lock_delivery_order', [o, pay]);
    await expect(fix(NOT_ADMIN, 'customer called: back gate')).rejects.toThrow(/not_admin/);
    await expect(fix(ADMIN, null)).rejects.toThrow(/reason_required/);
    expect(await fix(ADMIN, 'customer called: back gate')).toEqual({ order_id: o, corrected: true });
    expect(await one(`SELECT dropoff_formatted, dropoff_notes, fee_minor FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o]))
      .toEqual({ dropoff_formatted: '5 Bode Thomas Street, Surulere (back gate)', dropoff_notes: 'Back gate', fee_minor: r.fee_minor });
    expect((await one(`SELECT delivery_address FROM public.orders WHERE id = $1`, [o])).delivery_address).toBe('5 Bode Thomas Street, Surulere (back gate)');
    const audit = await one(`SELECT actor_id, details FROM public.admin_audit_logs WHERE action = 'waaiio_delivery_dropoff_correct' AND entity_id = $1`, [o]);
    expect(audit).toMatchObject({ actor_id: ADMIN, details: { admin_id: ADMIN, business_id: s.id, reason: 'customer called: back gate' } });
    // The correction flag never outlives the function.
    await expect(q(`UPDATE public.waaiio_delivery_orders SET dropoff_formatted = 'again' WHERE order_id = $1`, [o])).rejects.toThrow(/locked after payment/);
  });
});

// PR #1319 review A P2-3 (Owner 2026-12-08b, "customer delete clears order contacts"): /api/customers/delete first
// calls svc_wdq_erase_customer, then clears the order contact fields with one UPDATE. This runs those two statements
// as the route sends them (the UPDATE is the route's own, filters included) against the real triggers.
describe('customer delete (Owner 2026-12-08b)', () => {
  const ROUTE_UPDATE = `UPDATE public.orders SET delivery_phone = NULL, delivery_address = NULL, pickup_address = NULL,
      dropoff_address = NULL, notes = NULL
    WHERE business_id = $1 AND delivery_phone = ANY($2) AND status IN ('delivered', 'cancelled') RETURNING id`;

  async function lockedOrder(s: { id: string }, p: string, status: string) {
    const r = await quote(s.id, { phone: p, notes: 'Blue gate' });
    const o = await order(s.id);
    await attach(r.quote_id, o, s.id);
    const pay = await payment(s.id, o);
    await svc('svc_wdq_use_quote', [r.quote_id, s.id, o, pay, r.fee_minor]);
    await svc('svc_wdq_lock_delivery_order', [o, pay]);
    await q(`UPDATE public.orders SET status = $2 WHERE id = $1`, [o, status]);
    return { r, o };
  }

  it('the route\'s order update is refused until the drop-offs are erased; then it clears them, keeping price and area', async () => {
    const s = await shop(), other = await shop();
    const p = phone();
    const done = await lockedOrder(s, p, 'delivered');
    const cancelled = await lockedOrder(s, p, 'cancelled');
    const elsewhere = await lockedOrder(other, p, 'delivered');
    const session = randomUUID();
    const open = await quote(s.id, { phone: p, session });
    const phones = [p, `+${p}`];
    // Without the erase the guard refuses the whole update (the 500 the reviewers found); nothing changes.
    await expect(q(ROUTE_UPDATE, [s.id, phones])).rejects.toThrow(/can't be changed/);
    expect(await svc('svc_wdq_erase_customer', [s.id, `+${p}`])).toEqual({ records: 2, quotes: 3 });
    expect((await q(ROUTE_UPDATE, [s.id, phones])).map(r => r.id).sort()).toEqual([done.o, cancelled.o].sort());
    for (const { o } of [done, cancelled]) {
      expect(await one(`SELECT delivery_address, delivery_phone FROM public.orders WHERE id = $1`, [o])).toEqual({ delivery_address: null, delivery_phone: null });
      expect(await one(`SELECT dropoff_formatted, dropoff_notes, dropoff_lat::float AS lat, dropoff_lng::float AS lng, dropoff_area,
          fee_minor, status, erased_at IS NOT NULL AS erased FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o]))
        .toEqual({ dropoff_formatted: 'Deleted', dropoff_notes: null, lat: 0, lng: 0, dropoff_area: 'Surulere',
          fee_minor: done.r.fee_minor, status: 'paid', erased: true });
    }
    expect(await one(`SELECT dropoff_formatted, dropoff_notes, dropoff_lat::float AS lat, voided_at IS NOT NULL AS voided,
        used_by_payment_id IS NOT NULL AS used FROM public.delivery_quotes WHERE id = $1`, [done.r.quote_id]))
      .toEqual({ dropoff_formatted: 'Deleted', dropoff_notes: null, lat: 0, voided: false, used: true });
    // A quote still open in a checkout is voided as well as erased.
    expect(await svc('svc_wdq_quote_state', [open.quote_id, s.id, session])).toEqual({ usable: false, reason: 'voided' });
    // Another shop's records of the same customer are untouched.
    expect((await one(`SELECT dropoff_formatted FROM public.waaiio_delivery_orders WHERE order_id = $1`, [elsewhere.o])).dropoff_formatted)
      .toBe(elsewhere.r.formatted);
    // Once only, and nothing else may change through it.
    expect(await svc('svc_wdq_erase_customer', [s.id, p])).toEqual({ records: 0, quotes: 0 });
    await expect(q(`UPDATE public.orders SET delivery_address = 'back again' WHERE id = $1`, [done.o])).rejects.toThrow(/can't be changed/);
  });

  it('records of open orders are not erased; the erase flag can\'t be used by hand; app roles can\'t call it', async () => {
    const s = await shop();
    const p = phone();
    const r = await quote(s.id, { phone: p });
    const o = await order(s.id);
    await attach(r.quote_id, o, s.id);
    expect(await svc('svc_wdq_erase_customer', [s.id, p])).toEqual({ records: 0, quotes: 0 });
    expect((await one(`SELECT dropoff_formatted FROM public.waaiio_delivery_orders WHERE order_id = $1`, [o])).dropoff_formatted).toBe(r.formatted);
    await expect(svc('svc_wdq_erase_customer', [s.id, 'not a phone'])).rejects.toThrow(/wd_erase_refused: invalid_request/);
    // An app role that sets the flag by hand still can't write (only the definer, as the table owner, can)…
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL role = service_role`);
      await c.query(`SELECT set_config('waaiio.wd_customer_erasure', 'on', true)`);
      await expect(c.query(`UPDATE public.waaiio_delivery_orders SET dropoff_formatted = 'x', erased_at = now() WHERE order_id = $1`, [o]))
        .rejects.toThrow(/permission denied/);
    } finally { await c.query('ROLLBACK'); c.release(); }
    // …and erased_at with any priced field, or a second erase, is refused to everyone.
    await expect(q(`UPDATE public.waaiio_delivery_orders SET erased_at = now(), fee_minor = 1 WHERE order_id = $1`, [o])).rejects.toThrow(/not edited/);
    await expect(q(`UPDATE public.delivery_quotes SET erased_at = now(), dropoff_formatted = 'x' WHERE id = $1`, [r.quote_id])).rejects.toThrow(/cannot be edited/);
    for (const role of ['anon', 'authenticated'] as const) {
      await expect(asRole(role, `SELECT public.svc_wdq_erase_customer($1, $2)`, [s.id, p], s.owner)).rejects.toThrow(/permission denied/);
    }
  });
});

describe('rollback and re-run (Release Gate V2 §2)', () => {
  it('the rollback removes exactly what M604 adds; M604 re-applies; a second run changes nothing', async () => {
    const strip = (f: string) => read(f).replace(/^(BEGIN|COMMIT);$/gm, '');
    const shape = `SELECT
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE (n.nspname = 'private' AND p.proname LIKE 'wdq\\_%') OR (n.nspname = 'public' AND p.proname LIKE 'svc\\_wdq\\_%'))::int AS fns,
      (SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('delivery_quotes', 'waaiio_delivery_orders'))::int AS tables,
      (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('delivery_quotes_guard', 'waaiio_delivery_orders_guard',
        'orders_waaiio_delivery_address_guard'))::int AS triggers,
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE (n.nspname = 'private' AND p.proname LIKE 'wd\\_%') OR (n.nspname = 'public' AND p.proname LIKE 'svc\\_wd\\_%'))::int AS m603_fns`;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const [live] = (await c.query(shape)).rows;
      expect(live).toMatchObject({ fns: 26, tables: 2, triggers: 3 });
      // M618 (alerts and stops, on M617), M617 (the desk) and M609 (Waaiio Delivery money) are built on M604's delivery
      // records: they are rolled back first.
      await c.query(strip('docs/ops/618-waaiio-delivery-alerts-stops-rollback.sql'));
      await c.query(strip('docs/ops/617-waaiio-delivery-desk-rollback.sql'));
      await c.query(strip('docs/ops/609-waaiio-delivery-money-rollback.sql'));
      await c.query(strip('docs/ops/604-waaiio-delivery-checkout-quotes-rollback.sql'));
      expect((await c.query(shape)).rows[0]).toEqual({ fns: 0, tables: 0, triggers: 0, m603_fns: live.m603_fns });
      await c.query(strip('supabase/migrations/604_waaiio_delivery_checkout_quotes.sql'));
      expect((await c.query(shape)).rows[0]).toEqual(live);
      await c.query(strip('supabase/migrations/604_waaiio_delivery_checkout_quotes.sql'));
      expect((await c.query(shape)).rows[0]).toEqual(live);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
