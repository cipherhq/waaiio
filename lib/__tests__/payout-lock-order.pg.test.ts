/**
 * M571: one lock order for every payout writer (real PostgreSQL, every
 * migration replayed with production default privileges: a clone of the
 * catalog oracle's database). Grows in later steps (outside refunds, reject
 * with a choice, release of withheld money).
 *
 * AT-16a, two sessions as service_role, each pair in both orders:
 *  - a refund being sent (which may stop payouts) against payout claim, the
 *    2-argument reject, confirm, manual approve, release from hold, the
 *    Paystack and Stripe transfer status changes and the three claim-token
 *    marks;
 *  - the claim-token mark that stores the transfer code against claim and
 *    against the Paystack status change, on the same payout being sent.
 * In each race the second session waits on the shop lock itself (an advisory
 * lock, taken before any payout row), no race here ends in a deadlock (40P01),
 * no stale amount is sent, a refusal keeps the stop, and the transfer code is
 * kept whenever the mark changed the row. Then each new writer on its own.
 *
 * AT-16b (M572), each pair in both orders: the outside-refund match trigger
 * (inside an in-app refund saving its provider id) against report, record and
 * close; and the owner-run taxed resolution against record, close and a refund
 * being sent on the same shop. No race here ends in a deadlock; the trigger
 * waits only on the event row (it takes no shop lock); the shop-first
 * functions wait on the shop lock; each outcome is the one the order allows.
 *
 * AT-16c (M573), each pair in both orders: the reject with a choice
 * (withhold) and the release of withheld money, each against a refund being
 * sent through the gated claim on the same shop; and the approval of a
 * waiting refund against its own gated claim. The second session waits on the
 * shop lock, no race ends in a deadlock, and each outcome is the one the order
 * allows.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// AT-16b makes sales through the app's own fee recording (fixtures/refund-fix-world.ts).
vi.hoisted(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
});
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@/lib/admin-mfa-transport', () => ({ verifyTotpOnSingleConnection: async () => { throw new Error('not used'); } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
import { World, hostedGrants, type Sale } from './fixtures/refund-fix-world';
import { hashOperationParams } from '@/lib/admin-step-up';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the payout lock order tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
const pool = new pg.Pool({ connectionString: url, max: 10 });
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
const owner = randomUUID();

afterAll(async () => { await pool.end(); });
beforeAll(async () => {
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${owner}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}', 'Lock', 'Owner', 'lock-${owner}@test.local') ON CONFLICT DO NOTHING;`);
});

/** One shop with one held sale of 100,000 in week 1, a payout for that week and a full refund not yet sent. */
async function world(o: { status: string; method?: string | null; token?: boolean }) {
  const shop = randomUUID(), pay = randomUUID(), refund = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, 'Lock shop', 'lock-' || $1::text, '1 St', 'Lagos', '+2348000000571', 'active', 'free', 'NG', 'platform_managed')`, [shop, owner]);
  await q(`UPDATE public.businesses SET verification_level='basic' WHERE id=$1`, [shop]);
  const [account] = await q(`INSERT INTO public.payout_accounts(business_id,gateway,is_active,verified_at,country_code,bank_code,account_number,account_name) VALUES($1,'paystack',true,now(),'NG','TEST','0000000000','Fixture') RETURNING id`, [shop]);
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, gateway_fee)
    VALUES ($1::uuid, $2, 100000, 'NGN', 'paystack', 'lock-' || $1::text, 'success', '2026-11-03T10:00:00Z', '2026-11-03T10:00:00Z', 1600)`, [pay, shop]);
  await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
    VALUES ($1, $2, false, 100000, 3, 0, 3000, 1600, false, 'free', '2026-11-03T10:00:00Z')`, [shop, pay]);
  const token = o.token ? randomUUID() : null;
  const [p] = await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency, transfer_method, claim_token, provider_idempotency_key, processing_started_at)
    VALUES ($1, '2026-11-02', '2026-11-08', '2026-11-02T00:00:00Z', '2026-11-09T00:00:00Z', 95400, 0, 95400, $2, 'NGN', $3, $4, CASE WHEN $4::uuid IS NULL THEN NULL ELSE 'payout_' || $4::text END, CASE WHEN $4::uuid IS NULL THEN NULL ELSE now() END) RETURNING id`,
  [shop, o.status, o.method ?? null, token]);
  await q(`UPDATE public.business_payouts SET payout_account_id=$1 WHERE id=$2`, [account.id,p.id]);
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
    VALUES ($1::uuid, $2, $3, 100000, 'pending', 'paystack', 'full', $4)`, [refund, pay, shop, owner]);
  return { shop, payout: p.id as string, refund, token };
}
const payoutRow = async (id: string) => (await q(`SELECT status, (to_jsonb(b) ->> 'stopped_by_refund_id') AS stopped_by FROM public.business_payouts b WHERE id = $1`, [id]))[0];

type Outcome = { ok: true; rows: Record<string, unknown>[] } | { ok: false; code?: string; message: string };
const settle = (p: Promise<pg.QueryResult>): Promise<Outcome> =>
  p.then(r => ({ ok: true as const, rows: r.rows }), (e: { code?: string; message: string }) => ({ ok: false as const, code: e.code, message: e.message }));

/**
 * Session A runs `first` and keeps its transaction open; session B starts
 * `second`, which must wait on the shop lock (an advisory lock); then A commits
 * and B finishes. Returns both outcomes and what B waited on.
 */
async function race(first: [string, unknown[]], second: [string, unknown[]], roles: [string, string] = ['service_role', 'service_role']) {
  const a = await pool.connect(), b = await pool.connect();
  try {
    for (const [i, c] of [a, b].entries()) { await c.query('BEGIN'); if (roles[i] !== 'owner') await c.query(`SET LOCAL ROLE ${roles[i]}`); }
    const [{ pid }] = (await b.query('SELECT pg_backend_pid() AS pid')).rows;
    const ra = await settle(a.query(...first));
    const pending = settle(b.query(...second));
    let waitedOn: string | null = null;
    for (let i = 0; i < 100 && !waitedOn; i++) {
      const [w] = await q(`SELECT locktype FROM pg_locks WHERE pid = $1 AND NOT granted LIMIT 1`, [pid]);
      if (w) waitedOn = w.locktype; else await new Promise(r => setTimeout(r, 20));
    }
    await a.query(ra.ok ? 'COMMIT' : 'ROLLBACK');
    const rb = await pending;
    await b.query(rb.ok ? 'COMMIT' : 'ROLLBACK');
    return { a: ra, b: rb, waitedOn };
  } finally { a.release(); b.release(); }
}

const DISPATCH = (refund: string): [string, unknown[]] => ['SELECT claimed FROM public.claim_refund_dispatch($1)', [refund]];
const noDeadlock = (...o: Outcome[]) => { for (const x of o) if (!x.ok) expect(x.code).not.toBe('40P01'); };

describe('AT-16a two sessions: a refund being sent against every payout writer, both orders', () => {
  it('claim: refund first stops the payout and the claim then sends nothing; claim first, the payout is being sent and is left', async () => {
    const w = await world({ status: 'pending' });
    const r1 = await race(DISPATCH(w.refund), [`SELECT * FROM public.claim_payout_for_transfer($1, 'paystack_transfer', NULL)`, [w.payout]]);
    expect(r1.waitedOn).toBe('advisory');
    expect(r1.b).toEqual({ ok: true, rows: [] });
    expect(await payoutRow(w.payout)).toEqual({ status: 'rejected', stopped_by: w.refund });

    const v = await world({ status: 'pending' });
    const r2 = await race([`SELECT * FROM public.claim_payout_for_transfer($1, 'paystack_transfer', NULL)`, [v.payout]], DISPATCH(v.refund));
    expect(r2.waitedOn).toBe('advisory');
    expect(r2.a.ok && r2.a.rows).toHaveLength(1);
    expect(r2.b).toEqual({ ok: true, rows: [{ claimed: true }] });
    expect(await payoutRow(v.payout)).toEqual({ status: 'processing', stopped_by: null });
    noDeadlock(r1.a, r1.b, r2.a, r2.b);
  });

  it('2-argument reject: refund first, the reject is refused and the stop is kept; reject first, the refund stops nothing', async () => {
    const w = await world({ status: 'pending' });
    const r1 = await race(DISPATCH(w.refund), ['SELECT * FROM public.reject_payout_and_release_adjustments($1, $2)', [w.payout, 'admin']]);
    expect(r1.waitedOn).toBe('advisory');
    expect(r1.b).toMatchObject({ ok: false, message: 'ineligible_status: rejected' });
    expect(await payoutRow(w.payout)).toEqual({ status: 'rejected', stopped_by: w.refund });

    const v = await world({ status: 'pending' });
    const r2 = await race(['SELECT * FROM public.reject_payout_and_release_adjustments($1, $2)', [v.payout, 'admin']], DISPATCH(v.refund));
    expect(r2.waitedOn).toBe('advisory');
    expect(await payoutRow(v.payout)).toEqual({ status: 'rejected', stopped_by: null });
    noDeadlock(r1.a, r1.b, r2.a, r2.b);
  });

  it('confirm of a manual bank payout: refund first, confirm is refused (more than owed now); confirm first, the paid payout is left', async () => {
    const w = await world({ status: 'approved', method: 'manual_bank' });
    const r1 = await race(DISPATCH(w.refund), [`SELECT * FROM public.confirm_manual_settlement($1, 'BANK-1', true, $2)`, [w.payout, owner]]);
    expect(r1.waitedOn).toBe('advisory');
    expect(r1.b).toMatchObject({ ok: false });
    expect((r1.b as { message: string }).message).toMatch(/^payout_exceeds_owed_now/);
    expect(await payoutRow(w.payout)).toEqual({ status: 'approved', stopped_by: null });

    const v = await world({ status: 'approved', method: 'manual_bank' });
    const r2 = await race([`SELECT * FROM public.confirm_manual_settlement($1, 'BANK-2', true, $2)`, [v.payout, owner]], DISPATCH(v.refund));
    expect(r2.waitedOn).toBe('advisory');
    expect(r2.a.ok).toBe(true);
    expect(await payoutRow(v.payout)).toEqual({ status: 'paid', stopped_by: null });
    noDeadlock(r1.a, r1.b, r2.a, r2.b);
  });

  it('manual approve: refund first, approve finds the payout stopped; approve first, the approved bank payout is left', async () => {
    const w = await world({ status: 'pending' });
    const r1 = await race(DISPATCH(w.refund), ['SELECT public.svc_approve_manual_payout($1, $2) AS r', [w.payout, owner]]);
    expect(r1.waitedOn).toBe('advisory');
    expect(r1.b).toEqual({ ok: true, rows: [{ r: { status: 'conflict', current_status: 'rejected' } }] });
    expect(await payoutRow(w.payout)).toEqual({ status: 'rejected', stopped_by: w.refund });

    const v = await world({ status: 'pending' });
    const r2 = await race(['SELECT public.svc_approve_manual_payout($1, $2) AS r', [v.payout, owner]], DISPATCH(v.refund));
    expect(r2.waitedOn).toBe('advisory');
    expect(r2.a).toEqual({ ok: true, rows: [{ r: { status: 'approved' } }] });
    expect(await payoutRow(v.payout)).toEqual({ status: 'approved', stopped_by: null });
    noDeadlock(r1.a, r1.b, r2.a, r2.b);
  });

  it('release from hold: refund first, release finds it stopped; release first, the now pending payout is stopped', async () => {
    const w = await world({ status: 'held' });
    const r1 = await race(DISPATCH(w.refund), ['SELECT public.svc_release_held_payout($1) AS r', [w.payout]]);
    expect(r1.waitedOn).toBe('advisory');
    expect(r1.b).toEqual({ ok: true, rows: [{ r: { status: 'conflict', current_status: 'rejected' } }] });

    const v = await world({ status: 'held' });
    const r2 = await race(['SELECT public.svc_release_held_payout($1) AS r', [v.payout]], DISPATCH(v.refund));
    expect(r2.waitedOn).toBe('advisory');
    expect(r2.a).toEqual({ ok: true, rows: [{ r: { status: 'released' } }] });
    expect(await payoutRow(v.payout)).toEqual({ status: 'rejected', stopped_by: v.refund });
    noDeadlock(r1.a, r1.b, r2.a, r2.b);
  });

  it('Paystack transfer success on a payout being sent: either order, it is marked paid and never stopped', async () => {
    for (const refundFirst of [true, false]) {
      const w = await world({ status: 'processing', method: 'paystack_transfer', token: true });
      const status: [string, unknown[]] = [`SELECT public.svc_apply_paystack_transfer_status($1, 'transfer.success') AS r`, [w.payout]];
      const r = refundFirst ? await race(DISPATCH(w.refund), status) : await race(status, DISPATCH(w.refund));
      expect(r.waitedOn).toBe('advisory');
      expect(refundFirst ? r.b : r.a).toEqual({ ok: true, rows: [{ r: { result: 'applied' } }] });
      expect(await payoutRow(w.payout)).toEqual({ status: 'paid', stopped_by: null });
      noDeadlock(r.a, r.b);
    }
  });

  it('Stripe full reversal of a paid payout: either order, it fails back and is never stopped', async () => {
    for (const refundFirst of [true, false]) {
      const w = await world({ status: 'paid', method: 'stripe_transfer' });
      const status: [string, unknown[]] = ['SELECT public.svc_apply_stripe_transfer_status($1, 9540000, 9540000, true) AS r', [w.payout]];
      const r = refundFirst ? await race(DISPATCH(w.refund), status) : await race(status, DISPATCH(w.refund));
      expect(r.waitedOn).toBe('advisory');
      expect((refundFirst ? r.b : r.a)).toMatchObject({ ok: true, rows: [{ r: { result: 'applied' } }] });
      expect(await payoutRow(w.payout)).toEqual({ status: 'failed', stopped_by: null });
      noDeadlock(r.a, r.b);
    }
  });

  it('claim-token marks (failed, review required, provider submitted) on a payout being sent: either order, no deadlock, never stopped', async () => {
    const marks: [string, (w: { payout: string; token: string | null }) => unknown[], string][] = [
      ['SELECT * FROM public.mark_payout_transfer_failed($1, $2)', w => [w.payout, w.token], 'failed'],
      ['SELECT * FROM public.mark_payout_review_required($1, $2)', w => [w.payout, w.token], 'review_required'],
      [`SELECT * FROM public.mark_payout_provider_submitted($1, $2, 'TRF_1')`, w => [w.payout, w.token], 'processing'],
    ];
    for (const [sql, args, after] of marks) for (const refundFirst of [true, false]) {
      const w = await world({ status: 'processing', method: 'paystack_transfer', token: true });
      const mark: [string, unknown[]] = [sql, args(w)];
      const r = refundFirst ? await race(DISPATCH(w.refund), mark) : await race(mark, DISPATCH(w.refund));
      expect(r.a.ok && r.b.ok).toBe(true);
      expect(r.waitedOn).toBe('advisory');
      expect(await payoutRow(w.payout)).toEqual({ status: after, stopped_by: null });
      noDeadlock(r.a, r.b);
    }
  });
});

describe('AT-16a two sessions: the claim-token mark against shop-first writers on the same payout being sent, both orders', () => {
  const MARK = (w: { payout: string; token: string | null }): [string, unknown[]] =>
    [`SELECT submitted_id FROM public.mark_payout_provider_submitted($1, $2, 'TRF_KEEP')`, [w.payout, w.token]];
  const transferCode = async (id: string) => (await q('SELECT gateway_transfer_code AS c, status FROM public.business_payouts WHERE id = $1', [id]))[0];
  const writers: [string, (payout: string) => [string, unknown[]]][] = [
    ['claim', payout => [`SELECT * FROM public.claim_payout_for_transfer($1, 'paystack_transfer', NULL)`, [payout]]],
    ['Paystack transfer success', payout => [`SELECT public.svc_apply_paystack_transfer_status($1, 'transfer.success') AS r`, [payout]]],
  ];
  for (const [name, writer] of writers) {
    it(`mark against ${name}: either order, the second waits on the shop lock, no deadlock, the transfer code is kept when the mark changed the row`, async () => {
      for (const markFirst of [true, false]) {
        const w = await world({ status: 'processing', method: 'paystack_transfer', token: true });
        const r = markFirst ? await race(MARK(w), writer(w.payout)) : await race(writer(w.payout), MARK(w));
        noDeadlock(r.a, r.b);
        expect(r.a.ok && r.b.ok).toBe(true);
        expect(r.waitedOn).toBe('advisory');
        const mark = (markFirst ? r.a : r.b) as { ok: true; rows: Record<string, unknown>[] };
        const after = await transferCode(w.payout);
        if (mark.rows.length === 1) expect(after.c).toBe('TRF_KEEP');
        // Marked first, the code is stored; a claim never takes a payout being sent, a success marks it paid.
        if (markFirst) expect(mark.rows).toHaveLength(1);
        expect(after.status).toBe(name === 'claim' ? 'processing' : 'paid');
      }
    });
  }
});

describe('S6 writers on their own (service_role through the svc_ wrappers)', () => {
  const call = async (sql: string, args: unknown[]) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
      const { rows } = await c.query(sql, args); await c.query('COMMIT'); return rows[0]?.r;
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  };

  it('manual approve: approves a pending payout with the bank method and reference; a second call is a no-op', async () => {
    const w = await world({ status: 'pending' });
    expect(await call('SELECT public.svc_approve_manual_payout($1, $2, $3, $4) AS r', [w.payout, owner, 'REF-1', 'note'])).toEqual({ status: 'approved' });
    expect((await q('SELECT status, transfer_method, transfer_reference, notes, approved_by FROM public.business_payouts WHERE id = $1', [w.payout]))[0])
      .toEqual({ status: 'approved', transfer_method: 'manual_bank', transfer_reference: 'REF-1', notes: 'note', approved_by: owner });
    expect(await call('SELECT public.svc_approve_manual_payout($1, $2) AS r', [w.payout, owner])).toEqual({ status: 'already_approved' });
  });

  it('F44: a payout that slipped past the stop is stopped at approve, release and claim (claim then returns no row)', async () => {
    for (const [status, sql] of [
      ['pending', 'SELECT public.svc_approve_manual_payout($1, $2) AS r'],
      ['held', 'SELECT public.svc_release_held_payout($1) AS r'],
      ['pending', `SELECT to_jsonb(c) AS r FROM public.claim_payout_for_transfer($1, 'paystack_transfer', $2) c`],
    ] as const) {
      const w = await world({ status });
      // The refund finishes without passing through the claim (so nothing stopped the payout).
      await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized', dispatched_at = now(), gateway_refund_reference = 'rf-' || id::text WHERE id = $1`, [w.refund]);
      await call('SELECT public.finalize_refund_execution($1) AS r', [w.refund]);
      const args = sql.includes('release') ? [w.payout] : [w.payout, owner];
      const r = await call(sql, args);
      expect(r ?? null).toEqual(sql.includes('claim_payout') ? null : { status: 'stopped' });
      expect(await payoutRow(w.payout)).toEqual({ status: 'rejected', stopped_by: w.refund });
    }
  });

  it('release from hold: held to pending, its hold reason cleared', async () => {
    const w = await world({ status: 'held' });
    await q(`UPDATE public.business_payouts SET hold_reason = 'payout_did_not_go_through' WHERE id = $1`, [w.payout]);
    expect(await call('SELECT public.svc_release_held_payout($1) AS r', [w.payout])).toEqual({ status: 'released' });
    expect((await q('SELECT status, hold_reason FROM public.business_payouts WHERE id = $1', [w.payout]))[0]).toEqual({ status: 'pending', hold_reason: null });
  });

  it('Paystack status: the same transitions as the webhook route', async () => {
    const cases: [string, string, string | null, { result: string }, string, unknown][] = [
      ['processing', 'transfer.success', null, { result: 'applied' }, 'paid', []],
      ['processing', 'transfer.failed', 'Insufficient balance', { result: 'applied' }, 'failed', ['Insufficient balance']],
      ['paid', 'transfer.reversed', 'Bank returned it', { result: 'applied' }, 'failed', ['Reversed: Bank returned it']],
      ['paid', 'transfer.success', null, { result: 'skipped' }, 'paid', []],
      ['failed', 'transfer.reversed', null, { result: 'skipped' }, 'failed', []],
    ];
    for (const [from, event, reason, result, to, flags] of cases) {
      const w = await world({ status: from, method: 'paystack_transfer' });
      expect(await call('SELECT public.svc_apply_paystack_transfer_status($1, $2, $3) AS r', [w.payout, event, reason])).toEqual(result);
      const [p] = await q('SELECT status, flags, paid_at IS NOT NULL AS paid FROM public.business_payouts WHERE id = $1', [w.payout]);
      expect({ status: p.status, flags: p.flags ?? [] }).toEqual({ status: to, flags });
    }
  });

  it('Stripe reversal: full fails the payout, partial or unverified asks for review (same words as the route)', async () => {
    const cases: [string, number, number, boolean, string, string][] = [
      ['paid', 100, 100, true, 'failed', 'Stripe transfer fully reversed; review payout liabilities and historical paid_at'],
      ['paid', 100, 40, false, 'review_required', 'Stripe transfer partially reversed; amount requires financial reconciliation'],
      ['processing', 100, 0, false, 'review_required', 'Stripe transfer reversal amount unverified; manual financial review required'],
    ];
    for (const [from, amount, reversed, full, to, reason] of cases) {
      const w = await world({ status: from, method: 'stripe_transfer' });
      expect(await call('SELECT public.svc_apply_stripe_transfer_status($1, $2, $3, $4) AS r', [w.payout, amount, reversed, full]))
        .toEqual({ result: 'applied', issue_reason: reason });
      expect((await q('SELECT status, flags FROM public.business_payouts WHERE id = $1', [w.payout]))[0]).toEqual({ status: to, flags: [reason] });
    }
    const w = await world({ status: 'review_required', method: 'stripe_transfer' });
    expect(await call('SELECT public.svc_apply_stripe_transfer_status($1, 100, 40, false) AS r', [w.payout])).toEqual({ result: 'skipped' });
  });

  it('the marks are written only by these functions: service_role cannot set them directly', async () => {
    const w = await world({ status: 'pending' });
    for (const set of [`stopped_by_refund_id = '${w.refund}'`, `hold_reason = 'first_payout_new_sum'`]) {
      await expect(call(`UPDATE public.business_payouts SET ${set} WHERE id = $1 RETURNING 1 AS r`, [w.payout]))
        .rejects.toThrow(/permission denied for table business_payouts/);
    }
    expect(await call(`UPDATE public.business_payouts SET notes = 'still writable' WHERE id = $1 RETURNING notes AS r`, [w.payout])).toBe('still writable');
  });
});

describe('AT-16b two sessions: outside refund events (M572)', () => {
  const SESSION = 'session-16b';
  beforeAll(async () => { await hostedGrants(pool); });
  const newWorld = async (name: string) => { const w = new World(pool); await w.init(name); return w; };
  const reportEvent = async (s: Sale, id: string, amount: number) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
      const { rows } = await c.query('SELECT public.svc_report_outside_refund($1, $2, $3, $4) AS r', ['paystack', id, s.id, amount]);
      await c.query('COMMIT'); return rows[0].r.event_id as string;
    } finally { c.release(); }
  };
  const state = async (id: string) => (await q('SELECT state FROM public.outside_refund_events WHERE id = $1', [id]))[0].state;
  const pendingRefund = async (w: World, s: Sale, amount = 1000) => {
    const id = randomUUID();
    await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
      VALUES ($1::uuid, $2, $3, $4, 'pending', 'paystack', 'partial', $5)`, [id, s.id, w.biz, amount, w.owner]);
    return id;
  };
  const grant = async (w: World, action: string, target: string, params: Record<string, unknown>) =>
    (await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, now(), now() + interval '5 minutes') RETURNING id`, [w.owner, SESSION, action, target, hashOperationParams(params)]))[0].id as string;
  const CLOSE = (w: World, e: string, su: string): [string, unknown[]] =>
    ['SELECT public.svc_close_outside_refund($1, $2, $3, $4, $5) AS r', [e, w.owner, SESSION, su, 'Not a refund']];
  const RECORD = (w: World, e: string, su: string, providerId: string, amount: number): [string, unknown[]] =>
    ['SELECT public.svc_record_outside_refund($1, $2, $3, $4, $5, $6, $7) AS r', [e, w.owner, SESSION, su, providerId, 'succeeded', amount]];
  const SAVE_ID = (refund: string, providerId: string): [string, unknown[]] =>
    [`UPDATE public.refunds SET provider_refund_id = $2, status = 'provider_pending' WHERE id = $1 RETURNING id`, [refund, providerId]];

  it('match trigger against close: close first, the trigger waits on the event row and leaves it closed; trigger first, close finds it matched', async () => {
    for (const closeFirst of [true, false]) {
      const w = await newWorld('16b-close-' + closeFirst);
      const s = await w.pay();
      const e = await reportEvent(s, 'rf_close_' + closeFirst, 5000);
      const refund = await pendingRefund(w, s);
      const su = await grant(w, 'refund_outside_close', e, { reason: 'Not a refund' });
      const r = closeFirst ? await race(CLOSE(w, e, su), SAVE_ID(refund, 'rf_close_' + closeFirst)) : await race(SAVE_ID(refund, 'rf_close_' + closeFirst), CLOSE(w, e, su));
      noDeadlock(r.a, r.b);
      expect(r.a.ok && r.b.ok).toBe(true);
      expect(r.waitedOn).not.toBe('advisory'); // the trigger takes no shop lock; the wait is on the event row
      expect(await state(e)).toBe(closeFirst ? 'closed' : 'matched');
      if (!closeFirst) expect((r.b as unknown as { rows: { r: unknown }[] }).rows[0].r).toMatchObject({ status: 'refused', reason: 'not_open' });
    }
  });

  it('match trigger against record: record first, the in-app refund cannot take the same provider id; trigger first, record finds it matched', async () => {
    for (const recordFirst of [true, false]) {
      const w = await newWorld('16b-record-' + recordFirst);
      const s = await w.pay();
      const pid = 'rf_rec_' + recordFirst;
      const e = await reportEvent(s, pid, 5000);
      const refund = await pendingRefund(w, s);
      const su = await grant(w, 'refund_record_outside', e, { amount: '5000.00' });
      if (recordFirst) {
        // The in-app refund is created after the record started (otherwise record refuses an active refund).
        await q(`UPDATE public.refunds SET status = 'failed' WHERE id = $1`, [refund]);
        const later = randomUUID();
        const r = await race(RECORD(w, e, su, pid, 5000), [`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, provider_refund_id)
          VALUES ($1, $2, $3, 1000, 'provider_pending', 'paystack', 'partial', $4, $5)`, [later, s.id, w.biz, w.owner, pid]]);
        noDeadlock(r.a, r.b);
        expect(r.a.ok).toBe(true);
        expect(r.b).toMatchObject({ ok: false, code: '23505' }); // one provider refund id per gateway
        expect(await state(e)).toBe('recorded');
      } else {
        const r = await race(SAVE_ID(refund, pid), RECORD(w, e, su, pid, 5000));
        noDeadlock(r.a, r.b);
        expect(r.a.ok && r.b.ok).toBe(true);
        expect(await state(e)).toBe('matched');
        expect((r.b as unknown as { rows: { r: unknown }[] }).rows[0].r).toMatchObject({ status: 'refused', reason: 'not_reported' });
      }
    }
  });

  it('match trigger against report: either order, no deadlock; the event is deferred and matched by the re-match', async () => {
    for (const reportFirst of [true, false]) {
      const w = await newWorld('16b-report-' + reportFirst);
      const s = await w.pay();
      const pid = 'rf_rep_' + reportFirst;
      const refund = await pendingRefund(w, s);
      const REPORT: [string, unknown[]] = ['SELECT public.svc_report_outside_refund($1, $2, $3, $4) AS r', ['paystack', pid, s.id, 1000]];
      const r = reportFirst ? await race(REPORT, SAVE_ID(refund, pid)) : await race(SAVE_ID(refund, pid), REPORT);
      noDeadlock(r.a, r.b);
      expect(r.a.ok && r.b.ok).toBe(true);
      const [{ id }] = await q('SELECT id FROM public.outside_refund_events WHERE provider_refund_id = $1', [pid]);
      expect(await state(id)).toBe('deferred');
      const c = await pool.connect();
      try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role'); await c.query('SELECT public.svc_rematch_outside_events($1)', [s.id]); await c.query('COMMIT'); } finally { c.release(); }
      expect(await state(id)).toBe('matched');
    }
  });

  it('owner-run taxed resolution against record, close and a refund being sent on the same shop: either order, the second waits on the shop lock', async () => {
    for (const other of ['record', 'close', 'dispatch'] as const) for (const ownerFirst of [true, false]) {
      const w = await newWorld(`16b-s19-${other}-${ownerFirst}`);
      const taxed = await w.pay({ taxed: true });
      const tax = await reportEvent(taxed, `rf_s19_${other}_${ownerFirst}`, taxed.amount);
      const plain = await w.pay();
      const RESOLVE: [string, unknown[]] = ['SELECT private.resolve_taxed_outside_refund($1, $2, $3, $4) AS r',
        [tax, '{"mode":"full"}', JSON.stringify({ provider_refund_id: `rf_s19_${other}_${ownerFirst}`, status: 'succeeded', amount: taxed.amount }), w.owner]];
      let OTHER: [string, unknown[]];
      if (other === 'dispatch') {
        OTHER = DISPATCH(await pendingRefund(w, plain));
      } else {
        const pid = `rf_s19_plain_${other}_${ownerFirst}`;
        const e = await reportEvent(plain, pid, 2000);
        OTHER = other === 'record'
          ? RECORD(w, e, await grant(w, 'refund_record_outside', e, { amount: '2000.00' }), pid, 2000)
          : CLOSE(w, e, await grant(w, 'refund_outside_close', e, { reason: 'Not a refund' }));
      }
      const r = ownerFirst ? await race(RESOLVE, OTHER, ['owner', 'service_role']) : await race(OTHER, RESOLVE, ['service_role', 'owner']);
      noDeadlock(r.a, r.b);
      expect({ other, ownerFirst, a: r.a.ok, b: r.b.ok }).toEqual({ other, ownerFirst, a: true, b: true });
      expect(r.waitedOn).toBe('advisory');
      expect(await state(tax)).toBe('recorded');
    }
  });
});

describe('AT-16c two sessions: reject with a choice, release of withheld money and approval (M573)', () => {
  const SESSION = 'session-16c';
  const GATED = (refund: string): [string, unknown[]] => ['SELECT claimed, awaiting_approval FROM public.claim_refund_dispatch($1, NULL, true)', [refund]];
  const WITHHOLD = (payout: string): [string, unknown[]] => ['SELECT public.svc_reject_payout_choice($1, $2, true, $3) AS r', [payout, 'Fraud check', owner]];
  const grant = async (action: string, target: string, params: Record<string, unknown>) =>
    (await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, now(), now() + interval '5 minutes') RETURNING id`, [owner, SESSION, action, target, hashOperationParams(params)]))[0].id as string;
  const RELEASE = (payout: string, su: string): [string, unknown[]] => ['SELECT public.svc_release_withheld_payout($1, $2, $3, $4) AS r', [payout, owner, SESSION, su]];
  const refundStatus = async (id: string) => (await q('SELECT status FROM public.refunds WHERE id = $1', [id]))[0].status;
  const payoutState = async (id: string) => (await q(`SELECT status, withheld_at IS NOT NULL AS withheld, released_at IS NOT NULL AS released,
    stopped_by_refund_id FROM public.business_payouts WHERE id = $1`, [id]))[0];

  it('withhold against a refund being sent: refund first stops the payout and withhold is refused; withhold first, the refund waits for approval', async () => {
    const w = await world({ status: 'pending' });
    const r1 = await race(GATED(w.refund), WITHHOLD(w.payout));
    expect(r1.waitedOn).toBe('advisory');
    expect(r1.a).toEqual({ ok: true, rows: [{ claimed: true, awaiting_approval: false }] });
    expect(r1.b.ok ? 'ok' : r1.b.message).toMatch(/ineligible_status: rejected/);
    expect(await payoutState(w.payout)).toEqual({ status: 'rejected', withheld: false, released: false, stopped_by_refund_id: w.refund });

    const v = await world({ status: 'pending' });
    const r2 = await race(WITHHOLD(v.payout), GATED(v.refund));
    expect(r2.waitedOn).toBe('advisory');
    expect(r2.a.ok).toBe(true);
    expect(r2.b).toEqual({ ok: true, rows: [{ claimed: false, awaiting_approval: true }] });
    expect(await payoutState(v.payout)).toEqual({ status: 'rejected', withheld: true, released: false, stopped_by_refund_id: null });
    expect(await refundStatus(v.refund)).toBe('awaiting_approval');
    noDeadlock(r1.a, r1.b, r2.a, r2.b);
  });

  it('release against a refund being sent: release first, the refund goes (fee only); refund first, it waits and the release then succeeds', async () => {
    const w = await world({ status: 'pending' });
    await q('SELECT public.svc_reject_payout_choice($1, $2, true, $3)', [w.payout, 'Fraud check', owner]);
    const r1 = await race(RELEASE(w.payout, await grant('payout_release_withheld', w.payout, { amount: '95400.00' })), GATED(w.refund));
    expect(r1.waitedOn).toBe('advisory');
    expect(r1.a.ok).toBe(true);
    expect(r1.b).toEqual({ ok: true, rows: [{ claimed: true, awaiting_approval: false }] });

    const v = await world({ status: 'pending' });
    await q('SELECT public.svc_reject_payout_choice($1, $2, true, $3)', [v.payout, 'Fraud check', owner]);
    const r2 = await race(GATED(v.refund), RELEASE(v.payout, await grant('payout_release_withheld', v.payout, { amount: '95400.00' })));
    expect(r2.waitedOn).toBe('advisory');
    expect(r2.a).toEqual({ ok: true, rows: [{ claimed: false, awaiting_approval: true }] });
    expect(r2.b.ok).toBe(true);
    expect(await payoutState(v.payout)).toMatchObject({ withheld: true, released: true });
    noDeadlock(r1.a, r1.b, r2.a, r2.b);
  });

  it('approval against the waiting refund\'s own gated claim: approve first, the claim sends it; claim first, nothing is sent and the approval succeeds', async () => {
    for (const approveFirst of [true, false]) {
      const w = await world({ status: 'paid', method: 'manual_bank' });
      expect((await q('SELECT claimed, awaiting_approval FROM public.claim_refund_dispatch($1, NULL, true)', [w.refund]))[0])
        .toEqual({ claimed: false, awaiting_approval: true });
      const su = await grant('refund_debt_approve', w.refund, { amount: '100000.00', decision: 'approve', reason: 'Checked' });
      const APPROVE: [string, unknown[]] = ['SELECT public.svc_decide_waiting_refund($1, $2, $3, $4, $5, $6) AS r', [w.refund, owner, SESSION, su, 'approve', 'Checked']];
      const r = approveFirst ? await race(APPROVE, GATED(w.refund)) : await race(GATED(w.refund), APPROVE);
      noDeadlock(r.a, r.b);
      expect(r.waitedOn).toBe('advisory');
      const [claimOut, approveOut] = approveFirst ? [r.b, r.a] : [r.a, r.b];
      expect(approveOut.ok).toBe(true);
      expect(claimOut).toEqual({ ok: true, rows: [{ claimed: approveFirst, awaiting_approval: false }] });
      expect((await q('SELECT status, dispatched_at IS NOT NULL AS sent FROM public.refunds WHERE id = $1', [w.refund]))[0])
        .toEqual({ status: 'pending', sent: approveFirst });
    }
  });
});
