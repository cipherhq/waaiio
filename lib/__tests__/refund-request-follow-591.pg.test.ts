/**
 * M591 on real PostgreSQL 17 (a clone of the catalog oracle's database: every
 * migration replayed with production default privileges). Owner 2026-12-07, D4
 * "Wait for Paystack to finish"; Q-D4a for the less common final statuses.
 *
 *   final state   refund_requests.refund_id (nullable uuid, FK refunds ON DELETE
 *                 SET NULL, partial index) and claim_token; private SECURITY DEFINER
 *                 trigger function, search_path '' and its own lock_timeout, callable
 *                 by nobody; the link function, SECURITY DEFINER, search_path '',
 *                 service_role only; one AFTER UPDATE OF status row trigger on
 *                 refunds; other refunds triggers and refund_requests policies unchanged
 *   link          the locked link call waits for an in-flight refund status write and
 *                 applies it; it links only a refund this approval made, and only
 *                 while this approval still holds the request
 *   follows       a linked request still 'processing' becomes approved when its
 *                 refund reaches success (also through the real finalize function)
 *                 or merchant_settled, and returns to pending (reviewer and link
 *                 cleared) on failed or declined, with one admin audit row each
 *   unchanged     every other refund status; requests not 'processing'; unlinked
 *                 requests
 *   never blocks  a failure inside the trigger leaves the refund write in place and
 *                 warns with the request and refund ids
 *   private       a shop owner's session cannot read the audit rows
 *   convergence   the migration applies twice with the same result
 *
 * Writes committed rows with fresh ids (the database is a disposable clone).
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M591 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/591_refund_request_follow_refund.sql'), 'utf8');
const admin = randomUUID();
const owner = randomUUID();
const noProfile = randomUUID();

let pool: pg.Pool;
const q = async <T = Record<string, unknown>>(text: string, values: unknown[] = []) => (await pool.query(text, values)).rows as T[];

async function asService(text: string, values: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(text, values); await c.query('COMMIT'); return rows;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 3 });
  const [{ v }] = await q<{ v: number }>(`SELECT current_setting('server_version_num')::int AS v`);
  if (v < 170000) throw new Error('PostgreSQL 17 required (production runs 17)');
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL`);
  for (const id of [admin, owner, noProfile]) await q(`INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT DO NOTHING`, [id]);
  await q(`ALTER TABLE auth.users ENABLE TRIGGER ALL`);
  // businesses.owner_id and admin_audit_logs.actor_id reference profiles; noProfile deliberately has none.
  for (const id of [admin, owner]) {
    await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'Follow', 'Refund', $2) ON CONFLICT DO NOTHING`, [id, `rr591-${id}@test.local`]);
  }
});
afterAll(async () => { await pool?.end(); });

/** A shop, a successful payment with its fee row, a refund in `refundStatus`, and a request linked to it. */
async function world(o: { refundStatus?: string; requestStatus?: string; reviewer?: string; linked?: boolean; claim?: string; refundBy?: string; refundRole?: string; refundAmount?: number } = {}) {
  const shop = randomUUID(), pay = randomUUID(), refund = randomUUID(), request = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1, $2, 'Follow shop', $3, '1 St', 'Lagos', '+2348000000591', 'active', 'free', 'NG', 'platform_managed')`, [shop, owner, `rr591-${shop}`]);
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, gateway_fee)
    VALUES ($1, $2, 100000, 'NGN', 'paystack', $3, 'success', now(), now(), 1600)`, [pay, shop, `rr591-${pay}`]);
  await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
    VALUES ($1, $2, false, 100000, 3, 0, 3000, 1600, false, 'free', now())`, [shop, pay]);
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, initiated_by_role, dispatched_at)
    VALUES ($1, $2, $3, $5, 'pending', 'paystack', 'partial', $4, $6, now())`, [refund, pay, shop, o.refundBy ?? admin, o.refundAmount ?? 1000, o.refundRole ?? 'admin']);
  if (o.refundStatus && o.refundStatus !== 'pending') await q(`UPDATE public.refunds SET status = $2 WHERE id = $1`, [refund, o.refundStatus]);
  await q(`INSERT INTO public.refund_requests (id, business_id, payment_id, customer_phone, customer_name, amount, reason, status, reviewed_by, reviewed_at, refund_id, claim_token)
    VALUES ($1, $2, $3, '2348000000000', 'Ada', 1000, 'late', $4, $5, CASE WHEN $5::uuid IS NULL THEN NULL ELSE now() END, $6, $7)`,
  [request, shop, pay, o.requestStatus ?? 'processing', o.requestStatus === 'pending' ? null : (o.reviewer ?? admin), o.linked === false ? null : refund, o.claim ?? null]);
  return { shop, pay, refund, request };
}
const requestRow = async (id: string) => (await q(`SELECT status, reviewed_by, reviewed_at, refund_id FROM public.refund_requests WHERE id = $1`, [id]))[0];
const audits = async (id: string) => q<{ actor_id: string; action: string; details: Record<string, unknown> }>(
  `SELECT actor_id, action, details FROM public.admin_audit_logs WHERE entity_type = 'refund_request' AND entity_id = $1 ORDER BY created_at`, [id]);
const settle = (refund: string, status: string) => asService(`UPDATE public.refunds SET status = $2 WHERE id = $1`, [refund, status]);

describe('M591 final state', () => {
  it('adds refund_requests.refund_id: nullable uuid, FK to refunds ON DELETE SET NULL, partial index', async () => {
    const [col] = await q(`SELECT format_type(atttypid, atttypmod) AS type, attnotnull FROM pg_attribute
      WHERE attrelid = 'public.refund_requests'::regclass AND attname = 'refund_id' AND NOT attisdropped`);
    expect(col).toEqual({ type: 'uuid', attnotnull: false });
    const fks = await q(`SELECT confrelid::regclass::text AS target, confdeltype FROM pg_constraint
      WHERE conrelid = 'public.refund_requests'::regclass AND contype = 'f'
        AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.refund_requests'::regclass AND attname = 'refund_id')]`);
    expect(fks).toEqual([{ target: 'refunds', confdeltype: 'n' }]);
    const [idx] = await q(`SELECT pg_get_indexdef('public.idx_refund_requests_refund_id'::regclass) AS def`);
    expect(idx.def).toBe('CREATE INDEX idx_refund_requests_refund_id ON public.refund_requests USING btree (refund_id) WHERE (refund_id IS NOT NULL)');
  });

  it('adds refund_requests.claim_token (nullable uuid)', async () => {
    const [col] = await q(`SELECT format_type(atttypid, atttypmod) AS type, attnotnull FROM pg_attribute
      WHERE attrelid = 'public.refund_requests'::regclass AND attname = 'claim_token' AND NOT attisdropped`);
    expect(col).toEqual({ type: 'uuid', attnotnull: false });
  });

  it('the link function is SECURITY DEFINER, search_path empty, and executable by service_role only', async () => {
    const [fn] = await q(`SELECT pronamespace::regnamespace::text AS schema, prosecdef, proconfig,
        has_function_privilege('anon', oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', oid, 'EXECUTE') AS authenticated,
        has_function_privilege('service_role', oid, 'EXECUTE') AS service_role
      FROM pg_proc WHERE oid = 'public.refund_request_link_refund_591(uuid,uuid,uuid,uuid)'::regprocedure`);
    expect(fn).toEqual({ schema: 'public', prosecdef: true, proconfig: ['search_path=""'], anon: false, authenticated: false, service_role: true });
  });

  it('the trigger function is private, SECURITY DEFINER, search_path empty, and callable by nobody', async () => {
    const [fn] = await q(`SELECT pronamespace::regnamespace::text AS schema, prosecdef, proconfig,
        has_function_privilege('anon', oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', oid, 'EXECUTE') AS authenticated,
        has_function_privilege('service_role', oid, 'EXECUTE') AS service_role
      FROM pg_proc WHERE oid = 'private.refund_request_follow_refund_591()'::regprocedure`);
    expect(fn).toEqual({ schema: 'private', prosecdef: true, proconfig: ['search_path=""', 'lock_timeout=2s'], anon: false, authenticated: false, service_role: false });
  });

  it('one AFTER UPDATE OF status row trigger on refunds; the other refunds triggers and the refund_requests policies are unchanged', async () => {
    const triggers = await q<{ tgname: string; def: string }>(`SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger
      WHERE tgrelid = 'public.refunds'::regclass AND NOT tgisinternal ORDER BY tgname`);
    expect(triggers.map(t => t.tgname)).toEqual(expect.arrayContaining(['guard_merchant_tax_refund_980', 'match_outside_refund_event_572', 'refund_accepted_at_581', 'refund_request_follow_refund_591']));
    expect(triggers.find(t => t.tgname === 'refund_request_follow_refund_591')?.def).toBe(
      'CREATE TRIGGER refund_request_follow_refund_591 AFTER UPDATE OF status ON public.refunds FOR EACH ROW WHEN ((old.status IS DISTINCT FROM new.status)) EXECUTE FUNCTION private.refund_request_follow_refund_591()');
    const policies = await q(`SELECT polname, polcmd::text AS cmd FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass ORDER BY polname`);
    expect(policies).toEqual([{ polname: 'owners_view_refund_requests', cmd: 'r' }, { polname: 'refund_requests_admin_select', cmd: 'r' }]);
  });
});

describe('M591 a processing request follows its refund', () => {
  it('provider_pending -> success (also through the real finalize function): approved, reviewer kept, one audit row', async () => {
    const w = await world({ refundStatus: 'provider_pending' });
    await settle(w.refund, 'success');
    expect(await requestRow(w.request)).toMatchObject({ status: 'approved', reviewed_by: admin, refund_id: w.refund });
    const rows = await audits(w.request);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: admin, action: 'refund_request_approved', details: { payment_id: w.pay, business_id: w.shop, refund_id: w.refund, refund_status: 'success', source: 'refund_settled' } });

    const f = await world({ refundStatus: 'provider_pending' });
    await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized', gateway_refund_reference = 'rf-' || id::text WHERE id = $1`, [f.refund]);
    expect(await requestRow(f.request)).toMatchObject({ status: 'processing' });
    const [r] = await asService('SELECT public.finalize_refund_execution($1) AS r', [f.refund]);
    expect((r.r as { finalized: boolean }).finalized).toBe(true);
    expect(await requestRow(f.request)).toMatchObject({ status: 'approved', reviewed_by: admin });
    expect((await audits(f.request)).map(a => a.action)).toEqual(['refund_request_approved']);
  });

  it('merchant_settled (the shop refunded the customer): approved (Owner Q-D4a)', async () => {
    const w = await world({ refundStatus: 'provider_pending' });
    await settle(w.refund, 'merchant_settled');
    expect(await requestRow(w.request)).toMatchObject({ status: 'approved', reviewed_by: admin });
    expect((await audits(w.request)).map(a => a.action)).toEqual(['refund_request_approved']);
  });

  it('failed or declined: back to pending, reviewer and link cleared, one audit row', async () => {
    for (const status of ['failed', 'declined']) {
      const w = await world({ refundStatus: status === 'declined' ? 'awaiting_approval' : 'provider_pending' });
      await settle(w.refund, status);
      expect(await requestRow(w.request)).toEqual({ status: 'pending', reviewed_by: null, reviewed_at: null, refund_id: null });
      const rows = await audits(w.request);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actor_id: admin, action: 'refund_request_released', details: { refund_id: w.refund, refund_status: status, source: 'refund_settled' } });
    }
  });

  it('every other refund status leaves the request in progress, with no audit', async () => {
    for (const status of ['provider_ambiguous', 'provider_success_unfinalized', 'merchant_obligation', 'admin_resolved']) {
      const w = await world({ refundStatus: 'provider_pending' });
      await settle(w.refund, status);
      expect(await requestRow(w.request)).toMatchObject({ status: 'processing', reviewed_by: admin, refund_id: w.refund });
      expect(await audits(w.request)).toEqual([]);
    }
  });

  it('only a linked request still processing is touched: approved, rejected, pending and unlinked rows are not', async () => {
    for (const requestStatus of ['approved', 'rejected', 'pending']) {
      const w = await world({ refundStatus: 'provider_pending', requestStatus });
      const before = await requestRow(w.request);
      await settle(w.refund, 'failed');
      expect(await requestRow(w.request)).toEqual(before);
      expect(await audits(w.request)).toEqual([]);
    }
    const unlinked = await world({ refundStatus: 'provider_pending', linked: false });
    await settle(unlinked.refund, 'success');
    expect(await requestRow(unlinked.request)).toMatchObject({ status: 'processing', refund_id: null });
  });

  it('a linked request whose payment differs from the refund\'s is not touched', async () => {
    const a = await world({ refundStatus: 'provider_pending' });
    const b = await world({ refundStatus: 'provider_pending', linked: false });
    await q(`UPDATE public.refund_requests SET refund_id = $2 WHERE id = $1`, [b.request, a.refund]);
    await settle(a.refund, 'success');
    expect(await requestRow(a.request)).toMatchObject({ status: 'approved' });
    expect(await requestRow(b.request)).toMatchObject({ status: 'processing', refund_id: a.refund });
    expect(await audits(b.request)).toEqual([]);
  });

  it('the link call waits for an in-flight refund status write and applies it (no request left behind)', async () => {
    const claim = randomUUID();
    const w = await world({ refundStatus: 'provider_pending', linked: false, claim });
    const writer = await pool.connect();
    const linker = await pool.connect();
    try {
      // A status write in flight: the refund reaches success, not yet committed.
      await writer.query('BEGIN');
      await writer.query(`UPDATE public.refunds SET status = 'success' WHERE id = $1`, [w.refund]);
      await linker.query('BEGIN'); await linker.query('SET LOCAL ROLE service_role');
      let done = false;
      const linking = linker.query('SELECT public.refund_request_link_refund_591($1, $2, $3, $4) AS r', [w.request, claim, w.refund, admin])
        .then(r => { done = true; return r.rows[0].r as string; });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(done).toBe(false);
      await writer.query('COMMIT');
      expect(await linking).toBe('approved');
      await linker.query('COMMIT');
    } finally { writer.release(); linker.release(); }
    expect(await requestRow(w.request)).toMatchObject({ status: 'approved', reviewed_by: admin, refund_id: w.refund });
    expect((await audits(w.request)).map(a => a.action)).toEqual(['refund_request_approved']);
  });

  it('the link call links only a refund this approval made, and only while it holds the request', async () => {
    const other = randomUUID();
    const link = (req: string, claim: string, refund: string) => asService('SELECT public.refund_request_link_refund_591($1, $2, $3, $4) AS r', [req, claim, refund, admin]);
    for (const over of [{ refundBy: owner }, { refundRole: 'business' }, { refundAmount: 999 }]) {
      const claim = randomUUID();
      const w = await world({ refundStatus: 'provider_pending', linked: false, claim, ...over });
      expect((await link(w.request, claim, w.refund))[0].r).toBe('not_ours');
      expect(await requestRow(w.request)).toMatchObject({ status: 'processing', refund_id: null });
    }
    const claim = randomUUID();
    const w = await world({ refundStatus: 'provider_pending', linked: false, claim });
    expect((await link(w.request, other, w.refund))[0].r).toBe('not_held');
    expect(await requestRow(w.request)).toMatchObject({ refund_id: null });
    expect((await link(w.request, claim, w.refund))[0].r).toBe('linked');
    expect(await requestRow(w.request)).toMatchObject({ status: 'processing', refund_id: w.refund });
  });

  it('never blocks the refund write: a failure inside the trigger keeps the refund status and warns with both ids', async () => {
    // The audit row cannot be written (this reviewer has no profile), so the follow-up fails.
    const w = await world({ refundStatus: 'provider_pending', reviewer: noProfile });
    const c = await pool.connect();
    const notices: string[] = [];
    const onNotice = (n: { message?: string }) => { if (n.message) notices.push(n.message); };
    c.on('notice', onNotice);
    try {
      await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
      await c.query(`UPDATE public.refunds SET status = 'success' WHERE id = $1`, [w.refund]);
      await c.query('COMMIT');
    } finally { c.off('notice', onNotice); c.release(); }
    expect((await q(`SELECT status FROM public.refunds WHERE id = $1`, [w.refund]))[0]).toEqual({ status: 'success' });
    expect(await requestRow(w.request)).toMatchObject({ status: 'processing', reviewed_by: noProfile, refund_id: w.refund });
    expect(notices.some(m => m.includes('M591') && m.includes(w.request) && m.includes(w.refund))).toBe(true);
  });

  it("a shop owner's session cannot read the audit rows the trigger writes", async () => {
    const w = await world({ refundStatus: 'provider_pending' });
    await settle(w.refund, 'success');
    expect(await audits(w.request)).toHaveLength(1);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`DO $$ BEGIN
        IF to_regprocedure('auth.jwt()') IS NULL THEN
          CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
            $f$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $f$;
          GRANT EXECUTE ON FUNCTION auth.jwt() TO anon, authenticated, service_role;
        END IF;
      END $$`);
      // Production gives authenticated table SELECT through Supabase default privileges (the replay
      // does not); row-level security (admins only) is what must hide the rows. Rolled back below.
      await c.query('GRANT SELECT ON public.admin_audit_logs TO authenticated');
      await c.query('SET LOCAL ROLE authenticated');
      await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: owner, role: 'authenticated', aal: 'aal2' })]);
      const { rows } = await c.query(`SELECT id FROM public.admin_audit_logs WHERE entity_id = $1`, [w.request]);
      expect(rows).toEqual([]);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});

describe('M591 convergence', () => {
  it('applies twice with the same result', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const state = async () => (await c.query(`SELECT
          (SELECT count(*)::int FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND tgname = 'refund_request_follow_refund_591') AS triggers,
          (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'private.refund_request_follow_refund_591()'::regprocedure) AS body,
          (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'public.refund_requests'::regclass AND attname = 'refund_id' AND NOT attisdropped) AS columns,
          (SELECT relacl::text FROM pg_class WHERE oid = 'public.refunds'::regclass) AS refunds_acl`)).rows[0];
      const before = await state();
      await c.query(MIGRATION);
      expect(await state()).toEqual(before);
      await c.query(MIGRATION);
      expect(await state()).toEqual(before);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
