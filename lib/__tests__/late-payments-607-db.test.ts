/**
 * M607 (late payment part 2): final-state catalog checks, the S15a/S15c writer's
 * guards called directly, and the migration's self-check (including the carried
 * M601 review hardening). Real PostgreSQL with every migration replayed.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pool, q, as, user, shop, order, payment } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}
afterAll(async () => { await pool.end(); });

const M607 = readFileSync(join(process.cwd(), 'supabase/migrations/607_late_payment_stage2.sql'), 'utf8');
const WRITER = 'private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)';
const WRAPPER = 'public.svc_record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)';
const STAGE2 = `SELECT public.svc_record_order_payment_stage2($1, $2, $3, 'waaiio_held', '{}'::jsonb, NULL, NULL) AS r`;

describe('M607 catalog (S7 / CTO-16, DB-001, DB-002, DB-006)', () => {
  it('the writer is a private SECURITY DEFINER with search_path empty; the wrapper is a public INVOKER', async () => {
    const rows = await q(`SELECT p.oid::regprocedure::text AS sig, n.nspname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = ANY(ARRAY[$1::regprocedure, $2::regprocedure]) ORDER BY 1`, [WRITER, WRAPPER]);
    expect(rows.map(r => [r.nspname, r.prosecdef, r.proconfig])).toEqual([
      ['private', true, ['search_path=""']],
      ['public', false, ['search_path=public, pg_temp']],
    ]);
    const [stage1] = await q(`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'record_order_payment_stage1'`);
    expect(rows[0].owner).toBe(stage1.owner);
  });

  it('EXECUTE for service_role only, on both', async () => {
    for (const sig of [WRITER, WRAPPER]) {
      const [r] = await q(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') AS sr,
        has_function_privilege('authenticated', $1, 'EXECUTE') AS au, has_function_privilege('anon', $1, 'EXECUTE') AS an,
        has_function_privilege('public', $1, 'EXECUTE') AS pu`, [sig]);
      expect(r).toEqual({ sr: true, au: false, an: false, pu: false });
    }
  });

  it('the late tables stay unwritable by every client role (table and column grants)', async () => {
    for (const table of ['public.late_payments', 'public.late_payment_events']) {
      for (const role of ['service_role', 'authenticated', 'anon']) {
        const [r] = await q(`SELECT has_table_privilege($1, $2, 'INSERT') OR has_table_privilege($1, $2, 'UPDATE') OR has_table_privilege($1, $2, 'DELETE')
          OR has_any_column_privilege($1, $2, 'INSERT') OR has_any_column_privilege($1, $2, 'UPDATE') AS w`, [role, table]);
        expect(r.w).toBe(false);
      }
    }
  });

  it('the reason CHECK holds the three Stage 2 reasons and every M601 reason', async () => {
    const [r] = await q(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'late_payments_reason_check'`);
    for (const reason of ['order_closed', 'paid_by_transfer', 'paid_online', 'balance_closed', 'held_marker_closed', 'pending_order_closed',
      'order_moved_closed', 'two_orders', 'business_mismatch', 'stage2_real_sale', 'stage2_taxed', 'stage2_refused']) {
      expect(r.d).toContain(`'${reason}'`);
    }
  });

  it('client roles cannot call the writer', async () => {
    const id = randomUUID();
    for (const role of ['authenticated', 'anon']) {
      const out = await as(role, STAGE2, [id, id, 'order_cancelled']);
      expect(out).toMatchObject({ ok: false, code: '42501' });
    }
  });
});

describe('M607 writer guards', () => {
  it('bad arguments are refused with 22023 and nothing is written', async () => {
    const id = randomUUID();
    expect(await as('service_role', STAGE2, [id, null, 'order_cancelled'])).toMatchObject({ ok: false, code: '22023' });
    expect(await as('service_role', `SELECT public.svc_record_order_payment_stage2($1, $1, 'order_cancelled', 'bogus', '{}'::jsonb, NULL, NULL)`, [id]))
      .toMatchObject({ ok: false, code: '22023' });
  });

  it('a payment that is already finalized is never closed (claim_not_held)', async () => {
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
    const p = await payment(s, { status: 'success', orderId: o });
    await q(`UPDATE public.payments SET finalization_completed_at = now() WHERE id = $1`, [p]);
    const out = await as('service_role', STAGE2, [p, randomUUID(), 'order_cancelled']);
    expect(out).toMatchObject({ ok: true, rows: [{ r: { outcome: 'claim_not_held' } }] });
    expect(await q(`SELECT count(*)::int AS n FROM public.late_payments WHERE payment_id = $1`, [p])).toEqual([{ n: 0 }]);
  });

  it('a second call answers the same record (one record per payment, F12)', async () => {
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
    const p = await payment(s, { status: 'success', orderId: o });
    const [{ r: claim }] = await q(`SELECT public.claim_payment_finalization($1) AS r`, [p]);
    const first = await as('service_role', STAGE2, [p, claim.claim_token, 'order_cancelled']);
    expect(first).toMatchObject({ ok: true, rows: [{ r: { outcome: 'late', reason: 'order_closed' } }] });
    const again = await as('service_role', STAGE2, [p, claim.claim_token, 'order_cancelled']);
    expect(again).toMatchObject({ ok: true, rows: [{ r: { outcome: 'already_recorded', kind: 'late' } }] });
  });

  it('S15a refuses when a refund row exists: the payment stays success and only an internal review is written (reverse race left to L7)', async () => {
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
    const p = await payment(s, { status: 'success', orderId: o });
    await q(`INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
      VALUES ($1, $2, 100, 'pending', 'paystack', 'partial', $3)`, [p, s, owner]);
    const [{ r: claim }] = await q(`SELECT public.claim_payment_finalization($1) AS r`, [p]);
    const out = await as('service_role', STAGE2, [p, claim.claim_token, 'order_cancelled']);
    expect(out).toMatchObject({ ok: true, rows: [{ r: { outcome: 'internal_review', reason: 'stage2_real_sale' } }] });
    expect(await q(`SELECT status::text FROM public.payments WHERE id = $1`, [p])).toEqual([{ status: 'success' }]);
    expect(await q(`SELECT kind FROM public.late_payments WHERE payment_id = $1`, [p])).toEqual([{ kind: 'internal_review' }]);
  });
});

describe('M607 S15a: each sign of a real sale on its own makes an internal review (P3-2)', () => {
  async function cancelledSuccess() {
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
    const p = await payment(s, { status: 'success', orderId: o });
    return { s, o, p };
  }
  async function decide(p: string) {
    const [{ r: claim }] = await q(`SELECT public.claim_payment_finalization($1) AS r`, [p]);
    return as('service_role', STAGE2, [p, claim.claim_token, 'order_cancelled']);
  }

  it('a fee row alone → internal_review stage2_real_sale; the payment stays success', async () => {
    const { s, p } = await cancelledSuccess();
    await q(`INSERT INTO public.platform_fees (business_id, payment_id, transaction_amount) VALUES ($1, $2, 10000)`, [s, p]);
    expect(await decide(p)).toMatchObject({ ok: true, rows: [{ r: { outcome: 'internal_review', reason: 'stage2_real_sale' } }] });
    expect(await q(`SELECT status::text FROM public.payments WHERE id = $1`, [p])).toEqual([{ status: 'success' }]);
  });

  it('a spend row alone → internal_review stage2_real_sale; the payment stays success', async () => {
    const { o, p } = await cancelledSuccess();
    await q(`INSERT INTO public.order_spend_applications (order_id, payment_id) VALUES ($1, $2)`, [o, p]);
    expect(await decide(p)).toMatchObject({ ok: true, rows: [{ r: { outcome: 'internal_review', reason: 'stage2_real_sale' } }] });
    expect(await q(`SELECT status::text FROM public.payments WHERE id = $1`, [p])).toEqual([{ status: 'success' }]);
  });

  it('a direct bank-transfer payment at Stage 2 → not_handled, nothing written', async () => {
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
    const p = await payment(s, { status: 'success', orderId: o, gateway: 'direct' });
    expect(await as('service_role', STAGE2, [p, randomUUID(), 'order_cancelled']))
      .toMatchObject({ ok: true, rows: [{ r: { outcome: 'not_handled' } }] });
    expect(await q(`SELECT count(*)::int AS n FROM public.late_payments WHERE payment_id = $1`, [p])).toEqual([{ n: 0 }]);
    expect(await q(`SELECT status::text FROM public.payments WHERE id = $1`, [p])).toEqual([{ status: 'success' }]);
  });
});

describe('S15d: the reconciliation job\'s late_payments embed (PostgREST relationship, real PostgreSQL)', () => {
  it('payments → late_payments is one unambiguous one-to-one relationship, so late_payments!left(id) resolves', async () => {
    // PostgREST embeds through foreign keys: exactly one from late_payments to payments, on a
    // UNIQUE column, and no junction table pointing at both (which would make the embed ambiguous).
    const fks = await q(`SELECT a.attname AS col FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'f' AND c.conrelid = 'public.late_payments'::regclass AND c.confrelid = 'public.payments'::regclass`);
    expect(fks).toEqual([{ col: 'payment_id' }]);
    expect(await q(`SELECT count(*)::int AS n FROM pg_constraint WHERE contype = 'u' AND conrelid = 'public.late_payments'::regclass
      AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.late_payments'::regclass AND attname = 'payment_id')]`)).toEqual([{ n: 1 }]);
    expect(await q(`SELECT count(*)::int AS n FROM (
      SELECT conrelid FROM pg_constraint WHERE contype = 'f' AND confrelid = 'public.payments'::regclass
      INTERSECT SELECT conrelid FROM pg_constraint WHERE contype = 'f' AND confrelid = 'public.late_payments'::regclass) j`)).toEqual([{ n: 0 }]);
    // service_role, the job's role, can read the embedded column.
    expect(await q(`SELECT has_column_privilege('service_role', 'public.late_payments', 'id', 'SELECT') AS ok`)).toEqual([{ ok: true }]);
  });

  it('the anti-join the embed asks for keeps a payment with no record and drops one with any record kind', async () => {
    const owner = await user(); const s = await shop(owner);
    const free = await payment(s, { status: 'pending' });
    const o = await order(s, owner, 'cancelled');
    const late = await payment(s, { status: 'success', orderId: o });
    const [{ r: claim }] = await q(`SELECT public.claim_payment_finalization($1) AS r`, [late]);
    expect(await as('service_role', STAGE2, [late, claim.claim_token, 'order_cancelled']))
      .toMatchObject({ ok: true, rows: [{ r: { outcome: 'late' } }] });
    const kept = await q(`SELECT p.id FROM public.payments p LEFT JOIN public.late_payments lp ON lp.payment_id = p.id
      WHERE p.id = ANY($1::uuid[]) AND lp.id IS NULL`, [[free, late]]);
    expect(kept).toEqual([{ id: free }]);
  });
});

describe('M607 self-check', () => {
  it('re-running the migration is safe', async () => {
    await q(M607);
  });

  it('on hosted Supabase (supabase_admin exists) it refuses when service_role lacks UPDATE on payments', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const [{ exists }] = (await c.query(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') AS exists`)).rows;
      if (!exists) await c.query('CREATE ROLE supabase_admin NOLOGIN');
      await c.query('REVOKE UPDATE ON public.payments FROM service_role');
      await expect(c.query(M607)).rejects.toThrow('M607 verify: service_role needs UPDATE on payments');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('on hosted Supabase with the grant in place, it passes', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const [{ exists }] = (await c.query(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') AS exists`)).rows;
      if (!exists) await c.query('CREATE ROLE supabase_admin NOLOGIN');
      await c.query('GRANT UPDATE ON public.payments TO service_role');
      const notices: string[] = [];
      c.on('notice', (n) => notices.push(n.message ?? ''));
      await c.query(M607);
      // The verify output names the branch that ran.
      expect(notices).toContain('M607 verify: hosted Supabase branch ran: service_role UPDATE on public.payments checked');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('a client role with a column INSERT grant on a late table is caught (has_any_column_privilege)', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('GRANT INSERT (reason) ON public.late_payments TO authenticated');
      await expect(c.query(M607)).rejects.toThrow('M607 verify: authenticated has column INSERT on public.late_payments');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});

describe('M607 rollback file (docs/ops, not a migration)', () => {
  const ROLLBACK = readFileSync(join(process.cwd(), 'docs/ops/607-late-payment-stage2-rollback.sql'), 'utf8')
    .replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');

  it('the rollback file removes every M607 object and restores the M601 reason CHECK', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Earlier tests in this file left Stage 2 records; the rollback rightly refuses while they
      // exist (next test). Clear them inside this rolled-back transaction only.
      await c.query('ALTER TABLE public.late_payments DISABLE TRIGGER USER');
      await c.query('ALTER TABLE public.late_payment_events DISABLE TRIGGER USER');
      await c.query(`DELETE FROM public.late_payment_events WHERE late_payment_id IN (SELECT id FROM public.late_payments WHERE reason LIKE 'stage2_%')`);
      await c.query(`DELETE FROM public.late_payments WHERE reason LIKE 'stage2_%'`);
      await c.query(ROLLBACK);
      const fns = (await c.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('record_order_payment_stage2', 'svc_record_order_payment_stage2')`)).rows[0].n;
      expect(fns).toBe(0);
      const [{ d }] = (await c.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'late_payments_reason_check'`)).rows;
      expect(d).toContain(`'business_mismatch'`);
      expect(d).not.toContain('stage2_');
      // M601 stays.
      expect((await c.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'record_order_payment_stage1'`)).rows[0].n).toBe(1);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('it refuses, changing nothing, while a record holds a Stage 2 reason', async () => {
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'confirmed');
    const p = await payment(s, { status: 'success', orderId: o });
    const [{ r: claim }] = await q(`SELECT public.claim_payment_finalization($1) AS r`, [p]);
    expect(await as('service_role', STAGE2, [p, claim.claim_token, 'committed_no_winner']))
      .toMatchObject({ ok: true, rows: [{ r: { outcome: 'internal_review', reason: 'stage2_refused' } }] });
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await expect(c.query(ROLLBACK)).rejects.toMatchObject({ code: '23514' });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    expect((await q(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'record_order_payment_stage2'`))[0].n).toBe(1);
  });
});
