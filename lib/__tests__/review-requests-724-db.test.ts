/**
 * M724 WhatsApp review requests — real PostgreSQL tests (#1729 r7, Owner-approved 2027-01-01).
 *
 * Runs against the full migration history (CI oracle database). Proves the DB rows of the r7
 * acceptance ledger:
 * - S2: review_requests has RLS on, no client policy and no anon/authenticated access; the four
 *   functions are SECURITY INVOKER, search_path=public, pg_temp, EXECUTE service_role only;
 *   claim -> dispatched barrier -> outcome, at most once; a cross-business source is refused.
 * - F6: two schedules for one order or booking (also in parallel) give one request.
 * - S2 (30 days): one shop + customer claimed in parallel, phone written with and without '+',
 *   gives one claim and one 'asked_recently'; an earlier failed or skipped request does not block;
 *   a phone that doesn't normalize is stored 'skipped' / 'no_phone' and is never claimed.
 * - S3 / F9: a second rating for one booking or order conflicts.
 * - S11: saving ratings leaves businesses.rating_avg unchanged.
 * - S17: 'new_review' is in the alert_kind CHECK, boxed 'owner_only', off by default for WhatsApp
 *   after a first agreement; both rewritten functions keep their attributes and grants.
 * - Rollback (S17): with a dispatched and a pending 'new_review' delivery present, both rows stay,
 *   alert_kind NULL; the dispatched row is otherwise unchanged; the pending row is 'suppressed' /
 *   'rollback_1729'; the old CHECK and bodies are back; re-applying M724 reproduces the catalog.
 *
 * FAILS, never skips, without a database:
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_test npx vitest run lib/__tests__/review-requests-724-db.test.ts
 */
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { join } from 'path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerPhoneBlockKey } from '@/lib/customer-block';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M724 review request tests');

const ROOT = join(__dirname, '..', '..');
const M724 = join(ROOT, 'supabase/migrations/724_review_requests.sql');
const ROLLBACK = join(ROOT, 'docs/ops/724-review-requests-rollback.sql');

function psql(sql: string): string {
  return execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 30000 }).trim();
}
function psqlFile(file: string): void {
  execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1 -f "${file}"`, { encoding: 'utf-8', timeout: 60000, stdio: 'pipe' });
}
const asService = (sql: string) => psql(`SET ROLE service_role; ${sql}`);
const json = (sql: string) => JSON.parse(asService(sql));

const run = randomUUID().slice(0, 8);
const OWNER = randomUUID();
const OTHER_OWNER = randomUUID();
const BIZ = randomUUID();
const BIZ_B = randomUUID();
const SHARED = randomUUID();
const digits = run.replace(/\D/g, '').padEnd(8, '4').slice(0, 8);
const OWNER_PHONE = `+23480${digits}`;
let pool: pg.Pool;

const order = (biz = BIZ) => psql(`INSERT INTO orders (business_id, user_id, status) VALUES ('${biz}', '${biz === BIZ ? OWNER : OTHER_OWNER}', 'delivered') RETURNING id;`);
const booking = (biz = BIZ) => psql(`INSERT INTO bookings (business_id, user_id, reference_code, date, time, party_size, status, flow_type)
  VALUES ('${biz}', '${biz === BIZ ? OWNER : OTHER_OWNER}', 'RV-${randomUUID().slice(0, 8)}', current_date, '10:00', 1, 'completed', 'scheduling') RETURNING id;`);
const lit = (v: string | null) => (v === null ? 'NULL' : `'${v.replace(/'/g, "''")}'`);
const schedule = (o: { biz?: string; orderId?: string | null; bookingId?: string | null; phone: string; key?: string | null; due?: string }) =>
  json(`SELECT public.svc_review_request_schedule('${o.biz ?? BIZ}', ${lit(o.orderId ?? null)}, ${lit(o.bookingId ?? null)},
    ${lit(o.phone)}, ${lit(o.key === undefined ? customerPhoneBlockKey(o.phone, 'NG') : o.key)}, ${o.due ?? "now() - interval '1 minute'"});`);
const claim = (id: string) => json(`SELECT public.svc_review_request_claim('${id}');`);
const request = (id: string) => JSON.parse(psql(`SELECT row_to_json(r) FROM review_requests r WHERE id='${id}';`));
/** A fresh customer phone per test, so the 30-day limit of one test never touches another. */
const phone = (n: number) => `+2348${String(n).padStart(2, '0')}${digits.slice(0, 7)}`;

describe('M724 review requests (real PostgreSQL)', () => {
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
    // The CI database does not replay Supabase's default privileges; mirror them for what M562/M724 read.
    psql(`GRANT SELECT, INSERT, UPDATE ON public.orders, public.bookings, public.businesses, public.whatsapp_channels,
      public.platform_config_versions, public.customer_feedback, public.customer_subscriptions, public.whatsapp_config TO service_role;`);
    for (const [id, email] of [[OWNER, `owner-724-${run}@test.com`], [OTHER_OWNER, `other-724-${run}@test.com`]]) {
      psql(`INSERT INTO auth.users (id, email) VALUES ('${id}', '${email}') ON CONFLICT (id) DO NOTHING;
            INSERT INTO profiles (id, email) VALUES ('${id}', '${email}') ON CONFLICT (id) DO NOTHING;`);
    }
    for (const [id, owner] of [[BIZ, OWNER], [BIZ_B, OTHER_OWNER]]) {
      psql(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, subscription_tier)
        VALUES ('${id}', 'Shop ${run}', 'shop-724-${id.slice(0, 8)}', '${owner}', 'NG', '1 Test', 'T', 'T', '+1', 'free');`);
    }
    psql(`INSERT INTO whatsapp_channels (id, country_code, phone_number, channel_type, is_active, provider, phone_number_id)
          VALUES ('${SHARED}', 'NG', '+2340002${digits.slice(0, 4)}', 'shared', true, 'meta_cloud', 'pn-724-${run}');`);
    const pricing = { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: { utility: 1300, service: 0, '*': 500 } } } };
    psql(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
      VALUES ('${JSON.stringify({ messaging_financial_gate: true, messaging_pricing: pricing })}'::jsonb, clock_timestamp(), '${OWNER}');`);
  });
  afterAll(async () => { await pool?.end(); });

  it('S2: RLS on, no client policy, no API-role access; functions INVOKER, pinned search_path, service_role only', () => {
    expect(psql(`SELECT relrowsecurity FROM pg_class WHERE oid='public.review_requests'::regclass;`)).toBe('t');
    expect(psql(`SELECT count(*) FROM pg_policies WHERE schemaname='public' AND tablename='review_requests';`)).toBe('0');
    for (const role of ['anon', 'authenticated']) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        expect(psql(`SELECT has_table_privilege('${role}', 'public.review_requests', '${priv}');`)).toBe('f');
      }
    }
    for (const sig of ['public.svc_review_request_schedule(uuid,uuid,uuid,text,text,timestamp with time zone)',
      'public.svc_review_request_claim(uuid)', 'public.svc_review_request_mark_dispatched(uuid,uuid)',
      'public.svc_review_request_outcome(uuid,uuid,text,text,text)']) {
      expect(psql(`SELECT prosecdef FROM pg_proc WHERE oid='${sig}'::regprocedure;`)).toBe('f');
      expect(psql(`SELECT array_to_string(proconfig, ';') FROM pg_proc WHERE oid='${sig}'::regprocedure;`)).toBe('search_path=public, pg_temp');
      for (const role of ['anon', 'authenticated']) expect(psql(`SELECT has_function_privilege('${role}', '${sig}', 'EXECUTE');`)).toBe('f');
      expect(psql(`SELECT has_function_privilege('service_role', '${sig}', 'EXECUTE');`)).toBe('t');
    }
  });

  it('S2: claim -> dispatched -> sent, at most once; outcomes out of order are refused', () => {
    const s = schedule({ orderId: order(), phone: phone(1) });
    expect(s).toMatchObject({ scheduled: true, status: 'scheduled' });
    const c = claim(s.id);
    expect(c).toMatchObject({ claimed: true, business_id: BIZ, customer_phone: phone(1) });
    expect(claim(s.id)).toMatchObject({ claimed: false, reason: 'not_scheduled' });
    expect(json(`SELECT public.svc_review_request_outcome('${s.id}', '${c.claim_token}', 'sent', null, 'wamid.x');`))
      .toMatchObject({ recorded: false, reason: 'invalid_transition' }); // not past the barrier yet
    expect(json(`SELECT public.svc_review_request_mark_dispatched('${s.id}', '${randomUUID()}');`)).toMatchObject({ dispatched: false });
    expect(json(`SELECT public.svc_review_request_mark_dispatched('${s.id}', '${c.claim_token}');`)).toMatchObject({ dispatched: true });
    expect(json(`SELECT public.svc_review_request_mark_dispatched('${s.id}', '${c.claim_token}');`)).toMatchObject({ dispatched: false });
    expect(claim(s.id)).toMatchObject({ claimed: false, reason: 'not_scheduled' }); // dispatched is never claimed again
    expect(json(`SELECT public.svc_review_request_outcome('${s.id}', '${c.claim_token}', 'sent', null, 'wamid.x');`)).toMatchObject({ recorded: true });
    expect(json(`SELECT public.svc_review_request_outcome('${s.id}', '${c.claim_token}', 'failed', 'late', null);`)).toMatchObject({ recorded: false });
    expect(request(s.id)).toMatchObject({ status: 'sent', provider_message_id: 'wamid.x' });
  });

  it('S2: a pre-send refusal is recorded from claiming; a request not yet due is not claimed', () => {
    const later = schedule({ bookingId: booking(), phone: phone(2), due: "now() + interval '1 hour'" });
    expect(claim(later.id)).toMatchObject({ claimed: false, reason: 'not_due' });
    const s = schedule({ bookingId: booking(), phone: phone(3) });
    const c = claim(s.id);
    expect(json(`SELECT public.svc_review_request_outcome('${s.id}', '${c.claim_token}', 'skipped', 'no_template', null);`)).toMatchObject({ recorded: true });
    expect(request(s.id)).toMatchObject({ status: 'skipped', reason: 'no_template' });
  });

  it('S2: a source from another business is refused; an invalid request is refused', () => {
    expect(schedule({ orderId: order(BIZ_B), phone: phone(4) })).toMatchObject({ scheduled: false, reason: 'cross_business_denied' });
    expect(schedule({ bookingId: booking(BIZ_B), phone: phone(4) })).toMatchObject({ scheduled: false, reason: 'cross_business_denied' });
    expect(json(`SELECT public.svc_review_request_schedule('${BIZ}', '${order()}', '${booking()}', '${phone(4)}', 'k', now());`))
      .toMatchObject({ scheduled: false, reason: 'invalid_request' });
  });

  it('F2: an order not yet Delivered, or a booking not Completed or checked out, is not scheduled', () => {
    for (const st of ['pending', 'confirmed', 'ready', 'cancelled']) {
      const o = psql(`INSERT INTO orders (business_id, user_id, status) VALUES ('${BIZ}', '${OWNER}', '${st}') RETURNING id;`);
      expect(schedule({ orderId: o, phone: phone(10) })).toMatchObject({ scheduled: false, reason: 'not_completed' });
    }
    const bk = (st: string, checkedOut: boolean) => psql(`INSERT INTO bookings (business_id, user_id, reference_code, date, time, party_size, status, flow_type, checked_out_at)
      VALUES ('${BIZ}', '${OWNER}', 'RV-${randomUUID().slice(0, 8)}', current_date, '10:00', 1, '${st}', 'scheduling', ${checkedOut ? 'now()' : 'NULL'}) RETURNING id;`);
    for (const st of ['pending', 'confirmed', 'in_progress', 'no_show', 'cancelled']) {
      expect(schedule({ bookingId: bk(st, false), phone: phone(10) })).toMatchObject({ scheduled: false, reason: 'not_completed' });
    }
    expect(schedule({ bookingId: bk('cancelled', true), phone: phone(10) })).toMatchObject({ scheduled: false, reason: 'not_completed' });
    expect(schedule({ bookingId: bk('confirmed', true), phone: phone(11) })).toMatchObject({ scheduled: true }); // checked out
    expect(psql(`SELECT count(*) FROM review_requests WHERE customer_phone='${phone(10)}';`)).toBe('0');
  });

  it('F6: scheduling one order or booking twice, also in parallel, gives one request', async () => {
    const o = order();
    expect(schedule({ orderId: o, phone: phone(5) })).toMatchObject({ scheduled: true });
    expect(schedule({ orderId: o, phone: phone(5) })).toMatchObject({ scheduled: false, reason: 'exists' });
    const b = booking();
    const key = customerPhoneBlockKey(phone(6), 'NG');
    const call = () => pool.query(`SELECT public.svc_review_request_schedule($1, NULL, $2, $3, $4, now()) AS r`, [BIZ, b, phone(6), key]);
    const results = await Promise.all([call(), call(), call()]);
    expect(results.filter(r => r.rows[0].r.scheduled === true)).toHaveLength(1);
    expect(psql(`SELECT count(*) FROM review_requests WHERE booking_id='${b}';`)).toBe('1');
  });

  it("S2 (30 days): parallel claims for one customer, written with and without '+', give one claim and one 'asked_recently'", async () => {
    const withPlus = phone(7);
    const withoutPlus = withPlus.slice(1);
    expect(customerPhoneBlockKey(withPlus, 'NG')).toBe(customerPhoneBlockKey(withoutPlus, 'NG'));
    const a = schedule({ orderId: order(), phone: withPlus });
    const b = schedule({ bookingId: booking(), phone: withoutPlus });
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    try {
      await c1.query('BEGIN');
      const first = (await c1.query('SELECT public.svc_review_request_claim($1) AS r', [a.id])).rows[0].r;
      expect(first).toMatchObject({ claimed: true });
      const c2pid = (await c2.query('SELECT pg_backend_pid() AS p')).rows[0].p;
      let settled = false;
      const second = c2.query('SELECT public.svc_review_request_claim($1) AS r', [b.id]).then(r => { settled = true; return r; });
      // Prove the second claim is blocked on the advisory lock the first transaction holds.
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const w = await pool.query(`SELECT 1 FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND NOT granted`, [c2pid]);
        waiting = w.rowCount === 1;
        if (!waiting) await new Promise(r => setTimeout(r, 50));
      }
      expect(waiting).toBe(true);
      expect(settled).toBe(false);
      expect(request(b.id)).toMatchObject({ status: 'scheduled' }); // nothing decided while blocked
      await c1.query('COMMIT');
      expect((await second).rows[0].r).toMatchObject({ claimed: false, reason: 'asked_recently' });
    } finally {
      // If an assertion failed before COMMIT, end the open transaction (and its advisory lock) and let the
      // waiting claim finish before the clients go back to the pool.
      await c1.query('ROLLBACK').catch(() => {});
      await c2.query('SELECT 1').catch(() => {});
      c1.release();
      c2.release();
    }
    expect(request(b.id)).toMatchObject({ status: 'skipped', reason: 'asked_recently' });
  });

  it('S2 (30 days): an earlier failed or skipped request does not block; another shop does not block', () => {
    const p = phone(8);
    const first = schedule({ orderId: order(), phone: p });
    const c = claim(first.id);
    json(`SELECT public.svc_review_request_outcome('${first.id}', '${c.claim_token}', 'failed', 'recipient_rejected', null);`);
    const second = schedule({ orderId: order(), phone: p });
    const c2 = claim(second.id);
    expect(c2).toMatchObject({ claimed: true });
    json(`SELECT public.svc_review_request_outcome('${second.id}', '${c2.claim_token}', 'skipped', 'refunded', null);`);
    const third = schedule({ bookingId: booking(), phone: p });
    expect(claim(third.id)).toMatchObject({ claimed: true });
    const otherShop = schedule({ biz: BIZ_B, orderId: order(BIZ_B), phone: p });
    expect(claim(otherShop.id)).toMatchObject({ claimed: true });
  });

  it("S2: a phone that doesn't normalize is stored 'skipped' / 'no_phone' and never claimed (no lock on an empty key)", () => {
    const s = schedule({ orderId: order(), phone: 'not a phone', key: null });
    expect(s).toMatchObject({ scheduled: false, status: 'skipped', reason: 'no_phone' });
    expect(request(s.id)).toMatchObject({ status: 'skipped', reason: 'no_phone', phone_key: null });
    expect(claim(s.id)).toMatchObject({ claimed: false, reason: 'not_scheduled' });
    expect(() => psql(`INSERT INTO review_requests (business_id, order_id, customer_phone, phone_key, due_at)
      VALUES ('${BIZ}', '${order()}', 'x', NULL, now());`)).toThrow(/review_requests_phone_key_check/);
  });

  it('S3 / F9: a second rating for one booking or order conflicts; S11: businesses.rating_avg is unchanged', () => {
    const before = psql(`SELECT rating_avg FROM businesses WHERE id='${BIZ}';`);
    const b = booking();
    const o = order();
    asService(`INSERT INTO customer_feedback (business_id, customer_phone, booking_id, rating) VALUES ('${BIZ}', '${phone(9)}', '${b}', 5);`);
    asService(`INSERT INTO customer_feedback (business_id, customer_phone, order_id, rating) VALUES ('${BIZ}', '${phone(9)}', '${o}', 2);`);
    expect(() => asService(`INSERT INTO customer_feedback (business_id, customer_phone, booking_id, rating) VALUES ('${BIZ}', '${phone(9)}', '${b}', 4);`))
      .toThrow(/customer_feedback_one_per_booking/);
    expect(() => asService(`INSERT INTO customer_feedback (business_id, customer_phone, order_id, rating) VALUES ('${BIZ}', '${phone(9)}', '${o}', 4);`))
      .toThrow(/customer_feedback_one_per_order/);
    // Ratings without an order or booking (today's typed feedback) are not limited.
    asService(`INSERT INTO customer_feedback (business_id, customer_phone, rating) VALUES ('${BIZ}', '${phone(9)}', 3), ('${BIZ}', '${phone(9)}', 3);`);
    expect(psql(`SELECT rating_avg FROM businesses WHERE id='${BIZ}';`)).toBe(before);
  });

  it("S17: 'new_review' is allowed, boxed owner_only, and off by default for WhatsApp after a first agreement", () => {
    expect(psql(`SELECT public.svc_merchant_alert_box('new_review');`)).toBe('owner_only');
    expect(psql(`SELECT public.svc_merchant_alert_box('low_stock');`)).toBe('owner_only');
    expect(psql(`SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname='merchant_notification_deliveries_alert_kind_check';`)).toContain("'new_review'");
    const agreed = json(`SELECT public.svc_record_merchant_alert_agreement('${BIZ}', '${OWNER}', '${OWNER_PHONE}', 'own', 'merchant-alerts-paid-v1', 1300, 'NGN', '${SHARED}', true);`);
    expect(agreed).toMatchObject({ recorded: true, first_opt_in: true });
    const prefs = JSON.parse(psql(`SELECT metadata->'notification_preferences' FROM businesses WHERE id='${BIZ}';`));
    expect(prefs.new_review).toEqual({ whatsapp: false });
    expect(prefs.low_stock).toEqual({ whatsapp: false });
    expect(prefs.new_order).toEqual({ whatsapp: true });
    const box = 'public.svc_merchant_alert_box(text)';
    const agr = 'public.svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)';
    expect(psql(`SELECT provolatile::text || l.lanname FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid='${box}'::regprocedure;`)).toBe('isql');
    expect(psql(`SELECT l.lanname FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid='${agr}'::regprocedure;`)).toBe('plpgsql');
    for (const sig of [box, agr]) {
      expect(psql(`SELECT prosecdef FROM pg_proc WHERE oid='${sig}'::regprocedure;`)).toBe('f');
      expect(psql(`SELECT array_to_string(proconfig, ';') FROM pg_proc WHERE oid='${sig}'::regprocedure;`)).toBe('search_path=public, pg_temp');
      for (const role of ['anon', 'authenticated']) expect(psql(`SELECT has_function_privilege('${role}', '${sig}', 'EXECUTE');`)).toBe('f');
      expect(psql(`SELECT has_function_privilege('service_role', '${sig}', 'EXECUTE');`)).toBe('t');
    }
  });

  it('rollback: new_review rows stay (dispatched unchanged, pending suppressed), old CHECK and bodies return; re-apply reproduces M724', () => {
    const recipient = psql(`SELECT id FROM merchant_notification_recipients WHERE business_id='${BIZ}' AND is_owner AND revoked_at IS NULL;`);
    expect(recipient).not.toBe('');
    // Off by default (S17): the M562 classify trigger drops a WhatsApp new_review row until the owner turns it on.
    const probe = () => psql(`INSERT INTO merchant_notification_deliveries
      (business_id, recipient_id, channel, address, whatsapp_channel_id, consent_verified_at, event, source_table, source_id, payload, alert_kind)
      VALUES ('${BIZ}', '${recipient}', 'whatsapp', '${OWNER_PHONE}', '${SHARED}', now(), 'owner_only', 'alert_events', gen_random_uuid(),
       '{}'::jsonb, 'new_review') RETURNING id;`);
    expect(probe()).toBe('');
    psql(`UPDATE businesses SET metadata = jsonb_set(metadata, '{notification_preferences,new_review}', '{"whatsapp":true}') WHERE id='${BIZ}';`);
    const delivery = (state: string) => psql(`INSERT INTO merchant_notification_deliveries
      (business_id, recipient_id, channel, address, whatsapp_channel_id, consent_verified_at, event, source_table, source_id, payload,
       state, alert_kind, event_key, dispatched_at, provider_id)
      VALUES ('${BIZ}', '${recipient}', 'whatsapp', '${OWNER_PHONE}', '${SHARED}', now(), 'owner_only', 'alert_events', gen_random_uuid(),
       '{"title":"New review"}'::jsonb, '${state}', 'new_review', 'review:${randomUUID()}',
       ${state === 'dispatched' ? 'now()' : 'NULL'}, ${state === 'dispatched' ? "'wamid.rv'" : 'NULL'}) RETURNING id;`);
    const sent = delivery('dispatched');
    const pending = delivery('pending');
    const rowOf = (id: string) => JSON.parse(psql(`SELECT row_to_json(d) FROM merchant_notification_deliveries d WHERE id='${id}';`));
    const sentBefore = rowOf(sent);
    const catalog = () => psql(`SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
      SELECT p.oid::regprocedure::text || md5(p.prosrc) || p.prosecdef || coalesce(array_to_string(p.proconfig, ','), '') || coalesce(p.proacl::text, '') AS x
        FROM pg_proc p WHERE p.oid IN ('public.svc_merchant_alert_box(text)'::regprocedure,
          'public.svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)'::regprocedure)
      UNION ALL SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname='merchant_notification_deliveries_alert_kind_check') s;`);
    const m724Catalog = catalog();

    psqlFile(ROLLBACK);
    const sentAfter = rowOf(sent);
    expect(sentAfter.alert_kind).toBeNull();
    expect({ ...sentAfter, alert_kind: 'new_review' }).toEqual(sentBefore);
    expect(rowOf(pending)).toMatchObject({ alert_kind: null, state: 'suppressed', reason: 'rollback_1729', lease_until: null });
    expect(psql(`SELECT to_regclass('public.review_requests') IS NULL AND to_regclass('public.customer_feedback_one_per_booking') IS NULL;`)).toBe('t');
    expect(psql(`SELECT public.svc_merchant_alert_box('new_review') IS NULL;`)).toBe('t');
    expect(psql(`SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname='merchant_notification_deliveries_alert_kind_check';`)).not.toContain('new_review');
    // The dispatcher never claims the suppressed row.
    expect(asService(`SELECT public.svc_claim_merchant_alert('${pending}') IS NULL;`)).toBe('t');
    psqlFile(ROLLBACK); // idempotent

    psqlFile(M724);
    expect(catalog()).toBe(m724Catalog);
    expect(psql(`SELECT to_regclass('public.review_requests') IS NOT NULL;`)).toBe('t');
  });
});
