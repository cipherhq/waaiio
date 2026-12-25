/**
 * M599: rider delivery dispatch, step 1 — the database core (requirements r9.1, Owner approved 2026-12-08).
 *
 * Real PostgreSQL 17, every migration replayed (a clone of the catalog oracle's database), called as the app
 * calls it: service_role through the public.svc_ wrappers. Nothing is mocked.
 *
 *   catalog   RLS, grants, append-only, browser guard, definer functions, the platform switch is off
 *   flow      order -> scheduled/released -> offers -> accept -> hand over (pickup code) -> delivery code -> delivered
 *   rules     not paid / pickup order / prep time / lead time / restart / lazy expiry / one-by-one / maintenance
 *   close     every writer of the order status closes or moves the job; a refund moves it (paid proof);
 *             a failing outbox never breaks an order update, and the timer backstop still closes the job
 *   race      first accept wins (N = 2, 5, 20), one live job per rider across shops, Give to against Accept
 *   hand-over owner, member with a live grant, no grant, suspended member, 5 wrong codes lock
 *   hooks     pause / remove a rider with a live job, leave, consent rules
 *   outbox    claims never overlap, retries end after 5, codes only reach the right message
 *   money     both custody routes: no payment, fee, payout or refund row is written by dispatch
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M599 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
type Row = Record<string, any>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];

/** As the app calls it: service_role, one transaction. */
async function asService<T = Row>(sql: string, args: unknown[] = [], client?: pg.PoolClient): Promise<T[]> {
  const c = client ?? await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { if (!client) c.release(); }
}
const svc = async (fn: string, args: unknown[]) =>
  (await asService<{ r: any }>(`SELECT public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, args))[0].r;

const hash = () => randomBytes(24).toString('hex');
let serial = 0;
const nextPhone = () => `2348${String(Date.now() % 1e5).padStart(5, '0')}${String(serial++).padStart(4, '0')}`;
const CH = randomUUID();
const CH2 = randomUUID();

async function shop(o: { tier?: string; payoutMode?: string; prep?: number | null; lead?: number; mode?: string; dispatch?: boolean } = {}) {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())', [owner, `${owner}@m599.test`]);
  await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'M599', 'Test', $2) ON CONFLICT (id) DO NOTHING`,
    [owner, `${owner}@m599.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method,
      subscription_tier, payout_mode)
    VALUES ($1, 'm599 shop', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', 'active', 'transfer', $4, $5)`,
    [id, `m599-${id}`, owner, o.tier ?? 'growth', o.payoutMode ?? 'platform_managed']);
  if (o.dispatch !== false) {
    const r = await svc('svc_delivery_settings_set', [id, owner, true, o.prep === undefined ? 0 : o.prep, o.lead ?? 10, o.mode ?? 'all']);
    expect(r).toEqual({ ok: true });
  }
  return { id, owner };
}

type Rider = { phone: string; staffId: string; riderId: string };
async function addRider(s: { id: string; owner: string }, name = 'Ade', phone = nextPhone()): Promise<Rider> {
  const code = hash();
  const r = await svc('svc_rider_link_create', [s.id, s.owner, name, phone, 'dashboard', code, `ph-${phone}`]);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  const a = await svc('svc_rider_invite_respond', [null, code, phone, CH, null, null, 'accept', `ph-${phone}`]);
  expect(a.reply).toBe('joined');
  return { phone, staffId: r.staff_id, riderId: r.rider_id };
}
const onDuty = (r: Rider, shops: string[], ch = CH) => svc('svc_rider_clock_in', [r.phone, ch, shops]);

async function order(s: { id: string; owner: string }, o: { total?: number; paid?: boolean; pickup?: boolean; status?: string } = {}) {
  const id = randomUUID(), total = o.total ?? 1000;
  await q(`INSERT INTO public.orders (id, business_id, user_id, reference_code, status, total_amount, delivery_address, delivery_phone, notes)
    VALUES ($1, $2, $3, $4, 'pending', $5, '12 Road', '+2348000000000', $6)`,
    [id, s.id, s.owner, `OR-${id.slice(0, 8)}`, total, o.pickup ? 'Pickup order' : null]);
  if (o.paid !== false && total > 0) {
    await q(`INSERT INTO public.order_stock_applications (order_id, reservation_class) VALUES ($1, 'committed')`, [id]);
    await q(`INSERT INTO public.payments (business_id, order_id, amount, currency, status, gateway_reference, gateway)
      VALUES ($1, $2, $3, 'NGN', 'success', $4, 'paystack')`, [s.id, id, total, `p-${randomUUID()}`]);
  }
  if (o.status) await q('UPDATE public.orders SET status = $2 WHERE id = $1', [id, o.status]);
  return id;
}
const setStatus = (orderId: string, status: string) => q('UPDATE public.orders SET status = $2 WHERE id = $1', [orderId, status]);
const reconcile = (orderId: string) => svc('svc_dispatch_reconcile', [orderId]);
const jobOf = async (orderId: string) => (await q('SELECT * FROM public.delivery_jobs WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1', [orderId]))[0];
const job = async (jobId: string) => (await q('SELECT * FROM public.delivery_jobs WHERE id = $1', [jobId]))[0];
const secrets = async (jobId: string) => (await q('SELECT * FROM public.delivery_job_secrets WHERE job_id = $1', [jobId]))[0];
const offers = (jobId: string) => q('SELECT * FROM public.delivery_offers WHERE job_id = $1 ORDER BY created_at, id', [jobId]);
const outbox = (jobId: string) => q('SELECT * FROM public.delivery_outbox WHERE job_id = $1 ORDER BY id', [jobId]);

/** What the sender does after Meta accepts an offer message: the tap can now be matched. */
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

/** A ready, paid delivery order taken by `rider`. */
async function acceptedJob(s: { id: string; owner: string }, rider: Rider) {
  const o = await order(s, { status: 'ready' });
  expect(await reconcile(o)).toBe('release:released');
  const j = await jobOf(o);
  const sent = await sendOffers(j.id);
  const mine = sent.get(rider.phone)!;
  expect((await act(mine.token, rider.phone, 'accept', mine.ctx)).reply).toBe('accepted');
  return { orderId: o, jobId: j.id, token: mine.token };
}
const moneyCounts = async (shopId: string) => (await q(`SELECT
    (SELECT count(*) FROM public.payments WHERE business_id = $1)::int AS payments,
    (SELECT COALESCE(sum(amount), 0) FROM public.payments WHERE business_id = $1) AS paid,
    (SELECT count(*) FROM public.platform_fees WHERE business_id = $1)::int AS fees,
    (SELECT count(*) FROM public.business_payouts WHERE business_id = $1)::int AS payouts,
    (SELECT count(*) FROM public.refunds WHERE business_id = $1)::int AS refunds,
    (SELECT count(*) FROM public.refund_requests WHERE business_id = $1)::int AS refund_requests`, [shopId]))[0];

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 30 });
  await q('SELECT 1');
  // Supabase's auth.users has email_confirmed_at; the CI stub does not (hand-over needs a verified email, S28).
  await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
});
afterAll(async () => { await pool?.end(); });

describe('catalog and access (S10, S2, S11)', () => {
  it('ships switched off: platform setting false, no shop has dispatch on', async () => {
    const [s] = await q(`SELECT value FROM public.platform_settings WHERE key = 'rider_dispatch_enabled'`);
    expect(s.value).toBe(false);
    expect((await q('SELECT count(*)::int AS n FROM public.delivery_settings WHERE dispatch_enabled'))[0].n).toBe(0);
    // With the platform off a shop that switched on still cannot dispatch.
    const sh = await shop();
    expect(await svc('svc_dispatch_shop_state', [sh.id])).toBe('platform_off');
    const o = await order(sh, { status: 'ready' });
    expect(await reconcile(o)).toBe('shop_off');
    expect(await jobOf(o)).toBeUndefined();
    await q(`UPDATE public.platform_settings SET value = 'true'::jsonb WHERE key = 'rider_dispatch_enabled'`);
    expect(await svc('svc_dispatch_shop_state', [sh.id])).toBe('ok');
  });

  it('RLS on every table, no browser writes, codes and logs deny-all, append-only audit', async () => {
    const tables = ['riders', 'delivery_settings', 'rider_shifts', 'delivery_jobs', 'delivery_offers', 'delivery_job_secrets',
      'delivery_message_refs', 'delivery_outbox', 'delivery_job_events', 'order_handover_grants', 'rider_consents', 'rider_invites',
      'rider_add_drafts', 'rider_web_logins', 'rider_web_sessions'];
    const rls = await q(`SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)`, [tables]);
    expect(rls).toHaveLength(tables.length);
    expect(rls.every((r) => r.relrowsecurity)).toBe(true);
    const grants = await q(`SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND table_name = ANY($1) AND grantee IN ('anon', 'authenticated', 'PUBLIC') ORDER BY 1, 2, 3`, [tables]);
    expect(grants.map((g) => `${g.table_name}:${g.grantee}:${g.privilege_type}`)).toEqual([
      'delivery_job_events:authenticated:SELECT', 'delivery_jobs:authenticated:SELECT',
      'delivery_settings:authenticated:SELECT', 'rider_shifts:authenticated:SELECT']);
    // Offers: owners read every column but the tap token (A P3-3).
    const col = async (c: string) => (await q(`SELECT has_column_privilege('authenticated', 'public.delivery_offers', $1, 'SELECT') AS v`, [c]))[0].v;
    expect(await col('status')).toBe(true);
    expect(await col('offer_token')).toBe(false);
    const sr = await q(`SELECT table_name, privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND grantee = 'service_role' AND table_name IN ('rider_consents', 'delivery_job_events') ORDER BY 1, 2`);
    expect(sr.map((g) => `${g.table_name}:${g.privilege_type}`)).toEqual([
      'delivery_job_events:INSERT', 'delivery_job_events:SELECT', 'rider_consents:INSERT', 'rider_consents:SELECT']);
    await expect(asService(`UPDATE public.rider_consents SET action = 'left'`)).rejects.toMatchObject({ code: '42501' });
    const sh = await shop();
    await asService(`INSERT INTO public.delivery_job_events (business_id, kind, actor_role) VALUES ($1, 'handover_grant', 'owner')`, [sh.id]);
    await expect(q(`DELETE FROM public.delivery_job_events WHERE business_id = $1`, [sh.id])).rejects.toThrow(/append-only/);
    expect((await q(`SELECT has_table_privilege('service_role', 'private.dispatch_write_marks', 'SELECT') AS v`))[0].v).toBe(false);
  });

  it('every new function: private ones definer with empty search_path, nothing callable by a browser', async () => {
    const fns = await q(`SELECT p.oid::regprocedure::text AS sig, n.nspname, p.prosecdef, p.proconfig, p.prorettype = 'trigger'::regtype AS trg,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'private' AND (p.proname ~ '^(dispatch_|rider_|handover_)' OR p.proname IN ('delivery_settings_set',
               'orders_dispatch_watch', 'business_staff_rider_guard', 'business_staff_rider_hook', 'business_members_handover_revoke')))
         OR (n.nspname = 'public' AND p.proname ~ '^svc_(dispatch_|rider_|handover_|delivery_settings_set)')`);
    expect(fns.length).toBeGreaterThan(80);
    for (const f of fns) {
      expect(f.anon || f.auth, f.sig).toBe(false);
      if (f.nspname === 'private' && !f.trg) {
        expect(f.prosecdef, f.sig).toBe(true);
        // dispatch_new_code alone needs extensions on its path (migration lint); its names are all qualified.
        expect(f.proconfig, f.sig).toContain(f.sig === 'private.dispatch_new_code()' ? 'search_path=pg_catalog, extensions' : 'search_path=""');
        expect(f.svc, f.sig).toBe(true);
      }
      if (f.nspname === 'public') { expect(f.prosecdef, f.sig).toBe(false); expect(f.svc, f.sig).toBe(true); }
      if (f.trg) expect(f.svc, f.sig).toBe(false);
    }
    expect((await q(`SELECT 'delivery' = ANY(enum_range(NULL::public.capability_type)::text[]) AS v`))[0].v).toBe(true);
  });

  it('owners read only their own jobs; rider fields cannot be written from a browser session', async () => {
    const a = await shop(), b = await shop();
    const r = await addRider(a); await onDuty(r, [a.id]);
    const { jobId } = await acceptedJob(a, r);
    const readAs = async (uid: string) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: uid, role: 'authenticated' })]);
        await c.query('SET LOCAL ROLE authenticated');
        const jobs = (await c.query('SELECT id FROM public.delivery_jobs WHERE id = $1', [jobId])).rows;
        const secretsDenied = await c.query('SELECT 1 FROM public.delivery_job_secrets').then(() => false, () => true);
        await c.query('ROLLBACK');
        return { jobs: jobs.length, secretsDenied };
      } finally { c.release(); }
    };
    expect(await readAs(a.owner)).toEqual({ jobs: 1, secretsDenied: true });
    expect(await readAs(b.owner)).toEqual({ jobs: 0, secretsDenied: true });
    // The browser guard itself (A P2-1, P2-2): the shop owner's real JWT claim, and the table grants Supabase gives
    // `authenticated` in production (the CI catalog has none on business_staff), so only the guard can refuse.
    const [a2] = await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status,
        wa_method, subscription_tier) VALUES (gen_random_uuid(), 'm599 second', 'm599-2-' || gen_random_uuid(), $1, 'NG', '1 Test', 'T', 'T',
        '+1', 'active', 'transfer', 'growth') RETURNING id`, [a.owner]);
    const gone = await addRider(a, 'Gone');
    await svc('svc_rider_link_set', [a.id, a.owner, gone.staffId, 'remove', `ph-${gone.phone}`]);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('GRANT SELECT, UPDATE, DELETE ON public.business_staff TO authenticated');
      await c.query('GRANT SELECT ON public.businesses TO authenticated');
      await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: a.owner, role: 'authenticated' })]);
      await c.query('SET LOCAL ROLE authenticated');
      const attempt = async (sql: string, args: unknown[]) => {
        await c.query('SAVEPOINT g');
        try { const res = await c.query(sql, args); await c.query('RELEASE SAVEPOINT g'); return `rows:${res.rowCount}`; }
        catch (e) { await c.query('ROLLBACK TO SAVEPOINT g'); return (e as Error).message; }
      };
      expect(await attempt(`UPDATE public.business_staff SET rider_status = 'paused' WHERE id = $1`, [r.staffId])).toMatch(/set by Waaiio only/);
      expect(await attempt(`UPDATE public.business_staff SET phone = '+2348000000009' WHERE id = $1`, [r.staffId])).toMatch(/number cannot change/);
      expect(await attempt(`UPDATE public.business_staff SET business_id = $2 WHERE id = $1`, [r.staffId, a2.id])).toMatch(/cannot move to another shop/);
      expect(await attempt(`DELETE FROM public.business_staff WHERE id = $1`, [r.staffId])).toMatch(/removed through Waaiio/);
      expect(await attempt(`UPDATE public.business_staff SET is_active = true WHERE id = $1`, [gone.staffId])).toMatch(/Invite the rider again/);
      // The owner really reaches the row (so the refusals above are the guard's): a plain field still saves.
      expect(await attempt(`UPDATE public.business_staff SET name = 'Ade B' WHERE id = $1`, [r.staffId])).toBe('rows:1');
      // Staff page toggle (S3): switching the rider off moves their live job to the shop.
      expect(await attempt(`UPDATE public.business_staff SET is_active = false WHERE id = $1`, [r.staffId])).toBe('rows:1');
      await c.query('RESET ROLE');
      expect((await c.query('SELECT status, needs_attention FROM public.delivery_jobs WHERE id = $1', [jobId])).rows[0])
        .toEqual({ status: 'manual', needs_attention: 'rider_paused' });
    } finally { await c.query('ROLLBACK'); c.release(); }
    // Not even the server moves a rider link to another shop.
    await expect(asService(`UPDATE public.business_staff SET business_id = $2 WHERE id = $1`, [r.staffId, a2.id])).rejects.toMatchObject({ code: '42501' });
    // Even the server cannot move a rider link to another number.
    await expect(asService(`UPDATE public.business_staff SET rider_phone = '2348000000001' WHERE id = $1`, [r.staffId])).rejects.toMatchObject({ code: '42501' });
  });
});

describe('the delivery, end to end', () => {
  it('ready paid order: offers, accept, hand over with the pickup code, customer code, delivered', async () => {
    const s = await shop();
    const r1 = await addRider(s, 'Ade'), r2 = await addRider(s, 'Bola');
    const on = await onDuty(r1, [s.id]); await onDuty(r2, [s.id]);
    expect(on.on).toEqual([s.id]);
    const o = await order(s, { status: 'confirmed' });
    // The orders trigger queued a reconcile step; it does not do the work itself.
    expect((await q(`SELECT kind FROM public.delivery_outbox WHERE order_id = $1`, [o])).map((x) => x.kind)).toEqual(['reconcile']);
    expect(await reconcile(o)).toBe('release:released'); // prep 0: released at once
    const j0 = await jobOf(o);
    expect(j0.status).toBe('offered');
    const sent = await sendOffers(j0.id);
    expect([...sent.keys()].sort()).toEqual([r1.phone, r2.phone].sort());
    // The offer message carries a token, never a code.
    const offerRow = (await outbox(j0.id)).find((x) => x.kind === 'rider_offer')!;
    const ctxOffer = await svc('svc_dispatch_render_context', [offerRow.id]);
    expect(ctxOffer.offer_token).toBeTruthy();
    expect(ctxOffer.pickup_code).toBeNull();
    expect(ctxOffer.delivery_code).toBeNull();

    const a = sent.get(r1.phone)!, b = sent.get(r2.phone)!;
    expect((await act(a.token, r1.phone, 'accept', 'wamid.not-ours')).reply).toBe('invalid');
    expect((await act(a.token, r2.phone, 'accept', a.ctx)).reply).toBe('invalid');
    expect((await act(a.token, r1.phone, 'accept', a.ctx, CH2)).reply).toBe('invalid');
    expect(await act(a.token, r1.phone, 'accept', a.ctx)).toMatchObject({ ok: true, reply: 'accepted', job_id: j0.id });
    expect((await act(b.token, r2.phone, 'accept', b.ctx)).reply).toBe('taken');
    expect((await act(a.token, r1.phone, 'accept', a.ctx)).reply).toBe('already_accepted');
    const j1 = await job(j0.id);
    expect(j1).toMatchObject({ status: 'accepted', rider_staff_id: r1.staffId, rider_phone: r1.phone, rider_name: 'Ade' });
    expect((await offers(j0.id)).map((f) => f.status).sort()).toEqual(['accepted', 'lost']);

    // Pickup code: only in the accepted rider's own job message; never in any outbox payload.
    const sec = await secrets(j0.id);
    expect(sec.pickup_code).toMatch(/^\d{4}$/);
    const jobRow = (await outbox(j0.id)).find((x) => x.kind === 'rider_job')!;
    expect((await svc('svc_dispatch_render_context', [jobRow.id])).pickup_code).toBe(sec.pickup_code);
    const custRow = (await outbox(j0.id)).find((x) => x.kind === 'customer_accepted')!;
    expect((await svc('svc_dispatch_render_context', [custRow.id])).pickup_code).toBeNull();
    for (const x of await q('SELECT payload::text AS p FROM public.delivery_outbox')) expect(x.p).not.toContain(sec.pickup_code + '"');

    const ctx = await jobMessage(j0.id, r1.phone);
    expect((await act(a.token, r1.phone, 'arrived', ctx)).reply).toBe('arrived');
    expect((await act(a.token, r1.phone, 'show_pickup_code', ctx)).reply).toBe('pickup_code_sent');
    expect((await act(a.token, r1.phone, 'show_pickup_code', ctx)).reply).toBe('code_limit'); // once a minute
    expect((await act(a.token, r1.phone, 'delivered', ctx)).reply).toBe('invalid'); // not picked up yet

    const wrong = sec.pickup_code === '0000' ? '1111' : '0000';
    expect(await svc('svc_dispatch_hand_over', [j0.id, s.id, s.owner, r1.staffId, j1.version, wrong]))
      .toEqual({ ok: false, reason: 'wrong_code', tries_left: 4 });
    expect((await svc('svc_dispatch_hand_over', [j0.id, s.id, s.owner, r2.staffId, j1.version, sec.pickup_code])).reason).toBe('job_changed');
    expect((await svc('svc_dispatch_hand_over', [j0.id, s.id, s.owner, r1.staffId, j1.version - 1, sec.pickup_code])).reason).toBe('job_changed');
    expect(await svc('svc_dispatch_hand_over', [j0.id, s.id, s.owner, r1.staffId, j1.version, sec.pickup_code]))
      .toEqual({ ok: true, reason: 'handed_over', rider_name: 'Ade' });
    expect((await q('SELECT status::text AS s FROM public.orders WHERE id = $1', [o]))[0].s).toBe('shipped');
    expect((await job(j0.id)).status).toBe('picked_up');
    // Dispatch's own order write did not queue a reconcile of itself (S6).
    expect((await q(`SELECT step FROM public.delivery_outbox WHERE order_id = $1 AND kind = 'reconcile'`, [o])).map((x) => x.step))
      .toEqual([expect.stringMatching(/:confirmed$/)]);
    const sec2 = await secrets(j0.id);
    expect(sec2.pickup_code).toBeNull();
    expect(sec2.delivery_code).toMatch(/^\d{4}$/);
    const otw = (await outbox(j0.id)).find((x) => x.kind === 'customer_on_the_way')!;
    expect((await svc('svc_dispatch_render_context', [otw.id])).delivery_code).toBe(sec2.delivery_code);
    expect((await svc('svc_dispatch_render_context', [jobRow.id])).pickup_code).toBeNull(); // no longer theirs to show

    expect((await act(a.token, r1.phone, 'delivered', ctx)).reply).toBe('code_prompt');
    expect((await svc('svc_dispatch_delivery_code', [r2.phone, CH, null, sec2.delivery_code])).reply).toBe('not_awaiting');
    const bad = sec2.delivery_code === '0000' ? '1111' : '0000';
    expect(await svc('svc_dispatch_delivery_code', [r1.phone, CH, null, bad])).toMatchObject({ reply: 'code_wrong', tries_left: 4 });
    expect(await svc('svc_dispatch_delivery_code', [r1.phone, CH, null, sec2.delivery_code])).toMatchObject({ ok: true, reply: 'delivered' });
    expect((await q('SELECT status::text AS s FROM public.orders WHERE id = $1', [o]))[0].s).toBe('delivered');
    expect(await job(j0.id)).toMatchObject({ status: 'delivered', close_reason: 'delivered' });
    expect((await outbox(j0.id)).map((x) => x.kind)).toEqual(expect.arrayContaining(['rider_delivered', 'customer_delivered']));
    expect((await q(`SELECT kind FROM public.delivery_job_events WHERE job_id = $1 ORDER BY created_at`, [j0.id])).map((e) => e.kind))
      .toEqual(['handover_wrong_code', 'handover_ok']);
  });

  it('5 wrong pickup codes lock the hand-over; Give to issues a new code and unlocks', async () => {
    const s = await shop();
    const r1 = await addRider(s), r2 = await addRider(s);
    await onDuty(r1, [s.id]); await onDuty(r2, [s.id]);
    const { jobId } = await acceptedJob(s, r1);
    const old = (await secrets(jobId)).pickup_code;
    const v = (await job(jobId)).version;
    const wrong = old === '0000' ? '1111' : '0000';
    for (let i = 4; i >= 1; i--) expect((await svc('svc_dispatch_hand_over', [jobId, s.id, s.owner, r1.staffId, v, wrong])).tries_left).toBe(i);
    expect(await svc('svc_dispatch_hand_over', [jobId, s.id, s.owner, r1.staffId, v, wrong])).toEqual({ ok: false, reason: 'locked', tries_left: 0 });
    expect((await svc('svc_dispatch_hand_over', [jobId, s.id, s.owner, r1.staffId, v, old])).reason).toBe('locked');
    expect((await job(jobId)).needs_attention).toBe('pickup_locked');
    expect((await svc('svc_dispatch_shop_action', [jobId, null, s.id, s.owner, 'give_to', r2.staffId, null, CH])).reason).toBe('given');
    const j = await job(jobId), sec = await secrets(jobId);
    expect(j).toMatchObject({ status: 'accepted', rider_staff_id: r2.staffId, needs_attention: null });
    expect(sec).toMatchObject({ pickup_attempts: 0, pickup_locked_at: null, pickup_assignment: j.version });
    expect((await outbox(jobId)).filter((x) => x.kind === 'rider_taken_back').map((x) => x.recipient_phone)).toEqual([r1.phone]);
    expect((await svc('svc_dispatch_hand_over', [jobId, s.id, s.owner, r2.staffId, j.version, sec.pickup_code])).ok).toBe(true);
  });

  it('5 wrong customer codes lock; the shop sends a new code', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const { jobId, token } = await acceptedJob(s, r);
    const j = await job(jobId);
    await svc('svc_dispatch_hand_over', [jobId, s.id, s.owner, r.staffId, j.version, (await secrets(jobId)).pickup_code]);
    const ctx = await jobMessage(jobId, r.phone);
    expect((await act(token, r.phone, 'delivered', ctx)).reply).toBe('code_prompt');
    const code = (await secrets(jobId)).delivery_code;
    const bad = code === '0000' ? '1111' : '0000';
    for (let i = 0; i < 4; i++) expect((await svc('svc_dispatch_delivery_code', [r.phone, CH, null, bad])).reply).toBe('code_wrong');
    expect((await svc('svc_dispatch_delivery_code', [r.phone, CH, null, bad])).reply).toBe('code_locked');
    expect(await job(jobId)).toMatchObject({ status: 'picked_up', needs_attention: 'code_locked' });
    expect((await act(token, r.phone, 'delivered', ctx)).reply).toBe('code_locked');
    expect((await svc('svc_dispatch_shop_action', [jobId, null, s.id, s.owner, 'new_code', null, null, null])).reason).toBe('new_code');
    const fresh = (await secrets(jobId)).delivery_code;
    expect((await act(token, r.phone, 'delivered', ctx)).reply).toBe('code_prompt');
    expect((await svc('svc_dispatch_delivery_code', [r.phone, CH, null, fresh])).reply).toBe('delivered');
  });
});

describe('who gets a job, and when (S5, S7, F25, F77–F81, F88)', () => {
  it('not paid, pickup orders, free orders, prep and lead time', async () => {
    const s = await shop({ prep: 30, lead: 10 });
    expect(await reconcile(await order(s, { paid: false, status: 'confirmed' }))).toBe('not_eligible');
    expect(await reconcile(await order(s, { pickup: true, status: 'confirmed' }))).toBe('not_eligible');
    // Part-paid: payment short of the total.
    const part = await order(s, { paid: false });
    await q(`INSERT INTO public.order_stock_applications (order_id, reservation_class) VALUES ($1, 'committed')`, [part]);
    await q(`INSERT INTO public.payments (business_id, order_id, amount, currency, status, gateway_reference, gateway)
      VALUES ($1, $2, 999.99, 'NGN', 'success', $3, 'paystack')`, [s.id, part, `p-${randomUUID()}`]);
    await setStatus(part, 'confirmed');
    expect(await reconcile(part)).toBe('not_eligible');
    // Free order inserted as confirmed: the trigger queues it (rule f) and it is scheduled.
    const free = randomUUID();
    await q(`INSERT INTO public.orders (id, business_id, user_id, reference_code, status, total_amount, delivery_address)
      VALUES ($1, $2, $3, $4, 'confirmed', 0, '1 Road')`, [free, s.id, s.owner, `OR-${free.slice(0, 8)}`]);
    expect((await q(`SELECT count(*)::int AS n FROM public.delivery_outbox WHERE order_id = $1 AND kind = 'reconcile'`, [free]))[0].n).toBe(1);
    expect(await reconcile(free)).toBe('scheduled');
    const j = await jobOf(free);
    const ready = new Date(j.ready_at).getTime(), release = new Date(j.release_at).getTime();
    expect(Math.round((ready - Date.now()) / 60000)).toBe(30);
    expect(Math.round((ready - release) / 60000)).toBe(10);
    expect(await reconcile(free)).toBe('agree'); // idempotent
    // Shop marks it ready: released at once.
    expect(await svc('svc_dispatch_shop_action', [j.id, null, s.id, s.owner, 'ready', null, null, null])).toMatchObject({ ok: true, reason: 'no_rider' });
    expect((await q('SELECT status::text AS s FROM public.orders WHERE id = $1', [free]))[0].s).toBe('ready');
    // No prep time set: wait for Ready.
    const s2 = await shop({ prep: null });
    expect(await reconcile(await order(s2, { status: 'confirmed' }))).toBe('wait_for_ready');
  });

  it('plan: Starter without trial cannot switch on; trial and overrides can', async () => {
    const starter = await shop({ tier: 'free', dispatch: false });
    // Sign-up starts the 14-day trial (M525); this shop's trial has ended.
    await q(`UPDATE public.businesses SET feature_trial_ends_at = now() - interval '1 day' WHERE id = $1`, [starter.id]);
    expect(await svc('svc_delivery_settings_set', [starter.id, starter.owner, true, 0, 10, 'all'])).toEqual({ ok: false, reason: 'plan' });
    expect((await svc('svc_rider_link_create', [starter.id, starter.owner, 'X', nextPhone(), 'dashboard', hash(), 'ph'])).reason).toBe('plan');
    await q(`UPDATE public.businesses SET feature_trial_ends_at = now() + interval '3 days' WHERE id = $1`, [starter.id]);
    expect(await svc('svc_delivery_settings_set', [starter.id, starter.owner, true, 0, 10, 'all'])).toEqual({ ok: true });
    await q(`UPDATE public.businesses SET feature_trial_ends_at = now() - interval '1 minute' WHERE id = $1`, [starter.id]);
    expect(await svc('svc_dispatch_shop_state', [starter.id])).toBe('plan');
    const other = await shop();
    expect(await svc('svc_delivery_settings_set', [starter.id, other.owner, false, 0, 10, 'all'])).toEqual({ ok: false, reason: 'not_allowed' });
  });

  it('no rider on duty -> No rider; the shop sends to riders again; stop means no restart', async () => {
    const s = await shop();
    const o = await order(s, { status: 'ready' });
    expect(await reconcile(o)).toBe('release:no_rider');
    const j = await jobOf(o);
    expect(j).toMatchObject({ status: 'no_rider', needs_attention: 'no_rider' });
    expect((await outbox(j.id)).map((x) => x.kind)).toContain('shop_no_rider');
    expect(await reconcile(o)).toBe('had_job'); // never restarts by itself
    const r = await addRider(s); await onDuty(r, [s.id]);
    const re = await svc('svc_dispatch_shop_action', [null, o, s.id, s.owner, 'resend', null, null, null]);
    expect(re).toMatchObject({ ok: true, reason: 'released' });
    expect(await job(j.id)).toMatchObject({ status: 'cancelled', close_reason: 'replaced' });
    expect((await svc('svc_dispatch_shop_action', [re.job_id, null, s.id, s.owner, 'stop', null, null, null])).reason).toBe('stopped');
    expect((await offers(re.job_id)).map((f) => f.status)).toEqual(['withdrawn']);
    expect(await reconcile(o)).toBe('had_job');
  });

  it('lazy expiry: a tap after the acceptance time closes the job as No rider', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const o = await order(s, { status: 'ready' });
    await reconcile(o);
    const j = await jobOf(o);
    const sent = await sendOffers(j.id);
    await q(`UPDATE public.delivery_jobs SET offers_expire_at = now() - interval '1 second' WHERE id = $1`, [j.id]);
    const m = sent.get(r.phone)!;
    expect((await act(m.token, r.phone, 'accept', m.ctx)).reply).toBe('too_late');
    expect((await job(j.id)).status).toBe('no_rider');
  });

  it('one-by-one: one open offer at a time, a decline passes it on, the last decline is No rider', async () => {
    const s = await shop({ mode: 'sequential' });
    const r1 = await addRider(s), r2 = await addRider(s);
    await onDuty(r1, [s.id]); await onDuty(r2, [s.id]);
    const o = await order(s, { status: 'ready' });
    await reconcile(o);
    const j = await jobOf(o);
    expect((await offers(j.id)).filter((f) => f.status === 'offered')).toHaveLength(1);
    const first = (await sendOffers(j.id));
    const [phone1, m1] = [...first.entries()][0];
    expect((await act(m1.token, phone1, 'decline', m1.ctx)).reply).toBe('declined');
    const second = await sendOffers(j.id);
    const [phone2, m2] = [...second.entries()][0];
    expect(phone2).not.toBe(phone1);
    expect((await act(m2.token, phone2, 'decline', m2.ctx)).reply).toBe('declined');
    expect((await job(j.id)).status).toBe('no_rider');
  });

  it('maintenance postpones release and freezes offer expiry', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const o = await order(s, { status: 'ready' });
    await q(`UPDATE public.platform_settings SET value = 'true'::jsonb WHERE key = 'maintenance_mode'`);
    try {
      expect(await reconcile(o)).toBe('release:postponed');
      const j = await jobOf(o);
      expect(j.status).toBe('scheduled');
      expect(await svc('svc_dispatch_tick_job', [j.id])).toBe('maintenance');
    } finally {
      await q(`UPDATE public.platform_settings SET value = 'false'::jsonb WHERE key = 'maintenance_mode'`);
    }
    const j = await jobOf(o);
    // The timer's reconcile step releases it (the order is ready), so the tick reports the job as offered.
    expect(await svc('svc_dispatch_tick_job', [j.id])).toBe('offered');
    expect((await job(j.id)).status).toBe('offered');
  });

  it('Need more time: +10/20/30 moves ready time; the third extension marks running late', async () => {
    const s = await shop({ prep: 20, lead: 10 });
    const o = await order(s, { status: 'confirmed' });
    expect(await reconcile(o)).toBe('scheduled');
    const j = await jobOf(o);
    expect((await svc('svc_dispatch_shop_action', [j.id, null, s.id, s.owner, 'extend', null, 15, null])).reason).toBe('invalid_minutes');
    for (const m of [10, 20]) expect((await svc('svc_dispatch_shop_action', [j.id, null, s.id, s.owner, 'extend', null, m, null])).running_late).toBe(false);
    expect((await svc('svc_dispatch_shop_action', [j.id, null, s.id, s.owner, 'extend', null, 30, null])).running_late).toBe(true);
    const after = await job(j.id);
    expect(after).toMatchObject({ extensions: 3, extended_minutes: 60, delay_notices: 3 });
    expect(Math.round((new Date(after.ready_at).getTime() - new Date(j.ready_at).getTime()) / 60000)).toBe(60);
    expect((await outbox(j.id)).filter((x) => x.kind === 'customer_more_time').map((x) => x.payload.apology)).toEqual([false, false, true]);
  });
});

describe('the job closes or moves when the order changes (S7, S5, S8)', () => {
  it('shop cancels the order: the rider is told and the job is cancelled', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const { orderId, jobId } = await acceptedJob(s, r);
    await setStatus(orderId, 'cancelled');
    const steps = await q(`SELECT step FROM public.delivery_outbox WHERE order_id = $1 AND kind = 'reconcile' ORDER BY id`, [orderId]);
    expect(steps.at(-1)!.step).toMatch(/:cancelled$/);
    expect(await reconcile(orderId)).toBe('closed:order_cancelled');
    expect(await job(jobId)).toMatchObject({ status: 'cancelled', close_reason: 'order_cancelled' });
    expect((await secrets(jobId)).pickup_code).toBeNull();
    expect((await outbox(jobId)).filter((x) => x.kind === 'rider_job_cancelled').map((x) => x.recipient_phone)).toEqual([r.phone]);
  });

  it('shop marks the order delivered or shipped by hand: the job goes to the shop', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    for (const status of ['delivered', 'shipped', 'pending']) {
      const { orderId, jobId } = await acceptedJob(s, r);
      await setStatus(orderId, status);
      expect(await reconcile(orderId)).toBe('closed:order_status');
      expect((await job(jobId)).status).toBe('manual');
    }
  });

  it('a refund after release moves a live job to the shop (paid proof), on the timer sweep', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const { orderId, jobId } = await acceptedJob(s, r);
    await q(`UPDATE public.payments SET refund_amount = 1 WHERE order_id = $1`, [orderId]);
    expect(await svc('svc_dispatch_tick_job', [jobId])).toBe('closed');
    expect(await job(jobId)).toMatchObject({ status: 'manual', needs_attention: 'proof_gone' });
    expect((await outbox(jobId)).map((x) => x.kind)).toEqual(expect.arrayContaining(['rider_job_closed', 'shop_needs_you']));
  });

  it('a failing outbox never breaks an order update, and the timer backstop still closes the job', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const { orderId, jobId } = await acceptedJob(s, r);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`ALTER TABLE public.delivery_outbox ADD CONSTRAINT m599_test_refuse CHECK (kind <> 'reconcile') NOT VALID`);
      await c.query(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [orderId]);
      await c.query(`ALTER TABLE public.delivery_outbox DROP CONSTRAINT m599_test_refuse`);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    expect((await q('SELECT status::text AS s FROM public.orders WHERE id = $1', [orderId]))[0].s).toBe('cancelled');
    expect((await q(`SELECT count(*)::int AS n FROM public.delivery_outbox WHERE order_id = $1 AND step LIKE '%:cancelled'`, [orderId]))[0].n).toBe(0);
    expect((await job(jobId)).status).toBe('accepted');
    expect(await svc('svc_dispatch_tick_job', [jobId])).toBe('closed');
    expect(await job(jobId)).toMatchObject({ status: 'cancelled', close_reason: 'order_cancelled' });
  });

  it('a rider tap after the order was cancelled is refused and closes the job', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const o = await order(s, { status: 'ready' });
    await reconcile(o);
    const j = await jobOf(o);
    const m = (await sendOffers(j.id)).get(r.phone)!;
    await setStatus(o, 'cancelled'); // reconcile not yet run
    expect((await act(m.token, r.phone, 'accept', m.ctx)).reply).toBe('too_late');
    expect((await job(j.id)).status).toBe('cancelled');
  });
});

describe('first accept wins (S6, Q7 = A)', () => {
  for (const n of [2, 5, 20]) {
    it(`${n} riders tap Accept at once: exactly one wins`, async () => {
      const s = await shop();
      const riders: Rider[] = [];
      for (let i = 0; i < n; i++) { const r = await addRider(s, `R${i}`); await onDuty(r, [s.id]); riders.push(r); }
      const o = await order(s, { status: 'ready' });
      await reconcile(o);
      const j = await jobOf(o);
      const sent = await sendOffers(j.id);
      const results = await Promise.all(riders.map((r) => act(sent.get(r.phone)!.token, r.phone, 'accept', sent.get(r.phone)!.ctx)));
      const won = results.filter((x) => x.reply === 'accepted');
      expect(won).toHaveLength(1);
      expect(results.filter((x) => x.reply !== 'accepted').every((x) => x.reply === 'taken')).toBe(true);
      const winner = riders[results.findIndex((x) => x.reply === 'accepted')];
      expect(await job(j.id)).toMatchObject({ status: 'accepted', rider_staff_id: winner.staffId });
      const fs = await offers(j.id);
      expect(fs.filter((f) => f.status === 'accepted').map((f) => f.staff_id)).toEqual([winner.staffId]);
      expect(fs.filter((f) => f.status === 'offered')).toHaveLength(0);
      expect((await outbox(j.id)).filter((x) => x.kind === 'rider_job')).toHaveLength(1);
    });
  }

  it('one rider, two shops, two offers accepted at once: one job only; the other offer ends', async () => {
    const a = await shop(), b = await shop();
    const phone = nextPhone();
    const ra = await addRider(a, 'Kemi', phone), rb = await addRider(b, 'Kemi', phone);
    expect(ra.riderId).toBe(rb.riderId);
    const on = await onDuty(ra, [a.id, b.id]);
    expect([...on.on].sort()).toEqual([a.id, b.id].sort());
    const oa = await order(a, { status: 'ready' }), ob = await order(b, { status: 'ready' });
    await reconcile(oa); await reconcile(ob);
    const ja = await jobOf(oa), jb = await jobOf(ob);
    const ma = (await sendOffers(ja.id)).get(phone)!, mb = (await sendOffers(jb.id)).get(phone)!;
    const [x, y] = await Promise.all([act(ma.token, phone, 'accept', ma.ctx), act(mb.token, phone, 'accept', mb.ctx)]);
    expect([x.reply, y.reply].sort()).toEqual(['accepted', 'busy']);
    expect((await q(`SELECT count(*)::int AS n FROM public.delivery_jobs WHERE rider_id = $1 AND status = 'accepted'`, [ra.riderId]))[0].n).toBe(1);
  });

  it('withdraw_other_offers ends the busy rider\'s open offers elsewhere', async () => {
    const a = await shop(), b = await shop();
    const phone = nextPhone();
    const ra = await addRider(a, 'Tolu', phone); await addRider(b, 'Tolu', phone);
    await onDuty(ra, [a.id, b.id]);
    const ob = await order(b, { status: 'ready' });
    await reconcile(ob);
    const jb = await jobOf(ob);
    await acceptedJob(a, ra);
    expect(await svc('svc_dispatch_withdraw_other_offers', [ra.riderId])).toBe(1);
    expect((await offers(jb.id)).map((f) => f.status)).toEqual(['expired']);
  });

  it('Give to and Accept at the same moment: one rider holds the job, offers agree', async () => {
    const s = await shop();
    const r1 = await addRider(s), r2 = await addRider(s);
    await onDuty(r1, [s.id]); await onDuty(r2, [s.id]);
    const o = await order(s, { status: 'ready' });
    await reconcile(o);
    const j = await jobOf(o);
    const m = (await sendOffers(j.id)).get(r1.phone)!;
    await Promise.all([act(m.token, r1.phone, 'accept', m.ctx), svc('svc_dispatch_shop_action', [j.id, null, s.id, s.owner, 'give_to', r2.staffId, null, CH])]);
    const after = await job(j.id);
    expect(after.status).toBe('accepted');
    const fs = await offers(j.id);
    expect(fs.filter((f) => f.status === 'accepted').map((f) => f.staff_id)).toEqual([after.rider_staff_id]);
    expect((await secrets(j.id)).pickup_assignment).toBe(after.version);
  });
});

describe('who may hand over (S27, S28, Q37 = B)', () => {
  async function member(s: { id: string }, status = 'active', email?: string, verified = true) {
    const uid = randomUUID(), mail = `${uid}@m599.test`;
    await q('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, $3)', [uid, mail, verified ? new Date() : null]);
    const [m] = await q(`INSERT INTO public.business_members (business_id, user_id, email, role, status) VALUES ($1, $2, $3, 'staff', $4) RETURNING id`,
      [s.id, uid, email ?? mail, status]);
    return { uid, memberId: m.id as string };
  }

  it('a member needs the owner\'s grant; suspension revokes it for good; email must match', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const { jobId } = await acceptedJob(s, r);
    const m = await member(s);
    const v = (await job(jobId)).version;
    const code = (await secrets(jobId)).pickup_code;
    expect(await svc('svc_dispatch_hand_over', [jobId, s.id, m.uid, r.staffId, v, code])).toEqual({ ok: false, reason: 'not_allowed' });
    expect((await asService('SELECT * FROM public.svc_handover_shops($1)', [m.uid]))).toHaveLength(0);
    expect(await svc('svc_handover_grant_set', [s.id, m.uid, m.memberId, true])).toEqual({ ok: false, reason: 'not_allowed' });
    expect(await svc('svc_handover_grant_set', [s.id, s.owner, m.memberId, true])).toEqual({ ok: true, on: true });
    expect((await asService('SELECT * FROM public.svc_handover_shops($1)', [m.uid])).map((x) => x.business_id)).toEqual([s.id]);
    const listed = await asService('SELECT * FROM public.svc_handover_jobs($1, $2)', [s.id, m.uid]);
    expect(listed.map((x) => x.job_id)).toEqual([jobId]);
    expect(Object.keys(listed[0]).join(',')).not.toMatch(/pickup_code|delivery_code|phone|price|amount|address|token/);
    await q(`UPDATE public.business_members SET status = 'suspended' WHERE id = $1`, [m.memberId]);
    await q(`UPDATE public.business_members SET status = 'active' WHERE id = $1`, [m.memberId]);
    expect(await svc('svc_dispatch_hand_over', [jobId, s.id, m.uid, r.staffId, v, code])).toEqual({ ok: false, reason: 'not_allowed' });
    await svc('svc_handover_grant_set', [s.id, s.owner, m.memberId, true]);
    expect(await svc('svc_dispatch_hand_over', [jobId, s.id, m.uid, r.staffId, v, code])).toMatchObject({ ok: true });
    const ev = await q(`SELECT kind, actor_member_id, actor_role FROM public.delivery_job_events WHERE business_id = $1 ORDER BY created_at, kind`, [s.id]);
    expect(ev.map((e) => e.kind)).toEqual(['handover_denied', 'handover_grant', 'handover_revoke', 'handover_denied', 'handover_grant', 'handover_ok']);
    expect(ev.at(-1)).toMatchObject({ actor_member_id: m.memberId, actor_role: 'staff' });
    // Email that does not match the signed-in account: no right even with a grant.
    const other = await member(s, 'active', 'someone-else@m599.test');
    await svc('svc_handover_grant_set', [s.id, s.owner, other.memberId, true]);
    expect((await asService('SELECT * FROM public.svc_handover_shops($1)', [other.uid]))).toHaveLength(0);
    // The same email, never verified: no right either (S28 "verified auth email").
    const unverified = await member(s, 'active', undefined, false);
    await svc('svc_handover_grant_set', [s.id, s.owner, unverified.memberId, true]);
    expect((await asService('SELECT * FROM public.svc_handover_shops($1)', [unverified.uid]))).toHaveLength(0);
  });
});

describe('rider links: pause, remove, leave, consent (S3, F3, F5, F58, Q30)', () => {
  it('pausing the rider who holds a job moves it to the shop and ends the shift', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const { jobId } = await acceptedJob(s, r);
    expect(await svc('svc_rider_link_set', [s.id, s.owner, r.staffId, 'pause', `ph-${r.phone}`])).toEqual({ ok: true, status: 'paused' });
    expect(await job(jobId)).toMatchObject({ status: 'manual', needs_attention: 'rider_paused' });
    expect((await q(`SELECT end_reason FROM public.rider_shifts WHERE staff_id = $1`, [r.staffId]))[0].end_reason).toBe('paused');
    expect((await q(`SELECT kind FROM public.delivery_outbox WHERE recipient_phone = $1 AND kind LIKE 'rider_link_%'`, [r.phone])).map((x) => x.kind))
      .toEqual(['rider_link_paused']);
    expect((await onDuty(r, [s.id])).on).toEqual([]);
    expect(await svc('svc_rider_link_set', [s.id, s.owner, r.staffId, 'resume', `ph-${r.phone}`])).toEqual({ ok: true, status: 'active' });
    expect((await onDuty(r, [s.id])).on).toEqual([s.id]);
  });

  it('deleting a rider row with a live job (server) moves the job first', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const { jobId } = await acceptedJob(s, r);
    await asService('DELETE FROM public.business_staff WHERE id = $1', [r.staffId]);
    expect(await job(jobId)).toMatchObject({ status: 'manual', needs_attention: 'rider_removed', rider_staff_id: null });
  });

  it('leave, then no new invite from that shop; a blocked number is never offered a job', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    expect(await svc('svc_rider_leave', [r.phone, s.id, 'link', `ph-${r.phone}`, CH])).toEqual({ ok: true, reason: 'left' });
    expect((await q(`SELECT ended_at IS NOT NULL AS e FROM public.rider_shifts WHERE staff_id = $1`, [r.staffId]))[0].e).toBe(true);
    expect((await svc('svc_rider_link_create', [s.id, s.owner, 'Again', r.phone, 'dashboard', hash(), `ph-${r.phone}`])).reason).toBe('said_no');
    const r2 = await addRider(s); await onDuty(r2, [s.id]);
    await q(`INSERT INTO public.blocked_phones (business_id, phone) VALUES ($1, $2)`, [s.id, `+${r2.phone}`]);
    const o = await order(s, { status: 'ready' });
    expect(await reconcile(o)).toBe('release:released');
    expect(await offers((await jobOf(o)).id)).toHaveLength(0);
    expect(await svc('svc_dispatch_tick_shifts', [])).toBeGreaterThanOrEqual(1);
    expect((await q(`SELECT end_reason FROM public.rider_shifts WHERE staff_id = $1`, [r2.staffId]))[0].end_reason).toBe('blocked');
  });

  it('shift timer: reminder at 23 hours, ends at 24; coming on duty tops up open jobs', async () => {
    const s = await shop();
    const r1 = await addRider(s), r2 = await addRider(s);
    await onDuty(r1, [s.id]); await onDuty(r2, [s.id]);
    await q(`UPDATE public.rider_shifts SET last_inbound_at = now() - interval '23 hours 30 minutes' WHERE staff_id = $1`, [r1.staffId]);
    await q(`UPDATE public.rider_shifts SET last_inbound_at = now() - interval '25 hours' WHERE staff_id = $1`, [r2.staffId]);
    await svc('svc_dispatch_tick_shifts', []);
    const shifts = await q(`SELECT staff_id, ended_at IS NOT NULL AS ended, end_reason, reminded_at IS NOT NULL AS reminded FROM public.rider_shifts WHERE business_id = $1`, [s.id]);
    expect(shifts.find((x) => x.staff_id === r1.staffId)).toMatchObject({ ended: false, reminded: true });
    expect(shifts.find((x) => x.staff_id === r2.staffId)).toMatchObject({ ended: true, end_reason: 'window_closed' });
    const o = await order(s, { status: 'ready' });
    await reconcile(o);
    const j = await jobOf(o);
    expect((await offers(j.id)).map((f) => f.staff_id)).toEqual([r1.staffId]);
    await onDuty(r2, [s.id]);
    expect((await offers(j.id)).map((f) => f.staff_id).sort()).toEqual([r1.staffId, r2.staffId].sort());
  });
});

describe('ADD RIDER from WhatsApp (F48, S22)', () => {
  it('only the owner\'s confirmed sign-in phone finds the shops; the draft adds the rider and invites', async () => {
    const s = await shop();
    const phone = nextPhone();
    await q(`UPDATE auth.users SET phone = $2, phone_confirmed_at = NULL WHERE id = $1`, [s.owner, `+${phone}`]);
    expect(await svc('svc_rider_add_owner_shops', [phone, [s.id]])).toBeNull();
    await q(`UPDATE auth.users SET phone_confirmed_at = now() WHERE id = $1`, [s.owner]);
    expect(await svc('svc_rider_add_owner_shops', [phone, [s.id]])).toEqual({ owner_user_id: s.owner, shops: [{ id: s.id, name: 'm599 shop' }] });
    expect((await svc('svc_rider_add_owner_shops', [phone, [randomUUID()]])).shops).toEqual([]);
    const ch = randomUUID();
    expect((await svc('svc_rider_add_draft', [s.owner, ch, 'start', s.id, null, null, null])).reply).toBe('ask_name');
    expect((await svc('svc_rider_add_draft', [s.owner, ch, 'answer', null, 'Femi', null, null])).reply).toBe('ask_phone');
    expect((await svc('svc_rider_add_draft', [s.owner, ch, 'answer', null, 'call me', null, null])).reply).toBe('invalid_phone');
    const riderPhone = nextPhone();
    const done = await svc('svc_rider_add_draft', [s.owner, ch, 'answer', null, `+${riderPhone}`, hash(), `ph-${riderPhone}`]);
    expect(done).toMatchObject({ ok: true, reply: 'added', name: 'Femi', phone: riderPhone });
    expect((await q(`SELECT kind FROM public.delivery_outbox WHERE recipient_phone = $1`, [riderPhone])).map((x) => x.kind)).toEqual(['rider_invite']);
    expect((await q(`SELECT count(*)::int AS n FROM public.rider_add_drafts WHERE owner_user_id = $1`, [s.owner]))[0].n).toBe(0);
  });
});

describe('outbox and rider web sign-in (S8, S23)', () => {
  it('two senders never claim the same row; a failing row stops after 5 attempts', async () => {
    const s = await shop();
    for (let i = 0; i < 30; i++) await asService(`INSERT INTO public.delivery_outbox (business_id, kind, step) VALUES ($1, 'm599_probe', $2)`, [s.id, `${s.id}:${i}`]);
    const [a, b] = await Promise.all([asService('SELECT id FROM public.svc_dispatch_outbox_claim(500, 60)'), asService('SELECT id FROM public.svc_dispatch_outbox_claim(500, 60)')]);
    const ids = [...a, ...b].map((x) => Number(x.id));
    expect(new Set(ids).size).toBe(ids.length);
    const [probe] = await q(`SELECT id FROM public.delivery_outbox WHERE kind = 'm599_probe' AND step = $1`, [`${s.id}:0`]);
    for (let i = 0; i < 5; i++) {
      await q(`UPDATE public.delivery_outbox SET claimed_until = NULL WHERE id = $1`, [probe.id]);
      if (i > 0) await asService(`UPDATE public.delivery_outbox SET attempts = attempts + 1 WHERE id = $1`, [probe.id]);
      await svc('svc_dispatch_outbox_complete', [probe.id, 'meta 500']);
    }
    const [row] = await q(`SELECT attempts, done_at IS NOT NULL AS done, last_error FROM public.delivery_outbox WHERE id = $1`, [probe.id]);
    expect(row).toMatchObject({ attempts: 5, done: true, last_error: 'meta 500' });
  });

  it('every offer send failing makes the job No rider (S14)', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const o = await order(s, { status: 'ready' });
    await reconcile(o);
    const j = await jobOf(o);
    const [f] = await offers(j.id);
    await svc('svc_dispatch_record_send', ['rider_offer', j.id, f.id, r.phone, null, true]);
    expect((await job(j.id)).status).toBe('no_rider');
  });

  it('reverse-code web sign-in: same number, Yes on that prompt, same browser, one use', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const code = hash(), browser = hash(), token = hash(), loginMsg = `wamid.${randomUUID()}`;
    const st = await svc('svc_rider_web_login_start', [r.phone, code, 'blue-river', browser, hash()]);
    expect(st.ok).toBe(true);
    expect((await svc('svc_rider_web_login_prompt', [nextPhone(), code])).reply).toBe('login_expired');
    expect((await svc('svc_rider_web_login_prompt', [r.phone, code])).reply).toBe('login_prompt');
    await svc('svc_rider_web_login_prompt_sent', [st.login_id, loginMsg]);
    expect((await svc('svc_rider_web_login_finish', [st.login_id, browser, token])).state).toBe('waiting');
    expect((await svc('svc_rider_web_login_answer', [nextPhone(), loginMsg, true])).reply).toBe('login_expired');
    expect((await svc('svc_rider_web_login_answer', [r.phone, loginMsg, true])).reply).toBe('login_confirmed');
    expect((await svc('svc_rider_web_login_finish', [st.login_id, hash(), token])).state).toBe('expired');
    const fin = await svc('svc_rider_web_login_finish', [st.login_id, browser, token]);
    expect(fin.state).toBe('signed_in');
    expect((await svc('svc_rider_web_login_finish', [st.login_id, browser, hash()])).state).toBe('expired');
    expect((await svc('svc_rider_web_session_get', [token])).rider_phone).toBe(r.phone);
    // Accept from the web with the session (no WhatsApp context needed).
    const o = await order(s, { status: 'ready' });
    await reconcile(o);
    const [f] = await offers((await jobOf(o)).id);
    expect((await svc('svc_dispatch_rider_action', [f.offer_token, null, null, fin.session_id, 'accept', null])).reply).toBe('accepted');
    expect(await svc('svc_rider_web_sessions_revoke', [r.phone, null])).toBe(1);
    expect(await svc('svc_rider_web_session_get', [token])).toBeNull();
  });
});

describe('money: dispatch never writes payment, fee, payout or refund rows (S17)', () => {
  for (const payoutMode of ['direct_split', 'platform_managed']) {
    it(`${payoutMode === 'direct_split' ? 'merchant-connected' : 'Waaiio-owned'} route: full delivery leaves the money rows untouched`, async () => {
      const s = await shop({ payoutMode });
      const r = await addRider(s); await onDuty(r, [s.id]);
      const before = await moneyCounts(s.id);
      const { orderId, jobId, token } = await acceptedJob(s, r);
      const mid = await moneyCounts(s.id);
      expect(mid.payments - before.payments).toBe(1); // the test's own payment for the order, nothing else
      const j = await job(jobId);
      await svc('svc_dispatch_hand_over', [jobId, s.id, s.owner, r.staffId, j.version, (await secrets(jobId)).pickup_code]);
      const ctx = await jobMessage(jobId, r.phone);
      await act(token, r.phone, 'delivered', ctx);
      expect((await svc('svc_dispatch_delivery_code', [r.phone, CH, null, (await secrets(jobId)).delivery_code])).reply).toBe('delivered');
      expect(await moneyCounts(s.id)).toEqual(mid);
      expect((await q('SELECT status::text AS s FROM public.orders WHERE id = $1', [orderId]))[0].s).toBe('delivered');
    });
  }
});

describe('review round 1 (PR #1305): Give to, one-by-one, shop and rider state, codes, invites, proof', () => {
  const ordStatus = async (id: string) => (await q('SELECT status::text AS s FROM public.orders WHERE id = $1', [id]))[0].s;
  const tick = (jobId: string) => svc('svc_dispatch_tick_job', [jobId]);

  it('Give to a rider with no offer (off duty, after No rider): every WhatsApp step works, on that channel only', async () => {
    const s = await shop();
    const r = await addRider(s, 'Kemi'); // linked, never on duty, never offered
    const o = await order(s, { status: 'ready' });
    expect(await reconcile(o)).toBe('release:no_rider');
    const j0 = await jobOf(o);
    expect(j0.status).toBe('no_rider');
    expect(await offers(j0.id)).toHaveLength(0);
    // No shift and no channel from the server: refused, nothing changes.
    expect((await svc('svc_dispatch_shop_action', [j0.id, null, s.id, s.owner, 'give_to', r.staffId, null, null])).reason).toBe('no_channel');
    expect((await job(j0.id)).status).toBe('no_rider');
    expect((await svc('svc_dispatch_shop_action', [j0.id, null, s.id, s.owner, 'give_to', r.staffId, null, CH])).reason).toBe('given');
    const f = (await offers(j0.id)).find((x) => x.staff_id === r.staffId)!;
    expect(f).toMatchObject({ status: 'accepted', channel_id: CH });
    const ctx = await jobMessage(j0.id, r.phone);
    expect((await act(f.offer_token, r.phone, 'arrived', ctx, CH2)).reply).toBe('invalid');
    expect((await act(f.offer_token, r.phone, 'arrived', ctx)).reply).toBe('arrived');
    expect((await act(f.offer_token, r.phone, 'show_pickup_code', ctx)).reply).toBe('pickup_code_sent');
    const j1 = await job(j0.id);
    expect((await svc('svc_dispatch_hand_over', [j0.id, s.id, s.owner, r.staffId, j1.version, (await secrets(j0.id)).pickup_code])).ok).toBe(true);
    expect((await act(f.offer_token, r.phone, 'delivered', ctx)).reply).toBe('code_prompt');
    const code = (await secrets(j0.id)).delivery_code;
    // The customer's code counts only on the job's own channel (B P3-4): elsewhere it goes to the normal bot.
    expect((await svc('svc_dispatch_delivery_code', [r.phone, CH2, null, code])).reply).toBe('not_awaiting');
    expect((await secrets(j0.id)).code_attempts).toBe(0);
    expect((await svc('svc_dispatch_delivery_code', [r.phone, CH, null, code])).reply).toBe('delivered');
    expect(await ordStatus(o)).toBe('delivered');

    // A rider on duty here: their shift's channel wins over the one the server passes.
    const r2 = await addRider(s, 'Tunde'); await onDuty(r2, [s.id], CH2);
    const o2 = await order(s, { status: 'ready' });
    await reconcile(o2);
    const j2 = await jobOf(o2);
    expect((await svc('svc_dispatch_shop_action', [j2.id, null, s.id, s.owner, 'give_to', r2.staffId, null, CH])).reason).toBe('given');
    expect((await offers(j2.id)).find((x) => x.staff_id === r2.staffId)).toMatchObject({ status: 'accepted', channel_id: CH2 });
  });

  it('one-by-one: 3 minutes per rider, then the next; No rider only after the last (F25), past the 5 minutes', async () => {
    const s = await shop({ mode: 'sequential' });
    const rs = [await addRider(s, 'A'), await addRider(s, 'B'), await addRider(s, 'C')];
    for (const r of rs) await onDuty(r, [s.id]);
    const o = await order(s, { status: 'ready' });
    expect(await reconcile(o)).toBe('release:released');
    const j = await jobOf(o);
    const seen = new Set<string>();
    for (let k = 1; k <= 3; k++) {
      const open = (await offers(j.id)).filter((f) => f.status === 'offered');
      expect(open).toHaveLength(1);
      seen.add(open[0].staff_id);
      const left = new Date(open[0].expires_at).getTime() - Date.now();
      expect(left).toBeGreaterThan(170_000); expect(left).toBeLessThanOrEqual(180_000);
      expect(new Date((await job(j.id)).offers_expire_at).getTime()).toBe(new Date(open[0].expires_at).getTime());
      const sent = await sendOffers(j.id);
      // This rider's 3 minutes run out; the job has been open longer than 5 minutes by now.
      await q(`UPDATE public.delivery_offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [open[0].id]);
      await q(`UPDATE public.delivery_jobs SET offers_expire_at = now() - interval '1 second', released_at = now() - interval '7 minutes' WHERE id = $1`, [j.id]);
      const mine = sent.get(open[0].rider_phone)!;
      // A late tap is too late for that rider; it never ends the job while riders remain.
      expect((await act(mine.token, open[0].rider_phone, 'accept', mine.ctx)).reply).toBe('too_late');
      expect((await job(j.id)).status).toBe('offered');
      expect(await tick(j.id)).toBe(k < 3 ? 'offered' : 'no_rider');
    }
    expect(seen.size).toBe(3);
    expect(await job(j.id)).toMatchObject({ status: 'no_rider', needs_attention: 'no_rider' });
    expect((await offers(j.id)).map((f) => f.status)).toEqual(['expired', 'expired', 'expired']);
  });

  it('S11: Accept re-checks the shop; a live job at a suspended or inactive shop goes to the shop', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const o = await order(s, { status: 'ready' });
    expect(await reconcile(o)).toBe('release:released');
    const j = await jobOf(o);
    const mine = (await sendOffers(j.id)).get(r.phone)!;
    await q(`UPDATE public.businesses SET messaging_suspended = true WHERE id = $1`, [s.id]);
    expect((await act(mine.token, r.phone, 'accept', mine.ctx)).reply).toBe('too_late');
    expect(await job(j.id)).toMatchObject({ status: 'manual', needs_attention: 'shop_unavailable', rider_staff_id: null });
    expect((await outbox(j.id)).some((x) => x.kind === 'customer_accepted')).toBe(false);

    const s2 = await shop();
    const r2 = await addRider(s2); await onDuty(r2, [s2.id]);
    const { jobId } = await acceptedJob(s2, r2);
    expect(await tick(jobId)).toBe('nothing');
    await q(`UPDATE public.businesses SET status = 'suspended' WHERE id = $1`, [s2.id]);
    expect(await tick(jobId)).toBe('closed');
    expect(await job(jobId)).toMatchObject({ status: 'manual', needs_attention: 'shop_unavailable' });
    expect((await outbox(jobId)).map((x) => x.kind)).toEqual(expect.arrayContaining(['rider_job_closed', 'shop_needs_you']));
  });

  it('S3: blocking, suspending or opting out the rider moves their live job; the code steps re-check the rider', async () => {
    const s = await shop();
    // Blocked by the shop: the timer moves the accepted job.
    const r1 = await addRider(s); await onDuty(r1, [s.id]);
    const a1 = await acceptedJob(s, r1);
    await q(`INSERT INTO public.blocked_phones (business_id, phone) VALUES ($1, $2)`, [s.id, `+${r1.phone}`]);
    expect(await tick(a1.jobId)).toBe('closed');
    expect(await job(a1.jobId)).toMatchObject({ status: 'manual', needs_attention: 'rider_blocked' });
    // Suspended on Waaiio while waiting for the customer's code: the right code no longer delivers.
    const r2 = await addRider(s); await onDuty(r2, [s.id]);
    const a2 = await acceptedJob(s, r2);
    const v2 = (await job(a2.jobId)).version;
    await svc('svc_dispatch_hand_over', [a2.jobId, s.id, s.owner, r2.staffId, v2, (await secrets(a2.jobId)).pickup_code]);
    const ctx2 = await jobMessage(a2.jobId, r2.phone);
    expect((await act(a2.token, r2.phone, 'delivered', ctx2)).reply).toBe('code_prompt');
    await q(`INSERT INTO public.customer_suspensions (phone, reason, suspended_by) VALUES ($1, 'm599 test', $2)`, [r2.phone, s.owner]);
    expect((await svc('svc_dispatch_delivery_code', [r2.phone, CH, null, (await secrets(a2.jobId)).delivery_code])).reply).toBe('invalid');
    expect(await job(a2.jobId)).toMatchObject({ status: 'manual', needs_attention: 'rider_blocked' });
    expect(await ordStatus(a2.orderId)).toBe('shipped');
    // Opted out of this shop's messages: the next tap moves the job; the shop's hand-over is refused too.
    const r3 = await addRider(s); await onDuty(r3, [s.id]);
    const a3 = await acceptedJob(s, r3);
    const ctx3 = await jobMessage(a3.jobId, r3.phone);
    await q(`INSERT INTO public.messaging_opt_outs (phone, business_id, opt_out_type) VALUES ($1, $2, 'all')`, [r3.phone, s.id]);
    const v3 = (await job(a3.jobId)).version;
    expect((await svc('svc_dispatch_hand_over', [a3.jobId, s.id, s.owner, r3.staffId, v3, (await secrets(a3.jobId)).pickup_code])).reason).toBe('job_changed');
    expect(await job(a3.jobId)).toMatchObject({ status: 'manual', needs_attention: 'rider_blocked' });
    expect((await act(a3.token, r3.phone, 'arrived', ctx3)).reply).toBe('invalid');
    expect(await ordStatus(a3.orderId)).toBe('ready');
  });

  it('S6 cross-shop: R wins A1 holding an offer on B1 while S wins B1 holding an offer on A1, in parallel', async () => {
    for (let round = 0; round < 5; round++) {
      const A = await shop(), B = await shop(), C = await shop();
      const R = await addRider(A, 'R'), S = await addRider(A, 'S');
      for (const x of [B, C]) { await addRider(x, 'R', R.phone); await addRider(x, 'S', S.phone); }
      await onDuty(R, [A.id, B.id, C.id]); await onDuty(S, [A.id, B.id, C.id]);
      const oA = await order(A, { status: 'ready' }), oB = await order(B, { status: 'ready' }), oC = await order(C, { status: 'ready' });
      for (const o of [oA, oB, oC]) expect(await reconcile(o)).toBe('release:released');
      const jA = await jobOf(oA), jB = await jobOf(oB), jC = await jobOf(oC);
      const sA = await sendOffers(jA.id), sB = await sendOffers(jB.id);
      await sendOffers(jC.id);
      const rA = sA.get(R.phone)!, sb = sB.get(S.phone)!;
      const [x, y] = await Promise.all([act(rA.token, R.phone, 'accept', rA.ctx), act(sb.token, S.phone, 'accept', sb.ctx)]);
      expect([x.reply, y.reply]).toEqual(['accepted', 'accepted']);
      expect((await job(jA.id)).rider_phone).toBe(R.phone);
      expect((await job(jB.id)).rider_phone).toBe(S.phone);
      // The crossed taps lose cleanly ("already taken"), never an error.
      const rB = sB.get(R.phone)!, sa = sA.get(S.phone)!;
      const [x2, y2] = await Promise.all([act(rB.token, R.phone, 'accept', rB.ctx), act(sa.token, S.phone, 'accept', sa.ctx)]);
      expect([x2.reply, y2.reply]).toEqual(['taken', 'taken']);
      // Both withdrawals of the winners' other offers at once (the outbox rows): no deadlock, both end.
      const [w1, w2] = await Promise.all([svc('svc_dispatch_withdraw_other_offers', [R.riderId]),
        svc('svc_dispatch_withdraw_other_offers', [S.riderId])]);
      expect([w1, w2]).toEqual([1, 1]);
      expect((await offers(jC.id)).map((f) => f.status)).toEqual(['expired', 'expired']);
    }
  });

  it('Hand over racing Wrong person, order cancel, Stop dispatch and a grant revoke: one order of events, never half', async () => {
    for (const rival of ['wrong_person', 'cancel', 'stop', 'revoke'] as const) {
      for (let round = 0; round < 3; round++) {
        const s = await shop();
        const r = await addRider(s); await onDuty(r, [s.id]);
        const { jobId, orderId } = await acceptedJob(s, r);
        const v = (await job(jobId)).version, code = (await secrets(jobId)).pickup_code;
        let actor = s.owner, memberId: string | null = null;
        if (rival === 'revoke') {
          const uid = randomUUID(), mail = `${uid}@m599.test`;
          await q('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())', [uid, mail]);
          memberId = (await q(`INSERT INTO public.business_members (business_id, user_id, email, role, status) VALUES ($1, $2, $3, 'staff', 'active') RETURNING id`,
            [s.id, uid, mail]))[0].id;
          await svc('svc_handover_grant_set', [s.id, s.owner, memberId, true]);
          actor = uid;
        }
        const other = rival === 'cancel' ? setStatus(orderId, 'cancelled').then(() => reconcile(orderId))
          : rival === 'revoke' ? svc('svc_handover_grant_set', [s.id, s.owner, memberId, false])
          : svc('svc_dispatch_shop_action', [jobId, null, s.id, s.owner, rival, null, null, null]);
        const [h, o] = await Promise.all([svc('svc_dispatch_hand_over', [jobId, s.id, actor, r.staffId, v, code]), other]);
        const j = await job(jobId), os = await ordStatus(orderId);
        if (rival === 'wrong_person') {
          expect([h.ok, o.ok].filter(Boolean)).toHaveLength(1);
          if (h.ok) expect([j.status, os, o.reason]).toEqual(['picked_up', 'shipped', 'invalid']);
          else expect([h.reason, os, j.rider_staff_id]).toEqual(['job_changed', 'ready', null]);
        } else if (rival === 'cancel') {
          expect([j.status, os]).toEqual(['cancelled', 'cancelled']);
          expect(h.ok ? 'handed_over' : h.reason).toMatch(/handed_over|job_changed/);
        } else if (rival === 'stop') {
          expect(o).toMatchObject({ ok: true, reason: 'stopped' });
          expect(j.status).toBe('cancelled');
          expect(os).toBe(h.ok ? 'shipped' : 'ready');
        } else {
          expect(h.ok ? 'ok' : h.reason).toMatch(/ok|not_allowed/);
          expect([j.status, os]).toEqual(h.ok ? ['picked_up', 'shipped'] : ['accepted', 'ready']);
          expect((await q('SELECT count(*)::int AS n FROM public.order_handover_grants WHERE member_id = $1 AND revoked_at IS NULL', [memberId]))[0].n).toBe(0);
        }
      }
    }
  });

  it('customer code: the 15-minute window ends back at picked_up; another job\'s pickup code is a wrong try', async () => {
    const s = await shop();
    const r1 = await addRider(s), r2 = await addRider(s);
    await onDuty(r1, [s.id]); await onDuty(r2, [s.id]);
    const a = await acceptedJob(s, r1);
    const b = await acceptedJob(s, r2);
    let codeA = (await secrets(a.jobId)).pickup_code, codeB = (await secrets(b.jobId)).pickup_code;
    while (codeA === codeB) {
      await svc('svc_dispatch_shop_action', [b.jobId, null, s.id, s.owner, 'give_to', r2.staffId, null, CH]);
      codeB = (await secrets(b.jobId)).pickup_code;
    }
    const vB = (await job(b.jobId)).version;
    expect(await svc('svc_dispatch_hand_over', [b.jobId, s.id, s.owner, r2.staffId, vB, codeA])).toEqual({ ok: false, reason: 'wrong_code', tries_left: 4 });
    expect(await job(a.jobId)).toMatchObject({ status: 'accepted' });
    expect((await secrets(a.jobId)).pickup_attempts).toBe(0);
    expect((await job(b.jobId)).status).toBe('accepted');
    // Another shop cannot enter this shop's job at all, and this shop's code is a wrong try on its own job.
    const t = await shop();
    const r3 = await addRider(t); await onDuty(r3, [t.id]);
    const c = await acceptedJob(t, r3);
    expect((await svc('svc_dispatch_hand_over', [a.jobId, t.id, t.owner, r1.staffId, (await job(a.jobId)).version, codeA])).reason).toBe('not_found');
    const codeC = (await secrets(c.jobId)).pickup_code;
    if (codeC !== codeA) {
      expect((await svc('svc_dispatch_hand_over', [c.jobId, t.id, t.owner, r3.staffId, (await job(c.jobId)).version, codeA])).reason).toBe('wrong_code');
    }
    expect(await job(a.jobId)).toMatchObject({ status: 'accepted' });

    // The customer's code window: 15 minutes, then back to picked_up; Delivered opens a new window.
    const va = (await job(a.jobId)).version;
    expect((await svc('svc_dispatch_hand_over', [a.jobId, s.id, s.owner, r1.staffId, va, codeA])).ok).toBe(true);
    const ctx = await jobMessage(a.jobId, r1.phone);
    expect((await act(a.token, r1.phone, 'delivered', ctx)).reply).toBe('code_prompt');
    const until = new Date((await secrets(a.jobId)).awaiting_code_until).getTime() - Date.now();
    expect(until).toBeGreaterThan(14 * 60_000); expect(until).toBeLessThanOrEqual(15 * 60_000);
    await q(`UPDATE public.delivery_job_secrets SET awaiting_code_until = now() - interval '1 second' WHERE job_id = $1`, [a.jobId]);
    const dc = (await secrets(a.jobId)).delivery_code;
    expect((await svc('svc_dispatch_delivery_code', [r1.phone, CH, null, dc])).reply).toBe('code_time_up');
    expect((await job(a.jobId)).status).toBe('picked_up');
    expect((await act(a.token, r1.phone, 'delivered', ctx)).reply).toBe('code_prompt');
    await q(`UPDATE public.delivery_job_secrets SET awaiting_code_until = now() - interval '1 second' WHERE job_id = $1`, [a.jobId]);
    expect(await tick(a.jobId)).toBe('code_time_up');
    expect((await job(a.jobId)).status).toBe('picked_up');
    expect((await outbox(a.jobId)).some((x) => x.kind === 'rider_code_time_up')).toBe(true);
    expect((await secrets(a.jobId)).code_attempts).toBe(0);
  });

  it('invites: template tap must answer the template sent; 7-day expiry; re-invite once a day, 3 in total; 20 a day', async () => {
    const s = await shop();
    const backdate = async (phoneHash: string) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica'); // test only: age the append-only log
        await c.query(`UPDATE public.rider_consents SET created_at = created_at - interval '25 hours' WHERE business_id = $1 AND phone_hash = $2`, [s.id, phoneHash]);
        await c.query('COMMIT');
      } finally { c.release(); }
    };
    const expireInvites = (staffId: string) => q(`UPDATE public.rider_invites SET expires_at = now() - interval '1 second' WHERE staff_id = $1`, [staffId]);

    // Template tap: only an answer to the template Waaiio recorded as sent (B P3-1, F49/S22).
    const p1 = nextPhone(), h1 = `ph-${p1}`;
    const l1 = await svc('svc_rider_link_create', [s.id, s.owner, 'Tolu', p1, 'dashboard', hash(), h1]);
    const tap = (inviteId: string, ctx: string | null, phone = p1, ph = h1) =>
      svc('svc_rider_invite_respond', [inviteId, null, phone, CH, ctx, null, 'accept', ph]);
    expect((await tap(l1.invite_id, 'wamid.T1')).reply).toBe('invalid'); // nothing sent yet
    await svc('svc_rider_invite_sent', [l1.invite_id, 'wamid.T1', false]);
    expect((await q('SELECT sends, template_message_id, delivery_failed_at FROM public.rider_invites WHERE id = $1', [l1.invite_id]))[0])
      .toEqual({ sends: 1, template_message_id: 'wamid.T1', delivery_failed_at: null });
    expect((await tap(l1.invite_id, 'wamid.OTHER')).reply).toBe('invalid');
    // 7 days: after that, the right tap is too late.
    await expireInvites(l1.staff_id);
    expect((await tap(l1.invite_id, 'wamid.T1')).reply).toBe('invite_expired');
    // Re-invite: once in 24 hours, 3 times in total for this shop and number.
    const re = () => svc('svc_rider_reinvite', [s.id, s.owner, l1.staff_id, hash(), h1]);
    const re1 = await re();
    expect(re1).toMatchObject({ ok: true, reinvites_left: 2 });
    await expireInvites(l1.staff_id);
    expect(await re()).toEqual({ ok: false, reason: 'once_a_day' });
    await backdate(h1);
    expect(await re()).toMatchObject({ ok: true, reinvites_left: 1 });
    await expireInvites(l1.staff_id); await backdate(h1);
    const re3 = await re();
    expect(re3).toMatchObject({ ok: true, reinvites_left: 0 });
    // The latest template answers; a failed send is recorded for the shop (S-W4d).
    await svc('svc_rider_invite_sent', [re3.invite_id, null, true]);
    expect((await q('SELECT delivery_failed_at FROM public.rider_invites WHERE id = $1', [re3.invite_id]))[0].delivery_failed_at).not.toBeNull();
    await svc('svc_rider_invite_sent', [re3.invite_id, 'wamid.T3', false]);
    expect((await tap(re1.invite_id, 'wamid.T3')).reply).toBe('invalid'); // an old invite does not answer the new template
    await expireInvites(l1.staff_id); await backdate(h1);
    expect(await re()).toEqual({ ok: false, reason: 'no_more' });

    // 20 invites a day per shop.
    const s2 = await shop();
    let made = 0, last: any;
    for (let i = 0; i < 25; i++) {
      const p = nextPhone();
      last = await svc('svc_rider_link_create', [s2.id, s2.owner, `R${i}`, p, 'dashboard', hash(), `ph-${p}`]);
      if (!last.ok) break;
      made++;
    }
    expect(made).toBe(20);
    expect(last).toEqual({ ok: false, reason: 'daily_limit' });
  });

  it('paid proof negatives: awaiting approval, unpaid balance, fully refunded, cancelled then confirmed again', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const ppa = await order(s, { status: 'paid_pending_approval' });
    expect(await reconcile(ppa)).toBe('nothing');
    const bal = await order(s);
    await q(`UPDATE public.orders SET balance_amount = 500, balance_paid_at = NULL WHERE id = $1`, [bal]);
    await setStatus(bal, 'ready');
    expect(await reconcile(bal)).toBe('not_eligible');
    const full = await order(s);
    await q(`UPDATE public.payments SET status = 'refunded' WHERE order_id = $1`, [full]);
    await setStatus(full, 'ready');
    expect(await reconcile(full)).toBe('not_eligible');
    // Cancelled, then typed back to confirmed and ready: no proof (never paid, or refunded) -> never dispatched.
    const unpaid = await order(s, { paid: false, status: 'cancelled' });
    const refunded = await order(s, { status: 'cancelled' });
    await q(`UPDATE public.payments SET status = 'refunded' WHERE order_id = $1`, [refunded]);
    for (const o of [unpaid, refunded]) {
      await setStatus(o, 'confirmed'); expect(await reconcile(o)).toBe('not_eligible');
      await setStatus(o, 'ready'); expect(await reconcile(o)).toBe('not_eligible');
    }
    for (const o of [ppa, bal, full, unpaid, refunded]) expect(await jobOf(o)).toBeUndefined();
    expect((await q(`SELECT count(*)::int AS n FROM public.delivery_offers WHERE business_id = $1`, [s.id]))[0].n).toBe(0);
  });

  it('paid proof gone at Accept and at Hand over: the job goes to the shop, nothing is sent out', async () => {
    const s = await shop();
    const r = await addRider(s); await onDuty(r, [s.id]);
    const o = await order(s, { status: 'ready' });
    expect(await reconcile(o)).toBe('release:released');
    const j = await jobOf(o);
    const mine = (await sendOffers(j.id)).get(r.phone)!;
    await q(`UPDATE public.payments SET refund_amount = amount WHERE order_id = $1`, [o]);
    expect((await act(mine.token, r.phone, 'accept', mine.ctx)).reply).toBe('too_late');
    expect(await job(j.id)).toMatchObject({ status: 'manual', needs_attention: 'proof_gone', rider_staff_id: null });
    expect((await outbox(j.id)).some((x) => x.kind === 'rider_job' || x.kind === 'customer_accepted')).toBe(false);

    const { jobId, orderId } = await acceptedJob(s, r);
    const v = (await job(jobId)).version, code = (await secrets(jobId)).pickup_code;
    await q(`UPDATE public.payments SET refund_amount = amount / 2 WHERE order_id = $1`, [orderId]);
    expect((await svc('svc_dispatch_hand_over', [jobId, s.id, s.owner, r.staffId, v, code])).reason).toBe('job_changed');
    expect(await job(jobId)).toMatchObject({ status: 'manual', needs_attention: 'proof_gone' });
    expect(await ordStatus(orderId)).toBe('ready');
    expect((await secrets(jobId)).pickup_code).toBeNull();
  });

  it('a job left with the shop closes when the order is later cancelled or delivered (no stale banner)', async () => {
    const s = await shop();
    const o1 = await order(s, { status: 'ready' });
    expect(await reconcile(o1)).toBe('release:no_rider');
    await setStatus(o1, 'cancelled');
    expect((await q(`SELECT count(*)::int AS n FROM public.delivery_outbox WHERE order_id = $1 AND kind = 'reconcile' AND step LIKE '%:cancelled'`, [o1]))[0].n).toBe(1);
    expect(await reconcile(o1)).toBe('closed:cancelled');
    expect(await jobOf(o1)).toMatchObject({ status: 'cancelled', close_reason: 'order_cancelled', needs_attention: null });
    const o2 = await order(s, { status: 'ready' });
    expect(await reconcile(o2)).toBe('release:no_rider');
    await setStatus(o2, 'shipped');
    await setStatus(o2, 'delivered');
    expect(await reconcile(o2)).toBe('closed:delivered');
    expect(await jobOf(o2)).toMatchObject({ status: 'delivered', close_reason: 'shop_delivered', needs_attention: null });
    // Mark delivered on a job the shop handles by hand: dispatch's own write, no second close.
    expect(await reconcile(o2)).toBe('nothing');
  });
});

describe('rollback and re-run (Release Gate V2 §2)', () => {
  it('the rollback removes exactly what M599 adds; M599 re-applies; a second run changes nothing', async () => {
    const strip = (f: string) => readFileSync(join(process.cwd(), f), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
    const MIGRATION = strip('supabase/migrations/599_rider_dispatch_core.sql');
    const ROLLBACK = strip('docs/ops/599-rider-dispatch-rollback.sql');
    // M605 (Waaiio Delivery riders) has foreign keys to riders and delivery_jobs: it is rolled back first.
    const ROLLBACK_605 = strip('docs/ops/605-waaiio-delivery-riders-rollback.sql');
    // M611 (rider web hardening) adds rider_ functions over M599's: rolled back first, re-applied after M599.
    const ROLLBACK_611 = strip('docs/ops/611-rider-web-hardening-rollback.sql');
    const M611 = strip('supabase/migrations/611_rider_web_hardening.sql');
    // M613 (rider multi-job) replaces M599 functions and points riders at delivery_jobs: rolled back first of all,
    // re-applied last.
    const ROLLBACK_613 = strip('docs/ops/613-rider-multi-job-rollback.sql');
    const M613 = strip('supabase/migrations/613_rider_multi_job.sql');
    // M617 (Waaiio Delivery desk) wraps four M599/M613 functions and is built on M605/M609: rolled back before
    // anything is measured (M605's rollback below would take away what M617 needs to re-apply).
    const ROLLBACK_617 = strip('docs/ops/617-waaiio-delivery-desk-rollback.sql');
    // M624 (rider payouts) has foreign keys and a trigger on M609's rider_earnings and is built on M617: rolled back
    // before M617.
    const ROLLBACK_624 = strip('docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql');
    // M631 (manual rider payments) is built on M624: rolled back before M624.
    const ROLLBACK_631 = strip('docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql');
    // M635 (manual pay hold) replaces M624/M631 functions: rolled back before M631.
    const ROLLBACK_635 = strip('docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql');
    // M688 (Waaiio Delivery PR-5b) desk alerts/stops FK-depend on M617's delivery_jobs and M603's delivery_cities:
    // rolled back first of all. Its objects are outside the shape counted below, so the measurements are unchanged.
    const ROLLBACK_688 = strip('docs/ops/688-waaiio-delivery-alerts-stops-rollback.sql');
    const shape = `SELECT
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE (n.nspname = 'private' AND p.proname ~ '^(dispatch_|rider_|handover_)')
           OR (n.nspname = 'public' AND p.proname ~ '^svc_(dispatch_|rider_|handover_|delivery_settings_set)'))::int AS fns,
      (SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('riders', 'delivery_settings', 'rider_shifts',
        'delivery_jobs', 'delivery_offers', 'delivery_job_secrets', 'delivery_message_refs', 'delivery_outbox', 'delivery_job_events',
        'order_handover_grants', 'rider_consents', 'rider_invites', 'rider_add_drafts', 'rider_web_logins', 'rider_web_sessions'))::int AS tables,
      (SELECT count(*) FROM pg_trigger WHERE tgname ~ '(dispatch|rider|handover|append_only)' AND tgname !~ '^late_payment_'
        AND tgname !~ '^(delivery_tariffs|delivery_operational_setting_changes|delivery_shop_terms)_append_only$'
        AND tgname <> 'trg_genuine_dispatch_guard_653' AND NOT tgisinternal)::int AS triggers,
      (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'business_staff' AND column_name ~ '^(is_rider|rider_)')::int AS cols,
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname ~ '^dispatch_')::int AS other_public`;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(ROLLBACK_688);
      await c.query(ROLLBACK_635);
      await c.query(ROLLBACK_631);
      await c.query(ROLLBACK_624);
      await c.query(ROLLBACK_617);
      const [live] = (await c.query(shape)).rows;
      expect(live).toMatchObject({ tables: 15, triggers: 7, cols: 5 });
      await c.query(ROLLBACK_613);
      await c.query(ROLLBACK_611);
      await c.query(ROLLBACK_605);
      await c.query(ROLLBACK);
      expect((await c.query(shape)).rows[0]).toEqual({ fns: 0, tables: 0, triggers: 0, cols: 0, other_public: live.other_public });
      await c.query(MIGRATION);
      await c.query(M611);
      await c.query(M613);
      expect((await c.query(shape)).rows[0]).toEqual(live);
      // M599 re-runs under M613's rollback only: re-run over M613 it would add back the 4-argument delivery-code
      // function beside M613's 5-argument one.
      await c.query(ROLLBACK_613);
      await c.query(MIGRATION);
      await c.query(M611);
      await c.query(M613);
      expect((await c.query(shape)).rows[0]).toEqual(live);
      await c.query(M613);
      expect((await c.query(shape)).rows[0]).toEqual(live);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
