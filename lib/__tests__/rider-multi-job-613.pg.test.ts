/**
 * M613 rider multi-job, on real PostgreSQL (disposable; CI: the "Rider multi-job M613" step).
 *
 *   window    a job waiting for a code before M613 still takes its code after it (old WhatsApp and old web calls)
 *   catalog   max_jobs default and range, the unique index replaced, one delivery-code function of each name,
 *             definer attributes and grants, riders still deny-all
 *   max       at the default max 1 today's results; max 3 holds 3 and never 4; lowering keeps jobs (Q4)
 *   offers    offered only under the max, across shops (F7); withdrawn only at the max (F9); one-by-one asks
 *             riders carrying fewer jobs first (Q9)
 *   races     two Accepts, Accept against Give, WhatsApp against web, on separate connections (F10)
 *   give      at the max refused, the job given not counted, a re-give to its holder never refused (F24)
 *   codes     each job keeps its own codes; a typed code goes only to the job last tapped Delivered, on the
 *             number it was typed on; never a guess (F13-F16, S4)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M613 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
type Row = Record<string, any>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];

async function asService<T = Row>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const svc = async (fn: string, args: unknown[]) =>
  (await asService<{ r: any }>(`SELECT public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, args))[0].r;
/** The new call, with a job id (or null). */
const codeFor = (phone: string | null, ch: string | null, web: string | null, code: string, jobId: string | null = null) =>
  svc('svc_dispatch_delivery_code', [phone, ch, web, code, jobId]);
/** The call the current app makes (four arguments), which must keep working (S10). */
const oldCode = (phone: string | null, ch: string | null, web: string | null, code: string) =>
  svc('svc_dispatch_delivery_code', [phone, ch, web, code]);

const hash = () => randomBytes(24).toString('hex');
let serial = 0;
const nextPhone = () => `2347${String(Date.now() % 1e5).padStart(5, '0')}${String(serial++).padStart(4, '0')}`;
/** Waaiio's shared number. */
const CH = randomUUID();
/** Another number (a shop's own number in the code tests). */
const CH2 = randomUUID();

type Shop = { id: string; owner: string };
async function shop(o: { mode?: string } = {}): Promise<Shop> {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())', [owner, `${owner}@m613.test`]);
  await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'M613', 'Test', $2) ON CONFLICT (id) DO NOTHING`,
    [owner, `${owner}@m613.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method,
      subscription_tier, payout_mode)
    VALUES ($1, 'm613 shop', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', 'active', 'transfer', 'growth', 'platform_managed')`,
    [id, `m613-${id}`, owner]);
  expect(await svc('svc_delivery_settings_set', [id, owner, true, 0, 10, o.mode ?? 'all'])).toEqual({ ok: true });
  return { id, owner };
}

type Rider = { phone: string; staffId: string; riderId: string };
async function addRider(s: Shop, name = 'Ade', phone = nextPhone(), ch = CH): Promise<Rider> {
  const code = hash();
  const r = await svc('svc_rider_link_create', [s.id, s.owner, name, phone, 'dashboard', code, `ph-${phone}`]);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  const a = await svc('svc_rider_invite_respond', [null, code, phone, ch, null, null, 'accept', `ph-${phone}`]);
  expect(a.reply).toBe('joined');
  return { phone, staffId: r.staff_id, riderId: r.rider_id };
}
const onDuty = (r: Rider, shops: string[], ch = CH) => svc('svc_rider_clock_in', [r.phone, ch, shops]);
const setMax = (r: Rider, n: number) => q('UPDATE public.riders SET max_jobs = $2 WHERE id = $1', [r.riderId, n]);

async function order(s: Shop) {
  const id = randomUUID();
  await q(`INSERT INTO public.orders (id, business_id, user_id, reference_code, status, total_amount, delivery_address, delivery_phone)
    VALUES ($1, $2, $3, $4, 'pending', 1000, '12 Road', '+2348000000000')`, [id, s.id, s.owner, `OR-${id.slice(0, 8)}`]);
  await q(`INSERT INTO public.order_stock_applications (order_id, reservation_class) VALUES ($1, 'committed')`, [id]);
  await q(`INSERT INTO public.payments (business_id, order_id, amount, currency, status, gateway_reference, gateway)
    VALUES ($1, $2, 1000, 'NGN', 'success', $3, 'paystack')`, [s.id, id, `p-${randomUUID()}`]);
  await q(`UPDATE public.orders SET status = 'ready' WHERE id = $1`, [id]);
  return id;
}
const reconcile = (orderId: string) => svc('svc_dispatch_reconcile', [orderId]);
const jobOf = async (orderId: string) => (await q('SELECT * FROM public.delivery_jobs WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1', [orderId]))[0];
const job = async (jobId: string) => (await q('SELECT * FROM public.delivery_jobs WHERE id = $1', [jobId]))[0];
const secrets = async (jobId: string) => (await q('SELECT * FROM public.delivery_job_secrets WHERE job_id = $1', [jobId]))[0];
const offers = (jobId: string) => q('SELECT * FROM public.delivery_offers WHERE job_id = $1 ORDER BY created_at, id', [jobId]);
const live = async (r: Rider) => (await q(`SELECT count(*)::int AS n FROM public.delivery_jobs WHERE rider_id = $1
  AND status IN ('accepted','picked_up','awaiting_code')`, [r.riderId]))[0].n as number;
const pointer = async (r: Rider) => (await q('SELECT code_job_id FROM public.riders WHERE id = $1', [r.riderId]))[0].code_job_id as string | null;

async function sendOffers(jobId: string) {
  const out = new Map<string, { token: string; ctx: string }>();
  for (const f of await offers(jobId)) {
    if (f.status !== 'offered') continue;
    const ctx = `wamid.${randomUUID()}`;
    await svc('svc_dispatch_record_send', ['rider_offer', jobId, f.id, f.rider_phone, ctx, false]);
    out.set(f.rider_phone, { token: f.offer_token, ctx });
  }
  return out;
}
async function jobMessage(jobId: string, phone: string) {
  const ctx = `wamid.${randomUUID()}`;
  await svc('svc_dispatch_record_send', ['rider_job', jobId, null, phone, ctx, false]);
  return ctx;
}
const act = (token: string, phone: string, action: string, ctx: string, ch = CH) =>
  svc('svc_dispatch_rider_action', [token, phone, ch, null, action, ctx]);

/** A released job with its offers sent; `mine` is the rider's own offer, if they got one. */
async function offered(s: Shop, r: Rider) {
  const o = await order(s);
  expect(await reconcile(o)).toBe('release:released');
  const j = await jobOf(o);
  const mine = (await sendOffers(j.id)).get(r.phone);
  return { orderId: o, jobId: j.id, mine };
}
async function accepted(s: Shop, r: Rider, ch = CH) {
  const x = await offered(s, r);
  expect(x.mine, 'the rider got an offer').toBeTruthy();
  expect((await act(x.mine!.token, r.phone, 'accept', x.mine!.ctx, ch)).reply).toBe('accepted');
  return { orderId: x.orderId, jobId: x.jobId, token: x.mine!.token };
}
/** Accepted and handed over (picked up); `ctx` is a job message a Delivered tap can answer. */
async function pickedUp(s: Shop, r: Rider, ch = CH) {
  const a = await accepted(s, r, ch);
  const j = await job(a.jobId);
  expect((await svc('svc_dispatch_hand_over', [a.jobId, s.id, s.owner, r.staffId, j.version, (await secrets(a.jobId)).pickup_code])).ok).toBe(true);
  return { ...a, ctx: await jobMessage(a.jobId, r.phone) };
}
const delivered = (p: { token: string; ctx: string }, r: Rider, ch = CH) => act(p.token, r.phone, 'delivered', p.ctx, ch);
async function webSession(r: { riderId: string; phone: string }) {
  const [s] = await q(`INSERT INTO public.rider_web_sessions (rider_id, rider_phone, token_hash, expires_at)
    VALUES ($1, $2, $3, now() + interval '1 hour') RETURNING id`, [r.riderId, r.phone, hash()]);
  return s.id as string;
}
const strip = (f: string) => readFileSync(join(process.cwd(), f), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 30 });
  await q('SELECT 1');
  await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
  await q(`UPDATE public.platform_settings SET value = 'true'::jsonb WHERE key = 'rider_dispatch_enabled'`);
  await q(`INSERT INTO public.whatsapp_channels (id, business_id, channel_type, phone_number, is_active, connection_status, country_code, connection_method)
    VALUES ($1, NULL, 'shared', '+2348098765413', false, 'active', 'NG', 'shared') ON CONFLICT (id) DO NOTHING`, [CH]);
});
afterAll(async () => { await pool?.end(); });

// First: it rolls M613 back and forward again, which needs every rider at one live job at most (a fresh database).
describe('migration window (S10, S1i)', () => {
  it('a job waiting for a code before M613 takes its code after it: old WhatsApp call and old web call; never tap_delivered', async () => {
    // M617 (Waaiio Delivery desk) wraps M613's functions and M618 is built on M617: rolled back first (M618, M617),
    // re-applied after M613 (M617, M618).
    await q(strip('docs/ops/618-waaiio-delivery-alerts-stops-rollback.sql'));
    await q(strip('docs/ops/617-waaiio-delivery-desk-rollback.sql'));
    await q(strip('docs/ops/613-rider-multi-job-rollback.sql'));
    try {
      const s = await shop();
      const r1 = await addRider(s), r2 = await addRider(s);
      await onDuty(r1, [s.id]); await onDuty(r2, [s.id]);
      const p1 = await pickedUp(s, r1), p2 = await pickedUp(s, r2);
      expect((await delivered(p1, r1)).reply).toBe('code_prompt');
      expect((await delivered(p2, r2)).reply).toBe('code_prompt');
    } finally {
      await q(strip('supabase/migrations/613_rider_multi_job.sql'));
      await q(strip('supabase/migrations/617_waaiio_delivery_desk.sql'));
      await q(strip('supabase/migrations/618_waaiio_delivery_alerts_stops.sql'));
    }
    // Both riders point at their waiting job (backfill); the codes go through as today.
    const waiting = await q(`SELECT j.id, j.rider_id, j.rider_phone, r.code_job_id FROM public.delivery_jobs j
      JOIN public.riders r ON r.id = j.rider_id WHERE j.status = 'awaiting_code' ORDER BY j.id`);
    expect(waiting).toHaveLength(2);
    for (const w of waiting) expect(w.code_job_id).toBe(w.id);
    const [a, b] = waiting;
    expect(await oldCode(a.rider_phone, CH, null, (await secrets(a.id)).delivery_code)).toMatchObject({ ok: true, reply: 'delivered', job_id: a.id });
    const web = await webSession({ riderId: b.rider_id, phone: b.rider_phone });
    expect(await oldCode(null, null, web, (await secrets(b.id)).delivery_code)).toMatchObject({ ok: true, reply: 'delivered', job_id: b.id });
  });

  it('the backfill points only riders who have a job waiting for a code', async () => {
    const s = await shop();
    const waiting = await addRider(s), holding = await addRider(s), idle = await addRider(s);
    await onDuty(waiting, [s.id]); await onDuty(holding, [s.id]); await onDuty(idle, [s.id]);
    const p = await pickedUp(s, waiting);
    await accepted(s, holding);
    // Clear every pointer, as before M613, and run the backfill again by re-applying the file.
    await q(`UPDATE public.delivery_jobs SET status = 'awaiting_code' WHERE id = $1`, [p.jobId]);
    await q('UPDATE public.riders SET code_job_id = NULL');
    // Re-running M613 restates two functions M617 wraps: M617 is re-applied after it. M617 refuses to re-run over
    // M618's step-up list, so M618 is rolled back first and re-applied last.
    await q(strip('docs/ops/618-waaiio-delivery-alerts-stops-rollback.sql'));
    await q(strip('supabase/migrations/613_rider_multi_job.sql'));
    await q(strip('supabase/migrations/617_waaiio_delivery_desk.sql'));
    await q(strip('supabase/migrations/618_waaiio_delivery_alerts_stops.sql'));
    expect(await pointer(waiting)).toBe(p.jobId);
    expect(await pointer(holding)).toBeNull();
    expect(await pointer(idle)).toBeNull();
  });
});

describe('catalog (S1, S9)', () => {
  it('max_jobs 1..10 default 1; unique index replaced; code_job_id indexed; riders still deny-all', async () => {
    const [c] = await q(`SELECT column_default, is_nullable, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'riders' AND column_name = 'max_jobs'`);
    expect(c).toEqual({ column_default: '1', is_nullable: 'NO', data_type: 'smallint' });
    const s = await shop(); const r = await addRider(s);
    await expect(q('UPDATE public.riders SET max_jobs = 0 WHERE id = $1', [r.riderId])).rejects.toMatchObject({ code: '23514' });
    await expect(q('UPDATE public.riders SET max_jobs = 11 WHERE id = $1', [r.riderId])).rejects.toMatchObject({ code: '23514' });
    const idx = await q(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
      AND indexname IN ('delivery_jobs_one_live_per_rider', 'delivery_jobs_live_by_rider', 'riders_code_job_id_idx')`);
    expect(idx.map((i) => i.indexname).sort()).toEqual(['delivery_jobs_live_by_rider', 'riders_code_job_id_idx']);
    expect(idx.find((i) => i.indexname === 'delivery_jobs_live_by_rider')!.indexdef).not.toMatch(/UNIQUE/);
    const [fk] = await q(`SELECT pg_get_constraintdef(c.oid) AS d FROM pg_constraint c JOIN pg_attribute a
      ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.conrelid = 'public.riders'::regclass AND c.contype = 'f' AND a.attname = 'code_job_id'`);
    expect(fk.d).toBe('FOREIGN KEY (code_job_id) REFERENCES delivery_jobs(id) ON DELETE SET NULL');
    const [rls] = await q(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.riders'::regclass`);
    expect(rls.relrowsecurity).toBe(true);
    const grants = await q(`SELECT grantee FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'riders'
      AND grantee IN ('anon', 'authenticated', 'PUBLIC')`);
    expect(grants).toEqual([]);
    expect((await q(`SELECT has_column_privilege('authenticated', 'public.riders', 'max_jobs', 'SELECT') AS v`))[0].v).toBe(false);
  });

  it('every replaced and new function keeps its attributes and grants; one delivery-code function of each name', async () => {
    const fns = await q(`SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig,
        n.nspname, p.prosecdef, p.proconfig, p.provolatile,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc,
        EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public_exec
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'private' AND p.proname IN ('dispatch_top_up_offers', 'dispatch_rider_action', 'dispatch_delivery_code',
               'dispatch_withdraw_other_offers', 'dispatch_shop_action', 'rider_clock_in', 'rider_clock_out', 'rider_set_max_jobs'))
         OR (n.nspname = 'public' AND p.proname IN ('svc_dispatch_delivery_code', 'svc_rider_set_max_jobs'))`);
    expect(fns.map((f) => f.sig.replace(/\s+/g, ' ')).sort()).toEqual([
      'private.dispatch_delivery_code(p_phone text, p_channel_id uuid, p_web_session_id uuid, p_code text, p_job_id uuid)',
      'private.dispatch_rider_action(p_offer_token uuid, p_phone text, p_channel_id uuid, p_web_session_id uuid, p_action text, p_context_message_id text)',
      'private.dispatch_shop_action(p_job_id uuid, p_order_id uuid, p_business_id uuid, p_actor_user_id uuid, p_action text, p_staff_id uuid, p_minutes integer, p_channel_id uuid)',
      'private.dispatch_top_up_offers(p_job_id uuid)',
      'private.dispatch_withdraw_other_offers(p_rider_id uuid)',
      'private.rider_clock_in(p_phone text, p_channel_id uuid, p_business_ids uuid[])',
      'private.rider_clock_out(p_phone text, p_channel_id uuid, p_business_id uuid)',
      'private.rider_set_max_jobs(p_phone text, p_channel_id uuid, p_web_session_id uuid, p_max integer)',
      'public.svc_dispatch_delivery_code(p_phone text, p_channel_id uuid, p_web_session_id uuid, p_code text, p_job_id uuid)',
      'public.svc_rider_set_max_jobs(p_phone text, p_channel_id uuid, p_web_session_id uuid, p_max integer)',
    ].sort());
    for (const f of fns) {
      expect(f.anon || f.auth || f.public_exec, f.sig).toBe(false);
      expect(f.svc, f.sig).toBe(true);
      expect(f.provolatile, f.sig).toBe('v');
      if (f.nspname === 'private') {
        expect(f.prosecdef, f.sig).toBe(true);
        expect(f.proconfig, f.sig).toEqual(['search_path=""']);
      } else {
        expect(f.prosecdef, f.sig).toBe(false);
      }
    }
  });
});

describe('the rider\'s max (F1, F4, F8, S10)', () => {
  it('at the default max 1: busy, other offers withdrawn, no new offer, live_job and live_jobs', async () => {
    const a = await shop(), b = await shop();
    const phone = nextPhone();
    const ra = await addRider(a, 'Kemi', phone); await addRider(b, 'Kemi', phone);
    expect((await q('SELECT max_jobs FROM public.riders WHERE id = $1', [ra.riderId]))[0].max_jobs).toBe(1);
    await onDuty(ra, [a.id, b.id]);
    const xb = await offered(b, ra);
    const xa = await accepted(a, ra);
    expect(await svc('svc_dispatch_withdraw_other_offers', [ra.riderId])).toBe(1);
    expect((await offers(xb.jobId)).map((f) => f.status)).toEqual(['expired']);
    expect((await offered(a, ra)).mine).toBeUndefined(); // full: no new offer
    const out = await svc('svc_rider_clock_out', [phone, CH, null]);
    expect(out.live_job).toBe(xa.jobId);
    expect(out.live_jobs).toEqual([xa.jobId]);
    // Accept on an offer made before the rider was full: busy, with the counts the reply needs; the job stays open.
    const s2 = await shop(); const r2 = await addRider(s2); await onDuty(r2, [s2.id]);
    const o1 = await offered(s2, r2), o2 = await offered(s2, r2);
    expect((await act(o1.mine!.token, r2.phone, 'accept', o1.mine!.ctx)).reply).toBe('accepted');
    expect(await act(o2.mine!.token, r2.phone, 'accept', o2.mine!.ctx)).toMatchObject({ ok: false, reply: 'busy', held: 1, max_jobs: 1 });
    expect((await offers(o2.jobId)).find((f) => f.rider_phone === r2.phone)!.status).toBe('expired');
    expect((await job(o2.jobId)).status).toBe('offered');
  });

  it('max 3: three jobs held, never four; lowering to 1 keeps all three and offers nothing until under it (Q4)', async () => {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
    await setMax(r, 3);
    const x = [];
    for (let i = 0; i < 4; i++) x.push(await offered(s, r));
    const res = [];
    for (const o of x) res.push((await act(o.mine!.token, r.phone, 'accept', o.mine!.ctx)).reply);
    expect(res).toEqual(['accepted', 'accepted', 'accepted', 'busy']);
    expect(await live(r)).toBe(3);
    await setMax(r, 1);
    expect(await live(r)).toBe(3);
    expect((await offered(s, r)).mine).toBeUndefined();
    const out = await svc('svc_rider_clock_in', [r.phone, CH, [s.id]]);
    expect([...out.live_jobs].sort()).toEqual(x.slice(0, 3).map((o) => o.jobId).sort());
  });
});

describe('offers (F7, F9, Q9)', () => {
  it('offered while under the max, counting both shops; none at the max', async () => {
    const a = await shop(), b = await shop();
    const phone = nextPhone();
    const ra = await addRider(a, 'Bayo', phone); await addRider(b, 'Bayo', phone);
    await onDuty(ra, [a.id, b.id]);
    await setMax(ra, 2);
    await accepted(a, ra);
    const xb = await offered(b, ra);
    expect(xb.mine).toBeTruthy(); // 1 of 2
    expect((await act(xb.mine!.token, phone, 'accept', xb.mine!.ctx)).reply).toBe('accepted');
    expect((await offered(a, ra)).mine).toBeUndefined(); // 2 of 2
    expect((await offered(b, ra)).mine).toBeUndefined();
  });

  it('other offers stay while under the max and are withdrawn at it, and not sent again', async () => {
    const a = await shop(), b = await shop();
    const phone = nextPhone();
    const ra = await addRider(a, 'Ngozi', phone); await addRider(b, 'Ngozi', phone);
    await onDuty(ra, [a.id, b.id]);
    await setMax(ra, 2);
    const xb = await offered(b, ra);
    await accepted(a, ra);
    expect(await svc('svc_dispatch_withdraw_other_offers', [ra.riderId])).toBe(0);
    expect((await offers(xb.jobId)).map((f) => f.status)).toEqual(['offered']);
    await accepted(a, ra);
    expect(await svc('svc_dispatch_withdraw_other_offers', [ra.riderId])).toBe(1);
    expect((await offers(xb.jobId)).map((f) => f.status)).toEqual(['expired']);
    await setMax(ra, 3);
    await svc('svc_dispatch_tick_job', [xb.jobId]);
    expect((await offers(xb.jobId)).filter((f) => f.rider_phone === phone).map((f) => f.status)).toEqual(['expired']);
  });

  it('one by one: the rider carrying fewer jobs is asked first (Q9 = A)', async () => {
    const s = await shop({ mode: 'sequential' });
    const busy = await addRider(s, 'Busy'), idle = await addRider(s, 'Idle');
    await setMax(busy, 2);
    await onDuty(busy, [s.id]);
    // The busy rider has waited longest (today's order would ask them first) and holds one job from another shop.
    await q(`UPDATE public.rider_shifts SET started_at = now() - interval '2 hours' WHERE staff_id = $1 AND ended_at IS NULL`, [busy.staffId]);
    const other = await shop();
    const tie = await addRider(other, 'Busy', busy.phone); await onDuty(tie, [other.id]);
    await accepted(other, tie);
    await onDuty(idle, [s.id]);
    const x = await offered(s, idle);
    expect((await offers(x.jobId)).map((f) => f.rider_phone)).toEqual([idle.phone]);
  });
});

describe('two claims at once (F10, S2)', () => {
  it('max 1, two Accepts on two connections: one wins', async () => {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
    const x = await offered(s, r), y = await offered(s, r);
    const res = await Promise.all([act(x.mine!.token, r.phone, 'accept', x.mine!.ctx), act(y.mine!.token, r.phone, 'accept', y.mine!.ctx)]);
    expect(res.map((v) => v.reply).sort()).toEqual(['accepted', 'busy']);
    expect(await live(r)).toBe(1);
  });

  it('max 2 with one held, two Accepts at once: one wins', async () => {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
    await setMax(r, 2);
    await accepted(s, r);
    const x = await offered(s, r), y = await offered(s, r);
    const res = await Promise.all([act(x.mine!.token, r.phone, 'accept', x.mine!.ctx), act(y.mine!.token, r.phone, 'accept', y.mine!.ctx)]);
    expect(res.map((v) => v.reply).sort()).toEqual(['accepted', 'busy']);
    expect(await live(r)).toBe(2);
  });

  it('Accept on one job and Give of another to the same rider at once: never above the max', async () => {
    for (let i = 0; i < 5; i++) {
      const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
      const x = await offered(s, r);
      const o2 = await order(s); await reconcile(o2); const j2 = await jobOf(o2);
      const [acc, give] = await Promise.all([act(x.mine!.token, r.phone, 'accept', x.mine!.ctx),
        svc('svc_dispatch_shop_action', [j2.id, null, s.id, s.owner, 'give_to', r.staffId, null, CH])]);
      expect([acc.reply === 'accepted', give.reason === 'given'].filter(Boolean)).toHaveLength(1);
      expect(await live(r)).toBe(1);
    }
  });

  /**
   * Forced overlap (reviewer A P2-2): a second connection holds the rider row, both calls start and are seen
   * waiting on it, then it is released. Without the rider lock in Accept/Give the two calls never wait here, so
   * the wait check fails; and if they did run together each would count zero held and both would win.
   */
  async function overlapOnRider(riderId: string, calls: () => Array<Promise<any>>) {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM public.riders WHERE id = $1 FOR NO KEY UPDATE', [riderId]);
      const running = calls();
      let waiting = 0;
      for (let i = 0; i < 250 && waiting < 2; i++) {
        const [w] = await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'
          AND (query LIKE 'SELECT public.svc_dispatch_rider_action(%' OR query LIKE 'SELECT public.svc_dispatch_shop_action(%')`);
        waiting = w.n;
        if (waiting < 2) await new Promise((res) => setTimeout(res, 20));
      }
      expect(waiting, 'both calls wait on the rider row').toBe(2);
      await holder.query('COMMIT');
      return await Promise.all(running);
    } finally { holder.release(); }
  }

  it('forced overlap, Accept vs Accept at max 1: both wait on the rider row, one wins', async () => {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
    const x = await offered(s, r), y = await offered(s, r);
    const res = await overlapOnRider(r.riderId, () => [act(x.mine!.token, r.phone, 'accept', x.mine!.ctx),
      act(y.mine!.token, r.phone, 'accept', y.mine!.ctx)]);
    expect(res.map((v) => v.reply).sort()).toEqual(['accepted', 'busy']);
    expect(await live(r)).toBe(1);
  });

  it('forced overlap, Accept vs Give to at max 1: both wait on the rider row, one wins', async () => {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
    const x = await offered(s, r);
    const o2 = await order(s); await reconcile(o2); const j2 = await jobOf(o2);
    const [acc, give] = await overlapOnRider(r.riderId, () => [act(x.mine!.token, r.phone, 'accept', x.mine!.ctx),
      svc('svc_dispatch_shop_action', [j2.id, null, s.id, s.owner, 'give_to', r.staffId, null, CH])]);
    expect([acc.reply === 'accepted', give.reason === 'given'].filter(Boolean)).toHaveLength(1);
    expect(await live(r)).toBe(1);
  });

  it('WhatsApp and web Accept at once: one wins', async () => {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
    const web = await webSession(r);
    const x = await offered(s, r), y = await offered(s, r);
    const res = await Promise.all([act(x.mine!.token, r.phone, 'accept', x.mine!.ctx),
      svc('svc_dispatch_rider_action', [y.mine!.token, null, null, web, 'accept', null])]);
    expect(res.map((v) => v.reply).sort()).toEqual(['accepted', 'busy']);
    expect(await live(r)).toBe(1);
  });
});

describe('Give to a full rider (F24, Q2 = A)', () => {
  it('refused at the max; the job given is not counted; a re-give to its holder is never refused', async () => {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
    const held = await accepted(s, r);
    const o2 = await order(s); await reconcile(o2); const j2 = await jobOf(o2);
    expect(await svc('svc_dispatch_shop_action', [j2.id, null, s.id, s.owner, 'give_to', r.staffId, null, CH]))
      .toEqual({ ok: false, reason: 'rider_busy' });
    expect((await svc('svc_dispatch_shop_action', [held.jobId, null, s.id, s.owner, 'give_to', r.staffId, null, CH])).reason).toBe('given');
    await setMax(r, 2);
    expect((await svc('svc_dispatch_shop_action', [j2.id, null, s.id, s.owner, 'give_to', r.staffId, null, CH])).reason).toBe('given');
    expect(await live(r)).toBe(2);
    // The rider lowers their max below what they hold: re-giving a job they already hold adds no job, so it is
    // still given (F24); a new job is refused.
    await setMax(r, 1);
    expect((await svc('svc_dispatch_shop_action', [j2.id, null, s.id, s.owner, 'give_to', r.staffId, null, CH])).reason).toBe('given');
    expect((await svc('svc_dispatch_shop_action', [held.jobId, null, s.id, s.owner, 'give_to', r.staffId, null, CH])).reason).toBe('given');
    const o3 = await order(s); await reconcile(o3); const j3 = await jobOf(o3);
    expect(await svc('svc_dispatch_shop_action', [j3.id, null, s.id, s.owner, 'give_to', r.staffId, null, CH]))
      .toEqual({ ok: false, reason: 'rider_busy' });
    expect(await live(r)).toBe(2);
  });
});

describe('codes per job (F13-F16, S4)', () => {
  async function twoWaiting() {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
    await setMax(r, 3);
    const A = await pickedUp(s, r), B = await pickedUp(s, r);
    return { s, r, A, B };
  }

  it('A\'s pickup code never hands over B; A\'s delivery code never closes B', async () => {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]); await setMax(r, 2);
    const A = await accepted(s, r), B = await accepted(s, r);
    const pickA = (await secrets(A.jobId)).pickup_code, pickB = (await secrets(B.jobId)).pickup_code;
    if (pickA !== pickB) {
      expect((await svc('svc_dispatch_hand_over', [B.jobId, s.id, s.owner, r.staffId, (await job(B.jobId)).version, pickA])).ok).toBe(false);
    }
    expect((await svc('svc_dispatch_hand_over', [A.jobId, s.id, s.owner, r.staffId, (await job(A.jobId)).version, pickA])).ok).toBe(true);
    expect((await svc('svc_dispatch_hand_over', [B.jobId, s.id, s.owner, r.staffId, (await job(B.jobId)).version, pickB])).ok).toBe(true);
    const ctxB = await jobMessage(B.jobId, r.phone);
    expect((await delivered({ token: B.token, ctx: ctxB }, r)).reply).toBe('code_prompt');
    const codeA = (await secrets(A.jobId)).delivery_code, codeB = (await secrets(B.jobId)).delivery_code;
    if (codeA !== codeB) expect(await codeFor(r.phone, CH, null, codeA)).toMatchObject({ reply: 'code_wrong', job_id: B.jobId });
    expect((await job(A.jobId)).status).toBe('picked_up');
    expect(await codeFor(r.phone, CH, null, codeB)).toMatchObject({ reply: 'delivered', job_id: B.jobId });
    expect((await job(A.jobId)).status).toBe('picked_up');
  });

  it('Delivered on A then B: the code goes to B; A keeps its own window; Delivered on A again moves it back', async () => {
    const { r, A, B } = await twoWaiting();
    expect(await delivered(A, r)).toMatchObject({ reply: 'code_prompt', job_id: A.jobId });
    expect(await delivered(B, r)).toMatchObject({ reply: 'code_prompt', job_id: B.jobId });
    expect(await pointer(r)).toBe(B.jobId);
    const codeA = (await secrets(A.jobId)).delivery_code;
    expect((await codeFor(r.phone, CH, null, codeA)).job_id).toBe(B.jobId); // checked against B only
    expect((await secrets(A.jobId)).code_attempts).toBe(0);
    expect((await job(A.jobId)).status).toBe('awaiting_code');
    expect(await delivered(A, r)).toMatchObject({ reply: 'code_prompt', job_id: A.jobId }); // re-tap on a waiting job
    expect(await codeFor(r.phone, CH, null, codeA)).toMatchObject({ reply: 'delivered', job_id: A.jobId });
  });

  it('B\'s window runs out: code_time_up for B, then tap_delivered; no try counted against A', async () => {
    const { r, A, B } = await twoWaiting();
    await delivered(A, r); await delivered(B, r);
    await q(`UPDATE public.delivery_job_secrets SET awaiting_code_until = now() - interval '1 second' WHERE job_id = $1`, [B.jobId]);
    const codeB = (await secrets(B.jobId)).delivery_code;
    expect(await codeFor(r.phone, CH, null, codeB)).toMatchObject({ reply: 'code_time_up', job_id: B.jobId });
    expect(await codeFor(r.phone, CH, null, codeB)).toMatchObject({ ok: false, reply: 'tap_delivered' });
    expect((await secrets(A.jobId)).code_attempts).toBe(0);
    expect((await job(A.jobId)).status).toBe('awaiting_code');
  });

  it('B closes while A waits: tap_delivered; Delivered on A again takes A\'s code', async () => {
    const { s, r, A, B } = await twoWaiting();
    await delivered(A, r); await delivered(B, r);
    expect((await svc('svc_dispatch_shop_action', [B.jobId, null, s.id, s.owner, 'mark_delivered', null, null, null])).ok).toBe(true);
    const codeA = (await secrets(A.jobId)).delivery_code;
    expect(await codeFor(r.phone, CH, null, codeA)).toEqual({ ok: false, reply: 'tap_delivered', business_id: s.id });
    expect((await secrets(A.jobId)).code_attempts).toBe(0);
    await delivered(A, r);
    expect(await codeFor(r.phone, CH, null, codeA)).toMatchObject({ reply: 'delivered', job_id: A.jobId });
  });

  it('own numbers: a code typed on shop A\'s number is never checked against shop B\'s waiting job', async () => {
    const a = await shop(), b = await shop();
    const phone = nextPhone();
    const ra = await addRider(a, 'Femi', phone, CH2), rb = await addRider(b, 'Femi', phone, CH);
    await setMax(ra, 2);
    await onDuty(ra, [a.id], CH2); await onDuty(rb, [b.id], CH);
    const B = await pickedUp(b, rb, CH);
    await delivered(B, rb, CH);
    const codeB = (await secrets(B.jobId)).delivery_code;
    expect(await codeFor(phone, CH2, null, codeB)).toEqual({ ok: false, reply: 'not_awaiting' });
    expect((await secrets(B.jobId)).code_attempts).toBe(0);
    // With shop A's job also waiting, the reply on A's number is about A's job only.
    const A = await pickedUp(a, ra, CH2);
    expect((await delivered(A, ra, CH2)).reply).toBe('code_prompt');
    await delivered(B, rb, CH); // the pointer is now B's, on the other number
    expect(await codeFor(phone, CH2, null, codeB)).toEqual({ ok: false, reply: 'tap_delivered', business_id: a.id });
    expect((await secrets(B.jobId)).code_attempts).toBe(0);
    expect((await secrets(A.jobId)).code_attempts).toBe(0);
  });

  it('the pointer moves between the read and the lock: tap_delivered, nothing counted, no deadlock', async () => {
    const { s, r, A, B } = await twoWaiting();
    await delivered(B, r); await delivered(A, r);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM public.orders WHERE id = $1 FOR UPDATE', [A.orderId]);
      const codeA = (await secrets(A.jobId)).delivery_code;
      const typed = codeFor(r.phone, CH, null, codeA); // reads the pointer (A), then waits for A's order
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        const [w] = await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'
          AND query LIKE 'SELECT public.svc_dispatch_delivery_code(%'`);
        waiting = w.n > 0;
        if (!waiting) await new Promise((res) => setTimeout(res, 20));
      }
      expect(waiting).toBe(true);
      expect((await delivered(B, r)).reply).toBe('code_prompt'); // B: its own order and job, then the rider row
      await holder.query('COMMIT');
      expect(await typed).toEqual({ ok: false, reply: 'tap_delivered', business_id: s.id });
    } finally { holder.release(); }
    expect((await secrets(A.jobId)).code_attempts).toBe(0);
    expect((await secrets(B.jobId)).code_attempts).toBe(0);
  });

  it('Delivered on A and B at the same moment finishes with no deadlock', async () => {
    for (let i = 0; i < 5; i++) {
      const { r, A, B } = await twoWaiting();
      const res = await Promise.all([delivered(A, r), delivered(B, r)]);
      expect(res.map((v) => v.reply)).toEqual(['code_prompt', 'code_prompt']);
      expect([A.jobId, B.jobId]).toContain(await pointer(r));
    }
  });

  it('a code with a job id checks that job only; the database also accepts none (pointer rule)', async () => {
    const { r, A, B } = await twoWaiting();
    await delivered(A, r); await delivered(B, r);
    const web = await webSession(r);
    const codeA = (await secrets(A.jobId)).delivery_code, codeB = (await secrets(B.jobId)).delivery_code;
    if (codeA !== codeB) {
      expect(await codeFor(null, null, web, codeB, A.jobId)).toMatchObject({ reply: 'code_wrong', job_id: A.jobId });
      expect((await secrets(B.jobId)).code_attempts).toBe(0);
    }
    expect(await codeFor(null, null, web, codeA, A.jobId)).toMatchObject({ reply: 'delivered', job_id: A.jobId });
    expect(await codeFor(null, null, web, codeB, A.jobId)).toEqual({ ok: false, reply: 'not_awaiting' });
    // Another rider's job by id: refused, nothing counted.
    const other = await twoWaiting();
    await delivered(other.A, other.r);
    expect(await codeFor(null, null, web, (await secrets(other.A.jobId)).delivery_code, other.A.jobId)).toEqual({ ok: false, reply: 'not_awaiting' });
    expect((await secrets(other.A.jobId)).code_attempts).toBe(0);
    // No job id: the pointer (B) decides.
    expect(await codeFor(null, null, web, codeB)).toMatchObject({ reply: 'delivered', job_id: B.jobId });
  });

  it('no job waiting on this number: not_awaiting (the text goes to the bot)', async () => {
    const s = await shop(); const r = await addRider(s); await onDuty(r, [s.id]);
    await accepted(s, r);
    expect(await codeFor(r.phone, CH, null, '1234')).toEqual({ ok: false, reply: 'not_awaiting' });
  });
});

describe('rider_set_max_jobs (F2, F3, F5, F29)', () => {
  it('saves 1..10 on Waaiio\'s number or the web; refused on another number, out of range, or with no active link', async () => {
    const s = await shop(); const r = await addRider(s);
    expect(await svc('svc_rider_set_max_jobs', [r.phone, CH, null, 4])).toEqual({ ok: true, reply: 'saved', max_jobs: 4 });
    expect(await svc('svc_rider_set_max_jobs', [r.phone, CH, null, 4])).toEqual({ ok: true, reply: 'saved', max_jobs: 4 }); // again
    const web = await webSession(r);
    expect(await svc('svc_rider_set_max_jobs', [null, null, web, 2])).toMatchObject({ ok: true, max_jobs: 2 });
    expect((await q('SELECT max_jobs FROM public.riders WHERE id = $1', [r.riderId]))[0].max_jobs).toBe(2);
    expect(await svc('svc_rider_set_max_jobs', [r.phone, CH2, null, 5])).toEqual({ ok: false, reply: 'invalid' }); // not shared
    expect(await svc('svc_rider_set_max_jobs', [r.phone, null, null, 5])).toEqual({ ok: false, reply: 'invalid' });
    expect(await svc('svc_rider_set_max_jobs', [r.phone, CH, null, 0])).toEqual({ ok: false, reply: 'invalid' });
    expect(await svc('svc_rider_set_max_jobs', [r.phone, CH, null, 11])).toEqual({ ok: false, reply: 'invalid' });
    expect(await svc('svc_rider_set_max_jobs', [nextPhone(), CH, null, 3])).toEqual({ ok: false, reply: 'invalid' }); // no rider
    await q(`UPDATE public.business_staff SET rider_status = 'paused' WHERE id = $1`, [r.staffId]);
    expect(await svc('svc_rider_set_max_jobs', [r.phone, CH, null, 6])).toEqual({ ok: false, reply: 'invalid' });
    expect((await q('SELECT max_jobs FROM public.riders WHERE id = $1', [r.riderId]))[0].max_jobs).toBe(2);
    await q(`UPDATE public.rider_web_sessions SET revoked_at = now() WHERE id = $1`, [web]);
    expect(await svc('svc_rider_set_max_jobs', [null, null, web, 3])).toEqual({ ok: false, reply: 'session_ended' });
  });
});
