/**
 * M619: Waaiio Delivery — the "rider sign-up only" switch (Owner decision 2026-12-14, "Separate sign-up switch").
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database). The migration is applied
 * again in beforeAll: a re-run changes nothing. Called as the app calls it: service_role through the public.svc_
 * wrappers. Nothing is mocked.
 *
 *   catalog   the setting ships false (true_is_looser); both replaced functions keep INVOKER, search_path '' and no
 *             app-role EXECUTE; turning it on needs a reason, the Owner's OK and a step-up, and is audited
 *   sign-up   main switch off + sign-up switch on: RIDER JOIN starts and completes an application, the admin
 *             approves it, and the rider changes bank account (YES, admin approval with step-up, hold)
 *   customer  main switch off + sign-up switch on: the checkout option is not offered (shop state, quote context),
 *             a quote is refused, no quote is bound to an order, and a delivery payment is refused
 *   off       both off: RIDER JOIN and the desk get not_open (unchanged); main on alone: open (unchanged)
 *   rollback  docs/ops/619 puts both functions back byte-for-byte and removes the row; M619 re-applies
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { settingStepUpParams } from '@/lib/waaiio-delivery/step-up-params';
import { approveStepUpParams, bankDecisionStepUpParams, riderTermsStepUpParams } from '@/lib/waaiio-delivery/riders/step-up-params';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M619 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
const MIGRATION = read('supabase/migrations/619_waaiio_delivery_rider_signup_switch.sql');
const ROLLBACK = read('docs/ops/619-waaiio-delivery-rider-signup-switch-rollback.sql');
// M624 restates wd_setting_problem on top of M619, so it is rolled back first and re-applied last.
const ROLLBACK_624 = read('docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql');
const MIGRATION_624 = read('supabase/migrations/624_waaiio_delivery_rider_payouts.sql');
// M631 (manual rider payments) is built on M624: rolled back before it and re-applied after it.
const ROLLBACK_631 = read('docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql');
const MIGRATION_631 = read('supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql');
// M635 (manual pay hold) replaces M624/M631 functions: rolled back first and re-applied last.
const ROLLBACK_635 = read('docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql');
const MIGRATION_635 = read('supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql');
const MAIN = 'waaiio_delivery_enabled';
const SIGNUP = 'waaiio_delivery_rider_signup_enabled';
pg.types.setTypeParser(20, Number);
let pool: pg.Pool;
type Row = Record<string, any>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async (sql: string, args: unknown[] = []) => (await q(sql, args))[0];

async function asRole<T = Row>(role: 'service_role' | 'authenticated' | 'anon', sql: string, args: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const svc = async (fn: string, args: unknown[]) =>
  (await asRole<{ r: any }>('service_role', `SELECT public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, args))[0].r;

const ADMIN = randomUUID();
const SESSION = 'sess-619';
const OWNER_OK = 'Owner chat 2026-12-14: "Separate sign-up switch"';
const CENTRE = { lat: 6.5244, lng: 3.3792 };
const DROP = { lat: CENTRE.lat + 3000 / 111195, lng: CENTRE.lng };
let LAGOS = '';
let serial = 0;

async function stepUp(action: string, target: string, params: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
    VALUES ($1, $2, $3, $4, $5, $6, now())`,
  [id, ADMIN, SESSION, action, target, createHash('sha256').update(stableStringify(params), 'utf8').digest('hex')]);
  return id;
}
async function setSetting(key: string, value: boolean, reason: string, ownerOk: string | null = null) {
  const step = await stepUp('delivery_setting_change', key, settingStepUpParams(value, reason, ownerOk));
  return svc('svc_wd_set_setting', [ADMIN, SESSION, key, JSON.stringify(value), reason, ownerOk, step]);
}
/** Test set-up only (the real path is setSetting, proven in the catalog block). */
const force = (key: string, on: boolean) =>
  q(`UPDATE public.delivery_operational_settings SET value = $2::jsonb WHERE key = $1`, [key, JSON.stringify(on)]);
const switches = async (main: boolean, signup: boolean) => { await force(MAIN, main); await force(SIGNUP, signup); };

let phoneSerial = 0;
const newPhone = () => `23481${String(Date.now() % 1e6).padStart(6, '0')}${String(phoneSerial++).padStart(2, '0')}`.slice(0, 13);
const hex = (s: string) => createHash('sha256').update(s).digest('hex');
const masked = (label: string, n: string) => ({ last4: n.slice(-4), hmac: hex(`${label}:${n}`) });
const ans = (appId: string, phone: string, field: string, value: unknown) =>
  svc('svc_wdr_answer', [appId, phone, null, field, JSON.stringify(value), 'x_step', '{}']);
const doc = (appId: string, riderId: string, phone: string, kind: string) =>
  svc('svc_wdr_add_document', [appId, phone, null, kind, `${riderId}/${randomUUID()}.jpg`, 'image/jpeg', 1000, hex(randomUUID())]);
const ALL_DOCS = ['nin_photo', 'selfie', 'licence', 'vehicle_licence', 'proof_of_ownership', 'roadworthiness', 'insurance'];

/** The WhatsApp RIDER JOIN sign-up, start to submit, exactly as the handler calls it. */
async function signUp() {
  const phone = newPhone();
  const start = await svc('svc_wdr_start', [phone, 'whatsapp', null]);
  expect(start.application).toMatchObject({ status: 'in_progress', channel: 'whatsapp' });
  const app = start.application.id as string, rider = start.application.rider_id as string;
  const nin = String(10000000000 + Math.floor(Math.random() * 8e10));
  await ans(app, phone, 'full_name', 'Ada Obi');
  await ans(app, phone, 'date_of_birth', '1995-12-25');
  await ans(app, phone, 'city', LAGOS);
  await ans(app, phone, 'vehicle_type', 'bike');
  await ans(app, phone, 'plate_number', 'lsr 123 ab');
  await ans(app, phone, 'id_type', 'nin');
  await ans(app, phone, 'id_number', masked('nin', nin));
  for (const k of ALL_DOCS) await doc(app, rider, phone, k);
  await ans(app, phone, 'lasrra_held', false);
  await ans(app, phone, 'lasdri_held', false);
  const acct = String(1000000000 + Math.floor(Math.random() * 8e9));
  await svc('svc_wdr_signup_bank', [app, phone, null, '058', 'GTBank', acct.slice(-4), hex(`bank:${acct}`), 'ADA OBI', 'pass', `RCP_${acct}`]);
  await ans(app, phone, 'emergency_name', 'Chidi Obi');
  await ans(app, phone, 'emergency_phone', '2348099999999');
  await ans(app, phone, 'orientation', 5);
  await ans(app, phone, 'terms', (await one('SELECT max(version) AS v FROM rider_terms')).v);
  expect(await svc('svc_wdr_submit', [app, phone])).toEqual({ status: 'submitted' });
  return { phone, app, rider };
}

/** An eligible Lagos shop on Waaiio's own Paystack (route B1), as in the M609 suite. */
async function shop() {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m619.test`]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m619.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier,
      latitude, longitude, payout_mode, feature_trial_ends_at)
    VALUES ($1, 'm619 shop', $2, $3, 'NG', '1 Test Road', 'Lagos', '+2348000003' || $4, 'active', 'growth', $5, $6,
      'platform_managed', now() + interval '7 days')`,
  [id, `m619-${id}`, owner, String(serial++ % 100).padStart(3, '0'), CENTRE.lat, CENTRE.lng]);
  await q(`INSERT INTO public.delivery_settings (business_id, prep_minutes) VALUES ($1, 0)`, [id]);
  const x = await svc('svc_wd_submit_pickup', [id, owner, `place-${randomUUID()}`, '12 Allen Avenue, Ikeja, Lagos',
    CENTRE.lat, CENTRE.lng, 'Blue gate', null, CENTRE.lat, CENTRE.lng, 'NG', false]);
  await svc('svc_wd_decide_pickup', [ADMIN, x.id, 'approve', null, null]);
  await q(`INSERT INTO public.waaiio_delivery_shop_settings (business_id, enabled, terms_version, terms_accepted_by, terms_accepted_at)
    VALUES ($1, true, 1, $2, now())`, [id, owner]);
  return { id, owner };
}
const quote = (businessId: string, phone: string) => svc('svc_wdq_create_quote', [businessId, randomUUID(), phone, 'pin', DROP.lat, DROP.lng,
  '5 Bode Thomas Street, Surulere, Lagos, Nigeria', 'Surulere', null, 4200, 5000 * 100]);
async function plainOrder(businessId: string, deliveryPhone: string) {
  const id = randomUUID();
  await q(`INSERT INTO public.orders (id, reference_code, business_id, user_id, status, total_amount, delivery_phone)
    VALUES ($1, $2, $3, (SELECT owner_id FROM public.businesses WHERE id = $3), 'pending', 5000, $4)`,
  [id, `M19${id.slice(0, 8)}`, businessId, deliveryPhone]);
  return id;
}

/** The middle of the day in a fixed-offset zone (desk hours and the on-call day are read in the city's zone). */
function middayZone(now = new Date()): string {
  const off = ((12 - now.getUTCHours() + 36) % 24) - 12;
  return off === 0 ? 'Etc/GMT' : off > 0 ? `Etc/GMT-${off}` : `Etc/GMT+${-off}`;
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 10 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  // M619 restates wd_setting_problem; M624 (later in the chain) restates it again with the payout keys, so it is
  // re-applied to put the catalog back to the final state the rollback test compares with.
  await q(MIGRATION_624);
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a619@test.example', '{"role":"admin"}')
    ON CONFLICT (id) DO NOTHING`, [ADMIN]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a619@test.example') ON CONFLICT (id) DO NOTHING`, [ADMIN]);
  const tz = middayZone();
  LAGOS = (await one(`UPDATE public.delivery_cities SET active = true, centre_lat = $1, centre_lng = $2, radius_km = 40,
    timezone = $3 WHERE slug = 'lagos' RETURNING id`, [CENTRE.lat, CENTRE.lng, tz])).id;
  await q(`INSERT INTO public.delivery_shop_terms (version, body, prohibited_items, owner_ok_ref, published_by, step_up_id)
    VALUES (1, $1, '{Cash,Weapons}', 'Owner chat 2026-12-09 test', $2, $3) ON CONFLICT (version) DO NOTHING`,
  ['Waaiio Delivery shop terms for the M619 test suite. Riders collect only from the confirmed pickup point.', ADMIN, randomUUID()]);
  await q(`INSERT INTO public.delivery_on_call_admins (city_id, day, admin_user_id, set_by)
    VALUES ($1, (now() AT TIME ZONE $2)::date, $3, $3) ON CONFLICT (city_id, day) DO UPDATE SET admin_user_id = EXCLUDED.admin_user_id`,
  [LAGOS, tz, ADMIN]);
});
afterAll(async () => { await pool?.end(); });

describe('catalog: ships off, same rules as the main switch', () => {
  it('the setting ships false with rule true_is_looser, next to the main switch', async () => {
    const rows = await q(`SELECT key, value, rule, description FROM delivery_operational_settings WHERE key IN ($1, $2) ORDER BY key`, [MAIN, SIGNUP]);
    expect(rows.map(r => [r.key, r.value, r.rule])).toEqual([[MAIN, false, 'true_is_looser'], [SIGNUP, false, 'true_is_looser']]);
    expect(rows[1].description).toMatch(/^Rider sign-up only \(customers can't order yet\)/);
    expect((await one(`SELECT count(*)::int AS n FROM delivery_operational_setting_changes WHERE setting_key = $1`, [SIGNUP])).n).toBe(0);
  });

  it('both replaced functions stay SECURITY INVOKER, search_path empty, with no app-role EXECUTE', async () => {
    const fns = await q(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef, p.proconfig, p.provolatile,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc
      FROM pg_proc p WHERE p.oid IN ('private.wd_setting_problem(text, jsonb)'::regprocedure, 'private.wdr_platform_on()'::regprocedure)
      ORDER BY p.proname COLLATE "C"`);
    expect(fns).toEqual([
      { sig: 'private.wd_setting_problem(text,jsonb)', prosecdef: false, proconfig: ['search_path=""'], provolatile: 'i', anon: false, auth: false, svc: false },
      { sig: 'private.wdr_platform_on()', prosecdef: false, proconfig: ['search_path=""'], provolatile: 's', anon: false, auth: false, svc: false },
    ]);
    // No new function anywhere: the counts the M603 and M605 suites pin are unchanged.
    expect((await one(`SELECT count(*)::int AS n FROM pg_proc WHERE pronamespace = 'private'::regnamespace AND proname LIKE 'wdr\\_%'`)).n).toBe(34);
  });

  it('turning it on needs a reason, the Owner OK and a step-up bound to the key and value; it is audited; turning it off needs only a reason', async () => {
    await expect(setSetting(SIGNUP, 1 as unknown as boolean, 'wrong type here', OWNER_OK)).rejects.toThrow(/not_boolean/);
    await expect(setSetting(SIGNUP, true, 'open rider sign-up')).rejects.toThrow(/owner_ok_required/);
    const wrongKey = await stepUp('delivery_setting_change', MAIN, settingStepUpParams(true, 'open rider sign-up', OWNER_OK));
    await expect(svc('svc_wd_set_setting', [ADMIN, SESSION, SIGNUP, 'true', 'open rider sign-up', OWNER_OK, wrongKey])).rejects.toThrow(/step_up/);
    expect(await setSetting(SIGNUP, true, 'open rider sign-up', OWNER_OK)).toEqual({ key: SIGNUP, value: true, direction: 'loosen' });
    expect(await setSetting(SIGNUP, false, 'close it for a check')).toEqual({ key: SIGNUP, value: false, direction: 'tighten' });
    const changes = await q(`SELECT direction, owner_ok_ref FROM delivery_operational_setting_changes WHERE setting_key = $1 ORDER BY created_at`, [SIGNUP]);
    expect(changes).toEqual([{ direction: 'loosen', owner_ok_ref: OWNER_OK }, { direction: 'tighten', owner_ok_ref: null }]);
    expect((await one(`SELECT count(*)::int AS n FROM admin_audit_logs WHERE action = 'waaiio_delivery_setting_change' AND details->>'key' = $1`, [SIGNUP])).n).toBe(2);
    // The main switch did not move.
    expect((await one(`SELECT value FROM delivery_operational_settings WHERE key = $1`, [MAIN])).value).toBe(false);
  });
});

describe('both off: unchanged (RIDER JOIN falls through)', () => {
  it('with terms published, RIDER JOIN and the desk still get not_open and nothing is written', async () => {
    const terms = 'Waaiio rider terms (test M619). You deliver as an independent contractor. You never take cash for an order.';
    const step = await stepUp('delivery_setting_change', 'rider_terms', riderTermsStepUpParams(terms, OWNER_OK));
    expect(await svc('svc_wdr_publish_terms', [ADMIN, SESSION, terms, OWNER_OK, step])).toEqual({ version: 1 });
    await switches(false, false);
    expect(await svc('svc_wdr_start', ['2348100000001', 'whatsapp', null])).toEqual({ refused: 'not_open' });
    expect(await svc('svc_wdr_start', ['2348100000001', 'desk', ADMIN])).toEqual({ refused: 'not_open' });
    expect(await svc('svc_wdr_whatsapp_state', ['2348100000001'])).toEqual({ open: false });
    expect((await one(`SELECT count(*)::int AS n FROM riders WHERE phone = '2348100000001'`)).n).toBe(0);
  });
});

describe('main off + sign-up on: rider sign-up works end to end', () => {
  it('RIDER JOIN starts and completes an application; the admin approves it (step-up)', async () => {
    await switches(false, true);
    expect((await svc('svc_wdr_whatsapp_state', [newPhone()])).open).toBe(true);
    const s = await signUp();
    expect(await svc('svc_wdr_nin_check', [ADMIN, s.app, 'match', null])).toMatchObject({});
    const step = await stepUp('delivery_rider_approve', s.app, approveStepUpParams(null));
    const r = await svc('svc_wdr_decide', [ADMIN, SESSION, s.app, 'approve', null, null, null, step]);
    expect(r).toMatchObject({ status: 'approved' });
    expect(await one(`SELECT status FROM rider_pool_members WHERE rider_id = $1`, [s.rider])).toEqual({ status: 'approved' });
    expect((await svc('svc_wdr_whatsapp_state', [s.phone])).member_status).toBe('approved');
  });

  it('the desk sign-up opens too', async () => {
    const d = await svc('svc_wdr_start', [newPhone(), 'desk', ADMIN]);
    expect(d.application).toMatchObject({ status: 'in_progress', channel: 'desk' });
  });

  it('an approved rider changes bank account: BANK step, YES, admin approval with step-up, hold', async () => {
    const s = await signUp();
    await svc('svc_wdr_nin_check', [ADMIN, s.app, 'match', null]);
    await svc('svc_wdr_decide', [ADMIN, SESSION, s.app, 'approve', null, null, null,
      await stepUp('delivery_rider_approve', s.app, approveStepUpParams(null))]);
    expect(await svc('svc_wdr_member_step', [s.phone, 'bank_number', '{}'])).toMatchObject({ step: 'bank_number' });
    const n = '6100000002';
    const c = await svc('svc_wdr_bank_change_start', [s.phone, '044', 'Access Bank', n.slice(-4), hex(`bank:${n}`), 'ADA OBI', 'pass', `RCP_${n}`]);
    expect(c).toMatchObject({ status: 'awaiting_rider' });
    expect(await svc('svc_wdr_bank_change_reply', [s.phone, true])).toEqual({ status: 'awaiting_admin', id: c.id });
    const reason = 'Rider confirmed by phone call';
    const step = await stepUp('delivery_rider_bank_approve', c.id, bankDecisionStepUpParams('approve', reason));
    expect(await svc('svc_wdr_bank_change_decide', [ADMIN, SESSION, c.id, 'approve', reason, step])).toMatchObject({ status: 'on_hold' });
  });
});

describe('main off + sign-up on: customers still cannot order', () => {
  it('no checkout option, no quote, no quote bound to an order, no delivery payment', async () => {
    // A shop and an order with a Waaiio Delivery record, made while the main switch was on (as in the M609 suite).
    await switches(true, false);
    const s = await shop();
    const ph = `23480${String(10_000_000 + Math.floor(Math.random() * 89_999_999)).slice(0, 8)}`;
    const q1 = await quote(s.id, ph);
    expect(q1.quote_id).toBeTruthy();
    const order = await plainOrder(s.id, `+${ph}`);
    await svc('svc_wdq_attach_quote', [q1.quote_id, order, s.id]);
    const q2 = await quote(s.id, ph);
    const order2 = await plainOrder(s.id, `+${ph}`);
    const fee = Number(q1.fee_minor) / 100;

    await switches(false, true);
    expect(await svc('svc_wd_shop_state', [s.id, s.owner])).toMatchObject({ platform_enabled: false });
    expect((await svc('svc_wd_quote_context', [s.id, new Date().toISOString()])).blockers).toContain('platform_off');
    const refused = await quote(s.id, ph);
    expect(refused.refused).toBe('not_eligible');
    expect(refused.blockers).toContain('platform_off');
    await expect(svc('svc_wdq_attach_quote', [q2.quote_id, order2, s.id])).rejects.toThrow(/wd_attach_refused: platform_off/);
    const config = (await one(`INSERT INTO public.platform_config_versions (config_snapshot, effective_from)
      VALUES ('{"m619":true}'::jsonb, now()) RETURNING id`)).id;
    const basis = { payment_routing: 'platform', tier: 'growth', is_in_trial: true, custom_fee_percentage: null, custom_fee_flat: null,
      waaiio_delivery_amount: fee };
    await expect(q(`INSERT INTO public.payments (id, business_id, order_id, amount, waaiio_delivery_amount, currency, gateway, gateway_reference,
        status, payment_authority_version, fee_policy_version, transaction_category, fee_basis, provider_init_state, metadata, config_version_id)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, 'NGN', 'paystack', $5, 'pending', 1, 1, 'ordering', $6, 'pre_dispatch', '{"payment_origin":"platform"}', $7)`,
    [s.id, order, 5000 + fee, fee, `m619-${randomUUID()}`, basis, config])).rejects.toThrow(/wdm_payment_refused: platform_off/);
  });
});

describe('main on: unchanged', () => {
  it('the main switch alone still opens sign-up and the customer side', async () => {
    await switches(true, false);
    expect((await svc('svc_wdr_whatsapp_state', [newPhone()])).open).toBe(true);
    expect((await svc('svc_wdr_start', [newPhone(), 'whatsapp', null])).application).toMatchObject({ status: 'in_progress' });
    const s = await shop();
    expect(await svc('svc_wd_shop_state', [s.id, s.owner])).toMatchObject({ platform_enabled: true });
    expect((await svc('svc_wd_quote_context', [s.id, new Date().toISOString()])).blockers).not.toContain('platform_off');
  });
});

describe('rollback', () => {
  const defs = () => q(`SELECT p.oid::regprocedure::text AS sig, md5(pg_get_functiondef(p.oid)) AS md5, coalesce(p.proacl::text, '') AS acl
    FROM pg_proc p WHERE p.oid IN ('private.wd_setting_problem(text, jsonb)'::regprocedure, 'private.wdr_platform_on()'::regprocedure) ORDER BY p.proname COLLATE "C"`);

  it('after the M624 rollback, puts both functions back exactly as M603/M605 wrote them and removes the row; M619 then M624 re-apply to the same catalog', async () => {
    const after = await defs();
    // The functions as M603 and M605 wrote them (taken from the migration files, in a throwaway transaction).
    const c = await pool.connect();
    let original: Row[];
    try {
      await c.query('BEGIN');
      const m603 = read('supabase/migrations/603_waaiio_delivery_settings.sql');
      const m605 = read('supabase/migrations/605_waaiio_delivery_riders.sql');
      const fn = (src: string, start: string) => src.slice(src.indexOf(start), src.indexOf('$$;', src.indexOf(start)) + 3);
      await c.query(fn(m603, 'CREATE OR REPLACE FUNCTION private.wd_setting_problem('));
      await c.query(fn(m605, 'CREATE OR REPLACE FUNCTION private.wdr_platform_on('));
      original = (await c.query(`SELECT p.oid::regprocedure::text AS sig, md5(pg_get_functiondef(p.oid)) AS md5, coalesce(p.proacl::text, '') AS acl
        FROM pg_proc p WHERE p.oid IN ('private.wd_setting_problem(text, jsonb)'::regprocedure, 'private.wdr_platform_on()'::regprocedure) ORDER BY p.proname COLLATE "C"`)).rows;
    } finally { await c.query('ROLLBACK'); c.release(); }

    await switches(false, true);
    await q(ROLLBACK_635);
    await q(ROLLBACK_631);
    await q(ROLLBACK_624);
    await q(ROLLBACK);
    expect(await defs()).toEqual(original);
    expect(await q(`SELECT key FROM delivery_operational_settings WHERE key = $1`, [SIGNUP])).toEqual([]);
    // With the sign-up switch gone, only the main switch opens sign-up again.
    expect(await svc('svc_wdr_whatsapp_state', ['2348100000009'])).toEqual({ open: false });
    // History rows stay (append-only); M619 re-applies cleanly and ships the switch false again.
    expect((await one(`SELECT count(*)::int AS n FROM delivery_operational_setting_changes WHERE setting_key = $1`, [SIGNUP])).n).toBe(2);
    await q(MIGRATION);
    await q(MIGRATION_624);
    await q(MIGRATION_631);
    await q(MIGRATION_635);
    expect(await defs()).toEqual(after);
    expect((await one(`SELECT value FROM delivery_operational_settings WHERE key = $1`, [SIGNUP])).value).toBe(false);
  });
});
