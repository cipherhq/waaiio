/**
 * M688: Waaiio Delivery PR-5b — desk alerts, stop conditions, daily reconciliation, the Owner report and the customer's
 * "Report a problem" (requirements r3.1 PR-5, second half: WD-F37, WD-F38, WD-S12, WD-S13, §10a/§10b; AT-18 (desk part),
 * AT-29, AT-30, SC-T1, SC-T2, SC-T3).
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database). M688 is applied again in
 * beforeAll: a re-run changes nothing. Jobs are paid and moved exactly as in the M617 suite (the payment authority's
 * calls, then the public.svc_wdj_* wrappers as service_role). Rows the stop checks count over 7 days (20 orders) are
 * written straight into the tables with triggers off, as the only shortcut; everything under test goes through the
 * public.svc_wda_* / svc_wds_* / svc_wdo_* wrappers. Nothing is mocked.
 *
 *   catalog       seven tables deny-all; service_role reads six (never the code hashes); definers pinned
 *   alerts        each timeline event → one alert; WhatsApp only to opted-in, verified, on-call admins; email backup
 *                 fails closed with no address (Owner decision 2026-12-14) and the alert is still recorded
 *   numbers       one-time code: hash only, 10 minutes, 5 tries, a new number is unverified
 *   stops         desk switch, automatic SC4/SC5/SC6, quotes refused while open, live jobs untouched, restart only
 *                 with a step-up and the Owner's recorded OK (AT-30, SC-T1..3)
 *   reconcile     SC1 on any kobo difference; restart refused until it matches (AT-29)
 *   report        "Report a problem" after delivered: the follow-up is queued, the tap opens a claim task (AT-18)
 *   owner report  no address or time → nothing; once a day at the set time; settings need the admin role + step-up
 *   rollback      the rollback removes exactly M688 (refused while a stop is open); M688 re-applies
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { deskNeedsStepUp, deskStepUpParams, type DeskAction } from '@/lib/waaiio-delivery/desk-step-up';
import { reportSettingsStepUpParams, stopClearStepUpParams, REPORT_SETTINGS_TARGET } from '@/lib/waaiio-delivery/stops';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M688 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8');
const MIGRATION = read('supabase/migrations/688_waaiio_delivery_alerts_stops.sql');
pg.types.setTypeParser(1700, Number);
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

const ADMIN = randomUUID(), ADMIN2 = randomUUID();
const SESSION = 'sess-688';
const CENTRE = { lat: 6.5244, lng: 3.3792 };
const DROP = { lat: CENTRE.lat + 3000 / 111195, lng: CENTRE.lng };
let LAGOS = '';
let CONFIG = '';
let serial = 0;
const phone = () => `23480${String(10_000_000 + Math.floor(Math.random() * 89_999_999)).slice(0, 8)}`;

/** A fixed-offset zone where it is `hour`:xx now (desk hours are read in the city's zone). */
function zoneAt(hour: number, now = new Date()): string {
  const off = ((hour - now.getUTCHours() + 36) % 24) - 12;
  return off === 0 ? 'Etc/GMT' : off > 0 ? `Etc/GMT-${off}` : `Etc/GMT+${-off}`;
}
const setCityHour = (hour: number) => q(`UPDATE public.delivery_cities SET timezone = $2 WHERE id = $1`, [LAGOS, zoneAt(hour)]);

async function stepUp(action: string, target: string, params: Record<string, unknown>, admin = ADMIN): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
    VALUES ($1, $2, $3, $4, $5, $6, now())`,
  [id, admin, SESSION, action, target, createHash('sha256').update(stableStringify(params), 'utf8').digest('hex')]);
  return id;
}

async function shop(o: { dispatchEnabled?: boolean } = {}) {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m688.test`]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m688.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier,
      latitude, longitude, payout_mode, feature_trial_ends_at)
    VALUES ($1, 'm688 shop', $2, $3, 'NG', '1 Test Road', 'Lagos', '+2348000003' || $4, 'active', 'growth', $5, $6,
      'platform_managed', now() + interval '7 days')`,
  [id, `m688-${id}`, owner, String(serial++ % 100).padStart(3, '0'), CENTRE.lat, CENTRE.lng]);
  await q(`INSERT INTO public.delivery_settings (business_id, prep_minutes, dispatch_enabled) VALUES ($1, 20, $2)`, [id, !!o.dispatchEnabled]);
  const x = await svc('svc_wd_submit_pickup', [id, owner, `place-${randomUUID()}`, '12 Allen Avenue, Ikeja, Lagos',
    CENTRE.lat, CENTRE.lng, 'Blue gate', null, CENTRE.lat, CENTRE.lng, 'NG', false]);
  await svc('svc_wd_decide_pickup', [ADMIN, x.id, 'approve', null, null]);
  await q(`INSERT INTO public.waaiio_delivery_shop_settings (business_id, enabled, terms_version, terms_accepted_by, terms_accepted_at)
    VALUES ($1, true, 1, $2, now())`, [id, owner]);
  return { id, owner };
}

/** A shop order paid with a Waaiio Delivery part, collected into the delivery ledger, confirmed; its pool job created. */
async function paidJob(s?: { id: string; owner: string }, o: { goods?: number; status?: string } = {}) {
  s = s ?? await shop();
  const goods = o.goods ?? 5000;
  const p = phone();
  const qr = await svc('svc_wdq_create_quote', [s.id, randomUUID(), p, 'pin', DROP.lat, DROP.lng,
    '5 Bode Thomas Street, Surulere, Lagos, Nigeria', 'Surulere', null, 4200, goods * 100]);
  const orderId = randomUUID();
  await q(`INSERT INTO public.orders (id, reference_code, business_id, user_id, status, total_amount, delivery_phone)
    VALUES ($1, $2, $3, $4, 'pending', $5, $6)`, [orderId, `M8${orderId.slice(0, 8)}`, s.id, s.owner, goods, `+${p}`]);
  await svc('svc_wdq_attach_quote', [qr.quote_id, orderId, s.id]);
  const fee = Number(qr.fee_minor) / 100;
  const paymentId = randomUUID();
  await q(`INSERT INTO public.payments (id, business_id, order_id, amount, waaiio_delivery_amount, currency, gateway, gateway_reference,
      status, payment_authority_version, fee_policy_version, transaction_category, fee_basis, provider_init_state, metadata, config_version_id)
    VALUES ($1, $2, $3, $4, $5, 'NGN', 'paystack', $6, 'pending', 1, 1, 'ordering', $7, 'pre_dispatch', '{"payment_origin":"platform"}', $8)`,
  [paymentId, s.id, orderId, goods + fee, fee, `m688-${paymentId}`,
    { payment_routing: 'platform', tier: 'growth', is_in_trial: true, custom_fee_percentage: null, custom_fee_flat: null, waaiio_delivery_amount: fee },
    CONFIG]);
  await q(`UPDATE public.payments SET status = 'success', paid_at = now() WHERE id = $1`, [paymentId]);
  const claim = await one(`SELECT public.claim_payment_finalization_with_verified_fee($1, 'paystack', $2, $3, 'NGN', true, 100) AS r`,
    [paymentId, `m688-${paymentId}`, goods + fee]);
  expect(claim.r.claimed).toBe(true);
  await svc('svc_wdm_record_collected', [paymentId]);
  await q(`UPDATE public.orders SET status = $2 WHERE id = $1`, [orderId, o.status ?? 'confirmed']);
  // Created as in production: the cron reconciles the paid order (svc_wdj_due 'order' rows).
  expect(await svc('svc_wdj_reconcile', [orderId])).toBe('created');
  const jobId = (await one(`SELECT id FROM public.delivery_jobs WHERE order_id = $1 AND source = 'pool_order'`, [orderId])).id as string;
  const l = await one(`SELECT fee_minor, rider_pay_minor FROM public.waaiio_delivery_ledger WHERE order_id = $1`, [orderId]);
  expect(l.fee_minor).toBe(Number(qr.fee_minor));
  return { shop: s, orderId, paymentId, jobId, customer: p, feeMinor: l.fee_minor as number,
    riderPayMinor: l.rider_pay_minor as number };
}

/** An approved pool rider in Lagos (the PR-4 sign-up is tested in the M605 suite; here only the outcome matters). */
async function poolRider(name = 'Ada Obi') {
  const id = randomUUID(), app = randomUUID(), p = phone();
  await replica(`INSERT INTO public.riders (id, phone) VALUES ($1, $2)`, [id, p]);
  await replica(`INSERT INTO public.rider_applications (id, rider_id, channel, status, full_name, city_id) VALUES ($1, $2, 'whatsapp', 'approved', $3, $4)`,
    [app, id, name, LAGOS]);
  await replica(`INSERT INTO public.rider_pool_members (rider_id, status, city_id, approved_application_id) VALUES ($1, 'approved', $2, $3)`,
    [id, LAGOS, app]);
  return { id, phone: p };
}

const job = (id: string) => one(`SELECT j.*, w.* FROM public.delivery_jobs j JOIN public.waaiio_delivery_jobs w ON w.job_id = j.id WHERE j.id = $1`, [id]);
const tick = (id: string) => svc('svc_wdj_tick', [id]);
const tasks = async (id: string) => (await q(`SELECT kind FROM public.waaiio_delivery_desk_tasks WHERE job_id = $1 AND status = 'open' ORDER BY kind`, [id])).map(r => r.kind);
const outbox = async (id: string, kind: string) => (await one(`SELECT count(*)::int AS n FROM public.delivery_outbox WHERE job_id = $1 AND kind = $2`, [id, kind])).n;
const autoRefunds = (orderId: string) => q(`SELECT amount, origin, status, job_id FROM public.waaiio_delivery_refunds WHERE order_id = $1`, [orderId]);
const earnings = (jobId: string) => q(`SELECT kind, amount_minor, rider_id FROM public.rider_earnings WHERE job_id = $1 ORDER BY kind`, [jobId]);
const back = (jobId: string, col: 'paid_at' | 'no_rider_at' | 'goods_back_due_from', interval: string) =>
  q(`UPDATE public.waaiio_delivery_jobs SET ${col} = ${col} - $2::interval WHERE job_id = $1`, [jobId, interval]);

async function desk(jobId: string, action: DeskAction, args: Record<string, unknown> = {}, note = '', admin = ADMIN) {
  const step = deskNeedsStepUp(action) ? await stepUp('delivery_desk_action', jobId, deskStepUpParams(action, jobId, note, args), admin) : null;
  return svc('svc_wdj_desk', [admin, SESSION, step, jobId, action, JSON.stringify({ ...args, note })]);
}

/** The offer message the sender recorded: the tap must answer it. */
async function sentOffer(jobId: string) {
  const ob = await one(`SELECT id FROM public.delivery_outbox WHERE job_id = $1 AND kind = 'wd_rider_offer' ORDER BY id DESC LIMIT 1`, [jobId]);
  const mid = `wamid.${randomUUID()}`;
  await svc('svc_wdj_record_send', [ob.id, mid, false]);
  const off = await one(`SELECT o.offer_token FROM public.delivery_offers o WHERE o.meta_message_id = $1`, [mid]);
  return { token: off.offer_token as string, ctx: mid };
}
async function released(o?: Awaited<ReturnType<typeof paidJob>>) {
  o = o ?? await paidJob();
  await q(`UPDATE public.delivery_jobs SET release_at = now() - interval '1 second' WHERE id = $1`, [o.jobId]);
  expect(await tick(o.jobId)).toBe('released');
  return o;
}
async function acceptedBy(o: Awaited<ReturnType<typeof paidJob>>, r: { id: string; phone: string }) {
  expect((await desk(o.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk')).reason).toBe('offered');
  const s = await sentOffer(o.jobId);
  expect(await svc('svc_wdj_rider_tap', [s.token, r.phone, 'accept', s.ctx])).toMatchObject({ ok: true, reply: 'accepted' });
  return s;
}
async function pickedUp(o: Awaited<ReturnType<typeof paidJob>>, r: { id: string; phone: string }) {
  await acceptedBy(o, r);
  const j = await job(o.jobId);
  const code = (await one(`SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).pickup_code;
  expect(await svc('svc_dispatch_hand_over', [o.jobId, o.shop.id, o.shop.owner, null, j.version, code])).toMatchObject({ ok: true, reason: 'handed_over' });
  return (await one(`SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).delivery_code as string;
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 12 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  CONFIG = (await one(`INSERT INTO public.platform_config_versions (config_snapshot, effective_from)
    VALUES ('{"m688":true}'::jsonb, now()) RETURNING id`)).id;
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a688@test.example', '{"role":"admin"}'),
    ($2, 'b688@test.example', '{"role":"operations"}') ON CONFLICT (id) DO NOTHING`, [ADMIN, ADMIN2]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a688@test.example'), ($2, 'b688@test.example') ON CONFLICT (id) DO NOTHING`, [ADMIN, ADMIN2]);
  const tz = zoneAt(12);
  LAGOS = (await one(`UPDATE public.delivery_cities SET active = true, centre_lat = $1, centre_lng = $2, radius_km = 40,
    timezone = $3 WHERE slug = 'lagos' RETURNING id`, [CENTRE.lat, CENTRE.lng, tz])).id;
  await q(`UPDATE public.delivery_operational_settings SET value = 'true' WHERE key = 'waaiio_delivery_enabled'`);
  await q(`INSERT INTO public.delivery_shop_terms (version, body, prohibited_items, owner_ok_ref, published_by, step_up_id)
    VALUES (1, $1, '{Cash,Weapons}', 'Owner chat 2026-12-09 test', $2, $3) ON CONFLICT (version) DO NOTHING`,
  ['Waaiio Delivery shop terms for the M688 test suite. Riders collect only from the confirmed pickup point.', ADMIN, randomUUID()]);
  await q(`DELETE FROM public.delivery_shop_terms WHERE version > 1`);
  await q(`INSERT INTO public.delivery_on_call_admins (city_id, day, admin_user_id, set_by)
    VALUES ($1, (now() AT TIME ZONE $2)::date, $3, $3) ON CONFLICT (city_id, day) DO UPDATE SET admin_user_id = EXCLUDED.admin_user_id`,
  [LAGOS, tz, ADMIN]);
  await q(`UPDATE public.platform_settings SET value = 'false'::jsonb WHERE key = 'maintenance_mode'`);
});
afterAll(async () => { await pool?.end(); });


const TABLES = ['waaiio_delivery_alert_numbers', 'waaiio_delivery_desk_alerts', 'waaiio_delivery_alert_sends', 'waaiio_delivery_stops',
  'waaiio_delivery_reconciliations', 'waaiio_delivery_owner_reports', 'waaiio_delivery_report_settings'];

const PHONE_A = '2348011100001', PHONE_B = '2348011100002';
const alertsFor = (jobId: string) => q(`SELECT a.event, coalesce(array_agg(s.admin_user_id::text ORDER BY s.admin_user_id)
    FILTER (WHERE s.admin_user_id IS NOT NULL), '{}') AS admins
  FROM public.waaiio_delivery_desk_alerts a LEFT JOIN public.waaiio_delivery_alert_sends s ON s.alert_id = a.id
  WHERE a.job_id = $1 GROUP BY a.id, a.event ORDER BY a.id`, [jobId]);
const openStops = async () => (await q(`SELECT code FROM public.waaiio_delivery_stops WHERE cleared_at IS NULL ORDER BY code`)).map(r => r.code);
/** Test cleanup only: close every open stop as if restarted (the restart itself is tested through svc_wds_clear). */
const closeStops = () => q(`UPDATE public.waaiio_delivery_stops SET cleared_at = now(), cleared_by = $1, clear_reason = 'test cleanup',
  owner_ok_ref = 'test cleanup', clear_step_up_id = gen_random_uuid() WHERE cleared_at IS NULL`, [ADMIN]);
const quoteBlockers = async (shopId: string) =>
  (await svc('svc_wdq_create_quote', [shopId, randomUUID(), phone(), 'pin', DROP.lat, DROP.lng,
    '5 Bode Thomas Street, Surulere, Lagos, Nigeria', 'Surulere', null, 4200, 500000]));
async function verifiedNumber(admin: string, p: string) {
  expect(await svc('svc_wda_number_start', [admin, p, '246810'])).toEqual({ ok: true, reason: 'code_sent' });
  expect(await svc('svc_wda_number_confirm', [admin, '246810'])).toEqual({ ok: true, reason: 'verified' });
  expect(await svc('svc_wda_number_opt', [admin, true])).toEqual({ ok: true });
}
async function delivered() {
  const o = await released();
  const r = await poolRider();
  const dc = await pickedUp(o, r);
  expect(await svc('svc_wdj_rider_code', [r.phone, dc])).toMatchObject({ ok: true });
  return o;
}
/** Fabricated 7-day rows for the SC5/SC6 counts (triggers and foreign keys off). Returns a cleanup. */
async function fabricate(n: number, o: { refunded?: number; noRider?: number; deadline?: number }) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const order = randomUUID(), job = randomUUID(), biz = randomUUID();
    ids.push(order);
    const noRider = i < (o.noRider ?? 0) ? 'no_rider_30' : i < (o.noRider ?? 0) + (o.deadline ?? 0) ? 'release_deadline' : null;
    await replica(`INSERT INTO public.waaiio_delivery_jobs (job_id, order_id, business_id, city_id, fee_minor, rider_pay_minor, paid_at,
        prep_minutes, no_rider_at, no_rider_reason) VALUES ($1, $2, $3, $4, 100000, 80000, now() - interval '1 day', 20,
        CASE WHEN $5::text IS NULL THEN NULL ELSE now() END, $5)`, [job, order, biz, LAGOS, noRider]);
    const refunded = i < (o.refunded ?? 0) ? 50000 : 0;
    await replica(`INSERT INTO public.waaiio_delivery_ledger (order_id, payment_id, business_id, currency, fee_minor, rider_pay_minor,
        refunded_minor, status) VALUES ($1, $2, $3, 'NGN', 100000, 80000, $4, $5)`,
    [order, randomUUID(), biz, refunded, refunded ? 'partially_refunded' : 'collected']);
  }
  return async () => {
    await replica(`DELETE FROM public.waaiio_delivery_ledger WHERE order_id = ANY($1::uuid[])`, [ids]);
    await replica(`DELETE FROM public.waaiio_delivery_jobs WHERE order_id = ANY($1::uuid[])`, [ids]);
  };
}
/** Move every real row out of the 7-day window, so a check counts only what the test writes. */
const ageOut = async () => {
  await replica(`UPDATE public.waaiio_delivery_jobs SET paid_at = paid_at - interval '8 days'`);
  await replica(`UPDATE public.waaiio_delivery_claims SET created_at = created_at - interval '8 days'`);
};

describe('catalog', () => {
  it('seven tables: RLS on, no policy, anon and authenticated nothing; service_role reads six, never the code hashes, writes none', async () => {
    for (const t of TABLES) {
      const r = await one(`SELECT c.relrowsecurity AS rls,
        (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = $1) AS policies,
        has_table_privilege('anon', $2, 'SELECT') AS anon, has_table_privilege('authenticated', $2, 'SELECT') AS auth,
        has_table_privilege('service_role', $2, 'SELECT') AS svc_read,
        has_table_privilege('service_role', $2, 'INSERT,UPDATE,DELETE') AS svc_write
        FROM pg_class c WHERE c.oid = $2::regclass`, [t, `public.${t}`]);
      expect({ t, ...r }).toEqual({ t, rls: true, policies: 0, anon: false, auth: false, svc_read: t !== 'waaiio_delivery_alert_numbers', svc_write: false });
    }
    await expect(asRole('service_role', `SELECT code_hash FROM public.waaiio_delivery_alert_numbers`)).rejects.toThrow(/permission denied/);
    await expect(asRole('authenticated', `SELECT public.svc_wds_check()`)).rejects.toThrow(/permission denied/);
  });

  it('every new definer is in private with an empty search_path; the helpers are not callable by service_role', async () => {
    const rows = await q(`SELECT p.proname, p.prosecdef, p.proconfig::text AS cfg FROM pg_proc p
      WHERE p.pronamespace = 'private'::regnamespace AND p.proname ~ '^(wda_|wds_|wdo_|wdo_customer_report|wdo_report_offer_queue)'`);
    expect(rows.length).toBeGreaterThanOrEqual(22);
    for (const r of rows) expect({ f: r.proname, cfg: r.cfg }).toEqual({ f: r.proname, cfg: '{"search_path=\\"\\""}' });
    const pub = await q(`SELECT p.proname FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname ~ '^svc_(wda_|wds_|wdo_|wdo_customer_report)' AND p.prosecdef`);
    expect(pub).toEqual([]);
    for (const f of ['wda_raise(text,text,uuid,uuid,uuid,jsonb)', 'wds_open(text,text,uuid,text,jsonb,uuid)', 'wds_paused(uuid)']) {
      expect((await one(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') AS x`, [`private.${f}`])).x).toBe(false);
    }
  });
});

describe('admin alert numbers (WD-S12)', () => {
  it('one-time code: only its hash is kept; 5 wrong tries lock it; 10 minutes; a new number is unverified and opted out', async () => {
    const admin = randomUUID();
    await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, $2, '{"role":"support"}')`, [admin, `${admin}@m688.test`]);
    await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [admin, `${admin}@m688.test`]);
    expect(await svc('svc_wda_number_opt', [admin, true])).toEqual({ ok: false, reason: 'not_verified' });
    expect(await svc('svc_wda_number_start', [admin, '+2348012345678', '135790'])).toEqual({ ok: false, reason: 'invalid' });
    expect(await svc('svc_wda_number_start', [admin, '2348012345678', '135790'])).toEqual({ ok: true, reason: 'code_sent' });
    expect(await svc('svc_wda_number_start', [admin, '2348012345678', '135791'])).toEqual({ ok: false, reason: 'too_soon' });
    const row = await one(`SELECT code_hash FROM public.waaiio_delivery_alert_numbers WHERE admin_user_id = $1`, [admin]);
    expect(row.code_hash).toBe(createHash('sha256').update(`${admin}:135790`).digest('hex'));
    expect(await svc('svc_wda_number_opt', [admin, true])).toEqual({ ok: false, reason: 'not_verified' });
    for (let left = 4; left >= 0; left--) {
      expect(await svc('svc_wda_number_confirm', [admin, '000000'])).toEqual({ ok: false, reason: 'code_wrong', tries_left: left });
    }
    expect(await svc('svc_wda_number_confirm', [admin, '135790'])).toEqual({ ok: false, reason: 'locked' });
    // A new code after a minute; it expires after 10 minutes.
    await q(`UPDATE public.waaiio_delivery_alert_numbers SET code_sent_at = now() - interval '61 seconds' WHERE admin_user_id = $1`, [admin]);
    expect(await svc('svc_wda_number_start', [admin, '2348012345678', '112233'])).toEqual({ ok: true, reason: 'code_sent' });
    await q(`UPDATE public.waaiio_delivery_alert_numbers SET code_sent_at = now() - interval '10 minutes 1 second' WHERE admin_user_id = $1`, [admin]);
    expect(await svc('svc_wda_number_confirm', [admin, '112233'])).toEqual({ ok: false, reason: 'expired' });
    expect(await svc('svc_wda_number_start', [admin, '2348012345678', '445566'])).toEqual({ ok: true, reason: 'code_sent' });
    expect(await svc('svc_wda_number_confirm', [admin, '445566'])).toEqual({ ok: true, reason: 'verified' });
    expect(await svc('svc_wda_number_opt', [admin, true])).toEqual({ ok: true });
    expect(await svc('svc_wda_number_get', [admin])).toEqual({ phone_last4: '5678', verified: true, opted_in: true, code_pending: false });
    // A different number: unverified and not alerted until its own code comes back.
    await q(`UPDATE public.waaiio_delivery_alert_numbers SET code_sent_at = now() - interval '61 seconds' WHERE admin_user_id = $1`, [admin]);
    expect(await svc('svc_wda_number_start', [admin, '2348087654321', '778899'])).toEqual({ ok: true, reason: 'code_sent' });
    expect(await svc('svc_wda_number_get', [admin])).toEqual({ phone_last4: '4321', verified: false, opted_in: false, code_pending: true });
    // Not an admin role: refused.
    const shopOwner = (await shop()).owner;
    expect(await svc('svc_wda_number_start', [shopOwner, '2348012345670', '135790'])).toEqual({ ok: false, reason: 'invalid' });
    const audits = await q(`SELECT action FROM public.admin_audit_logs WHERE entity_id = $1 ORDER BY created_at`, [admin]);
    expect(audits.map(a => a.action)).toContain('waaiio_delivery_alert_number_verified');
  });
});

describe('desk alerts (WD-F37, WD-S13)', () => {
  it('each timeline event raises one alert; WhatsApp only to opted-in, verified admins on call for that city today (a release: dashboard and email only, Owner decision 2026-12-14 option B)', async () => {
    await verifiedNumber(ADMIN, PHONE_A);   // on call today (beforeAll)
    await verifiedNumber(ADMIN2, PHONE_B);  // not on call
    const o = await released();
    expect(await alertsFor(o.jobId)).toEqual([{ event: 'new_job', admins: [ADMIN] }, { event: 'released', admins: [] }]);
    const claim = async () => (await asRole<{ r: any }>('service_role', `SELECT r FROM public.svc_wda_claim(100, 60) r`)).map(x => x.r);
    const first = await claim();
    expect(first.filter(r => r.job_id === o.jobId).map(r => [r.event, r.phone])).toEqual([['new_job', PHONE_A]]);
    expect(await claim()).toEqual([]); // leased: never sent twice
    const leased = await q(`SELECT s.alert_id, s.status, s.phone FROM public.waaiio_delivery_alert_sends s
      JOIN public.waaiio_delivery_desk_alerts a ON a.id = s.alert_id WHERE a.job_id = $1 ORDER BY s.alert_id`, [o.jobId]);
    expect(leased.map(l => [l.status, l.phone])).toEqual([['sending', PHONE_A]]);
    await svc('svc_wda_record', [leased[0].alert_id, ADMIN, null, true]);
    expect((await one(`SELECT status, attempts FROM public.waaiio_delivery_alert_sends WHERE alert_id = $1`, [leased[0].alert_id])))
      .toEqual({ status: 'pending', attempts: 1 }); // a failed send is tried again (5 attempts)
    await svc('svc_wda_record', [leased[0].alert_id, ADMIN, 'wamid.a1', false]); // not leased now: ignored
    await claim();
    await svc('svc_wda_record', [leased[0].alert_id, ADMIN, 'wamid.a1', false]);
    expect((await one(`SELECT status, meta_message_id FROM public.waaiio_delivery_alert_sends WHERE alert_id = $1`, [leased[0].alert_id])))
      .toEqual({ status: 'sent', meta_message_id: 'wamid.a1' });
  });

  it('the WhatsApp row carries the W-D80 fields: event, order ref, shop, areas, minutes since payment', async () => {
    await q(`UPDATE public.waaiio_delivery_alert_sends SET status = 'sent' WHERE status IN ('pending', 'sending')`);
    const o = await paidJob();
    await q(`UPDATE public.waaiio_delivery_jobs SET paid_at = paid_at - interval '7 minutes 30 seconds' WHERE job_id = $1`, [o.jobId]);
    const rows = (await asRole<{ r: any }>('service_role', `SELECT r FROM public.svc_wda_claim(100, 60) r`)).map(x => x.r);
    const ref = (await one(`SELECT reference_code FROM public.orders WHERE id = $1`, [o.orderId])).reference_code;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: 'new_job', job_id: o.jobId, order_ref: ref, shop_name: 'm688 shop', shop_city: 'Lagos',
      dropoff_area: 'Surulere', admin_user_id: ADMIN, phone: PHONE_A });
    expect(rows[0].minutes).toBe(7);
  });

  it('email backup fails closed: with no address nothing is claimed, the alert is still recorded, and after an hour it is skipped', async () => {
    const o = await paidJob();
    const [a] = await q(`SELECT id, email_state FROM public.waaiio_delivery_desk_alerts WHERE job_id = $1`, [o.jobId]);
    expect(a.email_state).toBe('pending');
    expect((await one(`SELECT email FROM public.waaiio_delivery_report_settings`)).email).toBeNull();
    expect(await asRole('service_role', `SELECT r FROM public.svc_wda_email_claim(50) r`)).toEqual([]);
    await q(`UPDATE public.waaiio_delivery_desk_alerts SET created_at = now() - interval '61 minutes' WHERE id = $1`, [a.id]);
    expect(await asRole('service_role', `SELECT r FROM public.svc_wda_email_claim(50) r`)).toEqual([]);
    expect((await one(`SELECT email_state FROM public.waaiio_delivery_desk_alerts WHERE id = $1`, [a.id])).email_state).toBe('skipped');
  });
});

async function setReport(email: string | null, sendMinute: number | null, timezone: string | null, admin = ADMIN) {
  const params = reportSettingsStepUpParams({ email, sendMinute, timezone });
  const step = await stepUp('delivery_report_settings', REPORT_SETTINGS_TARGET, params, admin);
  return svc('svc_wdo_settings_set', [admin, SESSION, step, email, sendMinute, timezone]);
}

describe('the Owner report and the email address (Owner decision 2026-12-14: no default recipient)', () => {
  it('no address or time: no report and no alert email, ever; the settings need the admin role and a step-up bound to the values', async () => {
    const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 20, h - 1, m)).toISOString(); // Africa/Lagos = UTC+1
    expect(await svc('svc_wdo_report_claim', [at(23, 0)])).toBeNull();
    expect(await setReport('owner@example.com', 420, 'Africa/Lagos', ADMIN2)).toEqual({ ok: false, reason: 'not_admin' });
    expect(await setReport('owner@example.com', 420, 'Mars/Base')).toEqual({ ok: false, reason: 'invalid' });
    expect(await setReport('owner@example.com', 420, null)).toEqual({ ok: false, reason: 'invalid' });
    // A step-up bound to other values is refused.
    const wrong = await stepUp('delivery_report_settings', REPORT_SETTINGS_TARGET,
      reportSettingsStepUpParams({ email: 'other@example.com', sendMinute: 420, timezone: 'Africa/Lagos' }));
    await expect(svc('svc_wdo_settings_set', [ADMIN, SESSION, wrong, 'owner@example.com', 420, 'Africa/Lagos'])).rejects.toThrow(/step_up_invalid/);
    // An address alone (no time): alert emails start, the report does not.
    expect(await setReport('  Owner@Example.com ', null, null)).toEqual({ ok: true });
    expect(await svc('svc_wdo_settings_get', [])).toMatchObject({ email: 'owner@example.com', send_minute: null, timezone: null });
    expect(await svc('svc_wdo_report_claim', [at(23, 0)])).toBeNull();
    const o = await paidJob();
    const emails = (await asRole<{ r: any }>('service_role', `SELECT r FROM public.svc_wda_email_claim(50) r`)).map(x => x.r);
    expect(emails.find(e => e.job_id === o.jobId)).toMatchObject({ event: 'new_job', email: 'owner@example.com' });
    for (const e of emails) await svc('svc_wda_email_record', [e.alert_id, false]);
    // Empty values switch it off again.
    expect(await setReport(null, null, null)).toEqual({ ok: true });
    await paidJob();
    expect(await asRole('service_role', `SELECT r FROM public.svc_wda_email_claim(50) r`)).toEqual([]);
    const audit = await q(`SELECT details FROM public.admin_audit_logs WHERE action = 'waaiio_delivery_report_settings' ORDER BY created_at`);
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audit)).not.toContain('owner@example.com');
  });

  it('once a day at the set time, for the 24 hours that end then; a failed send is tried again; a sent day never again', async () => {
    expect(await setReport('owner@example.com', 420, 'Africa/Lagos')).toEqual({ ok: true });
    const at = (d: number, h: number, m: number) => new Date(Date.UTC(2026, 11, d, h - 1, m)).toISOString();
    expect(await svc('svc_wdo_report_claim', [at(21, 6, 59)])).toBeNull();
    const r = await svc('svc_wdo_report_claim', [at(21, 7, 5)]);
    expect(r).toMatchObject({ day: '2026-12-21', email: 'owner@example.com' });
    expect(new Date(r.to).toISOString()).toBe(at(21, 7, 0));
    for (const k of ['orders', 'fees_collected_minor', 'refunds_count', 'refunds_minor', 'rider_pay_earned_minor', 'delivered', 'no_rider',
      'claims_opened', 'problems_reported', 'open_tasks', 'stops_open', 'stops_today', 'admin_money_actions']) expect(r).toHaveProperty(k);
    // admin_money_actions is a scalar count(*), not an object: the Owner-report HTML renders it as an integer.
    expect(Number.isInteger(r.admin_money_actions)).toBe(true);
    expect(await svc('svc_wdo_report_claim', [at(21, 7, 6)])).toBeNull(); // being sent
    await svc('svc_wdo_report_sent', ['2026-12-21', true]);
    expect(await svc('svc_wdo_report_claim', [at(21, 7, 7)])).toMatchObject({ day: '2026-12-21' }); // failed → again
    await svc('svc_wdo_report_sent', ['2026-12-21', false]);
    expect(await svc('svc_wdo_report_claim', [at(21, 23, 0)])).toBeNull();
    expect(await svc('svc_wdo_report_claim', [at(22, 7, 0)])).toMatchObject({ day: '2026-12-22' });
    expect(await setReport(null, null, null)).toEqual({ ok: true });
  });
});

describe('stop conditions (§10a; AT-30, SC-T1, SC-T2, SC-T3)', () => {
  it('SC-T1: the desk switch stops new quotes at once; live jobs carry on; every opted-in admin is alerted; audited', async () => {
    const live = await released();
    const s = await shop();
    expect((await quoteBlockers(s.id)).refused).toBeUndefined();
    expect(await svc('svc_wds_desk_stop', [ADMIN2, 'SC2', null, 'short'])).toEqual({ ok: false, reason: 'invalid' });
    expect(await svc('svc_wds_desk_stop', [ADMIN2, 'SC4', null, 'Riders report flooding on the main road'])).toEqual({ ok: false, reason: 'invalid' });
    const st = await svc('svc_wds_desk_stop', [ADMIN2, 'SC2', null, 'Riders report flooding on the main road']);
    expect(st).toMatchObject({ ok: true });
    expect(await svc('svc_wds_desk_stop', [ADMIN, 'SC2', null, 'Second press of the same switch'])).toEqual({ ok: false, reason: 'already_stopped' });
    expect(await quoteBlockers(s.id)).toMatchObject({ refused: 'not_eligible', blockers: expect.arrayContaining(['paused']) });
    // A job already paid is not touched: the desk can still offer it.
    const r = await poolRider();
    expect((await desk(live.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk')).reason).toBe('offered');
    const al = await q(`SELECT a.event, array_agg(s.admin_user_id::text ORDER BY s.admin_user_id) AS admins
      FROM public.waaiio_delivery_desk_alerts a JOIN public.waaiio_delivery_alert_sends s ON s.alert_id = a.id
      WHERE a.stop_id = $1 GROUP BY a.event`, [st.stop_id]);
    expect(al).toEqual([{ event: 'pilot_paused', admins: [ADMIN, ADMIN2].sort() }]);
    expect((await one(`SELECT count(*)::int AS n FROM public.admin_audit_logs WHERE action = 'waaiio_delivery_stop' AND entity_id = $1`,
      [st.stop_id])).n).toBe(1);
  });

  it('SC-T3: a restart needs a step-up bound to the stop, the Owner\'s OK and a reason; then quotes come back', async () => {
    const [stop] = await q(`SELECT id FROM public.waaiio_delivery_stops WHERE cleared_at IS NULL AND code = 'SC2'`);
    const ok = 'Owner chat 2026-12-20 10:02', reason = 'Road reopened, riders back';
    expect(await svc('svc_wds_clear', [ADMIN, SESSION, null, stop.id, '', reason])).toEqual({ ok: false, reason: 'owner_ok_required' });
    const other = await stepUp('delivery_stop_clear', stop.id, stopClearStepUpParams(stop.id, 'Owner said yes', reason));
    await expect(svc('svc_wds_clear', [ADMIN, SESSION, other, stop.id, ok, reason])).rejects.toThrow(/step_up_invalid/);
    const step = await stepUp('delivery_stop_clear', stop.id, stopClearStepUpParams(stop.id, ok, reason));
    expect(await svc('svc_wds_clear', [ADMIN, SESSION, step, stop.id, ` ${ok} `, reason])).toEqual({ ok: true });
    expect(await one(`SELECT owner_ok_ref, clear_reason, cleared_by FROM public.waaiio_delivery_stops WHERE id = $1`, [stop.id]))
      .toEqual({ owner_ok_ref: ok, clear_reason: reason, cleared_by: ADMIN });
    const again = await stepUp('delivery_stop_clear', stop.id, stopClearStepUpParams(stop.id, ok, reason));
    expect(await svc('svc_wds_clear', [ADMIN, SESSION, again, stop.id, ok, reason])).toEqual({ ok: false, reason: 'not_open' });
    expect(await openStops()).toEqual([]);
    expect((await quoteBlockers((await shop()).id)).refused).toBeUndefined();
  });

  it('a city stop pauses only that city', async () => {
    const other = (await one(`INSERT INTO public.delivery_cities (slug, name, country_code, currency, timezone, active)
      VALUES ('m688_town', 'M688 Town', 'NG', 'NGN', 'Africa/Lagos', false) RETURNING id`)).id;
    expect(await svc('svc_wds_desk_stop', [ADMIN, 'SC7', other, 'Rider safety incident in this city'])).toMatchObject({ ok: true });
    expect((await one(`SELECT private.wds_paused($1) AS a, private.wds_paused($2) AS b`, [other, LAGOS]))).toEqual({ a: true, b: false });
    expect((await quoteBlockers((await shop()).id)).refused).toBeUndefined();
    await closeStops();
  });

  it('SC-T2 / SC4: three lost or damaged claims in 7 days, or one over ₦50,000, stop Waaiio Delivery by themselves', async () => {
    await ageOut();
    const o = await delivered();
    const claim = (kind: string, value: number | null) => replica(`INSERT INTO public.waaiio_delivery_claims (job_id, order_id, business_id,
      kind, reported_by, goods_value_minor, details, opened_by) VALUES ($1, $2, $3, $4, 'customer', $5, 'Customer report for the test', $6)`,
    [o.jobId, o.orderId, o.shop.id, kind, value, ADMIN]);
    await claim('damaged', 100000); await claim('lost', 100000); await claim('wrong_item', 100000);
    expect(await svc('svc_wds_check', [])).toEqual([]);
    await claim('damaged', 5000000);
    expect(await svc('svc_wds_check', [])).toEqual(['SC4']);
    expect(await svc('svc_wds_check', [])).toEqual([]); // already open
    await closeStops();
    await ageOut();
    await claim('damaged', 5000001);
    expect(await svc('svc_wds_check', [])).toEqual(['SC4']);
    expect(await openStops()).toEqual(['SC4']);
    await closeStops();
    await ageOut();
  });

  it('SC5 / SC6 only after 20 orders: fee refunds over 15%, No rider (for want of a rider) over 25%', async () => {
    await ageOut();
    let undo = await fabricate(19, { refunded: 19, noRider: 19 });
    expect(await svc('svc_wds_check', [])).toEqual([]);
    await undo();
    undo = await fabricate(20, { refunded: 3, noRider: 5, deadline: 10 });
    expect(await svc('svc_wds_check', [])).toEqual([]);
    await undo();
    undo = await fabricate(20, { refunded: 4, noRider: 6 });
    expect(await svc('svc_wds_check', [])).toEqual(['SC5', 'SC6']);
    await undo();
    await closeStops();
  });
});

describe('daily reconciliation (SC1, AT-29)', () => {
  it('a kobo difference opens SC1 and pauses quotes; the restart is refused until it matches again', async () => {
    await closeStops();
    const o = await paidJob();
    const clean = await svc('svc_wds_reconcile', []);
    expect(clean).toMatchObject({ mismatch: false, stop_id: null });
    await replica(`UPDATE public.waaiio_delivery_ledger SET fee_minor = fee_minor + 1 WHERE order_id = $1`, [o.orderId]);
    const bad = await svc('svc_wds_reconcile', []);
    expect(bad).toMatchObject({ mismatch: true });
    const rec = await one(`SELECT details FROM public.waaiio_delivery_reconciliations WHERE id = $1`, [bad.id]);
    expect(rec.details.fee_mismatch_orders).toEqual([o.orderId]);
    expect(await openStops()).toEqual(['SC1']);
    expect(await quoteBlockers((await shop()).id)).toMatchObject({ refused: 'not_eligible' });
    const ok = 'Owner chat 2026-12-20 11:40', reason = 'Ledger checked by finance';
    let step = await stepUp('delivery_stop_clear', bad.stop_id, stopClearStepUpParams(bad.stop_id, ok, reason));
    expect(await svc('svc_wds_clear', [ADMIN, SESSION, step, bad.stop_id, ok, reason])).toEqual({ ok: false, reason: 'still_mismatched' });
    // A second run keeps the one stop.
    expect(await svc('svc_wds_reconcile', [])).toMatchObject({ mismatch: true, stop_id: bad.stop_id });
    await replica(`UPDATE public.waaiio_delivery_ledger SET fee_minor = fee_minor - 1 WHERE order_id = $1`, [o.orderId]);
    expect(await svc('svc_wds_reconcile', [])).toMatchObject({ mismatch: false });
    step = await stepUp('delivery_stop_clear', bad.stop_id, stopClearStepUpParams(bad.stop_id, ok, reason));
    expect(await svc('svc_wds_clear', [ADMIN, SESSION, step, bad.stop_id, ok, reason])).toEqual({ ok: true });
    // A payment's delivery part with no ledger row after an hour is a mismatch too; the record is frozen.
    await replica(`DELETE FROM public.waaiio_delivery_ledger WHERE order_id = $1`, [o.orderId]);
    await q(`UPDATE public.payments SET created_at = now() - interval '2 hours' WHERE id = $1`, [o.paymentId]);
    const missing = await svc('svc_wds_reconcile', []);
    expect(missing).toMatchObject({ mismatch: true });
    expect((await one(`SELECT details FROM public.waaiio_delivery_reconciliations WHERE id = $1`, [missing.id])).details.payments_without_ledger)
      .toEqual([o.paymentId]);
    await expect(q(`UPDATE public.waaiio_delivery_reconciliations SET mismatch = false WHERE id = $1`, [missing.id])).rejects.toThrow(/never changed/);
    await replica(`UPDATE public.payments SET waaiio_delivery_amount = NULL WHERE id = $1`, [o.paymentId]);
    await closeStops();
  });
});

describe('"Report a problem" (W-D31, WD-F38; AT-18 desk part; Owner decision 2026-12-14 option A)', () => {
  it('after "delivered" one follow-up is queued for the customer; a report opens one claim task and alerts the desk', async () => {
    const o = await delivered();
    const ob = await q(`SELECT recipient_phone, step FROM public.delivery_outbox WHERE job_id = $1 AND kind = 'wd_customer_report_offer'`, [o.jobId]);
    expect(ob).toEqual([{ recipient_phone: o.customer, step: 'report' }]);
    const token = (await one(`SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).customer_token;
    expect(await svc('svc_wdo_customer_report', [token, '2348000000000', 'damaged'])).toEqual({ ok: false, reply: 'invalid' });
    expect(await svc('svc_wdo_customer_report', [token, o.customer, 'broken'])).toEqual({ ok: false, reply: 'invalid' });
    expect(await svc('svc_wdo_customer_report', [token, o.customer, 'damaged'])).toEqual({ ok: true, reply: 'reported' });
    expect(await svc('svc_wdo_customer_report', [token, o.customer, 'other'])).toEqual({ ok: true, reply: 'already_reported' });
    expect(await tasks(o.jobId)).toEqual(['claim']);
    expect((await alertsFor(o.jobId)).map(a => a.event)).toContain('problem_reported');
    // Before pickup there is nothing to report.
    const p = await released();
    const t2 = (await one(`SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1`, [p.jobId])).customer_token;
    expect(await svc('svc_wdo_customer_report', [t2, p.customer, 'damaged'])).toEqual({ ok: false, reply: 'invalid' });
    expect(await outbox(p.jobId, 'wd_customer_report_offer')).toBe(0);
  });
});

describe('rollback and re-run (Release Gate V2 §2)', () => {
  it('the rollback removes exactly what M688 adds (refused while a stop is open); M688 re-applies', async () => {
    const strip = (f: string) => read(f).replace(/^(BEGIN|COMMIT);$/gm, '');
    const shape = `SELECT
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE (n.nspname = 'private' AND p.proname ~ '^(wda_|wds_|wdo_|wdo_customer_report|wdo_report_offer_queue)')
           OR (n.nspname = 'public' AND p.proname ~ '^svc_(wda_|wds_|wdo_|wdo_customer_report)'))::int AS fns,
      (SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1::text[]))::int AS tables,
      (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('waaiio_delivery_job_events_alert',
        'delivery_outbox_wd_report_offer', 'waaiio_delivery_reconciliations_frozen'))::int AS triggers,
      (SELECT pg_get_constraintdef(oid) LIKE '%delivery_stop_clear%' FROM pg_constraint WHERE conname = 'admin_step_up_authorizations_action_type_check') AS actions,
      (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'private.wd_quote_context(uuid,timestamptz)'::regprocedure) AS quote`;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const [live] = (await c.query(shape, [TABLES])).rows;
      expect(live).toMatchObject({ tables: 7, triggers: 3, actions: true, quote: '3d0a09c89713a8a0a66be87021495410' });
      await c.query(`INSERT INTO public.waaiio_delivery_stops (code, kind, reason, started_by) VALUES ('SC2', 'manual', 'rollback test', $1)`, [ADMIN]);
      await expect(c.query(`SAVEPOINT rb; ${strip('docs/ops/688-waaiio-delivery-alerts-stops-rollback.sql')}`)).rejects.toThrow(/a stop is open/);
      await c.query('ROLLBACK TO SAVEPOINT rb');
      await c.query(`UPDATE public.waaiio_delivery_stops SET cleared_at = now(), cleared_by = $1, clear_reason = 'test', owner_ok_ref = 'test',
        clear_step_up_id = gen_random_uuid() WHERE cleared_at IS NULL`, [ADMIN]);
      await c.query(`DELETE FROM public.admin_step_up_authorizations WHERE action_type IN ('delivery_stop_clear', 'delivery_report_settings')`);
      await c.query(strip('docs/ops/688-waaiio-delivery-alerts-stops-rollback.sql'));
      expect((await c.query(shape, [TABLES])).rows[0]).toEqual({ fns: 0, tables: 0, triggers: 0, actions: false,
        quote: '56a46c663aca7eee3ed0f0ace8731cd3' });
      await c.query(strip('supabase/migrations/688_waaiio_delivery_alerts_stops.sql'));
      expect((await c.query(shape, [TABLES])).rows[0]).toEqual(live);
      await c.query(strip('supabase/migrations/688_waaiio_delivery_alerts_stops.sql'));
      expect((await c.query(shape, [TABLES])).rows[0]).toEqual(live);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
