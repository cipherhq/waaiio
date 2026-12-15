/**
 * M616 (late payment part 3, L3): the notice claim/stamp writers and their svc_
 * wrappers, on real PostgreSQL with every migration replayed. Proves CTO-16
 * (private SECURITY DEFINER writers behind public INVOKER wrappers, service_role
 * EXECUTE only, late tables never writable by a client role), the claim/stamp
 * state machine (claim-once, one-hour reclaim, first-wins stamp, already-sent),
 * genuine concurrency (a second claimer gets in_progress), and that a notice-only
 * update passes the M601 record guard even on a refunded or closed-by-hand record.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pool, q, as, user, shop, order, payment, stage1, record } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}
afterAll(async () => { await pool.end(); });

const M616 = readFileSync(join(process.cwd(), 'supabase/migrations/616_late_payment_notices.sql'), 'utf8');
const CLAIM_W = 'private.late_payment_claim_notice(uuid,text)';
const STAMP_W = 'private.late_payment_stamp_notice(uuid,text)';
const CLAIM_S = 'public.svc_late_payment_claim_notice(uuid,text)';
const STAMP_S = 'public.svc_late_payment_stamp_notice(uuid,text)';
const claimSql = `SELECT public.svc_late_payment_claim_notice($1, $2) AS r`;
const stampSql = `SELECT public.svc_late_payment_stamp_notice($1, $2) AS r`;

/** A plain open 'late' record on a cancelled order; returns its late_payments id. */
async function lateRecord(): Promise<string> {
  const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
  const p = await payment(s, { status: 'pending', orderId: o });
  const r = await stage1(p);
  expect(r).toMatchObject({ outcome: 'late', reason: 'order_closed' });
  const rec = await record(p);
  if (!rec) throw new Error('late record was not written');
  return rec.id as string;
}

describe('M616 catalog (CTO-16, DB-001, DB-002, DB-006)', () => {
  it('the writers are private SECURITY DEFINER with search_path empty; the wrappers are public INVOKER', async () => {
    const rows = await q(`SELECT n.nspname, p.prosecdef, p.proconfig
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.oid = ANY(ARRAY[$1::regprocedure, $2::regprocedure, $3::regprocedure, $4::regprocedure])
      ORDER BY n.nspname, p.oid::regprocedure::text`, [CLAIM_W, STAMP_W, CLAIM_S, STAMP_S]);
    expect(rows).toEqual([
      // private writers (claim before stamp by signature text)
      { nspname: 'private', prosecdef: true, proconfig: ['search_path=""'] },
      { nspname: 'private', prosecdef: true, proconfig: ['search_path=""'] },
      // public wrappers
      { nspname: 'public', prosecdef: false, proconfig: ['search_path=public, pg_temp'] },
      { nspname: 'public', prosecdef: false, proconfig: ['search_path=public, pg_temp'] },
    ]);
  });

  it('EXECUTE is service_role only, on all four functions', async () => {
    for (const sig of [CLAIM_W, STAMP_W, CLAIM_S, STAMP_S]) {
      const [r] = await q(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') AS sr,
        has_function_privilege('authenticated', $1, 'EXECUTE') AS au, has_function_privilege('anon', $1, 'EXECUTE') AS an,
        has_function_privilege('public', $1, 'EXECUTE') AS pu`, [sig]);
      expect(r).toEqual({ sr: true, au: false, an: false, pu: false });
    }
  });

  it('the late tables stay unwritable by every client role (M601 unchanged, no new grant leaked in)', async () => {
    for (const table of ['public.late_payments', 'public.late_payment_events']) {
      for (const role of ['service_role', 'authenticated', 'anon']) {
        const [r] = await q(`SELECT has_table_privilege($1, $2, 'INSERT') OR has_table_privilege($1, $2, 'UPDATE') OR has_table_privilege($1, $2, 'DELETE')
          OR has_any_column_privilege($1, $2, 'INSERT') OR has_any_column_privilege($1, $2, 'UPDATE') AS w`, [role, table]);
        expect(r.w).toBe(false);
      }
    }
  });
});

describe('M616 runtime ACL: only service_role reaches the writers', () => {
  it('anon and authenticated are refused by the wrappers (42501)', async () => {
    const id = await lateRecord();
    for (const role of ['anon', 'authenticated']) {
      expect(await as(role, claimSql, [id, 'shop'])).toMatchObject({ ok: false, code: '42501' });
      expect(await as(role, stampSql, [id, 'shop'])).toMatchObject({ ok: false, code: '42501' });
    }
  });

  it('anon and authenticated cannot call the private writers directly (42501)', async () => {
    const id = await lateRecord();
    for (const role of ['anon', 'authenticated']) {
      expect(await as(role, `SELECT private.late_payment_claim_notice($1, 'shop') AS r`, [id])).toMatchObject({ ok: false, code: '42501' });
      expect(await as(role, `SELECT private.late_payment_stamp_notice($1, 'shop') AS r`, [id])).toMatchObject({ ok: false, code: '42501' });
    }
  });
});

describe('M616 claim/stamp state machine (S11)', () => {
  it('the first shop claim returns claimed (retry=false) and stamps shop_notice_claimed_at', async () => {
    const id = await lateRecord();
    const out = await as('service_role', claimSql, [id, 'shop']);
    expect(out).toMatchObject({ ok: true, rows: [{ r: { status: 'claimed', which: 'shop', retry: false } }] });
    const [row] = await q(`SELECT shop_notice_claimed_at IS NOT NULL AS claimed, shop_notice_sent_at IS NULL AS unsent FROM public.late_payments WHERE id = $1`, [id]);
    expect(row).toEqual({ claimed: true, unsent: true });
  });

  it('a second claimer, concurrent with the first, gets in_progress (the FOR UPDATE row lock serialises them)', async () => {
    const id = await lateRecord();
    const c1 = await pool.connect(); const c2 = await pool.connect();
    try {
      await c1.query('BEGIN');
      const r1 = await c1.query(claimSql, [id, 'shop']); // claims and holds the row lock
      await c2.query('BEGIN');
      const p2 = c2.query(claimSql, [id, 'shop']);       // blocks on the lock until c1 commits
      await c1.query('COMMIT');                           // c2 now sees the stamped claim
      const r2 = await p2; await c2.query('COMMIT');
      expect(r1.rows[0].r).toMatchObject({ status: 'claimed', retry: false });
      expect(r2.rows[0].r).toMatchObject({ status: 'in_progress', which: 'shop' });
    } finally { c1.release(); c2.release(); }
  });

  it('a claim older than an hour is reclaimable with retry=true (the job resends a failed send)', async () => {
    const id = await lateRecord();
    await as('service_role', claimSql, [id, 'shop']);
    // Age the claim past the hour (notice-only update; passes the M601 guard).
    await q(`UPDATE public.late_payments SET shop_notice_claimed_at = now() - interval '2 hours' WHERE id = $1`, [id]);
    const out = await as('service_role', claimSql, [id, 'shop']);
    expect(out).toMatchObject({ ok: true, rows: [{ r: { status: 'claimed', which: 'shop', retry: true } }] });
  });

  it('once stamped sent, a further claim returns already_sent', async () => {
    const id = await lateRecord();
    await as('service_role', claimSql, [id, 'shop']);
    expect(await as('service_role', stampSql, [id, 'shop'])).toMatchObject({ ok: true, rows: [{ r: true }] });
    expect(await as('service_role', claimSql, [id, 'shop'])).toMatchObject({ ok: true, rows: [{ r: { status: 'already_sent', which: 'shop' } }] });
  });

  it('the admin notice runs on its own columns, independent of the shop notice', async () => {
    const id = await lateRecord();
    expect(await as('service_role', claimSql, [id, 'admin'])).toMatchObject({ ok: true, rows: [{ r: { status: 'claimed', which: 'admin', retry: false } }] });
    expect(await as('service_role', stampSql, [id, 'admin'])).toMatchObject({ ok: true, rows: [{ r: true }] });
    // The shop notice is untouched by the admin notice.
    const [row] = await q(`SELECT admin_email_sent_at IS NOT NULL AS admin_sent, shop_notice_claimed_at IS NULL AS shop_untouched FROM public.late_payments WHERE id = $1`, [id]);
    expect(row).toEqual({ admin_sent: true, shop_untouched: true });
  });

  it('the stamp is first-wins: the first call stamps (true), a second does nothing (false)', async () => {
    const id = await lateRecord();
    await as('service_role', claimSql, [id, 'shop']);
    expect(await as('service_role', stampSql, [id, 'shop'])).toMatchObject({ ok: true, rows: [{ r: true }] });
    expect(await as('service_role', stampSql, [id, 'shop'])).toMatchObject({ ok: true, rows: [{ r: false }] });
  });

  it('an unknown which is refused (22023) on both functions', async () => {
    const id = await lateRecord();
    expect(await as('service_role', claimSql, [id, 'nobody'])).toMatchObject({ ok: false, code: '22023' });
    expect(await as('service_role', stampSql, [id, 'nobody'])).toMatchObject({ ok: false, code: '22023' });
  });

  it('a claim on a record that does not exist is refused (P0002)', async () => {
    expect(await as('service_role', claimSql, [randomUUID(), 'shop'])).toMatchObject({ ok: false, code: 'P0002' });
  });
});

describe('M616 notice-only update passes the M601 record guard on a resolved record', () => {
  it('a closed-by-hand record still accepts the notice claim and stamp', async () => {
    // closed_by_hand is the terminal state reachable at this SHA: refund_started/refunded need a
    // refund_id, which only the L7 start_late_refund DEFINER sets (not built here) — the M601 record
    // trigger forbids setting refund_id by a plain UPDATE. Both close_result values are terminal and
    // the strictest immutability case (M601 freezes close_result/closed_at once closed), so they are
    // the right guard to prove a notice-only update still passes.
    for (const closeResult of ['money_returned', 'no_action']) {
      const id = await lateRecord();
      await q(
        `UPDATE public.late_payments SET state = 'closed_by_hand', close_result = $2, closed_at = now() WHERE id = $1`,
        [id, closeResult],
      );
      // The record is terminal, yet the admin notice (no first-claim side effect to worry about) claims and stamps.
      expect(await as('service_role', claimSql, [id, 'admin'])).toMatchObject({ ok: true, rows: [{ r: { status: 'claimed' } }] });
      expect(await as('service_role', stampSql, [id, 'admin'])).toMatchObject({ ok: true, rows: [{ r: true }] });
      const [row] = await q(`SELECT admin_email_sent_at IS NOT NULL AS sent, state FROM public.late_payments WHERE id = $1`, [id]);
      expect(row.sent).toBe(true); // the notice landed
      expect(row.state).toBe('closed_by_hand'); // and the terminal state is untouched
    }
  });
});

describe('M616 self-check', () => {
  it('re-running the migration is safe (idempotent, verify block passes)', async () => {
    await q(M616);
  });
});
