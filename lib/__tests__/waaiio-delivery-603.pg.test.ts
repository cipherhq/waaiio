/**
 * M603: Waaiio Delivery PR-1 — pickup locations, cities, tariffs, operational settings, shop terms, on-call admin,
 * geocode cache (requirements r3.1 §10b PR-1).
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database). The migration is applied
 * again in beforeAll: a re-run changes nothing. Called as the app calls it: service_role through the public.svc_
 * wrappers; the shop's browser as `authenticated` with a JWT subject. Nothing is mocked.
 *
 *   catalog   RLS, grants, policies, definer functions, helpers, ships switched off, Lagos v1 seeded
 *   tariffs   AT-1/AT-1b SQL = TS formula, AT-1c negative Waaiio share refused, append-only, step-up binding
 *   pickup    AT-4 (profile coordinates never used; 151 m refused; unapproved → no quote), AT-20h country mismatch,
 *             review/override, approval replaces, immutable rows, owner-only reads
 *   settings  OL-T1 tighten vs loosen (Owner OK), Owner-only values, platform switch, city area, history append-only
 *   terms     OL-T2 the shop switch needs the current terms (incl. prohibited items) and a pickup location
 *   on-call   OL2 named admin per day, desk hours, blockers
 *   cache     WD-S8 geocode cache expires within 30 days
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { LAGOS_TARIFF_V1, priceDelivery, tariffProblem, type Tariff } from '@/lib/waaiio-delivery/tariff';
import {
  cityAreaDbValues, cityAreaStepUpParams, settingStepUpParams, tariffDbValues, tariffStepUpParams, termsItems,
  termsStepUpParams, trimSpaces,
} from '@/lib/waaiio-delivery/step-up-params';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M603 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/603_waaiio_delivery_settings.sql'), 'utf8');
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

const ADMIN = randomUUID(), ADMIN2 = randomUUID(), NOT_ADMIN = randomUUID();
const SESSION = 'sess-603';
let LAGOS = '';
const LAGOS_CENTRE = { lat: 6.5244, lng: 3.3792 };

/** A verified step-up grant bound to the exact parameters (as /api/admin/step-up/verify leaves it). */
async function stepUp(action: string, target: string, params: Record<string, unknown>, admin = ADMIN): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
    VALUES ($1, $2, $3, $4, $5, $6, now())`,
  [id, admin, SESSION, action, target, createHash('sha256').update(stableStringify(params), 'utf8').digest('hex')]);
  return id;
}

async function setSetting(key: string, value: number | boolean, reason = 'pilot readiness change', ownerOk: string | null = null) {
  const step = await stepUp('delivery_setting_change', key, settingStepUpParams(value, reason, ownerOk));
  return svc('svc_wd_set_setting', [ADMIN, SESSION, key, JSON.stringify(value), reason, ownerOk, step]);
}
const OWNER_OK = 'Owner chat 2026-12-09: "yes, turn it on"';

async function setArea(area: { centreLat: number; centreLng: number; radiusKm: number; active: boolean }, ownerOk: string | null = OWNER_OK,
  reason = 'Lagos pilot service area') {
  const step = await stepUp('delivery_setting_change', LAGOS, cityAreaStepUpParams(area, reason, ownerOk));
  const v = cityAreaDbValues(area);
  return svc('svc_wd_set_city_area', [ADMIN, SESSION, LAGOS, v.centre_lat, v.centre_lng, v.radius_km, v.active, reason, ownerOk, step]);
}

const TERMS_BODY = 'Waaiio Delivery shop terms (test). Riders collect only from your confirmed pickup point. You must not hand over prohibited items.';
const TERMS_ITEMS = ['Cash', 'Weapons', 'Illegal drugs', 'Hazardous goods'];
async function publishTerms(body = TERMS_BODY, items = TERMS_ITEMS, ownerOk = OWNER_OK) {
  const step = await stepUp('delivery_setting_change', 'shop_terms', termsStepUpParams(body, items, ownerOk));
  return svc('svc_wd_publish_terms', [ADMIN, SESSION, trimSpaces(body), termsItems(items), ownerOk, step]);
}

let serial = 0;
async function shop(o: { tier?: string; country?: string; lat?: number; lng?: number } = {}) {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m603.test`]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m603.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, latitude, longitude)
    VALUES ($1, 'm603 shop', $2, $3, $4, '1 Test Road', 'Lagos', '+2348000000' || $5, 'active', $6, $7, $8)`,
  [id, `m603-${id}`, owner, o.country ?? 'NG', String(serial++ % 100).padStart(3, '0'), o.tier ?? 'growth',
    o.lat ?? LAGOS_CENTRE.lat, o.lng ?? LAGOS_CENTRE.lng]);
  return { id, owner };
}

/** Move a point `metres` north (1° latitude ≈ 111,195 m). */
const north = (lat: number, metres: number) => lat + metres / 111195;

async function submit(s: { id: string; owner: string }, o: { pin?: { lat: number; lng: number }; geo?: { lat: number; lng: number };
  country?: string; review?: boolean; user?: string } = {}) {
  const geo = o.geo ?? LAGOS_CENTRE;
  const pin = o.pin ?? geo;
  return svc('svc_wd_submit_pickup', [s.id, o.user ?? s.owner, `place-${randomUUID()}`, '12 Allen Avenue, Ikeja, Lagos',
    pin.lat, pin.lng, 'Blue gate', null, geo.lat, geo.lng, 'country' in o ? o.country : 'NG', o.review ?? false]);
}
const decide = (id: string, decision: 'approve' | 'reject', reason: string | null = null, override: string | null = null, admin = ADMIN) =>
  svc('svc_wd_decide_pickup', [admin, id, decision, reason, override]);
const context = (businessId: string, at = new Date()) => svc('svc_wd_quote_context', [businessId, at.toISOString()]);

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 10 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a603@test.example', '{"role":"admin"}'),
      ($2, 'b603@test.example', '{"role":"operations"}'), ($3, 'c603@test.example', '{}') ON CONFLICT (id) DO NOTHING`,
  [ADMIN, ADMIN2, NOT_ADMIN]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a603@test.example'), ($2, 'b603@test.example') ON CONFLICT (id) DO NOTHING`, [ADMIN, ADMIN2]);
  LAGOS = (await one(`SELECT id FROM delivery_cities WHERE slug = 'lagos'`)).id;
});
afterAll(async () => { await pool?.end(); });

const TABLES = ['delivery_cities', 'delivery_tariffs', 'business_pickup_locations', 'delivery_operational_settings',
  'delivery_operational_setting_changes', 'delivery_shop_terms', 'waaiio_delivery_shop_settings', 'delivery_on_call_admins',
  'maps_geocode_cache'];

// The first group runs before anything is switched on.
describe('catalog and ships switched off', () => {
  it('every new table has RLS; anon has nothing; authenticated may only read two; service_role may only read', async () => {
    for (const t of TABLES) {
      const r = await one(`SELECT c.relrowsecurity AS rls,
          has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS anon_any,
          (has_table_privilege('authenticated', c.oid, 'SELECT') OR has_any_column_privilege('authenticated', c.oid, 'SELECT')) AS auth_select,
          has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS auth_write,
          has_table_privilege('service_role', c.oid, 'SELECT') AS svc_select,
          has_table_privilege('service_role', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS svc_write
        FROM pg_class c WHERE c.oid = ('public.' || $1)::regclass`, [t]);
      expect({ t, ...r }).toEqual({ t, rls: true, anon_any: false,
        auth_select: ['business_pickup_locations', 'waaiio_delivery_shop_settings'].includes(t), auth_write: false,
        svc_select: true, svc_write: false });
    }
    // Pickup locations: column-level read of what the card shows only; internal decision fields stay server-side.
    expect(await one(`SELECT has_table_privilege('authenticated', 'public.business_pickup_locations', 'SELECT') AS whole`)).toEqual({ whole: false });
    const cols = await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'business_pickup_locations'
      AND has_column_privilege('authenticated', 'public.business_pickup_locations', column_name, 'SELECT') ORDER BY column_name`);
    expect(cols.map(r => r.column_name)).toEqual(['business_id', 'country_code', 'created_at', 'formatted_address', 'id', 'lat', 'lng',
      'notes', 'pickup_phone', 'place_id', 'status', 'version']);
    const policies = await q(`SELECT tablename, policyname, cmd, roles::text AS roles FROM pg_policies
      WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY tablename`, [TABLES]);
    expect(policies).toEqual([
      { tablename: 'business_pickup_locations', policyname: 'business_pickup_locations_owner_read', cmd: 'SELECT', roles: '{authenticated}' },
      { tablename: 'waaiio_delivery_shop_settings', policyname: 'waaiio_delivery_shop_settings_owner_read', cmd: 'SELECT', roles: '{authenticated}' },
    ]);
  });

  it('definer functions use an empty search_path and only service_role runs them; helpers and wrappers are locked down', async () => {
    const fns = await q(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef AS definer, p.proconfig AS config,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc, n.nspname AS schema
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'private' AND p.proname LIKE 'wd\\_%') OR (n.nspname = 'public' AND p.proname LIKE 'svc\\_wd\\_%')`);
    const definers = ['wd_shop_state', 'wd_submit_pickup', 'wd_decide_pickup', 'wd_set_shop', 'wd_create_tariff', 'wd_set_setting',
      'wd_set_city_area', 'wd_publish_terms', 'wd_set_on_call', 'wd_quote_context', 'wd_geocode_cache_get', 'wd_geocode_cache_put'];
    expect(fns.filter(f => f.schema === 'public').length).toBe(12);
    for (const f of fns) {
      const name = f.sig.replace(/^(private|public)\./, '').replace(/\(.*$/, '');
      if (f.schema === 'public') {
        expect({ name, definer: f.definer, anon: f.anon, auth: f.auth, svc: f.svc }).toEqual({ name, definer: false, anon: false, auth: false, svc: true });
      } else if (definers.includes(name)) {
        expect({ name, definer: f.definer, config: f.config, anon: f.anon, auth: f.auth, svc: f.svc })
          .toEqual({ name, definer: true, config: ['search_path=""'], anon: false, auth: false, svc: true });
      } else {
        expect({ name, definer: f.definer, anon: f.anon, auth: f.auth, svc: f.svc }).toEqual({ name, definer: false, anon: false, auth: false, svc: false });
      }
    }
    expect(fns.filter(f => f.schema === 'private' && definers.includes(f.sig.replace(/^private\./, '').replace(/\(.*$/, ''))).length).toBe(12);
  });

  it('ships off: platform switch false, Lagos inactive with no area, no shop terms, Lagos tariff v1 = Owner Q3/Q4', async () => {
    expect((await one(`SELECT value FROM delivery_operational_settings WHERE key = 'waaiio_delivery_enabled'`)).value).toBe(false);
    expect(await one(`SELECT active, centre_lat, radius_km, country_code, currency FROM delivery_cities WHERE slug = 'lagos'`))
      .toEqual({ active: false, centre_lat: null, radius_km: null, country_code: 'NG', currency: 'NGN' });
    expect((await one('SELECT count(*)::int AS n FROM delivery_shop_terms')).n).toBe(0);
    const t = await one(`SELECT version, base_fee_minor, per_km_minor, minimum_fee_minor, maximum_fee_minor, max_distance_km,
      rounding_step_minor, rider_share_bps, min_rider_pay_minor FROM delivery_tariffs WHERE city_id = $1 ORDER BY version LIMIT 1`, [LAGOS]);
    expect(t).toEqual({ version: 1, ...LAGOS_TARIFF_V1 });
    const settings = Object.fromEntries((await q('SELECT key, value FROM delivery_operational_settings')).map(r => [r.key, r.value]));
    expect(settings).toEqual({ waaiio_delivery_enabled: false, desk_open_minute: 480, desk_close_minute: 1200,
      max_goods_value_minor: 10000000, offer_radius_start_km: 5, offer_radius_max_km: 8, offer_widen_after_minutes: 10,
      min_rider_age: 18, payout_first_jobs_checked: 3, payout_daily_auto_cap_minor: 4000000, bank_change_hold_hours: 48,
      door_wait_minutes: 10,
      // M624 (replayed in the oracle): the rider payout settings, all owner_only.
      payout_platform_daily_cap_minor: 100000000, float_low_water_minor: 5000000, payout_max_transfer_minor: 364000,
      payout_transfer_fee_minor: 1000,
      // M619 (replayed in the oracle): the rider sign-up only switch, also shipped off.
      waaiio_delivery_rider_signup_enabled: false });
  });

  it('while off, a shop cannot submit a pickup location or turn Waaiio Delivery on', async () => {
    const s = await shop();
    expect(await submit(s)).toEqual({ refused: 'platform_off' });
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, true, 1])).toEqual({ refused: 'platform_off' });
    const state = await svc('svc_wd_shop_state', [s.id, s.owner]);
    expect(state.platform_enabled).toBe(false);
  });

  it('the step-up action list adds exactly delivery_tariff_create and delivery_setting_change', async () => {
    const def = (await one(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'admin_step_up_authorizations_action_type_check'`)).d;
    expect(def).toContain("'delivery_tariff_create'");
    expect(def).toContain("'delivery_setting_change'");
    expect(def).toContain("'reply_rate_remove'");
  });
});

describe('tariffs (AT-1, AT-1b, AT-1c)', () => {
  const sqlFee = async (t: Tariff, tenths: number) => (await one(
    'SELECT private.wd_tariff_fee($1, $2, $3, $4, $5, $6) AS fee, private.wd_rider_pay(private.wd_tariff_fee($1, $2, $3, $4, $5, $6), $7, $8) AS rider',
    [t.base_fee_minor, t.per_km_minor, t.minimum_fee_minor, t.maximum_fee_minor, t.rounding_step_minor, tenths, t.rider_share_bps, t.min_rider_pay_minor]));

  it('AT-1b: Lagos v1 gives 10 km → ₦2,300, 0.5 km → ₦1,200; SQL and TS agree at every 0.1 km to 25 km', async () => {
    expect(await sqlFee(LAGOS_TARIFF_V1, 100)).toEqual({ fee: 230000, rider: 184000 });
    expect(await sqlFee(LAGOS_TARIFF_V1, 5)).toEqual({ fee: 120000, rider: 96000 });
    const capped: Tariff = { ...LAGOS_TARIFF_V1, maximum_fee_minor: 300000, per_km_minor: 12345 };
    for (const t of [LAGOS_TARIFF_V1, capped]) {
      const rows = await q(`SELECT g AS tenths, private.wd_tariff_fee($1, $2, $3, $4, $5, g) AS fee,
          private.wd_rider_pay(private.wd_tariff_fee($1, $2, $3, $4, $5, g), $6, $7) AS rider
        FROM generate_series(0, 250) g`,
      [t.base_fee_minor, t.per_km_minor, t.minimum_fee_minor, t.maximum_fee_minor, t.rounding_step_minor, t.rider_share_bps, t.min_rider_pay_minor]);
      for (const r of rows) {
        const p = priceDelivery(t, r.tenths * 100);
        expect(p.offered && { fee: p.feeMinor, rider: p.riderPayMinor }).toEqual({ fee: r.fee, rider: r.rider });
      }
    }
  });

  it('AT-1c: a tariff that would give Waaiio a negative share is refused by SQL, TS, the table and the admin function', async () => {
    const bad: Tariff = { ...LAGOS_TARIFF_V1, minimum_fee_minor: 60000, base_fee_minor: 0 }; // ₦600 fee, ₦800 rider minimum
    expect(tariffProblem(bad)).toBe('waaiio_share_negative');
    const sql = await one('SELECT private.wd_tariff_problem($1, $2, $3, $4, $5, $6, $7, $8) AS p',
      [bad.base_fee_minor, bad.per_km_minor, bad.minimum_fee_minor, bad.maximum_fee_minor, bad.max_distance_km,
        bad.rounding_step_minor, bad.rider_share_bps, bad.min_rider_pay_minor]);
    expect(sql.p).toBe('waaiio_share_negative');
    const tooRich: Tariff = { ...LAGOS_TARIFF_V1, rider_share_bps: 10001 };
    expect(tariffProblem(tooRich)).toBe('invalid_rider_share');
    // Same answers for a spread of tariffs.
    for (const t of [LAGOS_TARIFF_V1, bad, tooRich, { ...LAGOS_TARIFF_V1, maximum_fee_minor: 100000 },
      { ...LAGOS_TARIFF_V1, maximum_fee_minor: 90000, minimum_fee_minor: 90000 }, { ...LAGOS_TARIFF_V1, max_distance_km: 25.05 }]) {
      const r = await one('SELECT private.wd_tariff_problem($1, $2, $3, $4, $5, $6, $7, $8) AS p',
        [t.base_fee_minor, t.per_km_minor, t.minimum_fee_minor, t.maximum_fee_minor, t.max_distance_km, t.rounding_step_minor,
          t.rider_share_bps, t.min_rider_pay_minor]);
      expect({ t, p: r.p }).toEqual({ t, p: tariffProblem(t) });
    }
    await expect(q(`INSERT INTO delivery_tariffs (city_id, version, base_fee_minor, per_km_minor, minimum_fee_minor, max_distance_km,
      rounding_step_minor, rider_share_bps, min_rider_pay_minor, reason) VALUES ($1, 99, 0, 15000, 60000, 25, 5000, 8000, 80000, 'direct insert test')`, [LAGOS]))
      .rejects.toThrow(/delivery_tariffs_valid/);
    const reason = 'try a bad tariff here';
    const step = await stepUp('delivery_tariff_create', LAGOS, tariffStepUpParams(bad, reason));
    await expect(svc('svc_wd_create_tariff', [ADMIN, SESSION, LAGOS, JSON.stringify(tariffDbValues(bad)), reason, step]))
      .rejects.toThrow(/tariff_refused: waaiio_share_negative/);
  });

  it('25.1 km is not offered; 25.0 km is', () => {
    expect(priceDelivery(LAGOS_TARIFF_V1, 25_100)).toEqual({ offered: false, reason: 'beyond_max_distance' });
    expect(priceDelivery(LAGOS_TARIFF_V1, 25_000)).toMatchObject({ offered: true, feeMinor: 455000 });
  });

  it('a new version needs a step-up bound to every value; it is audited; the step-up is single-use; old versions never change', async () => {
    const next: Tariff = { ...LAGOS_TARIFF_V1, per_km_minor: 16000, maximum_fee_minor: 600000 };
    const reason = 'fuel price rise, Owner asked';
    // Bound to a different reason → refused.
    const wrong = await stepUp('delivery_tariff_create', LAGOS, tariffStepUpParams(next, 'another reason entirely'));
    await expect(svc('svc_wd_create_tariff', [ADMIN, SESSION, LAGOS, JSON.stringify(tariffDbValues(next)), reason, wrong]))
      .rejects.toThrow(/step_up_invalid/);
    const step = await stepUp('delivery_tariff_create', LAGOS, tariffStepUpParams(next, reason));
    const r = await svc('svc_wd_create_tariff', [ADMIN, SESSION, LAGOS, JSON.stringify(tariffDbValues(next)), reason, step]);
    expect(r.version).toBe(2);
    await expect(svc('svc_wd_create_tariff', [ADMIN, SESSION, LAGOS, JSON.stringify(tariffDbValues(next)), reason, step]))
      .rejects.toThrow(/step_up_consumed/);
    const audit = await one(`SELECT details FROM admin_audit_logs WHERE action = 'waaiio_delivery_tariff_create' AND details->>'tariff_id' = $1`, [r.id]);
    expect(audit.details).toMatchObject({ admin_id: ADMIN, version: 2, reason, step_up_id: step });
    await expect(q('UPDATE delivery_tariffs SET per_km_minor = 1 WHERE city_id = $1 AND version = 1', [LAGOS])).rejects.toThrow(/append-only/);
    await expect(q('DELETE FROM delivery_tariffs WHERE city_id = $1 AND version = 1', [LAGOS])).rejects.toThrow(/append-only/);
    await expect(asRole('service_role', `INSERT INTO delivery_tariffs (city_id, version, base_fee_minor, per_km_minor, minimum_fee_minor,
      max_distance_km, rounding_step_minor, rider_share_bps, min_rider_pay_minor, reason) VALUES ($1, 50, 80000, 15000, 120000, 25, 5000, 8000, 80000, 'x')`, [LAGOS]))
      .rejects.toThrow(/permission denied/);
  });

  it('OL5: a longer maximum distance needs the Owner OK (bound to the step-up and kept on the version); a shorter one does not', async () => {
    const longer: Tariff = { ...LAGOS_TARIFF_V1, per_km_minor: 16000, maximum_fee_minor: 600000, max_distance_km: 30 };
    const reason = 'wider pilot distance';
    const values = (ok: string | null) => JSON.stringify({ ...tariffDbValues(longer), owner_ok_ref: ok });
    const noOk = await stepUp('delivery_tariff_create', LAGOS, tariffStepUpParams(longer, reason));
    await expect(svc('svc_wd_create_tariff', [ADMIN, SESSION, LAGOS, values(null), reason, noOk])).rejects.toThrow(/owner_ok_required/);
    await expect(svc('svc_wd_create_tariff', [ADMIN, SESSION, LAGOS, values('short'), reason, noOk])).rejects.toThrow(/owner_ok_required/);
    // The step-up is bound to the Owner OK text too.
    await expect(svc('svc_wd_create_tariff', [ADMIN, SESSION, LAGOS, values(OWNER_OK), reason, noOk])).rejects.toThrow(/step_up_invalid/);
    const withOk = await stepUp('delivery_tariff_create', LAGOS, tariffStepUpParams(longer, reason, OWNER_OK));
    expect(await svc('svc_wd_create_tariff', [ADMIN, SESSION, LAGOS, values(OWNER_OK), reason, withOk])).toMatchObject({ version: 3 });
    expect(await one('SELECT owner_ok_ref, max_distance_km FROM delivery_tariffs WHERE city_id = $1 AND version = 3', [LAGOS]))
      .toEqual({ owner_ok_ref: OWNER_OK, max_distance_km: 30 });
    // Back to 25 km is a tightening: no Owner OK needed.
    const back: Tariff = { ...longer, max_distance_km: 25 };
    const step = await stepUp('delivery_tariff_create', LAGOS, tariffStepUpParams(back, 'back to the pilot distance'));
    expect(await svc('svc_wd_create_tariff', [ADMIN, SESSION, LAGOS, JSON.stringify(tariffDbValues(back)), 'back to the pilot distance', step]))
      .toMatchObject({ version: 4 });
    await expect(q(`INSERT INTO delivery_tariffs (city_id, version, base_fee_minor, per_km_minor, minimum_fee_minor, max_distance_km,
      rounding_step_minor, rider_share_bps, min_rider_pay_minor, reason, owner_ok_ref) VALUES ($1, 60, 80000, 15000, 120000, 25, 5000, 8000, 80000, 'x', 'short')`, [LAGOS]))
      .rejects.toThrow(/owner_ok_ref/);
  });
});

describe('operational settings (OL-T1) and the city area', () => {
  it('an admin can tighten without the Owner; loosening needs a recorded Owner OK; every change is history', async () => {
    expect(await setSetting('max_goods_value_minor', 5000000)).toMatchObject({ direction: 'tighten' });
    await expect(setSetting('max_goods_value_minor', 20000000)).rejects.toThrow(/owner_ok_required/);
    expect(await setSetting('max_goods_value_minor', 10000000, 'back to Owner Q10', OWNER_OK)).toMatchObject({ direction: 'loosen' });
    await expect(setSetting('desk_open_minute', 420)).rejects.toThrow(/owner_ok_required/); // earlier opening = looser
    expect(await setSetting('desk_close_minute', 1140)).toMatchObject({ direction: 'tighten' }); // close at 7pm
    expect(await setSetting('desk_close_minute', 1200, 'back to 8pm as approved', OWNER_OK)).toMatchObject({ direction: 'loosen' });
    expect(await setSetting('min_rider_age', 21)).toMatchObject({ direction: 'tighten' });
    await expect(setSetting('min_rider_age', 18)).rejects.toThrow(/owner_ok_required/);
    expect(await setSetting('min_rider_age', 18, 'Owner Q12 age', OWNER_OK)).toMatchObject({ direction: 'loosen' });
    const history = await q(`SELECT setting_key, direction, owner_ok_ref, old_value, new_value FROM delivery_operational_setting_changes
      WHERE setting_key = 'max_goods_value_minor' ORDER BY created_at`);
    expect(history).toEqual([
      { setting_key: 'max_goods_value_minor', direction: 'tighten', owner_ok_ref: null, old_value: 10000000, new_value: 5000000 },
      { setting_key: 'max_goods_value_minor', direction: 'loosen', owner_ok_ref: OWNER_OK, old_value: 5000000, new_value: 10000000 },
    ]);
    await expect(q(`UPDATE delivery_operational_setting_changes SET reason = 'edited' WHERE setting_key = 'max_goods_value_minor'`)).rejects.toThrow(/append-only/);
    expect((await one(`SELECT count(*)::int AS n FROM admin_audit_logs WHERE action = 'waaiio_delivery_setting_change' AND details->>'key' = 'max_goods_value_minor'`)).n).toBe(2);
  });

  it('OL8/OL9 payout guards and Owner-only values change in either direction only with the Owner OK', async () => {
    await expect(setSetting('payout_daily_auto_cap_minor', 3000000)).rejects.toThrow(/owner_ok_required/);
    await expect(setSetting('door_wait_minutes', 15)).rejects.toThrow(/owner_ok_required/);
    expect(await setSetting('door_wait_minutes', 10 + 1, 'Owner asked for 11', OWNER_OK)).toMatchObject({ direction: 'owner_only' });
    expect(await setSetting('door_wait_minutes', 10, 'Owner asked back to 10', OWNER_OK)).toMatchObject({ direction: 'owner_only' });
  });

  it('values are range-checked, cross-checked and step-up bound; unknown keys are refused', async () => {
    await expect(setSetting('desk_close_minute', 400)).rejects.toThrow(/desk_hours_order/);
    await expect(setSetting('offer_radius_start_km', 9, 'start wider', OWNER_OK)).rejects.toThrow(/radius_order/);
    await expect(setSetting('min_rider_age', 16, 'too young', OWNER_OK)).rejects.toThrow(/out_of_range/);
    await expect(setSetting('waaiio_delivery_enabled', 1 as unknown as boolean, 'wrong type', OWNER_OK)).rejects.toThrow(/not_boolean/);
    await expect(setSetting('no_such_key', 1)).rejects.toThrow(/unknown_key/);
    await expect(setSetting('max_goods_value_minor', 10000000)).rejects.toThrow(/unchanged/);
    const reason = 'tighten the cap a bit';
    const step = await stepUp('delivery_setting_change', 'max_goods_value_minor', settingStepUpParams(9000000, reason, null));
    await expect(svc('svc_wd_set_setting', [ADMIN, SESSION, 'max_goods_value_minor', JSON.stringify(8000000), reason, null, step]))
      .rejects.toThrow(/step_up_invalid/);
  });

  it('city area: switching Lagos on or widening needs the Owner OK; shrinking does not; the area is step-up bound', async () => {
    await expect(setArea({ ...LAGOS_CENTRE, centreLat: LAGOS_CENTRE.lat, centreLng: LAGOS_CENTRE.lng, radiusKm: 30, active: true }, null))
      .rejects.toThrow(/owner_ok_required/);
    expect(await setArea({ centreLat: LAGOS_CENTRE.lat, centreLng: LAGOS_CENTRE.lng, radiusKm: 30, active: true })).toMatchObject({ direction: 'loosen' });
    expect(await setArea({ centreLat: LAGOS_CENTRE.lat, centreLng: LAGOS_CENTRE.lng, radiusKm: 28.5, active: true }, null, 'smaller pilot area'))
      .toMatchObject({ direction: 'tighten' });
    const c = await one(`SELECT active, centre_lat, centre_lng, radius_km FROM delivery_cities WHERE id = $1`, [LAGOS]);
    expect(c).toEqual({ active: true, centre_lat: 6.5244, centre_lng: 3.3792, radius_km: 28.5 });
  });

  it('the platform switch goes on only with the Owner OK and off with any admin', async () => {
    await expect(setSetting('waaiio_delivery_enabled', true)).rejects.toThrow(/owner_ok_required/);
    expect(await setSetting('waaiio_delivery_enabled', true, 'G-PILOT test run', OWNER_OK)).toMatchObject({ direction: 'loosen' });
    expect(await setSetting('waaiio_delivery_enabled', false, 'stop for a check')).toMatchObject({ direction: 'tighten' });
    expect(await setSetting('waaiio_delivery_enabled', true, 'G-PILOT test run again', OWNER_OK)).toMatchObject({ direction: 'loosen' });
  });
});

describe('pickup locations (AT-4, AT-20h)', () => {
  it('a pin 151 m from the server geocode is refused; 149 m is accepted (pending)', async () => {
    const s = await shop();
    const far = await submit(s, { pin: { lat: north(LAGOS_CENTRE.lat, 151), lng: LAGOS_CENTRE.lng } });
    expect(far).toEqual({ refused: 'pin_too_far', distance_m: 151 });
    const near = await submit(s, { pin: { lat: north(LAGOS_CENTRE.lat, 149), lng: LAGOS_CENTRE.lng } });
    expect(near).toMatchObject({ status: 'pending', version: 1, distance_m: 149, needs_review: false });
  });

  it('AT-20h: a geocode in another country is refused; so is a point outside the service area', async () => {
    const s = await shop();
    expect(await submit(s, { country: 'GH' })).toEqual({ refused: 'country_mismatch' });
    expect(await submit(s, { country: null as unknown as string })).toEqual({ refused: 'country_mismatch' });
    const abuja = { lat: 9.0765, lng: 7.3986 };
    expect(await submit(s, { geo: abuja })).toEqual({ refused: 'outside_service_area' });
  });

  it('only the owner, on Pro/Premium/trial, can submit', async () => {
    const s = await shop();
    const other = await shop();
    expect(await submit(s, { user: other.owner })).toEqual({ refused: 'not_owner' });
    const starter = await shop({ tier: 'free' });
    await q(`UPDATE businesses SET feature_trial_ends_at = now() - interval '1 day' WHERE id = $1`, [starter.id]);
    expect(await submit(starter)).toEqual({ refused: 'plan' });
  });

  it('AT-4: no quote until approved; quotes use the approved location, never the profile coordinates the browser writes', async () => {
    const s = await shop();
    const sub = await submit(s);
    expect(await context(s.id)).toEqual({ refused: 'no_approved_pickup' });
    expect(await decide(sub.id, 'approve')).toEqual({ id: sub.id, status: 'approved' });
    const before = await context(s.id);
    expect(before.pickup).toMatchObject({ id: sub.id, version: 1, lat: LAGOS_CENTRE.lat, lng: LAGOS_CENTRE.lng });
    // The shop moves its profile pin from the browser (owner RLS on businesses): the quote's pickup does not move.
    await q('UPDATE businesses SET latitude = 9.0765, longitude = 7.3986, address = $2 WHERE id = $1', [s.id, 'Somewhere else']);
    expect((await context(s.id)).pickup).toEqual(before.pickup);
  });

  it('a new submission waits for approval while the old approved one stays in use; approving replaces it', async () => {
    const s = await shop();
    const v1 = await submit(s);
    await decide(v1.id, 'approve');
    const v2 = await submit(s, { geo: { lat: north(LAGOS_CENTRE.lat, 500), lng: LAGOS_CENTRE.lng } });
    expect(v2).toMatchObject({ version: 2, status: 'pending' });
    expect((await context(s.id)).pickup.id).toBe(v1.id);
    const state = await svc('svc_wd_shop_state', [s.id, s.owner]);
    expect(state.approved.id).toBe(v1.id);
    expect(state.pending.id).toBe(v2.id);
    // A third submission replaces the pending one, not the approved one.
    const v3 = await submit(s, { geo: { lat: north(LAGOS_CENTRE.lat, 700), lng: LAGOS_CENTRE.lng } });
    expect((await one('SELECT status FROM business_pickup_locations WHERE id = $1', [v2.id])).status).toBe('replaced');
    await decide(v3.id, 'approve');
    expect((await context(s.id)).pickup.id).toBe(v3.id);
    expect((await one('SELECT status FROM business_pickup_locations WHERE id = $1', [v1.id])).status).toBe('replaced');
    await expect(decide(v2.id, 'approve')).rejects.toThrow(/not_pending/);
  });

  it('a far pin the shop asks Waaiio to check needs an override reason to approve; a rejection needs a reason', async () => {
    const s = await shop();
    const far = await submit(s, { pin: { lat: north(LAGOS_CENTRE.lat, 400), lng: LAGOS_CENTRE.lng }, review: true });
    expect(far).toMatchObject({ status: 'pending', needs_review: true, distance_m: 400 });
    await expect(decide(far.id, 'approve')).rejects.toThrow(/override_reason_required/);
    await expect(decide(far.id, 'reject')).rejects.toThrow(/reason_required/);
    expect(await decide(far.id, 'approve', null, 'Called the shop: the gate is on the back street')).toMatchObject({ status: 'approved' });
    const audit = await one(`SELECT details FROM admin_audit_logs WHERE action = 'waaiio_delivery_pickup_approve' AND details->>'location_id' = $1`, [far.id]);
    expect(audit.details).toMatchObject({ geocode_distance_m: 400, override_reason: 'Called the shop: the gate is on the back street' });
    const s2 = await shop();
    const x = await submit(s2);
    expect(await decide(x.id, 'reject', 'The pin is on the motorway, please move it')).toMatchObject({ status: 'rejected' });
    expect((await svc('svc_wd_shop_state', [s2.id, s2.owner])).last_rejected_reason).toBe('The pin is on the motorway, please move it');
  });

  it('rows are never edited or deleted; the shop can read only its own and can never write', async () => {
    const s = await shop(); const other = await shop();
    const x = await submit(s);
    await expect(q('UPDATE business_pickup_locations SET lat = 1 WHERE id = $1', [x.id])).rejects.toThrow(/cannot be edited/);
    await expect(q('UPDATE business_pickup_locations SET business_id = $2 WHERE id = $1', [x.id, other.id])).rejects.toThrow(/cannot be edited/);
    await expect(q('DELETE FROM business_pickup_locations WHERE id = $1', [x.id])).rejects.toThrow(/never deleted/);
    expect((await asRole('authenticated', 'SELECT id FROM business_pickup_locations', [], s.owner)).map(r => r.id)).toEqual([x.id]);
    for (const col of ['approved_by', 'decided_by', 'reason', 'override_reason', 'server_geocode_lat']) {
      await expect(asRole('authenticated', `SELECT ${col} FROM business_pickup_locations`, [], s.owner)).rejects.toThrow(/permission denied/);
    }
    await expect(asRole('authenticated', 'SELECT * FROM business_pickup_locations', [], s.owner)).rejects.toThrow(/permission denied/);
    expect(await asRole('authenticated', 'SELECT id FROM business_pickup_locations', [], other.owner)).toEqual([]);
    await expect(asRole('authenticated', `UPDATE business_pickup_locations SET status = 'approved' WHERE id = $1`, [x.id], s.owner)).rejects.toThrow(/permission denied/);
    await expect(asRole('authenticated', `INSERT INTO business_pickup_locations (business_id, version, place_id, formatted_address, lat, lng,
      pickup_phone, server_geocode_lat, server_geocode_lng, geocode_distance_m, country_code, city_id, confirmed_by, status)
      VALUES ($1, 9, 'p', 'a', 6.5, 3.3, '+2348000000', 6.5, 3.3, 0, 'NG', $2, $3, 'approved')`, [s.id, LAGOS, s.owner], s.owner)).rejects.toThrow(/permission denied/);
    await expect(asRole('anon', 'SELECT 1 FROM business_pickup_locations')).rejects.toThrow(/permission denied/);
    await expect(asRole('authenticated', `SELECT public.svc_wd_submit_pickup($1, $2, 'p', 'a', 6.5, 3.3, null, null, 6.5, 3.3, 'NG', false)`, [s.id, s.owner], s.owner))
      .rejects.toThrow(/permission denied/);
  });

  it('deleting a shop (e.g. a rejected onboarding) removes its pickup rows; a direct delete is still refused', async () => {
    const s = await shop();
    const x = await submit(s);
    await expect(q('DELETE FROM business_pickup_locations WHERE id = $1', [x.id])).rejects.toThrow(/never deleted/);
    await q('DELETE FROM businesses WHERE id = $1', [s.id]);
    expect(await q('SELECT 1 FROM business_pickup_locations WHERE business_id = $1', [s.id])).toEqual([]);
  });

  it('the card offers set-up wherever an active city exists in the shop\'s country; the pin itself is checked on submit', async () => {
    const away = await shop({ lat: 9.0765, lng: 7.3986 }); // profile pin in Abuja
    expect(await svc('svc_wd_shop_state', [away.id, away.owner])).toMatchObject({ area_open: true });
    const ghana = await shop({ country: 'GH', lat: 5.6037, lng: -0.187 });
    expect(await svc('svc_wd_shop_state', [ghana.id, ghana.owner])).toMatchObject({ area_open: false });
  });
});

describe('shop terms and the shop switch (OL-T2)', () => {
  it('no terms published → the shop cannot turn Waaiio Delivery on', async () => {
    const s = await shop();
    await submit(s);
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, true, 1])).toEqual({ refused: 'no_terms' });
  });

  it('terms (with the prohibited-items list) are published only with the Owner OK', async () => {
    await expect(publishTerms(TERMS_BODY, TERMS_ITEMS, 'no')).rejects.toThrow(/owner_ok_required/);
    await expect(publishTerms(TERMS_BODY, ['  ', ''])).rejects.toThrow(/prohibited_items_required/);
    expect(await publishTerms()).toEqual({ version: 1 });
    const t = await one('SELECT prohibited_items FROM delivery_shop_terms WHERE version = 1');
    expect(t.prohibited_items).toEqual(TERMS_ITEMS);
    await expect(q(`UPDATE delivery_shop_terms SET body = 'x' WHERE version = 1`)).rejects.toThrow(/append-only/);
  });

  it('turning on needs the current terms accepted and a pickup location; off is always allowed', async () => {
    const s = await shop();
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, true, null])).toEqual({ refused: 'terms_not_accepted' });
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, true, 1])).toEqual({ refused: 'pickup_required' });
    await submit(s);
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, true, 1])).toEqual({ enabled: true, terms_version: 1 });
    const row = await one('SELECT enabled, terms_version, terms_accepted_by FROM waaiio_delivery_shop_settings WHERE business_id = $1', [s.id]);
    expect(row).toEqual({ enabled: true, terms_version: 1, terms_accepted_by: s.owner });
    // A new version of the terms must be accepted again.
    await publishTerms(`${TERMS_BODY} Version two adds a line.`, [...TERMS_ITEMS, 'Live animals']);
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, true, 1])).toEqual({ refused: 'terms_not_accepted' });
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, false, null])).toEqual({ enabled: false });
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, true, 2])).toEqual({ enabled: true, terms_version: 2 });
    const other = await shop();
    expect(await svc('svc_wd_set_shop', [s.id, other.owner, false, null])).toEqual({ refused: 'not_owner' });
    await expect(q(`INSERT INTO waaiio_delivery_shop_settings (business_id, enabled) VALUES ($1, true)`, [other.id]))
      .rejects.toThrow(/waaiio_delivery_shop_settings_terms/);
    const state = await svc('svc_wd_shop_state', [s.id, s.owner]);
    expect(state).toMatchObject({ platform_enabled: true, plan_ok: true, area_open: true, enabled: true, accepted_terms_version: 2 });
    expect(state.terms).toMatchObject({ version: 2, prohibited_items: [...TERMS_ITEMS, 'Live animals'] });
  });
});

describe('on-call admin and quote blockers (OL2)', () => {
  const lagosDay = (d: Date) => new Date(d.toLocaleString('en-US', { timeZone: 'Africa/Lagos' })).toLocaleDateString('en-CA');
  const tomorrowInLagos = () => lagosDay(new Date(Date.now() + 24 * 3600 * 1000));
  it('only a platform admin can be named; without one, and outside desk hours, quotes are blocked', async () => {
    const s = await shop();
    const x = await submit(s);
    await decide(x.id, 'approve');
    await svc('svc_wd_set_shop', [s.id, s.owner, true, 2]);
    // 10:00 Lagos (09:00 UTC) TOMORROW: always after the tariff versions earlier tests created (active_from = now()),
    // whatever time of day the suite runs; on-call may be set up to 60 days ahead.
    const day = tomorrowInLagos();
    const at = new Date(`${day}T09:00:00Z`);
    expect((await context(s.id, at)).blockers).toEqual(['no_on_call_admin']);
    await expect(svc('svc_wd_set_on_call', [ADMIN, LAGOS, day, NOT_ADMIN])).rejects.toThrow(/not_an_admin/);
    expect(await svc('svc_wd_set_on_call', [ADMIN, LAGOS, day, ADMIN2])).toMatchObject({ on_call_admin_id: ADMIN2 });
    expect((await context(s.id, at)).blockers).toEqual([]);
    // 21:00 Lagos is after the desk closes (8pm).
    expect((await context(s.id, new Date(`${day}T20:00:00Z`))).blockers).toEqual(['outside_desk_hours']);
    await expect(svc('svc_wd_set_on_call', [ADMIN, LAGOS, '2020-01-01', ADMIN2])).rejects.toThrow(/day_out_of_range/);
    expect(await svc('svc_wd_set_on_call', [ADMIN, LAGOS, day, null])).toMatchObject({ on_call_admin_id: null });
    expect((await context(s.id, at)).blockers).toEqual(['no_on_call_admin']);
    // Turning the shop off, or the platform off, blocks too.
    await svc('svc_wd_set_shop', [s.id, s.owner, false, null]);
    await setSetting('waaiio_delivery_enabled', false, 'stop for a check');
    expect((await context(s.id, at)).blockers).toEqual(['platform_off', 'shop_off', 'no_on_call_admin']);
    await setSetting('waaiio_delivery_enabled', true, 'G-PILOT test run again', OWNER_OK);
    const ctx = await context(s.id, at);
    expect(ctx.tariff).toMatchObject({ version: 4, per_km_minor: 16000, max_distance_km: 25 });
    expect(ctx.max_goods_value_minor).toBe(10000000);
  });

  it('quotes are blocked when the approved pickup is outside a shrunk area (WD-F9) or the shop has not accepted the current terms', async () => {
    const s = await shop();
    const tenKmNorth = { lat: north(LAGOS_CENTRE.lat, 10_000), lng: LAGOS_CENTRE.lng };
    const x = await submit(s, { geo: tenKmNorth });
    await decide(x.id, 'approve');
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, true, 2])).toMatchObject({ enabled: true });
    const day = tomorrowInLagos();
    const at = new Date(`${day}T09:00:00Z`);
    await svc('svc_wd_set_on_call', [ADMIN, LAGOS, day, ADMIN2]);
    expect((await context(s.id, at)).blockers).toEqual([]);
    await setArea({ centreLat: LAGOS_CENTRE.lat, centreLng: LAGOS_CENTRE.lng, radiusKm: 5, active: true }, null, 'shrink for a test');
    expect((await context(s.id, at)).blockers).toEqual(['pickup_outside_area']);
    await setArea({ centreLat: LAGOS_CENTRE.lat, centreLng: LAGOS_CENTRE.lng, radiusKm: 28.5, active: true }, OWNER_OK, 'restore the pilot area');
    expect((await context(s.id, at)).blockers).toEqual([]);
    await publishTerms(`${TERMS_BODY} Version three.`, TERMS_ITEMS);
    expect((await context(s.id, at)).blockers).toEqual(['terms_outdated']);
    expect(await svc('svc_wd_set_shop', [s.id, s.owner, true, 3])).toMatchObject({ terms_version: 3 });
    expect((await context(s.id, at)).blockers).toEqual([]);
  });
});

describe('geocode cache (WD-S8)', () => {
  const key = () => createHash('sha256').update(randomUUID()).digest('hex');
  it('stores and returns a geocode; an expired row is deleted on read; rows can never live past 30 days', async () => {
    const k = key();
    expect(await svc('svc_wd_geocode_cache_get', [k])).toBeNull();
    await svc('svc_wd_geocode_cache_put', [k, 6.6, 3.35, '5 Road, Lagos', 'ng', 'place-x']);
    expect(await svc('svc_wd_geocode_cache_get', [k])).toEqual({ lat: 6.6, lng: 3.35, formatted_address: '5 Road, Lagos', country_code: 'NG', place_id: 'place-x' });
    const r = await one('SELECT expires_at - created_at AS ttl FROM maps_geocode_cache WHERE key_hash = $1', [k]);
    expect(r.ttl).toEqual({ days: 30 });
    await q(`UPDATE maps_geocode_cache SET created_at = now() - interval '31 days', expires_at = now() - interval '1 day' WHERE key_hash = $1`, [k]);
    expect(await svc('svc_wd_geocode_cache_get', [k])).toBeNull();
    expect((await one('SELECT count(*)::int AS n FROM maps_geocode_cache WHERE key_hash = $1', [k])).n).toBe(0);
    await expect(q(`INSERT INTO maps_geocode_cache (key_hash, lat, lng, formatted_address, provider, expires_at)
      VALUES ($1, 1, 1, 'x', 'google', now() + interval '31 days')`, [key()])).rejects.toThrow(/maps_geocode_cache_30_days/);
    await expect(asRole('service_role', `INSERT INTO maps_geocode_cache (key_hash, lat, lng, formatted_address, provider, expires_at)
      VALUES ($1, 1, 1, 'x', 'google', now())`, [key()])).rejects.toThrow(/permission denied/);
  });
});
