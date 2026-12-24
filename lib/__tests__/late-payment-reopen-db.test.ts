/**
 * M622 (late payment part 4, L4): the S25 / F23 reopen guard on real PostgreSQL with
 * every migration replayed. A cancelled order with an unresolved late or payment-review
 * record cannot become active again by ANY writer — service_role, the owner role, and
 * the shop owner writing from the browser (authenticated, RLS) — and the refusal is
 * SQLSTATE WA622 naming the kind. Internal review never blocks; a resolved case does not
 * block; other columns can still change; a record and a reopen racing serialize on the
 * order row (Stage 1 locks it) and the guard reads a fresh snapshot (VOLATILE).
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { pool, q, as, user, shop, order, payment, stage1, record, STAGE1, type Outcome } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}
afterAll(async () => { await pool.end(); });


/**
 * Write orders as `role` in its own transaction. Production keeps Supabase's default table grants
 * for service_role and authenticated; the replayed test catalog has none, so (as in the M606 tests)
 * they are granted inside this transaction only and revoked before commit. The outcome is what
 * PostgreSQL said.
 */
async function write(role: 'service_role' | 'authenticated' | 'owner', sql: string, values: unknown[] = [],
  claims?: Record<string, unknown>): Promise<Outcome> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (role !== 'owner') await c.query(`GRANT SELECT, INSERT, UPDATE ON public.orders TO ${role}`);
    if (claims) await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    if (role !== 'owner') await c.query(`SET LOCAL ROLE ${role}`);
    const out: Outcome = await c.query(sql, values).then(r => ({ ok: true as const, rows: r.rows }),
      (e: { code?: string; message: string }) => ({ ok: false as const, code: e.code, message: e.message }));
    if (out.ok && role !== 'owner') { await c.query('RESET ROLE'); await c.query(`REVOKE SELECT, INSERT, UPDATE ON public.orders FROM ${role}`); }
    await c.query(out.ok ? 'COMMIT' : 'ROLLBACK');
    return out;
  } finally { c.release(); }
}

const GUARD = 'private.orders_late_payment_reopen_guard_622()';
const reopen = `UPDATE public.orders SET status = 'confirmed' WHERE id = $1 RETURNING id`;

/** A cancelled order with an open late record (Stage 1 on a cancelled order). */
async function lateCase() {
  const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
  const p = await payment(s, { status: 'pending', orderId: o });
  expect(await stage1(p)).toMatchObject({ outcome: 'late' });
  const rec = await record(p);
  return { owner, s, o, p, rec: rec! };
}

/** A case of any kind written directly (as the owner role) on a cancelled order. */
async function directCase(kind: string, reason: string) {
  const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
  const p = await payment(s, { status: 'failed', orderId: o });
  await q(`INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, provider, amount, currency, custody, detected_via)
    VALUES ($1, $2, $3, $4, $5, 'paystack', 10000, 'NGN', 'waaiio_held', 'webhook')`, [p, s, o, kind, reason]);
  return { owner, s, o, p };
}

const authClaims = (sub: string) => ({ sub, role: 'authenticated' });

describe('M622 reopen guard catalog (DB-001, DB-002, DB-006)', () => {
  it('a private SECURITY DEFINER VOLATILE function with search_path empty that no role can call', async () => {
    const [f] = await q(`SELECT n.nspname, p.prosecdef, p.provolatile, p.proconfig
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = $1::regprocedure`, [GUARD]);
    expect(f).toEqual({ nspname: 'private', prosecdef: true, provolatile: 'v', proconfig: ['search_path=""'] });
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const [r] = await q(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS x`, [role, GUARD]);
      expect(r.x, role).toBe(false);
    }
  });

  it('one enabled BEFORE UPDATE OF status row trigger on public.orders', async () => {
    const rows = await q(`SELECT tgenabled, pg_get_triggerdef(oid) AS def FROM pg_trigger
      WHERE tgrelid = 'public.orders'::regclass AND tgname = 'orders_late_payment_reopen_guard_622'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].tgenabled).toBe('O');
    expect(rows[0].def).toMatch(/BEFORE UPDATE OF status ON public\.orders FOR EACH ROW/);
  });
});

describe('M622 reopen guard behaviour (F23, S25)', () => {
  it.each(['service_role', 'owner'])('refuses %s with WA622 naming the kind', async (role) => {
    const { o } = await lateCase();
    for (const status of ['confirmed', 'processing', 'ready', 'shipped', 'delivered', 'pending']) {
      const out = await write(role as 'service_role' | 'owner', `UPDATE public.orders SET status = $2::order_status WHERE id = $1`, [o, status]);
      expect(out, status).toMatchObject({ ok: false, code: 'WA622' });
      expect((out as { message: string }).message).toBe('late_payment_reopen_blocked: late');
    }
    expect((await q(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [o]))[0].s).toBe('cancelled');
  });

  it('refuses the shop owner writing from the browser (authenticated, RLS)', async () => {
    const { o, owner } = await lateCase();
    // Without a case the same browser write is allowed (proves RLS lets it through, so the refusal is the guard).
    const s2 = await shop(owner); const free = await order(s2, owner, 'cancelled');
    expect(await write('authenticated', reopen, [free], authClaims(owner))).toMatchObject({ ok: true, rows: [{ id: free }] });
    expect(await write('authenticated', reopen, [o], authClaims(owner))).toMatchObject({ ok: false, code: 'WA622' });
  });

  it('a payment-review case blocks too, naming payment_review', async () => {
    const { o } = await directCase('payment_review', 'pending_order_closed');
    const out = await write('service_role', reopen, [o]);
    expect(out).toMatchObject({ ok: false, code: 'WA622' });
    expect((out as { message: string }).message).toBe('late_payment_reopen_blocked: payment_review');
  });

  it('internal review never blocks', async () => {
    const { o } = await directCase('internal_review', 'two_orders');
    expect(await write('service_role', reopen, [o])).toMatchObject({ ok: true, rows: [{ id: o }] });
  });

  it('a resolved case (closed by hand) no longer blocks', async () => {
    const { o, rec } = await lateCase();
    await q(`UPDATE public.late_payments SET state = 'closed_by_hand', close_result = 'no_action', closed_at = now() WHERE id = $1`, [rec.id]);
    expect(await write('service_role', reopen, [o])).toMatchObject({ ok: true });
  });

  it('other columns of the cancelled order can still change, and status may be re-set to cancelled', async () => {
    const { o } = await lateCase();
    expect(await write('service_role', `UPDATE public.orders SET updated_at = now() WHERE id = $1`, [o])).toMatchObject({ ok: true });
    expect(await write('service_role', `UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [o])).toMatchObject({ ok: true });
  });

  it('a case on one shop never blocks another shop\'s order', async () => {
    await lateCase();
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
    expect(await write('service_role', reopen, [o])).toMatchObject({ ok: true });
  });
});

describe('M622 reopen guard concurrency', () => {
  it('record first: a reopen waiting on the order row is refused once the late record commits', async () => {
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
    const p = await payment(s, { status: 'pending', orderId: o });
    const a = await pool.connect(); const b = await pool.connect();
    try {
      await a.query('BEGIN'); await a.query('SET LOCAL ROLE service_role');
      const r = await a.query(STAGE1, [p, 'waaiio_held']);
      expect(r.rows[0].r).toMatchObject({ outcome: 'late' });
      await b.query('BEGIN'); await b.query('GRANT SELECT, UPDATE ON public.orders TO service_role'); await b.query('SET LOCAL ROLE service_role');
      const reopening = b.query(reopen, [o]).then(() => ({ ok: true }), (e: { code: string }) => ({ ok: false, code: e.code }));
      await new Promise((res) => setTimeout(res, 300));
      await a.query('COMMIT');
      expect(await reopening).toEqual({ ok: false, code: 'WA622' });
      await b.query('ROLLBACK');
    } finally { a.release(); b.release(); }
  });

  it('reopen first: a late payment waiting on the order row sees the open order and makes no late record', async () => {
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
    const p = await payment(s, { status: 'pending', orderId: o });
    const a = await pool.connect();
    try {
      await a.query('BEGIN'); await a.query('GRANT SELECT, UPDATE ON public.orders TO service_role'); await a.query('SET LOCAL ROLE service_role');
      await a.query(reopen, [o]);
      await a.query('RESET ROLE'); await a.query('REVOKE SELECT, UPDATE ON public.orders FROM service_role');
      const recording = as('service_role', STAGE1, [p, 'waaiio_held']);
      await new Promise((res) => setTimeout(res, 300));
      await a.query('COMMIT');
      const out = await recording;
      expect(out.ok).toBe(true);
      expect((out as unknown as { rows: Array<{ r: { outcome: string } }> }).rows[0].r.outcome).not.toBe('late');
      expect(await record(p)).toBeUndefined();
    } finally { a.release(); }
  });
});
