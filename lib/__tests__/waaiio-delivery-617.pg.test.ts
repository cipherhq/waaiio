/**
 * M617: Waaiio Delivery PR-5a — the job lifecycle and the dispatch desk (requirements r3.1 PR-5, first half:
 * WD-F25, F25a, F25b, F29, F29a, F29b, F30, F31, F32, F33–F36k, F38, F53; AT-20, AT-20b, AT-20c, AT-20d, AT-20i,
 * AT-21, AT-21b, AT-21c, AT-22, AT-25, AT-28).
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database). M617 is applied again in
 * beforeAll: a re-run changes nothing. Orders are paid exactly as the payment authority does it (payment row, success,
 * verified-fee claim, then the delivery ledger through public.svc_wdm_record_collected as service_role); the pool job
 * is created through public.svc_wdj_reconcile, as the per-minute cron does for the 'order' rows of public.svc_wdj_due
 * (the order watch reaches the same private.wdj_reconcile through dispatch_reconcile). Every transition goes through
 * the public.svc_wdj_* wrappers or the step 1 entry points as service_role. Time is moved by moving the stored
 * timestamps back. The SQL cases mock nothing. The route cases (round 3) call the real handlers on the same database
 * through the service_role client; mocked there: the signed-in user, the two-step check, the rate limiter, the logger,
 * the channel lookup and the outbox drains (no message leaves the test).
 *
 *   catalog       tables deny-all, wrappers, the four step 1 functions renamed byte for byte
 *   step 1        shop jobs behave exactly as before through the wrappers (reconcile, shop actions, rider Accept, hand-over)
 *   create        the timer lists a paid order until its job exists; one pool job per paid order, never a shop job (AT-20d)
 *   switch        waaiio_delivery_enabled off: no release, offer, Accept, confirmed by phone or courier; live jobs finish
 *   timers        release, release deadline, desk close, maintenance pause (AT-20b), the 30-minute edge (AT-20)
 *   no rider      customer choice, default, unreachable (AT-20, AT-20c), one outcome under concurrency
 *   shop          Ready / more time / desk requests / W-D24 / can't fulfil (AT-20d)
 *   desk          offer + Accept, confirmed by phone, courier, codes shown to the admin only, audited (AT-21, AT-21c)
 *   holds         two-person rule (AT-21b)
 *   codes         pickup and delivery code locks go to the desk (AT-22)
 *   money         earnings (AT-25), cancel amounts (AT-20i), claims (shop compensation awaits the Owner)
 *   isolation     another shop can't act on the job (AT-28)
 *   reviews       one rider's two Accepts take turns (rider lock); an order cancelled while courier_booked is closed by
 *                 the timer; step-ups bound to what the action acts on; refusals audited; refund custody re-checked
 *   round 2       every message renders; code-entry validation; the courier's pickup; a cancel before the job exists;
 *                 cancellation before the timers; due-list rotation; a code with several jobs; step-up coverage;
 *                 claims only on ended jobs; Ready and re-Accept while the switch is off
 *   round 5       a desk offer from No rider runs out after desk close, or is taken back (reoffer, desk No rider),
 *                 back to No rider silently; no desk assignment once the shop sent the order; a rider job message the
 *                 sender gave up on opens a desk task; the claim pay hold on a cancelled job
 *   round 4       the pool customer contact can't be changed by the shop; the No rider message and choice stay open during
 *                 a desk offer; a desk offer that fails to send goes back to No rider; one hold log per hold
 *   round 3       a desk cancel after a committed shop cancel; a desk offer's own window (No rider, no release time);
 *                 no move back to pending; the hold's two-person rule against the job's current admins; cancel_trip
 *                 capped at the fee; a "not delivered" claim holds the rider's pay (released or cancelled); routes: the step 1 order panel hides a pool job's proof-of-delivery field, and a
 *                 pool job goes through /api/handover (no staff rider; the shop-rider switch off)
 *   rollback      the rollback removes exactly M617; M617 re-applies
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { deskNeedsNote, deskNeedsStepUp, deskStepUpParams, type DeskAction } from '@/lib/waaiio-delivery/desk-step-up';
import { createPgSupabase } from './helpers/pg-supabase';
import type { OutboxRow } from '@/lib/rider-dispatch/outbox';

// Route cases only (round 3): the handlers run on this database as service_role; the signed-in user is m.user.
const m = vi.hoisted(() => ({ service: null as unknown, user: null as null | { id: string; email?: string },
  poolDrains: 0, dispatchDrains: 0, noticeShop: null as string | null, noticeSent: [] as Array<{id:string;msg:Record<string,any>}> }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: m.user }, error: null }) } }),
}));
vi.mock('@/lib/auth/two-step-gate', () => ({ sessionNeedsTwoStep: async () => false, TWO_STEP_REQUIRED_CODE: 'two_step_required' }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: async () => ({ allowed: true, remaining: 1, resetAt: 0 }),
  rateLimitResponseAsync: async () => null,
  getRateLimitKey: () => 'k',
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: m.user } }) }, from: (t: string) => (m.service as any).from(t) }),
}));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireAnyCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Record<string, unknown> = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { resolveByBusinessId = async (businessId: string) => {
    if (m.noticeShop !== businessId) return { channel: { id: '6f1c0a52-3c55-4b8e-9d55-0d3a7d1e6b01' } };
    const channel = await one('SELECT c.* FROM public.whatsapp_channels c JOIN public.businesses b ON b.assigned_channel_id=c.id WHERE b.id=$1',[businessId]);
    return { channel, cloud: { matchesCredentials: () => true, getTemplates: async () => ({data:[{
      name:'delivery_status_track_v1',id:'1',status:'APPROVED',language:'en_US',category:'UTILITY',components:[
        {type:'BODY',text:'Order {{1}} from {{2}} is out for delivery. Your assigned rider is {{3}}. Tap Track for your order status and handover instructions.'},
        {type:'BUTTONS',buttons:[{type:'QUICK_REPLY',text:'Track'}]}]
    }]}) }, sender: {boundBusinessId:businessId,matchesTransport:(id:string,biz:string)=>id===channel.id&&biz===businessId,
      sendTemplate:async(msg:Row)=>{
        const attempt=randomUUID(),id=`wamid.pool.${randomUUID()}`;
        await q(`INSERT INTO public.message_send_attempts(id,business_id,channel_id,phone_number_id,recipient_phone,message_category,template_name,transaction_ref,billing_purpose,status,financial_disposition)
          VALUES($1,$2,$3,$4,$5,'utility',$6,$7,'delivery_update','sending','reserved')`,[attempt,businessId,channel.id,channel.phone_number_id,msg.to,msg.templateName,msg.transactionRef]);
        if(await msg.currentEmissionAllowed(attempt)!==true)throw new Error('synthetic guard denied');
        m.noticeSent.push({id,msg});
        await q(`UPDATE public.message_send_attempts SET status='accepted',meta_message_id=$2,meta_accepted_at=now() WHERE id=$1`,[attempt,id]);
        return {success:true,messageId:id};
      } } };
  }; },
}));
vi.mock('@/lib/waaiio-delivery/jobs/sender', async original => ({ ...await original<typeof import('@/lib/waaiio-delivery/jobs/sender')>(), drainPoolOutbox: async () => { m.poolDrains += 1; return {}; } }));
vi.mock('@/lib/rider-dispatch/outbox', async original => ({ ...await original<typeof import('@/lib/rider-dispatch/outbox')>(), drainDispatchOutbox: async () => { m.dispatchDrains += 1; return {}; } }));
vi.mock('@/lib/rider-dispatch/localize', () => ({customerLocalizer:async()=>async(t:string)=>t,riderLocalizer:async()=>async(t:string)=>t}));
import { GET as orderGet } from '@/app/api/delivery/orders/[orderId]/route';
import { GET as handoverGet, POST as handoverPost } from '@/app/api/handover/route';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M617 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8');
const MIGRATION = read('supabase/migrations/617_waaiio_delivery_desk.sql');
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
const SESSION = 'sess-617';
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
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m617.test`]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m617.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier,
      latitude, longitude, payout_mode, feature_trial_ends_at)
    VALUES ($1, 'm617 shop', $2, $3, 'NG', '1 Test Road', 'Lagos', '+2348000003' || $4, 'active', 'growth', $5, $6,
      'platform_managed', now() + interval '7 days')`,
  [id, `m617-${id}`, owner, String(serial++ % 100).padStart(3, '0'), CENTRE.lat, CENTRE.lng]);
  await q(`INSERT INTO public.delivery_settings (business_id, prep_minutes, dispatch_enabled) VALUES ($1, 20, $2)`, [id, !!o.dispatchEnabled]);
  const x = await svc('svc_wd_submit_pickup', [id, owner, `place-${randomUUID()}`, '12 Allen Avenue, Ikeja, Lagos',
    CENTRE.lat, CENTRE.lng, 'Blue gate', null, CENTRE.lat, CENTRE.lng, 'NG', false]);
  await svc('svc_wd_decide_pickup', [ADMIN, x.id, 'approve', null, null]);
  await q(`INSERT INTO public.waaiio_delivery_shop_settings (business_id, enabled, terms_version, terms_accepted_by, terms_accepted_at)
    VALUES ($1, true, 1, $2, now())`, [id, owner]);
  return { id, owner };
}

/** A shop order paid with a Waaiio Delivery part, collected into the delivery ledger, confirmed; its pool job created. */
async function paidJob(s?: { id: string; owner: string }, o: { goods?: number; status?: string; create?: boolean } = {}) {
  s = s ?? await shop();
  const goods = o.goods ?? 5000;
  const p = phone();
  const qr = await svc('svc_wdq_create_quote', [s.id, randomUUID(), p, 'pin', DROP.lat, DROP.lng,
    '5 Bode Thomas Street, Surulere, Lagos, Nigeria', 'Surulere', null, 4200, goods * 100]);
  const orderId = randomUUID();
  await q(`INSERT INTO public.orders (id, reference_code, business_id, user_id, status, total_amount, delivery_phone)
    VALUES ($1, $2, $3, $4, 'pending', $5, $6)`, [orderId, `M7${orderId.slice(0, 8)}`, s.id, s.owner, goods, `+${p}`]);
  await svc('svc_wdq_attach_quote', [qr.quote_id, orderId, s.id]);
  const fee = Number(qr.fee_minor) / 100;
  const paymentId = randomUUID();
  await q(`INSERT INTO public.payments (id, business_id, order_id, amount, waaiio_delivery_amount, currency, gateway, gateway_reference,
      status, payment_authority_version, fee_policy_version, transaction_category, fee_basis, provider_init_state, metadata, config_version_id)
    VALUES ($1, $2, $3, $4, $5, 'NGN', 'paystack', $6, 'pending', 1, 1, 'ordering', $7, 'pre_dispatch', '{"payment_origin":"platform"}', $8)`,
  [paymentId, s.id, orderId, goods + fee, fee, `m617-${paymentId}`,
    { payment_routing: 'platform', tier: 'growth', is_in_trial: true, custom_fee_percentage: null, custom_fee_flat: null, waaiio_delivery_amount: fee },
    CONFIG]);
  await q(`UPDATE public.payments SET status = 'success', paid_at = now() WHERE id = $1`, [paymentId]);
  const claim = await one(`SELECT public.claim_payment_finalization_with_verified_fee($1, 'paystack', $2, $3, 'NGN', true, 100) AS r`,
    [paymentId, `m617-${paymentId}`, goods + fee]);
  expect(claim.r.claimed).toBe(true);
  await svc('svc_wdm_record_collected', [paymentId]);
  await q(`UPDATE public.orders SET status = $2 WHERE id = $1`, [orderId, o.status ?? 'confirmed']);
  let jobId = '';
  if (o.create !== false) {
    expect(await svc('svc_wdj_reconcile', [orderId])).toBe('created');
    jobId = (await one(`SELECT id FROM public.delivery_jobs WHERE order_id = $1 AND source = 'pool_order'`, [orderId])).id;
  }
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
const setSwitch = (on: boolean) =>
  q(`UPDATE public.delivery_operational_settings SET value = $1::jsonb WHERE key = 'waaiio_delivery_enabled'`, [JSON.stringify(on)]);
const COURIER = (jobId: string) => ({ company: 'Gokada', booking_ref: 'GK-123', courier_phone: '2348011112222', cost_minor: 150000,
  paid_by: ADMIN2, receipt_path: `${jobId}/receipt.jpg` });
const autoRefunds = (orderId: string) => q(`SELECT amount, origin, status, job_id FROM public.waaiio_delivery_refunds WHERE order_id = $1`, [orderId]);
const earnings = (jobId: string) => q(`SELECT kind, amount_minor, rider_id FROM public.rider_earnings WHERE job_id = $1 ORDER BY kind`, [jobId]);
const back = (jobId: string, col: 'paid_at' | 'no_rider_at' | 'goods_back_due_from', interval: string) =>
  q(`UPDATE public.waaiio_delivery_jobs SET ${col} = ${col} - $2::interval WHERE job_id = $1`, [jobId, interval]);

// An action that needs a note gets a plain one unless the test gives its own.
async function desk(jobId: string, action: DeskAction, args: Record<string, unknown> = {},
  note = deskNeedsNote(action) ? 'Checked by the desk' : '', admin = ADMIN) {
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
  m.service = createPgSupabase(pool, []);
  // The release oracle omits Supabase default grants when a table has no ACL.
  // Match the existing slice C setup for these actual server-side reads only.
  await q(`DO $$ DECLARE t text; BEGIN
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='orders' AND c.relacl IS NULL) THEN
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.orders TO service_role, authenticated;
    END IF;
    FOREACH t IN ARRAY ARRAY['blocked_phones','messaging_opt_outs'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=t AND c.relacl IS NULL) THEN
        EXECUTE format('GRANT SELECT ON public.%I TO service_role',t);
      END IF;
    END LOOP;
  END $$`);
  // M622 (late payment L4) restates the step-up list M617 sets: it is rolled back first (no late-payment data exists
  // in this disposable database), so M617 is tested alone.
  if ((await one(`SELECT to_regprocedure('private.late_payment_hand_close(uuid,text,text,date,text,uuid,text,uuid)') IS NOT NULL AS m622`)).m622) {
    await q(readFileSync(join(process.cwd(), 'docs/ops/622-late-payment-tell-and-close-rollback.sql'), 'utf8'));
  }
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  CONFIG = (await one(`INSERT INTO public.platform_config_versions (config_snapshot, effective_from)
    VALUES ('{"m617":true}'::jsonb, now()) RETURNING id`)).id;
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a617@test.example', '{"role":"admin"}'),
    ($2, 'b617@test.example', '{"role":"operations"}') ON CONFLICT (id) DO NOTHING`, [ADMIN, ADMIN2]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a617@test.example'), ($2, 'b617@test.example') ON CONFLICT (id) DO NOTHING`, [ADMIN, ADMIN2]);
  const tz = zoneAt(12);
  LAGOS = (await one(`UPDATE public.delivery_cities SET active = true, centre_lat = $1, centre_lng = $2, radius_km = 40,
    timezone = $3 WHERE slug = 'lagos' RETURNING id`, [CENTRE.lat, CENTRE.lng, tz])).id;
  await q(`UPDATE public.delivery_operational_settings SET value = 'true' WHERE key = 'waaiio_delivery_enabled'`);
  await q(`INSERT INTO public.delivery_shop_terms (version, body, prohibited_items, owner_ok_ref, published_by, step_up_id)
    VALUES (1, $1, '{Cash,Weapons}', 'Owner chat 2026-12-09 test', $2, $3) ON CONFLICT (version) DO NOTHING`,
  ['Waaiio Delivery shop terms for the M617 test suite. Riders collect only from the confirmed pickup point.', ADMIN, randomUUID()]);
  await q(`DELETE FROM public.delivery_shop_terms WHERE version > 1`);
  await q(`INSERT INTO public.delivery_on_call_admins (city_id, day, admin_user_id, set_by)
    VALUES ($1, (now() AT TIME ZONE $2)::date, $3, $3) ON CONFLICT (city_id, day) DO UPDATE SET admin_user_id = EXCLUDED.admin_user_id`,
  [LAGOS, tz, ADMIN]);
  await q(`UPDATE public.platform_settings SET value = 'false'::jsonb WHERE key = 'maintenance_mode'`);
});
afterAll(async () => { await pool?.end(); });

const TABLES = ['waaiio_delivery_jobs', 'waaiio_delivery_job_events', 'waaiio_delivery_desk_tasks', 'waaiio_delivery_couriers',
  'waaiio_delivery_holds', 'waaiio_delivery_claims'];

describe('catalog', () => {
  it('the six tables: RLS on, no policy, anon and authenticated nothing, service_role reads only', async () => {
    for (const t of TABLES) {
      const r = await one(`SELECT c.relrowsecurity AS rls,
        (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = $1) AS policies,
        has_table_privilege('anon', $2, 'SELECT') AS anon, has_table_privilege('authenticated', $2, 'SELECT') AS auth,
        has_table_privilege('service_role', $2, 'SELECT') AS svc_read,
        has_table_privilege('service_role', $2, 'INSERT,UPDATE,DELETE') AS svc_write
        FROM pg_class c WHERE c.oid = $2::regclass`, [t, `public.${t}`]);
      expect(r).toEqual({ rls: true, policies: 0, anon: false, auth: false, svc_read: true, svc_write: false });
    }
    await expect(asRole('service_role', `INSERT INTO public.waaiio_delivery_desk_tasks (job_id, order_id, business_id, kind)
      VALUES ($1, $1, $1, 'claim')`, [randomUUID()])).rejects.toThrow(/permission denied/);
  });

  it('the four step 1 functions keep their M599/M613 bodies byte for byte under *_s1; the old names are thin wrappers', async () => {
    const rows = await q(`SELECT proname, md5(prosrc) AS h, prosecdef, proconfig::text AS cfg FROM pg_proc
      WHERE pronamespace = 'private'::regnamespace AND proname LIKE 'dispatch\\_%\\_s1' ORDER BY proname`);
    expect(rows.map(r => [r.proname, r.h])).toEqual([
      ['dispatch_hand_over_s1', '1fe388eec4ac2d52f2acb59d2a2feb9c'],
      ['dispatch_reconcile_s1', 'fc7b84eee7f5dd01df059e8a8337b8b6'],
      ['dispatch_rider_action_s1', '5b1f13b5a1189204577f9a98680e5bf8'],
      ['dispatch_shop_action_s1', 'f78a66571a50193e85d4be6bfd91556e']]);
    for (const r of rows) expect([r.prosecdef, r.cfg]).toEqual([true, '{"search_path=\\"\\""}']);
    const w = await q(`SELECT proname FROM pg_proc WHERE pronamespace = 'private'::regnamespace
      AND proname IN ('dispatch_reconcile', 'dispatch_shop_action', 'dispatch_rider_action', 'dispatch_hand_over') AND prosrc LIKE '%M617 wrapper%'`);
    expect(w).toHaveLength(4);
  });

  it('the timeline refuses an edit; a courier cost without a receipt cannot be saved (AT-27b)', async () => {
    const o = await paidJob();
    await expect(q(`UPDATE public.waaiio_delivery_job_events SET kind = 'x_y_z' WHERE job_id = $1`, [o.jobId])).rejects.toThrow(/never changed/);
    // AT-27b / AT-21c: a courier cost without a receipt can't be saved.
    await expect(q(`INSERT INTO public.waaiio_delivery_couriers (job_id, company, booking_ref, courier_phone, cost_minor, receipt_path,
      paid_by, recorded_by, step_up_id) VALUES ($1, 'Gokada', 'BK1', '2348011112222', 150000, '', $2, $2, $3)`, [o.jobId, ADMIN, randomUUID()]))
      .rejects.toThrow(/waaiio_delivery_couriers_receipt_path_check/);
  });
});

describe('M674 customer notice fence on pool delivery', () => {
  it.each(['rider', 'courier'] as const)('uses the current %s assignment and pool claim exactly once', async (assignment) => {
    const o = await released();
    if (assignment === 'rider') {
      await pickedUp(o, await poolRider());
    } else {
      expect(await desk(o.jobId, 'courier_booked', COURIER(o.jobId))).toMatchObject({ ok: true });
      const j = await job(o.jobId);
      const secret = await one('SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id=$1', [o.jobId]);
      expect(await svc('svc_dispatch_hand_over', [o.jobId, o.shop.id, o.shop.owner, null, j.version, secret.pickup_code])).toMatchObject({ ok: true });
    }
    const channel = randomUUID();
    const providerPhone = String(1000000 + serial++);
    const account = '2000001';
    await q(`INSERT INTO public.whatsapp_channels(id,business_id,channel_type,phone_number,is_active,connection_status,country_code,connection_method,provider,phone_number_id,waba_id)
      VALUES($1,NULL,'shared',$2,true,'active','NG','shared','meta_cloud',$3,$4)`, [channel, `+${phone()}`, providerPhone, account]);
    await q('UPDATE public.businesses SET assigned_channel_id=$2 WHERE id=$1', [o.shop.id, channel]);
    const row = await one(`SELECT id FROM public.delivery_outbox WHERE job_id=$1 AND kind='customer_on_the_way'`, [o.jobId]);
    expect((await asRole('service_role','SELECT * FROM public.svc_dispatch_outbox_claim(50,60)')).some(claim=>claim.id===row.id)).toBe(false);
    const claimed = await asRole('service_role','SELECT * FROM public.svc_wdj_outbox_claim(100,60)');
    expect(claimed.some((claim: Row)=>claim.id===row.id)).toBe(true);
    const r = await one('SELECT *,claimed_until::text AS lease FROM public.delivery_outbox WHERE id=$1',[row.id]);
    const jobRow = await job(o.jobId);
    const sec = await one('SELECT updated_at::text AS updated FROM public.delivery_job_secrets WHERE job_id=$1',[o.jobId]);
    const courier = assignment === 'courier' ? await one('SELECT id,company FROM public.waaiio_delivery_couriers WHERE job_id=$1',[o.jobId]) : null;
    const claim = {id:r.id,business:o.shop.id,order:o.orderId,job:o.jobId,step:r.step,rowRecipient:r.recipient_phone,attempts:r.attempts,lease:r.lease};
    const scope = {source:jobRow.source,jobVersion:jobRow.version,riderId:jobRow.rider_id,staffId:jobRow.rider_staff_id,
      riderPhone:jobRow.rider_phone,riderName:jobRow.rider_name,assignment,assignVersion:jobRow.assign_version,courierId:courier?.id??null,courierCompany:courier?.company??null,
      channel,account,providerPhone,connectionMethod:'shared',credentialSource:'platform',credentialFingerprint:null,credentialExpiry:null,
      secretUpdatedAt:sec.updated,mode:'utility',recipient:o.customer};
    const attempt = randomUUID();
    await q(`INSERT INTO public.message_send_attempts(id,business_id,channel_id,phone_number_id,recipient_phone,message_category,template_name,transaction_ref,billing_purpose,status,financial_disposition)
      VALUES($1,$2,$3,$4,$5,'utility','delivery_status_track_v1',$6,'delivery_update','sending','reserved')`,
      [attempt,o.shop.id,channel,providerPhone,o.customer,`delivery-on-way:${r.id}:${r.attempts}`]);
    const begin = (candidate: Row) => svc('svc_dispatch_customer_on_way_begin',[JSON.stringify(claim),JSON.stringify(candidate),attempt]);
    expect(await begin({...scope,assignVersion:scope.assignVersion+1})).toBeNull();
    expect(await begin({...scope,courierId:randomUUID()})).toBeNull();
    await q(`UPDATE public.message_send_attempts SET status='failed_send' WHERE id=$1`,[attempt]);
    // Release the genuine pool claim without using an attempt, then run the actual pool drain.
    const preciseDb = createPgSupabase(pool,[],undefined,undefined,true);
    const {releaseRow}=await vi.importActual<typeof import('@/lib/rider-dispatch/outbox')>('@/lib/rider-dispatch/outbox');
    expect(await releaseRow(preciseDb as never,{...r,claimed_until:r.lease} as OutboxRow)).toBe(true);
    // Isolate only this synthetic notice from the other fixture rows without changing their state.
    const held = await q(`SELECT id,claimed_until::text AS lease FROM public.delivery_outbox WHERE id<>$1 AND done_at IS NULL`,[r.id]);
    await q(`UPDATE public.delivery_outbox SET claimed_until=now()+interval '10 minutes' WHERE id<>$1 AND done_at IS NULL`,[r.id]);
    m.noticeShop=o.shop.id;m.noticeSent=[];
    vi.stubEnv('META_CLOUD_ACCESS_TOKEN','synthetic-pool-template-test-key');
    try {
      const {drainPoolOutbox}=await vi.importActual<typeof import('@/lib/waaiio-delivery/jobs/sender')>('@/lib/waaiio-delivery/jobs/sender');
      await drainPoolOutbox(preciseDb as never);
      expect(m.noticeSent).toHaveLength(1);
      expect(m.noticeSent[0].msg.templateName).toBe('delivery_status_track_v1');
      expect(m.noticeSent[0].msg.templateParams).toHaveLength(3);
      const persisted = await one('SELECT customer_dispatch_attempt_id,last_error FROM public.delivery_outbox WHERE id=$1',[r.id]);
      expect(persisted.last_error).toBe('accepted');
      expect(persisted.customer_dispatch_attempt_id).not.toBe(attempt);
      expect(await one('SELECT job_id,recipient_phone FROM public.delivery_message_refs WHERE meta_message_id=$1',[m.noticeSent[0].id])).toMatchObject({job_id:o.jobId,recipient_phone:o.customer});
      await drainPoolOutbox(preciseDb as never);
      expect(m.noticeSent).toHaveLength(1);
      expect(await begin(scope)).toBeNull();
      const expired=await one(`INSERT INTO public.delivery_outbox(business_id,order_id,job_id,kind,step,attempts,claimed_until)
        VALUES($1,$2,$3,'customer_on_the_way','expired-lane-test',5,now()-interval '1 minute') RETURNING id`,[o.shop.id,o.orderId,o.jobId]);
      expect((await asRole('service_role',"SELECT id FROM public.svc_dispatch_customer_on_way_expired('shop_order',50)")).some(row=>row.id===expired.id)).toBe(false);
      expect((await asRole('service_role',"SELECT id FROM public.svc_dispatch_customer_on_way_expired('pool_order',50)")).some(row=>row.id===expired.id)).toBe(true);
      await drainPoolOutbox(preciseDb as never);
      expect((await one('SELECT last_error FROM public.delivery_outbox WHERE id=$1',[expired.id])).last_error).toBe('dispatch_unproven_exhausted');
      expect(m.noticeSent).toHaveLength(1);
    } finally {
      m.noticeShop=null;vi.unstubAllEnvs();
      for(const old of held)await q('UPDATE public.delivery_outbox SET claimed_until=$2 WHERE id=$1 AND done_at IS NULL',[old.id,old.lease]);
    }
  });
});

describe('step 1 is unchanged for shops\' own riders (coordinator 2026-12-14)', () => {
  it('dispatch_reconcile, dispatch_shop_action, rider Accept and hand-over give the same answer through the wrapper as the M599/M613 body', async () => {
    // A plain (not Waaiio Delivery) shop order: each call runs twice in one rolled-back transaction, wrapper and body.
    const s = await shop({ dispatchEnabled: true });
    const orderId = randomUUID();
    await q(`INSERT INTO public.orders (id, reference_code, business_id, user_id, status, total_amount, delivery_phone)
      VALUES ($1, $2, $3, $4, 'confirmed', 5000, '+2348012345678')`, [orderId, `S1${orderId.slice(0, 8)}`, s.id, s.owner]);
    const calls: [string, unknown[]][] = [
      ['dispatch_reconcile', [orderId]],
      ['dispatch_shop_action', [null, orderId, s.id, s.owner, 'resend', null, null, null]],
      ['dispatch_shop_action', [null, orderId, s.id, randomUUID(), 'ready', null, null, null]],
      ['dispatch_rider_action', [randomUUID(), '2348011111111', null, null, 'accept', 'wamid.x']],
      ['dispatch_hand_over', [randomUUID(), s.id, s.owner, null, 1, '1234']],
    ];
    for (const [fn, args] of calls) {
      const c = await pool.connect();
      try {
        const ph = args.map((_, i) => `$${i + 1}`).join(', ');
        await c.query('BEGIN');
        await c.query('SAVEPOINT a');
        const viaWrapper = (await c.query(`SELECT private.${fn}(${ph}) AS r`, args)).rows[0].r;
        await c.query('ROLLBACK TO SAVEPOINT a');
        const viaBody = (await c.query(`SELECT private.${fn}_s1(${ph}) AS r`, args)).rows[0].r;
        expect(viaWrapper).toEqual(viaBody);
      } finally { await c.query('ROLLBACK'); c.release(); }
    }
  });

  it('the step 1 timer and outbox never see a pool job; the Waaiio ones never see a shop job', async () => {
    const o = await paidJob(await shop({ dispatchEnabled: true }));
    const due = (await asRole('service_role', `SELECT public.svc_dispatch_due_jobs(1000) AS id`)).map(r => r.id);
    expect(due).not.toContain(o.jobId);
    await desk(o.jobId, 'no_rider');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const s1 = (await c.query(`SELECT kind, job_id FROM private.dispatch_outbox_claim(500, 60)`)).rows;
      expect(s1.filter(r => r.job_id === o.jobId || String(r.kind).startsWith('wd_'))).toEqual([]);
      const wd = (await c.query(`SELECT kind, job_id FROM private.wdj_outbox_claim(500, 60)`)).rows;
      expect(wd.some(r => r.job_id === o.jobId && r.kind === 'wd_customer_no_rider')).toBe(true);
      const shopJobs = await c.query(`SELECT 1 FROM public.delivery_jobs WHERE id = ANY($1::uuid[]) AND source = 'shop_order'`,
        [wd.map(r => r.job_id).filter(Boolean)]);
      expect(shopJobs.rowCount).toBe(0);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});

describe('the pool job (WD-F25, AT-20d)', () => {
  it('a paid Waaiio Delivery order gets exactly one pool job, never a shop job, even with the shop\'s own dispatch on', async () => {
    const o = await paidJob(await shop({ dispatchEnabled: true }), { create: false });
    // The production path: the per-minute timer lists the paid order until its job exists, and the cron reconciles it.
    const due = () => asRole('service_role', `SELECT kind, id FROM public.svc_wdj_due(1000)`);
    expect(await due()).toContainEqual({ kind: 'order', id: o.orderId });
    expect(await svc('svc_wdj_reconcile', [o.orderId])).toBe('created');
    o.jobId = (await one(`SELECT id FROM public.delivery_jobs WHERE order_id = $1 AND source = 'pool_order'`, [o.orderId])).id;
    expect(await svc('svc_wdj_reconcile', [o.orderId])).toBe('agree');
    const after = await due();
    expect(after).not.toContainEqual({ kind: 'order', id: o.orderId });
    expect(after).toContainEqual({ kind: 'job', id: o.jobId });
    // The order watch queued a step 1 reconcile: through the wrapper it never starts a shop job.
    expect(await one(`SELECT private.dispatch_reconcile($1) AS r`, [o.orderId])).toEqual({ r: 'agree' });
    const jobs = await q(`SELECT source, status FROM public.delivery_jobs WHERE order_id = $1`, [o.orderId]);
    expect(jobs).toEqual([{ source: 'pool_order', status: 'scheduled' }]);
    const j = await job(o.jobId);
    expect(j).toMatchObject({ fee_minor: o.feeMinor, rider_pay_minor: o.riderPayMinor, prep_minutes: 20, city_id: LAGOS });
    // "Send to riders again" never starts a shop job for it either.
    expect(await svc('svc_dispatch_shop_action', [null, o.orderId, o.shop.id, o.shop.owner, 'resend', null, null, null]))
      .toEqual({ ok: false, reason: 'waaiio_delivery' });
  });
});

describe('timers (WD-F25a, AT-20b, AT-20)', () => {
  it('release at ready − lead; one nudge and a desk task at prep + 30; No rider at prep + 60', async () => {
    const o = await paidJob();
    expect(await tick(o.jobId)).toBe('waiting_release');
    // Release time far ahead, payment 31 minutes ago (prep 20): nudged once.
    await q(`UPDATE public.delivery_jobs SET release_at = now() + interval '1 hour' WHERE id = $1`, [o.jobId]);
    await back(o.jobId, 'paid_at', '51 minutes');
    expect(await tick(o.jobId)).toBe('nudged');
    expect(await tick(o.jobId)).toBe('waiting_release');
    expect(await tasks(o.jobId)).toEqual(['release_late']);
    await back(o.jobId, 'paid_at', '30 minutes');
    expect(await tick(o.jobId)).toBe('no_rider');
    expect(await job(o.jobId)).toMatchObject({ status: 'no_rider', no_rider_reason: 'release_deadline' });
    expect(await outbox(o.jobId, 'wd_customer_no_rider')).toBe(1);
  });

  it('a job nobody has taken at desk close goes to No rider; maintenance pauses the release timers', async () => {
    const o = await released();
    await setCityHour(21);
    try { expect(await tick(o.jobId)).toBe('no_rider'); } finally { await setCityHour(12); }
    expect((await job(o.jobId)).no_rider_reason).toBe('desk_closed');

    const m = await paidJob();
    await q(`UPDATE public.platform_settings SET value = 'true'::jsonb WHERE key = 'maintenance_mode'`);
    try {
      await q(`UPDATE public.delivery_jobs SET release_at = now() - interval '1 second' WHERE id = $1`, [m.jobId]);
      expect(await tick(m.jobId)).toBe('maintenance');
      expect((await job(m.jobId)).status).toBe('scheduled');
      await q(`UPDATE public.waaiio_delivery_jobs SET maintenance_since = now() - interval '10 minutes' WHERE job_id = $1`, [m.jobId]);
    } finally { await q(`UPDATE public.platform_settings SET value = 'false'::jsonb WHERE key = 'maintenance_mode'`); }
    expect(await tick(m.jobId)).toBe('waiting_release');
    const j = await job(m.jobId);
    expect(j.paused_before_release).toBeGreaterThanOrEqual(599);
    expect(j.maintenance_since).toBeNull();
    expect(new Date(j.release_at).getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  it('AT-20: 29:59 after release the job is still searching; at 30:00 it is No rider; shop and customer told once', async () => {
    const o = await released();
    await q(`UPDATE public.delivery_jobs SET released_at = now() - interval '29 minutes 59 seconds' WHERE id = $1`, [o.jobId]);
    expect(await tick(o.jobId)).toBe('nothing');
    expect((await job(o.jobId)).status).toBe('searching');
    await q(`UPDATE public.delivery_jobs SET released_at = now() - interval '30 minutes' WHERE id = $1`, [o.jobId]);
    expect(await tick(o.jobId)).toBe('no_rider');
    expect(await tick(o.jobId)).toBe('waiting_choice');
    expect(await outbox(o.jobId, 'wd_customer_no_rider')).toBe(1);
    // The lazy path applies the same deadline: a desk offer after it is refused.
    const p = await released();
    await q(`UPDATE public.delivery_jobs SET released_at = now() - interval '31 minutes' WHERE id = $1`, [p.jobId]);
    const r = await poolRider();
    expect(await desk(p.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk')).toMatchObject({ ok: true, reason: 'offered' });
    // (no_rider with no choice is still assignable by the desk — WD-F29)
    expect((await job(p.jobId)).no_rider_reason).toBe('no_rider_30');
  });
});

describe('No rider and the customer\'s choice (WD-F29, F29a, F29b, AT-20, AT-20c)', () => {
  it('"Get my fee back" and "Pick up myself" each refund the whole fee once, automatically; the job closes', async () => {
    for (const choice of ['fee_back', 'pickup'] as const) {
      const o = await released();
      await desk(o.jobId, 'no_rider');
      const tok = (await one(`SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).customer_token;
      expect(await svc('svc_wdj_customer_tap', [tok, '2340000000000', choice])).toEqual({ ok: false, reply: 'invalid' });
      expect(await svc('svc_wdj_customer_tap', [tok, o.customer, choice])).toMatchObject({ ok: true, reply: choice });
      expect(await svc('svc_wdj_customer_tap', [tok, o.customer, choice])).toMatchObject({ ok: false, reply: 'too_late' });
      expect(await job(o.jobId)).toMatchObject({ status: 'cancelled', close_reason: 'waaiio_outcome', choice, choice_source: 'customer',
        outcome: choice === 'pickup' ? 'no_rider_pickup' : 'no_rider_fee_back', fee_refund_minor: o.feeMinor });
      expect(await autoRefunds(o.orderId)).toEqual([{ amount: o.feeMinor / 100, origin: 'automatic', status: 'pending', job_id: o.jobId }]);
      expect(await outbox(o.jobId, choice === 'pickup' ? 'wd_customer_pickup' : 'wd_customer_fee_back')).toBe(1);
    }
  });

  it('no answer in 2 hours → "Pick up myself" (Q5b); unreachable → the default at once and the desk is told', async () => {
    const o = await released();
    await desk(o.jobId, 'no_rider');
    await back(o.jobId, 'no_rider_at', '1 hour 59 minutes');
    expect(await tick(o.jobId)).toBe('waiting_choice');
    await back(o.jobId, 'no_rider_at', '1 minute');
    expect(await tick(o.jobId)).toBe('default_choice');
    expect(await job(o.jobId)).toMatchObject({ choice: 'pickup', choice_source: 'default', status: 'cancelled' });
    expect(await autoRefunds(o.orderId)).toHaveLength(1);

    const u = await released();
    await desk(u.jobId, 'no_rider');
    expect(await svc('svc_wdj_customer_unreachable', [u.jobId, 'stop'])).toMatchObject({ ok: true, reply: 'default_applied' });
    expect(await job(u.jobId)).toMatchObject({ choice: 'pickup', choice_source: 'unreachable' });
    expect(await tasks(u.jobId)).toEqual(['customer_unreachable']);
    expect(await autoRefunds(u.orderId)).toHaveLength(1);
  });

  it('desk assign vs customer choice vs a late rider Accept, at once: exactly one outcome and at most one refund', async () => {
    for (let round = 0; round < 4; round++) {
      const o = await released();
      const r = await poolRider(), late = await poolRider();
      await acceptedBy(o, r); // then the desk takes it back and it times out
      await desk(o.jobId, 'reoffer', {}, 'Rider did not come');
      await desk(o.jobId, 'offer', { rider_id: late.id }, 'Second rider');
      const s = await sentOffer(o.jobId);
      await desk(o.jobId, 'no_rider');
      const tok = (await one(`SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).customer_token;
      const other = await poolRider();
      const results = await Promise.allSettled([
        svc('svc_wdj_customer_tap', [tok, o.customer, 'fee_back']),
        desk(o.jobId, 'confirm_by_phone', { rider_id: other.id }, 'Rider confirmed by phone call'),
        svc('svc_wdj_rider_tap', [s.token, late.phone, 'accept', s.ctx]),
      ]);
      const oks = results.filter(x => x.status === 'fulfilled' && (x.value as Row).ok);
      expect(oks).toHaveLength(1);
      // The late rider's tap is always refused (its offer was withdrawn at No rider).
      expect(results[2]).toMatchObject({ status: 'fulfilled', value: { ok: false } });
      expect((await autoRefunds(o.orderId)).length).toBeLessThanOrEqual(1);
      const j = await job(o.jobId);
      if ((results[0] as PromiseFulfilledResult<Row>).value?.ok) expect(j.status).toBe('cancelled');
      else expect(j).toMatchObject({ status: 'accepted', rider_id: other.id });
    }
  });
});

describe('shop controls on a Waaiio job (WD-F25b, AT-20d)', () => {
  it('Ready releases; more time moves the release; Give to / Stop / Wrong person go to the desk', async () => {
    const o = await paidJob();
    const before = await job(o.jobId);
    expect(await svc('svc_dispatch_shop_action', [o.jobId, o.orderId, o.shop.id, o.shop.owner, 'extend', null, 15, null]))
      .toMatchObject({ ok: true, reason: 'extended' });
    expect(new Date((await job(o.jobId)).release_at).getTime() - new Date(before.release_at).getTime()).toBe(15 * 60_000);
    for (const a of ['give_to', 'stop', 'wrong_person']) {
      expect(await svc('svc_dispatch_shop_action', [o.jobId, o.orderId, o.shop.id, o.shop.owner, a, null, null, null]))
        .toMatchObject({ ok: true, reason: 'sent_to_desk' });
    }
    expect(await tasks(o.jobId)).toEqual(['shop_request']);
    expect(await svc('svc_dispatch_shop_action', [o.jobId, o.orderId, o.shop.id, o.shop.owner, 'ready', null, null, null]))
      .toMatchObject({ ok: true, reason: 'released' });
    expect(await job(o.jobId)).toMatchObject({ status: 'searching', release_source: 'shop_ready' });
    expect((await one(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [o.orderId])).s).toBe('ready');
    // A non-owner is refused.
    expect(await svc('svc_dispatch_shop_action', [o.jobId, o.orderId, o.shop.id, randomUUID(), 'ready', null, null, null]))
      .toEqual({ ok: false, reason: 'not_allowed' });
  });

  it('W-D24: the shop cannot mark a live Waaiio job shipped or delivered, nor cancel after pickup', async () => {
    const o = await paidJob();
    for (const s of ['shipped', 'delivered']) {
      await expect(q(`UPDATE public.orders SET status = $2 WHERE id = $1`, [o.orderId, s])).rejects.toThrow('This order is being delivered by Waaiio.');
    }
    expect(await svc('svc_dispatch_shop_action', [o.jobId, o.orderId, o.shop.id, o.shop.owner, 'mark_delivered', null, null, null]))
      .toEqual({ ok: false, reason: 'waaiio_delivery' });
    const p = await released();
    await pickedUp(p, await poolRider());
    await expect(q(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [p.orderId])).rejects.toThrow('This order is being delivered by Waaiio.');
  });

  it('"Can\'t fulfil": the shop cancels before pickup → full fee back, goods refund is a desk task', async () => {
    const o = await released();
    await q(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [o.orderId]);
    expect(await one(`SELECT private.dispatch_reconcile($1) AS r`, [o.orderId])).toEqual({ r: 'closed:shop_cant_fulfil' });
    expect(await job(o.jobId)).toMatchObject({ status: 'cancelled', outcome: 'shop_cant_fulfil', fee_refund_minor: o.feeMinor });
    expect(await autoRefunds(o.orderId)).toHaveLength(1);
    expect(await tasks(o.jobId)).toEqual(['goods_refund']);
  });
});

describe('the desk (WD-F30, F31, AT-21, AT-21b, AT-21c)', () => {
  it('offer → the rider taps Accept on Waaiio\'s number; the tap must answer the message sent to that number', async () => {
    const o = await released();
    const r = await poolRider('Bola Ade');
    await desk(o.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk');
    const s = await sentOffer(o.jobId);
    expect(await svc('svc_wdj_rider_tap', [s.token, r.phone, 'accept', 'wamid.other'])).toEqual({ ok: false, reply: 'invalid' });
    expect(await svc('svc_wdj_rider_tap', [s.token, '2348000000000', 'accept', s.ctx])).toEqual({ ok: false, reply: 'invalid' });
    // A pool offer token never works through the shops' rider buttons.
    expect(await svc('svc_dispatch_rider_action', [s.token, r.phone, null, null, 'accept', s.ctx])).toEqual({ ok: false, reply: 'invalid' });
    expect(await svc('svc_wdj_rider_tap', [s.token, r.phone, 'accept', s.ctx])).toMatchObject({ ok: true, reply: 'accepted' });
    expect(await job(o.jobId)).toMatchObject({ status: 'accepted', rider_id: r.id, rider_name: 'Bola', assignment: 'rider' });
    expect(await outbox(o.jobId, 'wd_rider_job')).toBe(1);
    expect(await outbox(o.jobId, 'wd_customer_accepted')).toBe(1);
    // A rider already at max jobs can't be offered another.
    const p = await released();
    expect(await desk(p.jobId, 'offer', { rider_id: r.id }, 'Second job')).toEqual({ ok: false, reason: 'rider_busy' });
  });

  it('"Rider confirmed by phone" needs a step-up and a note, is audited, and holds the pay for a different admin', async () => {
    const o = await released();
    const r = await poolRider();
    await expect(svc('svc_wdj_desk', [ADMIN, SESSION, randomUUID(), o.jobId, 'confirm_by_phone',
      JSON.stringify({ rider_id: r.id, note: 'Rider confirmed by phone call' })])).rejects.toThrow(/step_up_invalid/);
    expect(await desk(o.jobId, 'confirm_by_phone', { rider_id: r.id }, '')).toEqual({ ok: false, reason: 'note_required' });
    expect(await desk(o.jobId, 'confirm_by_phone', { rider_id: r.id }, 'Rider confirmed by phone call')).toMatchObject({ ok: true, reason: 'accepted' });
    // Both answers are on the record: the refusal (no note) and the assignment.
    expect(await q(`SELECT details->>'reason' AS reason FROM public.admin_audit_logs WHERE action = 'waaiio_delivery_desk_confirm_by_phone'
      AND entity_id = $1 ORDER BY created_at, details->>'reason'`, [o.jobId])).toEqual([{ reason: 'note_required' }, { reason: 'accepted' }]);
    const code = (await one(`SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).pickup_code;
    const j = await job(o.jobId);
    await svc('svc_dispatch_hand_over', [o.jobId, o.shop.id, o.shop.owner, null, j.version, code]);
    const dc = (await one(`SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).delivery_code;
    expect(await svc('svc_wdj_rider_code', [r.phone, dc])).toMatchObject({ ok: true, reply: 'delivered' });
    const hold = await one(`SELECT * FROM public.waaiio_delivery_holds WHERE job_id = $1`, [o.jobId]);
    expect(hold).toMatchObject({ kind: 'rider_pay', reason: 'confirmed_by_phone', involved_admins: [ADMIN], cleared_at: null });
    // AT-21b: the admin who confirmed cannot clear it; another admin can.
    expect(await desk(o.jobId, 'clear_hold', { hold_id: hold.id }, 'Checked with the shop')).toEqual({ ok: false, reason: 'same_admin' });
    expect(await desk(o.jobId, 'clear_hold', { hold_id: hold.id }, 'Checked with the shop', ADMIN2)).toMatchObject({ ok: true, reason: 'cleared' });
  });

  it('an outside courier: receipt required, cost held, the shop enters the courier\'s pickup code; codes shown to the admin only and audited', async () => {
    const o = await released();
    const base = { company: 'Gokada', booking_ref: 'GK-123', courier_phone: '2348011112222', cost_minor: 150000, paid_by: ADMIN2 };
    await expect(desk(o.jobId, 'courier_booked', { ...base, receipt_path: '' }, 'Booked Gokada for the order')).rejects.toThrow(/receipt_path_check/);
    expect(await desk(o.jobId, 'courier_booked', { ...base, receipt_path: `${o.jobId}/receipt.jpg` }, 'Booked Gokada for the order'))
      .toMatchObject({ ok: true, reason: 'courier_booked' });
    expect(await job(o.jobId)).toMatchObject({ status: 'courier_booked', assignment: 'courier' });
    expect(await one(`SELECT kind, reason, involved_admins FROM public.waaiio_delivery_holds WHERE job_id = $1`, [o.jobId]))
      .toEqual({ kind: 'courier_cost', reason: 'courier', involved_admins: [ADMIN, ADMIN2] });
    const shown = await desk(o.jobId, 'reveal', { what: 'codes' });
    const secret = await one(`SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId]);
    expect(shown.pickup_code).toBe(secret.pickup_code);
    expect(await one(`SELECT count(*)::int AS n FROM public.waaiio_delivery_job_events WHERE job_id = $1 AND kind = 'revealed'`, [o.jobId])).toEqual({ n: 1 });
    // The step 1 hand-over takes the courier's code (the version check holds).
    const j = await job(o.jobId);
    expect(await svc('svc_dispatch_hand_over', [o.jobId, o.shop.id, o.shop.owner, null, j.version, secret.pickup_code]))
      .toMatchObject({ ok: true, reason: 'handed_over' });
    // The desk enters the customer's code for the courier.
    const dc = (await one(`SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).delivery_code;
    expect(await desk(o.jobId, 'delivered_code', { code: dc })).toMatchObject({ ok: true, reason: 'delivered' });
    // No rider pay for a courier job; the courier cost stays a Waaiio expense.
    expect(await earnings(o.jobId)).toEqual([]);
  });
});

describe('code locks go to the desk (AT-22)', () => {
  it('5 wrong pickup codes lock the hand-over and open a desk task; 5 wrong delivery codes do the same', async () => {
    const o = await released();
    const r = await poolRider();
    await acceptedBy(o, r);
    const j = await job(o.jobId);
    for (let i = 4; i >= 1; i--) {
      expect(await svc('svc_dispatch_hand_over', [o.jobId, o.shop.id, o.shop.owner, null, j.version, '0000']))
        .toEqual({ ok: false, reason: 'wrong_code', tries_left: i });
    }
    expect(await svc('svc_dispatch_hand_over', [o.jobId, o.shop.id, o.shop.owner, null, j.version, '0000']))
      .toEqual({ ok: false, reason: 'locked', tries_left: 0 });
    expect(await tasks(o.jobId)).toContain('pickup_locked');

    const p = await released();
    const r2 = await poolRider();
    const dc = await pickedUp(p, r2);
    const wrong = dc === '1111' ? '2222' : '1111';
    for (let i = 0; i < 4; i++) expect((await svc('svc_wdj_rider_code', [r2.phone, wrong])).reply).toBe('code_wrong');
    expect(await svc('svc_wdj_rider_code', [r2.phone, wrong])).toMatchObject({ ok: false, reply: 'code_locked' });
    expect(await svc('svc_wdj_rider_code', [r2.phone, dc])).toMatchObject({ ok: false, reply: 'code_locked' });
    expect(await tasks(p.jobId)).toEqual(['code_locked']);
  });
});

describe('money (WD-F53, AT-25, AT-20i)', () => {
  it('delivered by code: one job earning of rider_pay, replay-safe; the order is delivered by Waaiio\'s own write', async () => {
    const o = await released();
    const r = await poolRider();
    const dc = await pickedUp(o, r);
    expect((await one(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [o.orderId])).s).toBe('shipped');
    expect(await svc('svc_wdj_rider_code', [r.phone, dc])).toMatchObject({ ok: true, reply: 'delivered' });
    expect(await svc('svc_wdj_rider_code', [r.phone, dc])).toEqual({ ok: false, reply: 'not_awaiting' });
    expect(await earnings(o.jobId)).toEqual([{ kind: 'job', amount_minor: o.riderPayMinor, rider_id: r.id }]);
    expect((await one(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [o.orderId])).s).toBe('delivered');
    expect(await autoRefunds(o.orderId)).toEqual([]);
    expect(await outbox(o.jobId, 'customer_delivered')).toBe(1);
  });

  it('AT-20i: each cancel kind refunds the right part of the fee and pays the rider per Q7 / Q18 (c)', async () => {
    // Before Accept, shop not Ready: full fee back, goods refund for a person.
    const a = await released();
    expect(await desk(a.jobId, 'cancel', { kind: 'customer_before_accept' }, 'Customer asked to cancel'))
      .toMatchObject({ ok: true, fee_refund_minor: a.feeMinor });
    expect(await tasks(a.jobId)).toEqual(['goods_refund']);
    expect(await earnings(a.jobId)).toEqual([]);
    // After Accept: fee − ₦300 back; the rider gets ₦300 cancel_trip.
    const b = await released();
    const rb = await poolRider();
    await acceptedBy(b, rb);
    expect(await desk(b.jobId, 'cancel', { kind: 'customer_after_accept' }, 'Customer asked to cancel'))
      .toMatchObject({ ok: true, fee_refund_minor: b.feeMinor - 30000 });
    expect(await earnings(b.jobId)).toEqual([{ kind: 'cancel_trip', amount_minor: 30000, rider_id: rb.id }]);
    expect((await autoRefunds(b.orderId))[0].amount).toBe((b.feeMinor - 30000) / 100);
    expect(await outbox(b.jobId, 'wd_rider_job_closed')).toBe(1);
    // After an outside courier was booked: no cancel_trip pay, so the whole fee comes back (Owner default).
    const bc = await released();
    expect(await desk(bc.jobId, 'courier_booked', COURIER(bc.jobId), 'Booked Gokada for the order')).toMatchObject({ ok: true });
    expect(await desk(bc.jobId, 'cancel', { kind: 'customer_after_accept' }, 'Customer asked to cancel'))
      .toMatchObject({ ok: true, fee_refund_minor: bc.feeMinor });
    expect(await earnings(bc.jobId)).toEqual([]);
    // After pickup / door refused: no fee back; job pay only once the goods are confirmed back.
    for (const kind of ['customer_after_pickup', 'door_refused']) {
      const c = await released();
      const rc = await poolRider();
      await pickedUp(c, rc);
      expect(await desk(c.jobId, 'cancel', { kind }, 'Customer refused at the door')).toMatchObject({ ok: true, fee_refund_minor: 0 });
      expect(await autoRefunds(c.orderId)).toEqual([]);
      expect(await earnings(c.jobId)).toEqual([]);
      await back(c.jobId, 'goods_back_due_from', '4 hours 1 minute');
      expect(await tick(c.jobId)).toBe('goods_back_wait');
      expect(await tasks(c.jobId)).toEqual(['goods_back_overdue']);
      expect(await desk(c.jobId, 'goods_back', {}, 'Goods back at the shop')).toMatchObject({ ok: true, reason: 'goods_back' });
      expect(await desk(c.jobId, 'goods_back', {}, 'Goods back at the shop')).toMatchObject({ ok: false, reason: 'not_waiting' });
      expect(await earnings(c.jobId)).toEqual([{ kind: 'job', amount_minor: c.riderPayMinor, rider_id: rc.id }]);
      expect(await tasks(c.jobId)).toEqual([]);
    }
    // Rider never came / lost goods: full fee back; lost goods opens a claim task.
    const d = await released();
    await acceptedBy(d, await poolRider());
    expect(await desk(d.jobId, 'cancel', { kind: 'rider_never_came' }, 'Rider never arrived')).toMatchObject({ fee_refund_minor: d.feeMinor });
    const e = await released();
    await pickedUp(e, await poolRider());
    expect(await desk(e.jobId, 'cancel', { kind: 'lost_goods' }, 'Rider lost the package')).toMatchObject({ fee_refund_minor: e.feeMinor });
    expect(await tasks(e.jobId)).toEqual(['claim']);
    // Wrong stage is refused and changes nothing.
    const f = await released();
    expect(await desk(f.jobId, 'cancel', { kind: 'customer_after_pickup' }, 'Wrong stage try')).toMatchObject({ ok: false, reason: 'wrong_stage' });
    expect((await job(f.jobId)).status).toBe('searching');
  });

  it('an automatic refund that cannot start now (another delivery refund in flight) becomes a desk task, never a second refund', async () => {
    const o = await released();
    const step = randomUUID();
    await replica(`INSERT INTO public.waaiio_delivery_refunds (request_key, payment_id, order_id, business_id, currency, gateway, amount,
      reason, initiated_by, step_up_id) VALUES ($1, $2, $3, $4, 'NGN', 'paystack', 100, 'Desk refund in flight', $5, $6)`,
    [randomUUID(), o.paymentId, o.orderId, o.shop.id, ADMIN, step]);
    await desk(o.jobId, 'cancel', { kind: 'customer_before_accept' }, 'Customer asked to cancel');
    expect((await autoRefunds(o.orderId)).filter(r => r.origin === 'automatic')).toEqual([]);
    expect(await tasks(o.jobId)).toEqual(['goods_refund', 'refund_blocked']);
  });

  it('a damaged-goods claim within 2 hours: accepted → fee back, goods refund task, shop compensation waits for the Owner', async () => {
    const o = await released();
    const r = await poolRider();
    const dc = await pickedUp(o, r);
    await svc('svc_wdj_rider_code', [r.phone, dc]);
    const c = await desk(o.jobId, 'claim_open', { kind: 'damaged', reported_by: 'customer', goods_value_minor: 500000 }, 'Customer says the cake arrived crushed');
    expect(c).toMatchObject({ ok: true, reason: 'claim_opened' });
    expect(await desk(o.jobId, 'claim_decide', { claim_id: c.claim_id, decision: 'accepted' }, 'Photos confirm the damage'))
      .toMatchObject({ ok: true, reason: 'claim_accepted' });
    expect(await one(`SELECT status, shop_compensation FROM public.waaiio_delivery_claims WHERE id = $1`, [c.claim_id]))
      .toEqual({ status: 'accepted', shop_compensation: 'awaiting_owner_decision' });
    expect(await autoRefunds(o.orderId)).toHaveLength(1);
    expect(await tasks(o.jobId)).toEqual(['goods_refund', 'shop_compensation']);
    // Too late after 2 hours.
    await q(`UPDATE public.delivery_jobs SET delivered_at = now() - interval '2 hours 1 minute' WHERE id = $1`, [o.jobId]);
    expect(await desk(o.jobId, 'claim_open', { kind: 'damaged', reported_by: 'customer' }, 'Another damage report here'))
      .toEqual({ ok: false, reason: 'damage_window_passed' });
  });
});

describe('the main switch (waaiio_delivery_enabled off: no new pool work, live jobs finish)', () => {
  it('off: nothing is released, the desk cannot offer, confirm by phone or book a courier, an Accept is refused; live jobs finish', async () => {
    const live = await released();
    const lr = await poolRider();
    const ls = await acceptedBy(live, lr);
    const offered = await released();
    const or = await poolRider();
    expect((await desk(offered.jobId, 'offer', { rider_id: or.id }, 'Rider called the desk')).reason).toBe('offered');
    const sent = await sentOffer(offered.jobId);
    const waiting = await paidJob();
    const ready = await paidJob();
    const noRider = await released();
    await desk(noRider.jobId, 'no_rider');
    const pending = await paidJob(undefined, { create: false });
    await setSwitch(false);
    try {
      // Not released at its time, nor on the shop's Ready; the release deadline still takes it to No rider.
      await q(`UPDATE public.delivery_jobs SET release_at = now() - interval '1 second' WHERE id = ANY($1)`, [[waiting.jobId, ready.jobId]]);
      expect(await tick(waiting.jobId)).toBe('waiting_release');
      expect(await svc('svc_dispatch_shop_action', [ready.jobId, ready.orderId, ready.shop.id, ready.shop.owner, 'ready', null, null, null]))
        .toMatchObject({ ok: false, reason: 'platform_off' });
      expect((await job(ready.jobId)).status).toBe('scheduled');
      // Refused before anything is written: the order keeps its status.
      expect((await one(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [ready.orderId])).s).toBe('confirmed');
      // The rider who already has the job taps Accept again: told it is theirs, not "too late".
      expect(await svc('svc_wdj_rider_tap', [ls.token, lr.phone, 'accept', ls.ctx])).toMatchObject({ ok: true, reply: 'already_yours' });
      await back(waiting.jobId, 'paid_at', '81 minutes');
      expect(await tick(waiting.jobId)).toBe('no_rider');
      // The desk starts no new work; a refusal after a consumed step-up is on the record.
      const r2 = await poolRider();
      expect(await desk(noRider.jobId, 'offer', { rider_id: r2.id }, 'Try another rider')).toMatchObject({ ok: false, reason: 'platform_off' });
      expect(await desk(noRider.jobId, 'confirm_by_phone', { rider_id: r2.id }, 'Rider confirmed by phone call'))
        .toMatchObject({ ok: false, reason: 'platform_off' });
      expect(await desk(noRider.jobId, 'courier_booked', COURIER(noRider.jobId), 'Booked Gokada for the order'))
        .toMatchObject({ ok: false, reason: 'platform_off' });
      expect(await one(`SELECT details->>'reason' AS reason, details->>'step_up_id' IS NOT NULL AS stepped FROM public.admin_audit_logs
        WHERE entity_id = $1 AND action = 'waaiio_delivery_desk_confirm_by_phone'`, [noRider.jobId])).toEqual({ reason: 'platform_off', stepped: true });
      // An offer sent before: no longer current, and its Accept is refused.
      const ob = await one(`SELECT id FROM public.delivery_outbox WHERE job_id = $1 AND kind = 'wd_rider_offer' ORDER BY id DESC LIMIT 1`, [offered.jobId]);
      expect((await svc('svc_wdj_render', [ob.id])).still_current).toBe(false);
      expect(await svc('svc_wdj_rider_tap', [sent.token, or.phone, 'accept', sent.ctx])).toMatchObject({ ok: false, reply: 'platform_off' });
      expect((await job(offered.jobId)).status).toBe('offered');
      // The live job finishes: hand-over, the customer's code, the rider's pay.
      const j = await job(live.jobId);
      const code = (await one(`SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1`, [live.jobId])).pickup_code;
      expect(await svc('svc_dispatch_hand_over', [live.jobId, live.shop.id, live.shop.owner, null, j.version, code])).toMatchObject({ ok: true });
      const dc = (await one(`SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1`, [live.jobId])).delivery_code;
      expect(await svc('svc_wdj_rider_code', [lr.phone, dc])).toMatchObject({ ok: true, reply: 'delivered' });
      expect(await earnings(live.jobId)).toEqual([{ kind: 'job', amount_minor: live.riderPayMinor, rider_id: lr.id }]);
      // No rider: the customer's choice closes it and the fee is refunded automatically.
      const tok = (await one(`SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1`, [noRider.jobId])).customer_token;
      expect(await svc('svc_wdj_customer_tap', [tok, noRider.customer, 'fee_back'])).toMatchObject({ ok: true });
      expect(await autoRefunds(noRider.orderId)).toEqual([expect.objectContaining({ amount: noRider.feeMinor / 100, origin: 'automatic' })]);
      // An order paid while on still gets its job (so its fee has a way back), and it is not released.
      expect(await svc('svc_wdj_reconcile', [pending.orderId])).toBe('created');
      expect((await one(`SELECT status FROM public.delivery_jobs WHERE order_id = $1 AND source = 'pool_order'`, [pending.orderId])).status)
        .toBe('scheduled');
    } finally { await setSwitch(true); }
  });
});

describe('review fixes (PR #1366 reviewers A and B)', () => {
  it('one rider, two jobs, two Accepts at once: the second waits for the rider lock and is told busy; confirmed by phone sees it', async () => {
    const r = await poolRider();
    const a = await released(), b = await released();
    expect((await desk(a.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk')).reason).toBe('offered');
    expect((await desk(b.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk')).reason).toBe('offered');
    const sa = await sentOffer(a.jobId), sb = await sentOffer(b.jobId);
    const c1 = await pool.connect(), c2 = await pool.connect();
    try {
      await c1.query('BEGIN');
      await c1.query('SET LOCAL ROLE service_role');
      const first = (await c1.query('SELECT public.svc_wdj_rider_tap($1, $2, $3, $4) AS r', [sa.token, r.phone, 'accept', sa.ctx])).rows[0].r;
      expect(first).toMatchObject({ ok: true, reply: 'accepted' });
      const pid2 = (await c2.query('SELECT pg_backend_pid() AS p')).rows[0].p;
      await c2.query('BEGIN');
      await c2.query('SET LOCAL ROLE service_role');
      const second = c2.query('SELECT public.svc_wdj_rider_tap($1, $2, $3, $4) AS r', [sb.token, r.phone, 'accept', sb.ctx]);
      second.catch(() => undefined);
      // With a FOR SHARE rider lock the second Accept would not wait, and both would win.
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (await one(`SELECT wait_event_type = 'Lock' AS w FROM pg_stat_activity WHERE pid = $1`, [pid2]))?.w === true;
        if (!waiting) await new Promise(res => setTimeout(res, 100));
      }
      expect(waiting).toBe(true);
      await c1.query('COMMIT');
      const out = (await second).rows[0].r;
      await c2.query('COMMIT');
      expect(out).toMatchObject({ ok: false, reply: 'busy' });
    } finally {
      await c1.query('ROLLBACK').catch(() => undefined);
      await c2.query('ROLLBACK').catch(() => undefined);
      c1.release(); c2.release();
    }
    expect(await q(`SELECT id FROM public.delivery_jobs WHERE rider_id = $1 AND status = 'accepted'`, [r.id])).toEqual([{ id: a.jobId }]);
    const c = await released();
    expect(await desk(c.jobId, 'confirm_by_phone', { rider_id: r.id }, 'Rider confirmed by phone call'))
      .toMatchObject({ ok: false, reason: 'rider_busy' });
  });

  it('an order cancelled while courier_booked: the pickup code is refused and the job closes at once as "Can\'t fulfil"', async () => {
    const o = await released();
    expect(await desk(o.jobId, 'courier_booked', COURIER(o.jobId), 'Booked Gokada for the order')).toMatchObject({ ok: true });
    await q(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [o.orderId]);
    const j = await job(o.jobId);
    const code = (await one(`SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).pickup_code;
    expect(await svc('svc_dispatch_hand_over', [o.jobId, o.shop.id, o.shop.owner, null, j.version, code]))
      .toMatchObject({ ok: false, reason: 'order_cancelled' });
    // The committed cancellation is applied first: the refused pickup closed the job, so nothing is left for the timer.
    expect(await desk(o.jobId, 'picked_up', {}, 'Shop confirmed by phone')).toMatchObject({ ok: false, reason: 'job_changed' });
    expect(await asRole('service_role', `SELECT kind, id FROM public.svc_wdj_due(1000)`)).not.toContainEqual({ kind: 'job', id: o.jobId });
    expect(await job(o.jobId)).toMatchObject({ status: 'cancelled', outcome: 'shop_cant_fulfil', fee_refund_minor: o.feeMinor });
    expect(await autoRefunds(o.orderId)).toEqual([expect.objectContaining({ amount: o.feeMinor / 100, origin: 'automatic' })]);
    expect(await tasks(o.jobId)).toContain('goods_refund');
  });

  it('a desk step-up is bound to the rider, cancel kind, cost and choice it was made for; picked_up and goods_back need one', async () => {
    const o = await released();
    const r1 = await poolRider(), r2 = await poolRider();
    const call = (action: string, step: string | null, args: Record<string, unknown>) =>
      svc('svc_wdj_desk', [ADMIN, SESSION, step, o.jobId, action, JSON.stringify(args)]);
    const bound = (action: Parameters<typeof deskStepUpParams>[0], note: string, args: Record<string, unknown>) =>
      stepUp('delivery_desk_action', o.jobId, deskStepUpParams(action, o.jobId, note, args));
    const note = 'Checked with the people involved';
    await expect(call('confirm_by_phone', await bound('confirm_by_phone', note, { rider_id: r1.id }), { rider_id: r2.id, note }))
      .rejects.toThrow(/step_up_invalid/);
    await expect(call('cancel', await bound('cancel', note, { kind: 'customer_before_accept' }), { kind: 'shop_cant_fulfil', note }))
      .rejects.toThrow(/step_up_invalid/);
    await expect(call('courier_booked', await bound('courier_booked', note, COURIER(o.jobId)), { ...COURIER(o.jobId), cost_minor: 990000, note }))
      .rejects.toThrow(/step_up_invalid/);
    await expect(call('courier_booked', await bound('courier_booked', note, COURIER(o.jobId)), { ...COURIER(o.jobId), paid_by: ADMIN, note }))
      .rejects.toThrow(/step_up_invalid/);
    expect((await job(o.jobId)).status).toBe('searching');
    // Every courier field is bound: company, booking ref, phone and receipt too.
    for (const change of [{ company: 'Kwik' }, { booking_ref: 'GK-999' }, { courier_phone: '2348099990000' }, { receipt_path: `${o.jobId}/other.jpg` }]) {
      await expect(call('courier_booked', await bound('courier_booked', note, COURIER(o.jobId)), { ...COURIER(o.jobId), ...change, note }))
        .rejects.toThrow(/step_up_invalid/);
    }
    // The matching step-up works.
    expect(await call('courier_booked', await bound('courier_booked', note, COURIER(o.jobId)), { ...COURIER(o.jobId), note }))
      .toMatchObject({ ok: true, reason: 'courier_booked' });
    // The courier's pickup, confirmed by the shop on the phone: a step-up and a note.
    await expect(call('picked_up', null, { note: 'Shop confirmed by phone' })).rejects.toThrow(/step_up/);
    expect(await desk(o.jobId, 'picked_up', {}, 'no')).toMatchObject({ ok: false, reason: 'note_required' });
    expect(await desk(o.jobId, 'picked_up', {}, 'Shop confirmed by phone')).toMatchObject({ ok: true, reason: 'handed_over' });
    // goods_back records pay: a step-up too; a refusal after it is audited.
    await expect(call('goods_back', null, { note: 'Goods back at the shop' })).rejects.toThrow(/step_up/);
    expect(await desk(o.jobId, 'goods_back', {}, 'Goods back at the shop')).toMatchObject({ ok: false, reason: 'not_waiting' });
    expect(await q(`SELECT details->>'reason' AS reason, details->>'step_up_id' IS NOT NULL AS stepped FROM public.admin_audit_logs
      WHERE entity_id = $1 AND action = 'waaiio_delivery_desk_goods_back'`, [o.jobId])).toEqual([{ reason: 'not_waiting', stepped: true }]);
    // A choice step-up is bound to the choice.
    const n = await released();
    await desk(n.jobId, 'no_rider');
    const choiceStep = await stepUp('delivery_desk_action', n.jobId, deskStepUpParams('customer_choice', n.jobId, note, { choice: 'pickup' }));
    await expect(svc('svc_wdj_desk', [ADMIN, SESSION, choiceStep, n.jobId, 'customer_choice', JSON.stringify({ choice: 'fee_back', note })]))
      .rejects.toThrow(/step_up_invalid/);
  });

  it('an automatic refund re-checks custody as M609 does: a payment that is not Waaiio-held becomes a desk task', async () => {
    for (const meta of ['{"byo":true}', '{"connect":true}', '{"provider_split":{}}', '{"payment_origin":"merchant"}']) {
      const o = await released();
      await replica(`UPDATE public.payments SET metadata = metadata || $2::jsonb WHERE id = $1`, [o.paymentId, meta]);
      expect(await desk(o.jobId, 'cancel', { kind: 'customer_before_accept' }, 'Customer asked to cancel')).toMatchObject({ ok: true });
      expect(await autoRefunds(o.orderId)).toEqual([]);
      expect(await one(`SELECT details->>'why' AS why FROM public.waaiio_delivery_desk_tasks WHERE job_id = $1 AND kind = 'refund_blocked'`,
        [o.jobId])).toEqual({ why: 'route_not_supported' });
    }
  });
});

describe('round 2 review fixes (PR #1366)', () => {
  it('code-entry validation: only 4 digits are checked, anything else counts no try; the desk\'s code is the admin\'s delivery', async () => {
    const o = await released();
    const r = await poolRider();
    const dc = await pickedUp(o, r);
    for (const bad of [null, '', '12a4', '12345']) {
      expect((await one(`SELECT private.wdj_check_code($1, $2, 'admin', $3) AS r`, [o.jobId, bad, ADMIN])).r)
        .toMatchObject({ ok: false, reason: 'invalid_code' });
      expect(await svc('svc_wdj_rider_code', [r.phone, bad])).toMatchObject({ ok: false, reply: 'not_awaiting' });
    }
    expect(await desk(o.jobId, 'delivered_code', { code: null }, 'Customer read the code to the desk'))
      .toMatchObject({ ok: false, reason: 'invalid_code' });
    expect(await one(`SELECT code_attempts FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).toEqual({ code_attempts: 0 });
    expect((await job(o.jobId)).status).toBe('picked_up');
    // The desk typing the code needs a step-up; the delivery is recorded as that admin's.
    await expect(svc('svc_wdj_desk', [ADMIN, SESSION, null, o.jobId, 'delivered_code', JSON.stringify({ code: dc, note: 'Customer read the code' })]))
      .rejects.toThrow(/step_up/);
    expect(await desk(o.jobId, 'delivered_code', { code: dc }, 'Customer read the code to the desk')).toMatchObject({ ok: true, reason: 'delivered' });
    expect(await job(o.jobId)).toMatchObject({ status: 'delivered', delivered_via: 'code', delivered_by: ADMIN });
  });

  it('reveal shows a courier\'s pickup code and phones, never the delivery code', async () => {
    const o = await released();
    expect(await desk(o.jobId, 'courier_booked', COURIER(o.jobId), 'Booked Gokada for the order')).toMatchObject({ ok: true });
    expect(await desk(o.jobId, 'picked_up', {}, 'Shop confirmed by phone')).toMatchObject({ ok: true, reason: 'handed_over' });
    expect((await job(o.jobId)).status).toBe('picked_up');
    const shown = await desk(o.jobId, 'reveal', { what: 'codes' });
    expect(shown).toMatchObject({ ok: true });
    expect(shown).not.toHaveProperty('delivery_code');
    expect(shown.pickup_code ?? null).toBeNull();
  });

  it('the courier\'s pickup is refused when the order cannot move to shipped; the job stays booked', async () => {
    const o = await released();
    expect(await desk(o.jobId, 'courier_booked', COURIER(o.jobId), 'Booked Gokada for the order')).toMatchObject({ ok: true });
    await replica(`UPDATE public.orders SET status = 'pending' WHERE id = $1`, [o.orderId]);
    expect(await desk(o.jobId, 'picked_up', {}, 'Shop confirmed by phone')).toMatchObject({ ok: false, reason: 'order_status' });
    expect((await job(o.jobId)).status).toBe('courier_booked');
  });

  it('an order cancelled before its job existed: the job is created closed as "Can\'t fulfil", fee back once, goods refund a task', async () => {
    const o = await paidJob(undefined, { create: false });
    await q(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [o.orderId]);
    expect(await asRole('service_role', `SELECT kind, id FROM public.svc_wdj_due(1000)`)).toContainEqual({ kind: 'order', id: o.orderId });
    expect(await svc('svc_wdj_reconcile', [o.orderId])).toBe('created:closed:shop_cant_fulfil');
    const id = (await one(`SELECT id FROM public.delivery_jobs WHERE order_id = $1 AND source = 'pool_order'`, [o.orderId])).id;
    expect(await job(id)).toMatchObject({ status: 'cancelled', outcome: 'shop_cant_fulfil', fee_refund_minor: o.feeMinor });
    expect(await autoRefunds(o.orderId)).toEqual([expect.objectContaining({ amount: o.feeMinor / 100, origin: 'automatic' })]);
    expect(await tasks(id)).toContain('goods_refund');
    await svc('svc_wdj_reconcile', [o.orderId]);
    expect(await autoRefunds(o.orderId)).toHaveLength(1);
    expect(await q(`SELECT id FROM public.delivery_jobs WHERE order_id = $1 AND source = 'pool_order'`, [o.orderId])).toHaveLength(1);
  });

  it('a paid Waaiio order with no job yet cannot be marked shipped or delivered by the shop', async () => {
    const o = await paidJob(undefined, { create: false });
    for (const status of ['shipped', 'delivered']) {
      await expect(q(`UPDATE public.orders SET status = $2 WHERE id = $1`, [o.orderId, status])).rejects.toThrow(/delivered by Waaiio/);
    }
    expect(await svc('svc_wdj_reconcile', [o.orderId])).toBe('created');
  });

  it('a cancelled order wins over a passed deadline: No rider past its 2 hours closes as "Can\'t fulfil", not "Pick up myself"', async () => {
    const o = await released();
    await desk(o.jobId, 'no_rider');
    await back(o.jobId, 'no_rider_at', '2 hours 1 minute');
    await q(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [o.orderId]);
    expect(await tick(o.jobId)).toBe('closed:shop_cant_fulfil');
    expect(await job(o.jobId)).toMatchObject({ status: 'cancelled', outcome: 'shop_cant_fulfil' });
    expect(await autoRefunds(o.orderId)).toHaveLength(1);
  });

  it('the per-minute list puts the jobs looked at least recently first, so a busy batch never starves a newer job', async () => {
    const a = await paidJob(), b = await paidJob();
    await tick(a.jobId);
    expect((await one(`SELECT ticked_at IS NOT NULL AS t FROM public.waaiio_delivery_jobs WHERE job_id = $1`, [a.jobId])).t).toBe(true);
    const due = (await asRole('service_role', `SELECT kind, id FROM public.svc_wdj_due(1000)`)).filter(r => r.kind === 'job').map(r => r.id);
    expect(due.indexOf(b.jobId)).toBeGreaterThanOrEqual(0);
    expect(due.indexOf(b.jobId)).toBeLessThan(due.indexOf(a.jobId));
  });

  it('a rider with several picked-up jobs: the code picks its job; a code that is no job\'s counts on each; two equal codes go to the desk', async () => {
    const r = await poolRider();
    await replica(`UPDATE public.riders SET max_jobs = 3 WHERE id = $1`, [r.id]);
    const a = await released(), b = await released(), c = await released();
    for (const o of [a, b, c]) await pickedUp(o, r);
    const setCode = (o: { jobId: string }, code: string) =>
      q(`UPDATE public.delivery_job_secrets SET delivery_code = $2 WHERE job_id = $1`, [o.jobId, code]);
    await setCode(a, '1111'); await setCode(b, '2222'); await setCode(c, '1111');
    const wrong = await svc('svc_wdj_rider_code', [r.phone, '3333']);
    expect(wrong).toMatchObject({ ok: false, reply: 'code_wrong', tries_left: 4 });
    expect([...wrong.job_ids].sort()).toEqual([a.jobId, b.jobId, c.jobId].sort());
    expect((await q(`SELECT code_attempts FROM public.delivery_job_secrets WHERE job_id = ANY($1::uuid[])`, [[a.jobId, b.jobId, c.jobId]]))
      .map(x => x.code_attempts)).toEqual([1, 1, 1]);
    expect(await svc('svc_wdj_rider_code', [r.phone, '2222'])).toMatchObject({ ok: true, reply: 'delivered' });
    expect((await job(b.jobId)).status).toBe('delivered');
    const same = await svc('svc_wdj_rider_code', [r.phone, '1111']);
    expect(same).toMatchObject({ ok: false, reply: 'several_jobs' });
    expect([...same.job_ids].sort()).toEqual([a.jobId, c.jobId].sort());
    expect((await job(a.jobId)).status).toBe('picked_up');
    expect((await job(c.jobId)).status).toBe('picked_up');
    expect(await tasks(a.jobId)).toContain('code_locked');
    expect(await tasks(c.jobId)).toContain('code_locked');
  });

  it('step-up coverage: No rider, a task done and a claim need one; a claim is only for an ended job; decisions and clears are bound', async () => {
    const o = await released();
    const raw = (jobId: string, action: string, args: Record<string, unknown>) =>
      svc('svc_wdj_desk', [ADMIN, SESSION, null, jobId, action, JSON.stringify(args)]);
    await expect(raw(o.jobId, 'no_rider', { note: 'No riders free tonight' })).rejects.toThrow(/step_up/);
    await expect(raw(o.jobId, 'claim_open', { kind: 'damaged', reported_by: 'customer', note: 'Customer says the box is crushed' }))
      .rejects.toThrow(/step_up/);
    expect(await desk(o.jobId, 'claim_open', { kind: 'damaged', reported_by: 'customer' }, 'Customer says the box is crushed'))
      .toEqual({ ok: false, reason: 'job_live' });
    const task = (await one(`INSERT INTO public.waaiio_delivery_desk_tasks (job_id, order_id, business_id, kind)
      VALUES ($1, $2, $3, 'release_late') ON CONFLICT DO NOTHING RETURNING id`, [o.jobId, o.orderId, o.shop.id]))?.id
      ?? (await one(`SELECT id FROM public.waaiio_delivery_desk_tasks WHERE job_id = $1 AND status = 'open' LIMIT 1`, [o.jobId])).id;
    await expect(raw(o.jobId, 'task_done', { task_id: task, note: 'Called the shop' })).rejects.toThrow(/step_up/);
    const other = await stepUp('delivery_desk_action', o.jobId, deskStepUpParams('task_done', o.jobId, 'Called the shop', { task_id: randomUUID() }));
    await expect(svc('svc_wdj_desk', [ADMIN, SESSION, other, o.jobId, 'task_done', JSON.stringify({ task_id: task, note: 'Called the shop' })]))
      .rejects.toThrow(/step_up_invalid/);
    expect(await desk(o.jobId, 'task_done', { task_id: task }, 'Called the shop')).toMatchObject({ ok: true, reason: 'done' });
    expect(await desk(o.jobId, 'no_rider', {}, 'No riders free tonight')).toMatchObject({ ok: true });
    // Closed by the customer's choice: now a claim can be opened, and its decision is bound to the claim and the decision.
    const tok = (await one(`SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).customer_token;
    expect(await svc('svc_wdj_customer_tap', [tok, o.customer, 'pickup'])).toMatchObject({ ok: true });
    const c = await desk(o.jobId, 'claim_open', { kind: 'wrong_item', reported_by: 'customer' }, 'Customer collected the wrong bag');
    expect(c).toMatchObject({ ok: true, reason: 'claim_opened' });
    const note = 'Checked the photos sent';
    for (const bound of [{ claim_id: c.claim_id, decision: 'accepted' }, { claim_id: randomUUID(), decision: 'rejected' }]) {
      const step = await stepUp('delivery_desk_action', o.jobId, deskStepUpParams('claim_decide', o.jobId, note, bound));
      await expect(svc('svc_wdj_desk', [ADMIN, SESSION, step, o.jobId, 'claim_decide', JSON.stringify({ claim_id: c.claim_id, decision: 'rejected', note })]))
        .rejects.toThrow(/step_up_invalid/);
    }
    expect(await desk(o.jobId, 'claim_decide', { claim_id: c.claim_id, decision: 'rejected' }, note)).toMatchObject({ ok: true });
    // A hold clear is bound to its hold.
    const p = await released();
    expect(await desk(p.jobId, 'courier_booked', COURIER(p.jobId), 'Booked Gokada for the order')).toMatchObject({ ok: true });
    const hold = (await one(`SELECT id FROM public.waaiio_delivery_holds WHERE job_id = $1`, [p.jobId])).id;
    const wrongHold = await stepUp('delivery_desk_action', p.jobId, deskStepUpParams('clear_hold', p.jobId, note, { hold_id: randomUUID() }), ADMIN2);
    await expect(svc('svc_wdj_desk', [ADMIN2, SESSION, wrongHold, p.jobId, 'clear_hold', JSON.stringify({ hold_id: hold, note })]))
      .rejects.toThrow(/step_up_invalid/);
  });

  it('every Waaiio message kind renders (an offer reads its offer; no other kind does)', async () => {
    const rows = await q(`SELECT x.id, x.kind FROM public.delivery_outbox x JOIN public.delivery_jobs j ON j.id = x.job_id
      WHERE j.source = 'pool_order' AND x.kind LIKE 'wd\\_%' ORDER BY x.id`);
    const kinds = new Set<string>();
    for (const row of rows) {
      const r = await svc('svc_wdj_render', [row.id]);
      expect(r).not.toBeNull();
      kinds.add(row.kind);
    }
    expect([...kinds].sort()).toEqual(['wd_customer_accepted', 'wd_customer_fee_back', 'wd_customer_no_rider', 'wd_customer_pickup',
      'wd_customer_report_offer', 'wd_rider_delivered', 'wd_rider_job', 'wd_rider_job_closed', 'wd_rider_moved', 'wd_rider_offer',
      'wd_rider_picked_up']);
  });
});

describe('round 3 review fixes (PR #1366)', () => {
  it('a desk cancel after a committed shop cancel applies the cancellation first: "Can\'t fulfil", full fee back, no rider pay', async () => {
    const o = await released();
    const r = await poolRider();
    await acceptedBy(o, r);
    // Committed before the reconcile could see it (no trigger runs).
    await replica(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [o.orderId]);
    expect(await desk(o.jobId, 'cancel', { kind: 'customer_after_accept' }, 'Customer asked to cancel'))
      .toMatchObject({ ok: false, reason: 'order_cancelled' });
    expect(await job(o.jobId)).toMatchObject({ status: 'cancelled', outcome: 'shop_cant_fulfil', fee_refund_minor: o.feeMinor });
    expect(await earnings(o.jobId)).toEqual([]);
    expect(await tasks(o.jobId)).toContain('goods_refund');
    expect(await autoRefunds(o.orderId)).toEqual([expect.objectContaining({ amount: o.feeMinor / 100, origin: 'automatic' })]);
  });

  it('a desk offer on a No rider job has its own window: the rider can Accept after the 30 minutes, and with no release time', async () => {
    // No rider from the 30-minute rule: the offer is not bounced back by the next tick, and the rider's Accept works.
    const a = await released();
    await q(`UPDATE public.delivery_jobs SET released_at = now() - interval '31 minutes' WHERE id = $1`, [a.jobId]);
    expect(await tick(a.jobId)).toBe('no_rider');
    const ra = await poolRider();
    expect(await desk(a.jobId, 'offer', { rider_id: ra.id }, 'Rider called the desk')).toMatchObject({ ok: true, reason: 'offered' });
    expect(await tick(a.jobId)).toBe('nothing');
    expect((await job(a.jobId)).status).toBe('offered');
    const sa = await sentOffer(a.jobId);
    expect(await svc('svc_wdj_rider_tap', [sa.token, ra.phone, 'accept', sa.ctx])).toMatchObject({ ok: true, reply: 'accepted' });
    expect(await outbox(a.jobId, 'wd_customer_no_rider')).toBe(1);

    // No rider from the release deadline (released_at NULL): an offer that runs out goes back to No rider, no second
    // message, the two hours still counted from the first; the next offer is accepted.
    const b = await paidJob();
    await q(`UPDATE public.delivery_jobs SET release_at = now() + interval '1 hour' WHERE id = $1`, [b.jobId]);
    await back(b.jobId, 'paid_at', '81 minutes');
    expect(await tick(b.jobId)).toBe('no_rider');
    const first = await job(b.jobId);
    expect(first.released_at).toBeNull();
    const rb = await poolRider();
    expect(await desk(b.jobId, 'offer', { rider_id: rb.id }, 'Rider called the desk')).toMatchObject({ ok: true, reason: 'offered' });
    await q(`UPDATE public.delivery_offers SET expires_at = now() - interval '1 second' WHERE job_id = $1 AND status = 'offered'`, [b.jobId]);
    expect(await tick(b.jobId)).toBe('waiting_choice');
    const again = await job(b.jobId);
    expect(again).toMatchObject({ status: 'no_rider', choice: null, desk_offer_id: null });
    expect(again.no_rider_at).toEqual(first.no_rider_at);
    expect(await outbox(b.jobId, 'wd_customer_no_rider')).toBe(1);
    expect(await desk(b.jobId, 'offer', { rider_id: rb.id }, 'Rider called the desk again')).toMatchObject({ ok: true, reason: 'offered' });
    const sb = await sentOffer(b.jobId);
    expect(await svc('svc_wdj_rider_tap', [sb.token, rb.phone, 'accept', sb.ctx])).toMatchObject({ ok: true, reply: 'accepted' });
    expect((await job(b.jobId)).status).toBe('accepted');
  });

  it('a paid Waaiio order cannot be moved back to pending, with or without its job', async () => {
    const o = await released();
    await expect(q(`UPDATE public.orders SET status = 'pending' WHERE id = $1`, [o.orderId])).rejects.toThrow("A paid Waaiio Delivery order can't go back to pending.");
    const n = await paidJob(undefined, { create: false });
    await expect(q(`UPDATE public.orders SET status = 'pending' WHERE id = $1`, [n.orderId])).rejects.toThrow("A paid Waaiio Delivery order can't go back to pending.");
    expect(await svc('svc_wdj_reconcile', [n.orderId])).toBe('created');
  });

  it('a courier-cost hold cannot be cleared by an admin who later closed the job', async () => {
    const ADMIN3 = randomUUID();
    await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, $2, '{"role":"admin"}')`, [ADMIN3, `${ADMIN3}@m617.test`]);
    const o = await released();
    expect(await desk(o.jobId, 'courier_booked', COURIER(o.jobId), 'Booked Gokada for the order')).toMatchObject({ ok: true });
    expect(await desk(o.jobId, 'picked_up', {}, 'Shop confirmed by phone')).toMatchObject({ ok: true, reason: 'handed_over' });
    const dc = (await one(`SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).delivery_code;
    expect(await desk(o.jobId, 'delivered_code', { code: dc }, 'Customer read the code to the desk', ADMIN3))
      .toMatchObject({ ok: true, reason: 'delivered' });
    const hold = await one(`SELECT id, involved_admins FROM public.waaiio_delivery_holds WHERE job_id = $1`, [o.jobId]);
    expect(hold.involved_admins).not.toContain(ADMIN3);
    expect(await desk(o.jobId, 'clear_hold', { hold_id: hold.id }, 'Paid the courier', ADMIN3))
      .toMatchObject({ ok: false, reason: 'same_admin' });
    expect((await one(`SELECT cleared_at FROM public.waaiio_delivery_holds WHERE id = $1`, [hold.id])).cleared_at).toBeNull();
  });

  it('an accepted "not delivered" claim holds the rider\'s pay until a different admin releases or cancels it (Owner 2026-12-14)', async () => {
    const delivered = async () => {
      const o = await released();
      const r = await poolRider();
      const dc = await pickedUp(o, r);
      expect(await svc('svc_wdj_rider_code', [r.phone, dc])).toMatchObject({ ok: true });
      expect(await earnings(o.jobId)).toEqual([{ kind: 'job', amount_minor: o.riderPayMinor, rider_id: r.id }]);
      const c = await desk(o.jobId, 'claim_open', { kind: 'not_delivered', reported_by: 'customer' }, 'Customer says nothing came');
      expect(await desk(o.jobId, 'claim_decide', { claim_id: c.claim_id, decision: 'accepted' }, 'No proof of the drop-off'))
        .toMatchObject({ ok: true, reason: 'claim_accepted' });
      const hold = await one(`SELECT id, kind, reason, involved_admins, earning_id FROM public.waaiio_delivery_holds WHERE job_id = $1`, [o.jobId]);
      expect(hold).toMatchObject({ kind: 'rider_pay', reason: 'claim_not_delivered', involved_admins: [ADMIN] });
      expect(await autoRefunds(o.orderId)).toEqual([expect.objectContaining({ amount: o.feeMinor / 100, origin: 'automatic' })]);
      return { o, r, hold };
    };
    const total = async (jobId: string) => (await one(`SELECT COALESCE(sum(amount_minor), 0)::bigint AS t FROM public.rider_earnings WHERE job_id = $1`, [jobId])).t;

    // Cancelled by a second admin: an adjustment brings the job pay to zero; the admin who decided can't clear it.
    const a = await delivered();
    expect(await desk(a.o.jobId, 'clear_hold', { hold_id: a.hold.id, decision: 'cancel_pay' }, 'Rider was at fault')).toMatchObject({ ok: false, reason: 'same_admin' });
    expect(await desk(a.o.jobId, 'clear_hold', { hold_id: a.hold.id, decision: 'cancel_pay' }, 'Rider left it at the wrong gate', ADMIN2))
      .toMatchObject({ ok: true, reason: 'cleared' });
    expect(await total(a.o.jobId)).toBe(0);
    expect(await one(`SELECT outcome, cleared_by FROM public.waaiio_delivery_holds WHERE id = $1`, [a.hold.id])).toEqual({ outcome: 'pay_cancelled', cleared_by: ADMIN2 });
    expect(await desk(a.o.jobId, 'clear_hold', { hold_id: a.hold.id }, 'Again', ADMIN2)).toMatchObject({ ok: false, reason: 'not_held' });

    // Released by a second admin: the pay stands.
    const b = await delivered();
    expect(await desk(b.o.jobId, 'clear_hold', { hold_id: b.hold.id }, 'Customer found it with the gateman', ADMIN2)).toMatchObject({ ok: true });
    expect(await total(b.o.jobId)).toBe(b.o.riderPayMinor);
    expect((await one(`SELECT outcome FROM public.waaiio_delivery_holds WHERE id = $1`, [b.hold.id])).outcome).toBe('released');

    // "Cancel pay" is only for this hold: a courier cost can't be cancelled that way.
    const c = await released();
    expect(await desk(c.jobId, 'courier_booked', COURIER(c.jobId), 'Booked Gokada for the order')).toMatchObject({ ok: true });
    const ch = await one(`SELECT id FROM public.waaiio_delivery_holds WHERE job_id = $1`, [c.jobId]);
    const ADMIN4 = randomUUID();
    await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, $2, '{"role":"admin"}')`, [ADMIN4, `${ADMIN4}@m617.test`]);
    expect(await desk(c.jobId, 'clear_hold', { hold_id: ch.id, decision: 'cancel_pay' }, 'Not this one', ADMIN4)).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('a cancel after Accept never pays the rider more than the fee', async () => {
    const o = await released();
    const r = await poolRider();
    await acceptedBy(o, r);
    await q(`UPDATE public.waaiio_delivery_jobs SET fee_minor = 20000, rider_pay_minor = LEAST(rider_pay_minor, 20000) WHERE job_id = $1`, [o.jobId]);
    expect(await desk(o.jobId, 'cancel', { kind: 'customer_after_accept' }, 'Customer asked to cancel'))
      .toMatchObject({ ok: true, fee_refund_minor: 0 });
    expect(await earnings(o.jobId)).toEqual([{ kind: 'cancel_trip', amount_minor: 20000, rider_id: r.id }]);
  });
});

describe('round 4 review fixes (PR #1366)', () => {
  // CI's stub database gives app roles no default rights on public.orders (Supabase does): stand them in, as the
  // round 3 route tests do, so the owner session reaches the row and only RLS and the guards decide.
  beforeAll(async () => {
    await q(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relname = 'orders' AND c.relacl IS NULL) THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.orders TO service_role, authenticated;
      END IF; END $$`);
  });

  it('protect the pool customer contact: the shop (owner session) cannot change it; same digits and the delete route still work', async () => {
    const o = await released();
    const original = `+${o.customer}`;
    await expect(asRole('authenticated', `UPDATE public.orders SET delivery_phone = '+2348099999999' WHERE id = $1`, [o.orderId], o.shop.owner))
      .rejects.toThrow("the customer phone of this Waaiio Delivery order can't be changed");
    await expect(q(`UPDATE public.orders SET delivery_phone = '+2348099999999' WHERE id = $1`, [o.orderId]))
      .rejects.toThrow("the customer phone of this Waaiio Delivery order can't be changed");
    // The owner session reaches the row (other fields still save), so the refusal is the guard, not RLS.
    await asRole('authenticated', `UPDATE public.orders SET notes = 'Ring twice' WHERE id = $1`, [o.orderId], o.shop.owner);
    expect(await one(`SELECT delivery_phone, notes FROM public.orders WHERE id = $1`, [o.orderId])).toEqual({ delivery_phone: original, notes: 'Ring twice' });
    // The same number written another way is not a change.
    await q(`UPDATE public.orders SET delivery_phone = $2 WHERE id = $1`, [o.orderId, o.customer]);
    await q(`UPDATE public.orders SET delivery_phone = $2 WHERE id = $1`, [o.orderId, original]);
    // An order with no Waaiio Delivery record is untouched by the guard.
    const plain = randomUUID();
    await q(`INSERT INTO public.orders (id, reference_code, business_id, user_id, status, total_amount, delivery_phone)
      VALUES ($1, $2, $3, $4, 'pending', 100, '+2348011110000')`, [plain, `M7${plain.slice(0, 8)}`, o.shop.id, o.shop.owner]);
    await asRole('authenticated', `UPDATE public.orders SET delivery_phone = '+2348011110001' WHERE id = $1`, [plain], o.shop.owner);
    // Customer delete: after wdq_erase_customer (closed order) the route clears it.
    expect(await desk(o.jobId, 'cancel', { kind: 'shop_cant_fulfil' }, 'Shop has run out of the cake')).toMatchObject({ ok: true });
    await q(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [o.orderId]);
    await expect(q(`UPDATE public.orders SET delivery_phone = NULL WHERE id = $1`, [o.orderId])).rejects.toThrow(/customer phone/);
    expect((await svc('svc_wdq_erase_customer', [o.shop.id, original])).records).toBe(1);
    await q(`UPDATE public.orders SET delivery_phone = NULL, delivery_address = NULL WHERE id = $1`, [o.orderId]);
    expect((await one(`SELECT delivery_phone FROM public.orders WHERE id = $1`, [o.orderId])).delivery_phone).toBeNull();
  });

  it('a desk offer on a No rider job keeps the No rider message current and the customer\'s choice open; a tap closes the job', async () => {
    const a = await released();
    await q(`UPDATE public.delivery_jobs SET released_at = now() - interval '31 minutes' WHERE id = $1`, [a.jobId]);
    expect(await tick(a.jobId)).toBe('no_rider');
    const ob = await one(`SELECT id FROM public.delivery_outbox WHERE job_id = $1 AND kind = 'wd_customer_no_rider'`, [a.jobId]);
    const r = await poolRider();
    expect(await desk(a.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk')).toMatchObject({ ok: true, reason: 'offered' });
    // Rendered during the window: still current, so it is sent (not dropped).
    expect((await svc('svc_wdj_render', [ob.id])).still_current).toBe(true);
    const so = await sentOffer(a.jobId);
    const tok = (await one(`SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1`, [a.jobId])).customer_token;
    expect(await svc('svc_wdj_customer_tap', [tok, a.customer, 'fee_back'])).toMatchObject({ ok: true, reply: 'fee_back' });
    expect(await job(a.jobId)).toMatchObject({ status: 'cancelled', choice: 'fee_back', choice_source: 'customer', outcome: 'no_rider_fee_back' });
    expect((await q(`SELECT status FROM public.delivery_offers WHERE job_id = $1`, [a.jobId])).map(x => x.status)).toEqual(['withdrawn']);
    expect(await svc('svc_wdj_rider_tap', [so.token, r.phone, 'accept', so.ctx])).toMatchObject({ ok: false });
    // The two-hour default never overrides the answer.
    await back(a.jobId, 'no_rider_at', '3 hours');
    await tick(a.jobId);
    expect(await job(a.jobId)).toMatchObject({ choice: 'fee_back', choice_source: 'customer' });
    expect(await outbox(a.jobId, 'wd_customer_pickup')).toBe(0);
    expect(await autoRefunds(a.orderId)).toEqual([expect.objectContaining({ amount: a.feeMinor / 100, origin: 'automatic' })]);
  });

  it('a desk offer on a No rider job that fails to send goes back to No rider: no second message, same no_rider_at', async () => {
    const b = await released();
    await q(`UPDATE public.delivery_jobs SET released_at = now() - interval '31 minutes' WHERE id = $1`, [b.jobId]);
    expect(await tick(b.jobId)).toBe('no_rider');
    const first = await job(b.jobId);
    const r = await poolRider();
    expect(await desk(b.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk')).toMatchObject({ ok: true, reason: 'offered' });
    const ob = await one(`SELECT id FROM public.delivery_outbox WHERE job_id = $1 AND kind = 'wd_rider_offer' ORDER BY id DESC LIMIT 1`, [b.jobId]);
    await svc('svc_wdj_record_send', [ob.id, null, true]);
    const after = await job(b.jobId);
    expect(after).toMatchObject({ status: 'no_rider', desk_offer_id: null, desk_offer_from: null, choice: null });
    expect(after.no_rider_at).toEqual(first.no_rider_at);
    expect(await tick(b.jobId)).toBe('waiting_choice');
    expect(await outbox(b.jobId, 'wd_customer_no_rider')).toBe(1);

    // A courier booked while a desk offer is open clears the desk offer.
    const c = await released();
    const rc = await poolRider();
    expect(await desk(c.jobId, 'offer', { rider_id: rc.id }, 'Rider called the desk')).toMatchObject({ ok: true });
    expect((await job(c.jobId)).desk_offer_id).not.toBeNull();
    expect(await desk(c.jobId, 'courier_booked', COURIER(c.jobId), 'Booked Gokada for the order')).toMatchObject({ ok: true });
    expect(await job(c.jobId)).toMatchObject({ status: 'courier_booked', desk_offer_id: null, desk_offer_from: null });
  });

  it('a second accepted "not delivered" claim after a cleared hold logs no second hold', async () => {
    const o = await released();
    const r = await poolRider();
    const dc = await pickedUp(o, r);
    expect(await svc('svc_wdj_rider_code', [r.phone, dc])).toMatchObject({ ok: true });
    const c1 = await desk(o.jobId, 'claim_open', { kind: 'not_delivered', reported_by: 'customer' }, 'Customer says nothing came');
    expect(await desk(o.jobId, 'claim_decide', { claim_id: c1.claim_id, decision: 'accepted' }, 'No proof of the drop-off')).toMatchObject({ ok: true });
    const h = await one(`SELECT id FROM public.waaiio_delivery_holds WHERE job_id = $1`, [o.jobId]);
    expect(await desk(o.jobId, 'clear_hold', { hold_id: h.id }, 'Customer found it with the gateman', ADMIN2)).toMatchObject({ ok: true });
    const c2 = await desk(o.jobId, 'claim_open', { kind: 'not_delivered', reported_by: 'shop' }, 'Shop reports it again');
    expect(await desk(o.jobId, 'claim_decide', { claim_id: c2.claim_id, decision: 'accepted' }, 'Second report checked')).toMatchObject({ ok: true });
    expect((await one(`SELECT count(*)::int AS n FROM public.waaiio_delivery_holds WHERE job_id = $1`, [o.jobId])).n).toBe(1);
    expect((await one(`SELECT count(*)::int AS n FROM public.waaiio_delivery_job_events WHERE job_id = $1 AND kind = 'rider_pay_held'`, [o.jobId])).n).toBe(1);
  });
});

describe('round 5 review fixes (PR #1366)', () => {
  /** A job at No rider from the 30-minute rule, with a desk offer open on it. */
  async function deskOfferOnNoRider() {
    const o = await released();
    await q(`UPDATE public.delivery_jobs SET released_at = now() - interval '31 minutes' WHERE id = $1`, [o.jobId]);
    expect(await tick(o.jobId)).toBe('no_rider');
    const first = await job(o.jobId);
    const r = await poolRider();
    expect(await desk(o.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk')).toMatchObject({ ok: true, reason: 'offered' });
    return { o, r, first };
  }
  async function stillAsked(o: Awaited<ReturnType<typeof paidJob>>, first: Row) {
    const now = await job(o.jobId);
    expect(now).toMatchObject({ status: 'no_rider', choice: null, desk_offer_id: null, desk_offer_from: null });
    expect(now.no_rider_at).toEqual(first.no_rider_at);
    expect(await outbox(o.jobId, 'wd_customer_no_rider')).toBe(1);
    expect((await q(`SELECT status FROM public.delivery_offers WHERE job_id = $1 AND status = 'offered'`, [o.jobId]))).toEqual([]);
  }

  it('a desk offer on a No rider job that runs out after desk close goes back to No rider silently', async () => {
    const { o, first } = await deskOfferOnNoRider();
    await q(`UPDATE public.delivery_offers SET expires_at = now() - interval '1 second' WHERE job_id = $1 AND status = 'offered'`, [o.jobId]);
    await setCityHour(21);
    try { expect(await tick(o.jobId)).toBe('waiting_choice'); } finally { await setCityHour(12); }
    await stillAsked(o, first);
    // The desk can still offer it (no desk-hours check on a desk offer); it runs out again after close, silently.
    const r2 = await poolRider();
    expect(await desk(o.jobId, 'offer', { rider_id: r2.id }, 'Second rider called the desk')).toMatchObject({ ok: true });
    await setCityHour(21);
    try {
      expect(await tick(o.jobId)).toBe('nothing');
      await q(`UPDATE public.delivery_offers SET expires_at = now() - interval '1 second' WHERE job_id = $1 AND status = 'offered'`, [o.jobId]);
      expect(await tick(o.jobId)).toBe('waiting_choice');
    } finally { await setCityHour(12); }
    await stillAsked(o, first);
  });

  it('desk reoffer or desk No rider on a desk offer from No rider goes back to No rider; the customer can still answer', async () => {
    const a = await deskOfferOnNoRider();
    expect(await desk(a.o.jobId, 'reoffer', {}, 'Rider stopped answering the phone')).toMatchObject({ ok: true, reason: 'no_rider' });
    await stillAsked(a.o, a.first);
    expect(await tick(a.o.jobId)).toBe('waiting_choice');
    const tok = (await one(`SELECT customer_token FROM public.delivery_job_secrets WHERE job_id = $1`, [a.o.jobId])).customer_token;
    expect(await svc('svc_wdj_customer_tap', [tok, a.o.customer, 'pickup'])).toMatchObject({ ok: true, reply: 'pickup' });

    const b = await deskOfferOnNoRider();
    expect(await desk(b.o.jobId, 'no_rider', {}, 'No rider can take it')).toMatchObject({ ok: true, reason: 'no_rider' });
    await stillAsked(b.o, b.first);
  });

  it('the desk cannot assign an order the shop already sent itself', async () => {
    const o = await released();
    await q(`UPDATE public.delivery_jobs SET released_at = now() - interval '31 minutes' WHERE id = $1`, [o.jobId]);
    expect(await tick(o.jobId)).toBe('no_rider');
    await q(`UPDATE public.orders SET status = 'shipped' WHERE id = $1`, [o.orderId]);
    const r = await poolRider();
    expect(await desk(o.jobId, 'offer', { rider_id: r.id }, 'Rider called the desk')).toMatchObject({ ok: false, reason: 'order_status' });
    expect(await desk(o.jobId, 'confirm_by_phone', { rider_id: r.id }, 'Rider confirmed by phone call')).toMatchObject({ ok: false, reason: 'order_status' });
    expect(await desk(o.jobId, 'courier_booked', COURIER(o.jobId), 'Booked Gokada for the order')).toMatchObject({ ok: false, reason: 'order_status' });
    expect((await job(o.jobId)).status).toBe('no_rider');
  });

  it('a rider job message the sender gave up on opens a desk task', async () => {
    const o = await released();
    const r = await poolRider();
    await acceptedBy(o, r);
    const ob = await one(`SELECT id FROM public.delivery_outbox WHERE job_id = $1 AND kind = 'wd_rider_job' ORDER BY id DESC LIMIT 1`, [o.jobId]);
    await svc('svc_wdj_record_send', [ob.id, null, true]);
    expect(await tasks(o.jobId)).toEqual(['rider_not_told']);
    expect((await job(o.jobId)).status).toBe('accepted');
  });

  it('an accepted "not delivered" claim on a cancelled job holds the rider\'s job pay too', async () => {
    const c = await released();
    const rc = await poolRider();
    await pickedUp(c, rc);
    expect(await desk(c.jobId, 'cancel', { kind: 'door_refused' }, 'Customer refused at the door')).toMatchObject({ ok: true });
    await back(c.jobId, 'goods_back_due_from', '4 hours 1 minute');
    await tick(c.jobId);
    expect(await desk(c.jobId, 'goods_back', {}, 'Goods back at the shop')).toMatchObject({ ok: true, reason: 'goods_back' });
    const e = await one(`SELECT id FROM public.rider_earnings WHERE job_id = $1 AND kind = 'job'`, [c.jobId]);
    const cl = await desk(c.jobId, 'claim_open', { kind: 'not_delivered', reported_by: 'customer' }, 'Customer says the rider never came');
    expect(await desk(c.jobId, 'claim_decide', { claim_id: cl.claim_id, decision: 'accepted' }, 'No proof the rider came'))
      .toMatchObject({ ok: true, reason: 'claim_accepted' });
    expect(await one(`SELECT kind, reason, earning_id FROM public.waaiio_delivery_holds WHERE job_id = $1 AND reason = 'claim_not_delivered'`, [c.jobId]))
      .toEqual({ kind: 'rider_pay', reason: 'claim_not_delivered', earning_id: e.id });
  });
});

describe('routes for a pool job (round 3, PR #1366)', () => {
  const BASE = 'http://localhost';
  const get = (path: string) => new NextRequest(`${BASE}${path}`);
  const post = (path: string, body: Row) =>
    new NextRequest(`${BASE}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  const json = async (res: Response) => ({ status: res.status, body: await res.json() as Row });
  const riderSwitch = (on: boolean) =>
    q(`INSERT INTO public.platform_settings (key, value) VALUES ('rider_dispatch_enabled', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [on ? 'true' : 'false']);
  // Supabase's auth.users has email_confirmed_at; the CI stub does not (the hand-over checks a verified email, S28).
  // The replay database has no Supabase default privileges: service_role reads orders as on Supabase (as slice B does).
  beforeAll(async () => {
    await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
    await q(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relname = 'orders' AND c.relacl IS NULL) THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.orders TO service_role;
      END IF; END $$`);
  });

  it('the step 1 order panel never returns a pool job\'s proof-of-delivery field', async () => {
    await riderSwitch(true);
    const o = await released();
    const r = await poolRider();
    const dc = await pickedUp(o, r);
    expect(dc).toMatch(/^[0-9]{4}$/);
    m.user = { id: o.shop.owner };
    const view = await json(await orderGet(get(`/api/delivery/orders/${o.orderId}?businessId=${o.shop.id}`),
      { params: Promise.resolve({ orderId: o.orderId }) }));
    expect(view.status).toBe(200);
    expect(view.body.job).toMatchObject({ id: o.jobId, status: 'picked_up', source: 'pool_order', deliveryCode: null });
    expect(JSON.stringify(view.body)).not.toContain(`"${dc}"`);
  });

  it('a pool job goes through /api/handover with no staff rider, while the shop-rider switch is off', async () => {
    const o = await released();
    const r = await poolRider();
    await acceptedBy(o, r);
    await riderSwitch(false);
    m.user = { id: o.shop.owner };
    const shops = await json(await handoverGet(get('/api/handover')));
    expect(shops.body).toMatchObject({ enabled: true });
    expect(shops.body.shops.map((x: Row) => x.id)).toContain(o.shop.id);
    const listed = await json(await handoverGet(get(`/api/handover?businessId=${o.shop.id}`)));
    expect(listed.body).toMatchObject({ enabled: true, allowed: true });
    const item = listed.body.jobs.find((x: Row) => x.jobId === o.jobId);
    expect(item).toMatchObject({ riderStaffId: null });
    const code = (await one(`SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1`, [o.jobId])).pickup_code;
    const drains = m.poolDrains;
    const res = await json(await handoverPost(post('/api/handover',
      { businessId: o.shop.id, jobId: o.jobId, riderStaffId: null, version: item.version, code })));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, reason: 'handed_over' });
    expect((await job(o.jobId)).status).toBe('picked_up');
    expect((await one(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [o.orderId])).s).toBe('shipped');
    expect(m.poolDrains).toBe(drains + 1);
    await riderSwitch(true);
  });
});

describe('isolation (AT-28)', () => {
  it('shop B cannot act on shop A\'s Waaiio job, see it or its codes', async () => {
    const o = await released();
    const b = await shop();
    expect(await svc('svc_dispatch_shop_action', [o.jobId, o.orderId, b.id, b.owner, 'ready', null, null, null]))
      .toEqual({ ok: false, reason: 'not_found' });
    expect(await svc('svc_dispatch_shop_action', [o.jobId, null, b.id, b.owner, 'give_to', null, null, null]))
      .toEqual({ ok: false, reason: 'not_found' });
    const j = await job(o.jobId);
    expect((await svc('svc_dispatch_hand_over', [o.jobId, b.id, b.owner, null, j.version, '1234'])).ok).toBe(false);
    for (const t of TABLES) {
      await expect(asRole('authenticated', `SELECT 1 FROM public.${t} LIMIT 1`)).rejects.toThrow(/permission denied/);
    }
  });
});

describe('rollback and re-run (Release Gate V2 §2)', () => {
  it('the rollback removes exactly what M617 adds (refused while a pool job exists); M617 re-applies', async () => {
    const strip = (f: string) => read(f).replace(/^(BEGIN|COMMIT);$/gm, '');
    const shape = `SELECT
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE (n.nspname = 'private' AND p.proname LIKE 'wdj\\_%') OR (n.nspname = 'public' AND p.proname LIKE 'svc\\_wdj\\_%'))::int AS fns,
      (SELECT count(*) FROM pg_proc WHERE proname LIKE 'dispatch\\_%\\_s1')::int AS renamed,
      (SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1::text[]))::int AS tables,
      (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname = 'orders_waaiio_delivery_guard')::int AS guard,
      (SELECT pg_get_constraintdef(oid) LIKE '%pool_order%' FROM pg_constraint WHERE conname = 'delivery_jobs_source_check') AS pool,
      (SELECT count(*) FROM information_schema.columns WHERE table_name = 'waaiio_delivery_refunds' AND column_name IN ('origin', 'job_id'))::int AS cols`;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const [live] = (await c.query(shape, [TABLES])).rows;
      expect(live).toMatchObject({ renamed: 4, tables: 6, guard: 1, pool: true, cols: 2 });
      await expect(c.query(`SAVEPOINT rb; ${strip('docs/ops/617-waaiio-delivery-desk-rollback.sql')}`)).rejects.toThrow(/pool jobs exist/);
      await c.query('ROLLBACK TO SAVEPOINT rb');
      await c.query(`SET LOCAL session_replication_role = replica`);
      for (const t of ['waaiio_delivery_holds', 'waaiio_delivery_couriers', 'waaiio_delivery_claims', 'waaiio_delivery_desk_tasks',
        'waaiio_delivery_job_events', 'waaiio_delivery_jobs']) await c.query(`DELETE FROM public.${t}`);
      await c.query(`DELETE FROM public.rider_earnings WHERE job_id IN (SELECT id FROM public.delivery_jobs WHERE source = 'pool_order')`);
      await c.query(`DELETE FROM public.waaiio_delivery_refunds WHERE origin = 'automatic'`);
      for (const t of ['delivery_message_refs', 'delivery_outbox', 'delivery_offers', 'delivery_job_secrets', 'delivery_job_events']) {
        await c.query(`DELETE FROM public.${t} WHERE job_id IN (SELECT id FROM public.delivery_jobs WHERE source = 'pool_order')`);
      }
      await c.query(`DELETE FROM public.delivery_jobs WHERE source = 'pool_order'`);
      await c.query(`DELETE FROM public.admin_step_up_authorizations WHERE action_type = 'delivery_desk_action'`);
      await c.query(`SET LOCAL session_replication_role = origin`);
      await c.query(strip('docs/ops/617-waaiio-delivery-desk-rollback.sql'));
      expect((await c.query(shape, [TABLES])).rows[0]).toEqual({ fns: 0, renamed: 0, tables: 0, guard: 0, pool: false, cols: 0 });
      await c.query(strip('supabase/migrations/617_waaiio_delivery_desk.sql'));
      expect((await c.query(shape, [TABLES])).rows[0]).toEqual(live);
      await c.query(strip('supabase/migrations/617_waaiio_delivery_desk.sql'));
      expect((await c.query(shape, [TABLES])).rows[0]).toEqual(live);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
