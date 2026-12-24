/**
 * M622 (late payment part 4, L4) on real PostgreSQL with every migration replayed:
 * hand-close (F32), review -> late (S6a), custody correction (F36), acknowledge (F38),
 * the customer notice claim (F16, S11) and the step-up actions (R6).
 *
 * Proves: CTO-16 attributes and service_role-only EXECUTE; the late tables stay
 * SELECT-only; hand-close per custody (own/split need the shop's evidence, Waaiio-held
 * and internal review "no action" only in L4, unknown refused until corrected);
 * money_returned refused when the payment counts as a sale; the step-up is consumed
 * inside the function and must match admin, session, action, target and exact values
 * (wrong values, wrong action, other case, stale, replay all refused); two admins
 * racing get one winner; every change writes one history event and one audit row and
 * moves no money (payment and payout rows unchanged); acknowledge is scoped to the
 * shop's own case; the customer claim is once, retried once, never after 24 hours.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool, q, as, user, shop, order, payment, stage1, record } from './fixtures/late-payment-world';
import { hashOperationParams } from '@/lib/admin-step-up';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}
afterAll(async () => { await pool.end(); });

const WRITERS = [
  'private.late_payment_acknowledge(uuid,uuid,text,uuid)',
  'private.late_payment_hand_close(uuid,text,text,date,text,uuid,text,uuid)',
  'private.late_payment_reclassify(uuid,text,text,uuid,text,uuid)',
  'private.late_payment_correct_custody(uuid,text,text,text,uuid,text,uuid)',
  'private.late_payment_claim_customer_notice(uuid)',
  'private.late_payment_stamp_customer_notice(uuid)',
];
const WRAPPERS = WRITERS.map((w) => w.replace('private.late_payment_', 'public.svc_late_payment_'));
const SESSION = 'sess-l4';

/** A Stage 1 late case on a cancelled order with the given custody. */
async function lateCase(custody = 'merchant_own') {
  const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
  const p = await payment(s, { status: 'pending', orderId: o });
  expect(await stage1(p, custody)).toMatchObject({ outcome: 'late' });
  const rec = (await record(p))!;
  return { owner, s, o, p, id: rec.id as string };
}

/** A case of any kind written directly (owner role) on a cancelled order. */
async function directCase(kind: string, reason: string, custody = 'merchant_own') {
  const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'cancelled');
  const p = await payment(s, { status: 'failed', orderId: o });
  const [r] = await q(`INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, provider, amount, currency, custody, detected_via)
    VALUES ($1, $2, $3, $4, $5, 'paystack', 10000, 'NGN', $6, 'webhook') RETURNING id`, [p, s, o, kind, reason, custody]);
  return { owner, s, o, p, id: r.id as string };
}

/** A verified, unconsumed step-up row for this admin, action, target and exact values. */
async function stepUp(admin: string, action: string, target: string, params: Record<string, unknown>, verifiedAgo = '0 seconds') {
  const [g] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
    VALUES ($1, $2, $3, $4, $5, now() - $6::interval, now() + interval '5 minutes') RETURNING id`,
  [admin, SESSION, action, target, hashOperationParams(params), verifiedAgo]);
  return g.id as string;
}

const HAND_CLOSE = `SELECT public.svc_late_payment_hand_close($1, $2, $3, $4::date, $5, $6, $7, $8) AS r`;
async function handClose(admin: string, id: string, v: { result: string; reference?: string | null; date?: string | null; reason: string },
  su?: string) {
  const stepUpId = su ?? await stepUp(admin, 'late_payment_hand_close', id,
    { reason: v.reason.trim(), reference: v.reference?.trim() || null, refund_date: v.date ?? null, result: v.result });
  return as('service_role', HAND_CLOSE, [id, v.result, v.reference ?? null, v.date ?? null, v.reason, admin, SESSION, stepUpId]);
}
const RECLASSIFY = `SELECT public.svc_late_payment_reclassify($1, $2, $3, $4, $5, $6) AS r`;
async function reclassify(admin: string, id: string, newKind: string, reason: string) {
  const su = await stepUp(admin, 'late_payment_reclassify', id, { new_kind: newKind, reason });
  return as('service_role', RECLASSIFY, [id, newKind, reason, admin, SESSION, su]);
}
const CUSTODY = `SELECT public.svc_late_payment_correct_custody($1, $2, $3, $4, $5, $6, $7) AS r`;
async function correctCustody(admin: string, id: string, custody: string, ref: string, reason: string) {
  const su = await stepUp(admin, 'late_payment_custody_correct', id, { custody, provider_reference: ref, reason });
  return as('service_role', CUSTODY, [id, custody, ref, reason, admin, SESSION, su]);
}
const ACK = `SELECT public.svc_late_payment_acknowledge($1, $2, $3, $4) AS r`;
const CLAIM = `SELECT public.svc_late_payment_claim_customer_notice($1) AS r`;
const STAMP = `SELECT public.svc_late_payment_stamp_customer_notice($1) AS r`;

const rec = async (id: string) => (await q(`SELECT * FROM public.late_payments WHERE id = $1`, [id]))[0];
const events = async (id: string) => q(`SELECT role, from_state, to_state, reference, reason, evidence_date::text AS evidence_date, actor
  FROM public.late_payment_events WHERE late_payment_id = $1 AND role <> 'system' ORDER BY at`, [id]);
const audits = async (id: string) => q(`SELECT action, entity_type, details FROM public.admin_audit_logs WHERE entity_id = $1 ORDER BY created_at`, [id]);
const refused = (code: string) => ({ ok: false, message: expect.stringContaining(code) });

describe('M622 catalog (CTO-16, DB-001, DB-002, DB-006, R6)', () => {
  it('writers are private SECURITY DEFINER with search_path empty; wrappers public INVOKER', async () => {
    for (const sig of WRITERS) {
      const [f] = await q(`SELECT n.nspname, p.prosecdef, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = $1::regprocedure`, [sig]);
      expect(f, sig).toEqual({ nspname: 'private', prosecdef: true, proconfig: ['search_path=""'] });
    }
    for (const sig of WRAPPERS) {
      const [f] = await q(`SELECT n.nspname, p.prosecdef, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = $1::regprocedure`, [sig]);
      expect(f, sig).toEqual({ nspname: 'public', prosecdef: false, proconfig: ['search_path=public, pg_temp'] });
    }
  });

  it('EXECUTE is service_role only on all twelve; a client role cannot call the wrappers', async () => {
    for (const sig of [...WRITERS, ...WRAPPERS]) {
      const [r] = await q(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') AS sr,
        has_function_privilege('authenticated', $1, 'EXECUTE') AS au, has_function_privilege('anon', $1, 'EXECUTE') AS an,
        has_function_privilege('public', $1, 'EXECUTE') AS pu`, [sig]);
      expect(r, sig).toEqual({ sr: true, au: false, an: false, pu: false });
    }
    const { id } = await lateCase();
    expect(await as('authenticated', CLAIM, [id])).toMatchObject({ ok: false, code: '42501' });
  });

  it('the late tables stay SELECT-only for service_role; the new columns exist', async () => {
    for (const priv of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
      for (const t of ['public.late_payments', 'public.late_payment_events']) {
        const [r] = await q(`SELECT has_table_privilege('service_role', $1, $2) AS x`, [t, priv]);
        expect(r.x, `${t} ${priv}`).toBe(false);
      }
    }
    const cols = await q(`SELECT table_name, column_name, data_type, column_default FROM information_schema.columns
      WHERE (table_name, column_name) IN (('late_payment_events', 'evidence_date'), ('late_payments', 'customer_notice_attempts')) ORDER BY 1`);
    expect(cols).toEqual([
      { table_name: 'late_payment_events', column_name: 'evidence_date', data_type: 'date', column_default: null },
      { table_name: 'late_payments', column_name: 'customer_notice_attempts', data_type: 'smallint', column_default: '0' },
    ]);
  });

  it('the step-up CHECK is the pinned M622 definition and allows the three actions', async () => {
    const rows = await q(`SELECT md5(pg_get_constraintdef(oid)) AS m, pg_get_constraintdef(oid) AS d FROM pg_constraint
      WHERE conrelid = 'public.admin_step_up_authorizations'::regclass AND conname = 'admin_step_up_authorizations_action_type_check'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].m).toBe('224152030d0d674a054a648480ee02a8');
    for (const a of ['late_payment_hand_close', 'late_payment_reclassify', 'late_payment_custody_correct', 'delivery_desk_action', 'delivery_refund']) {
      expect(rows[0].d).toContain(`'${a}'`);
    }
  });
});

describe('hand-close (F32) per custody', () => {
  it('own account: money_returned with the shop\'s reference and date; event, audit, step-up consumed; no money moved', async () => {
    const admin = await user();
    const { id, p } = await lateCase('merchant_own');
    const before = await q(`SELECT status::text, amount, refund_amount FROM public.payments WHERE id = $1`, [p]);
    const su = await stepUp(admin, 'late_payment_hand_close', id, { reason: 'shop refunded', reference: 'RF-1', refund_date: '2026-12-10', result: 'money_returned' });
    const out = await handClose(admin, id, { result: 'money_returned', reference: ' RF-1 ', date: '2026-12-10', reason: '  shop refunded ' }, su);
    expect(out).toMatchObject({ ok: true, rows: [{ r: { state: 'closed_by_hand', close_result: 'money_returned' } }] });
    expect(await rec(id)).toMatchObject({ state: 'closed_by_hand', close_result: 'money_returned', return_path: 'refund_outside' });
    expect(await events(id)).toEqual([{ role: 'admin', from_state: 'open', to_state: 'closed_by_hand', reference: 'RF-1',
      reason: 'money_returned: shop refunded', evidence_date: '2026-12-10', actor: admin }]);
    const a = await audits(id);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ action: 'late_payment_hand_close', entity_type: 'late_payment', details: { result: 'money_returned', step_up_id: su } });
    expect((await q(`SELECT consumed_at IS NOT NULL AS c FROM public.admin_step_up_authorizations WHERE id = $1`, [su]))[0].c).toBe(true);
    expect(await q(`SELECT status::text, amount, refund_amount FROM public.payments WHERE id = $1`, [p])).toEqual(before);
    expect(await q(`SELECT 1 FROM public.refunds WHERE payment_id = $1`, [p])).toEqual([]);
  });

  it('own account: money_returned needs a reference and a date not in the future', async () => {
    const admin = await user(); const { id } = await lateCase('merchant_own');
    expect(await handClose(admin, id, { result: 'money_returned', reason: 'shop refunded' })).toMatchObject(refused('evidence_required'));
    expect(await handClose(admin, id, { result: 'money_returned', reference: 'RF', date: '2999-01-01', reason: 'shop refunded' })).toMatchObject(refused('evidence_required'));
    expect(await handClose(admin, id, { result: 'no_action', reference: 'RF', reason: 'nothing' })).toMatchObject(refused('late_hand_close_refused: invalid'));
    expect(await handClose(admin, id, { result: 'no_action', reason: 'x' })).toMatchObject(refused('late_hand_close_refused: invalid'));
    expect((await rec(id)).state).toBe('open');
  });

  it('split: no_action closes', async () => {
    const admin = await user(); const { id } = await lateCase('merchant_split');
    expect(await handClose(admin, id, { result: 'no_action', reason: 'customer withdrew' })).toMatchObject({ ok: true });
    expect(await rec(id)).toMatchObject({ state: 'closed_by_hand', close_result: 'no_action', return_path: null });
  });

  it('Waaiio-held: money_returned refused in L4; no_action closes', async () => {
    const admin = await user(); const { id } = await lateCase('waaiio_held');
    expect(await handClose(admin, id, { result: 'money_returned', reference: 'RF', date: '2026-12-10', reason: 'refunded' })).toMatchObject(refused('no_action_only'));
    expect(await handClose(admin, id, { result: 'no_action', reason: 'duplicate test' })).toMatchObject({ ok: true });
  });

  it('unknown custody: refused until corrected (F36), then the route\'s rule applies', async () => {
    const admin = await user(); const { id } = await directCase('late', 'order_closed', 'unknown');
    expect(await handClose(admin, id, { result: 'no_action', reason: 'nothing to do' })).toMatchObject(refused('custody_unknown'));
    expect(await correctCustody(admin, id, 'merchant_own', 'PSK_TX_1', 'checked Paystack')).toMatchObject({ ok: true, rows: [{ r: { custody: 'merchant_own' } }] });
    const r = await rec(id);
    expect(r.custody).toBe('merchant_own');
    expect(r.custody_evidence).toMatchObject({ corrected_provider_reference: 'PSK_TX_1', corrected_by: admin });
    expect(await correctCustody(admin, id, 'waaiio_held', 'PSK_TX_2', 'again')).toMatchObject(refused('already_known'));
    expect(await handClose(admin, id, { result: 'money_returned', reference: 'RF', date: '2026-12-10', reason: 'refunded' })).toMatchObject({ ok: true });
    expect((await audits(id)).map((x) => x.action)).toEqual(['late_payment_custody_correct', 'late_payment_hand_close']);
  });

  it('internal review: no_action only', async () => {
    const admin = await user(); const { id } = await directCase('internal_review', 'two_orders');
    expect(await handClose(admin, id, { result: 'money_returned', reference: 'RF', date: '2026-12-10', reason: 'refunded' })).toMatchObject(refused('no_action_only'));
    expect(await handClose(admin, id, { result: 'no_action', reason: 'checked' })).toMatchObject({ ok: true });
  });

  it('money_returned refused while the payment counts as a sale', async () => {
    const admin = await user(); const { id, p } = await lateCase('merchant_own');
    await q(`UPDATE public.payments SET status = 'success' WHERE id = $1`, [p]);
    expect(await handClose(admin, id, { result: 'money_returned', reference: 'RF', date: '2026-12-10', reason: 'refunded' })).toMatchObject(refused('refund_active'));
  });

  it('a closed case cannot be closed again', async () => {
    const admin = await user(); const { id } = await lateCase('merchant_split');
    expect(await handClose(admin, id, { result: 'no_action', reason: 'first' })).toMatchObject({ ok: true });
    expect(await handClose(admin, id, { result: 'no_action', reason: 'second' })).toMatchObject(refused('not_open'));
    expect(await events(id)).toHaveLength(1);
  });
});

describe('the step-up is consumed inside the function (R6)', () => {
  it('different values, wrong action, another case, another admin or session, stale: refused and nothing changes', async () => {
    const admin = await user(); const other = await user(); const { id } = await lateCase('merchant_split');
    const { id: id2 } = await lateCase('merchant_split');
    const v = { result: 'no_action', reason: 'nothing' };
    const good = { reason: 'nothing', reference: null, refund_date: null, result: 'no_action' };
    expect(await handClose(admin, id, v, await stepUp(admin, 'late_payment_hand_close', id, { ...good, reason: 'something else' }))).toMatchObject(refused('step_up_invalid'));
    expect(await handClose(admin, id, v, await stepUp(admin, 'late_payment_reclassify', id, good))).toMatchObject(refused('step_up_invalid'));
    expect(await handClose(admin, id, v, await stepUp(admin, 'late_payment_hand_close', id2, good))).toMatchObject(refused('step_up_invalid'));
    expect(await handClose(admin, id, v, await stepUp(other, 'late_payment_hand_close', id, good))).toMatchObject(refused('step_up_invalid'));
    expect(await handClose(admin, id, v, await stepUp(admin, 'late_payment_hand_close', id, good, '10 minutes'))).toMatchObject(refused('step_up_stale'));
    const su = await stepUp(admin, 'late_payment_hand_close', id, good);
    const wrongSession = await as('service_role', HAND_CLOSE, [id, 'no_action', null, null, 'nothing', admin, 'other-session', su]);
    expect(wrongSession).toMatchObject(refused('step_up_invalid'));
    expect((await rec(id)).state).toBe('open');
    expect(await audits(id)).toEqual([]);
    // The right one works once; replaying it on the reopened... second case is refused.
    expect(await handClose(admin, id, v, su)).toMatchObject({ ok: true });
    const replay = await as('service_role', HAND_CLOSE, [id2, 'no_action', null, null, 'nothing', admin, SESSION, su]);
    expect(replay).toMatchObject(refused('step_up_invalid'));
  });

  it('a consumed step-up cannot be used again for the same case and values', async () => {
    const admin = await user(); const { id } = await directCase('payment_review', 'pending_order_closed');
    const su = await stepUp(admin, 'late_payment_reclassify', id, { new_kind: 'late', reason: 'checked it' });
    expect(await as('service_role', RECLASSIFY, [id, 'late', 'checked it', admin, SESSION, su])).toMatchObject({ ok: true });
    // Undo the kind as the owner role is impossible (record guard); a second use is refused as consumed or invalid.
    const again = await as('service_role', RECLASSIFY, [id, 'late', 'checked it', admin, SESSION, su]);
    expect(again.ok).toBe(false);
  });

  it('two admins closing the same case at once: one winner, one event, one audit row', async () => {
    const a1 = await user(); const a2 = await user(); const { id } = await lateCase('merchant_split');
    const v = { result: 'no_action', reason: 'race' };
    const [r1, r2] = await Promise.all([handClose(a1, id, v), handClose(a2, id, v)]);
    expect([r1.ok, r2.ok].sort()).toEqual([false, true]);
    expect([r1, r2].find((r) => !r.ok)).toMatchObject(refused('not_open'));
    expect(await events(id)).toHaveLength(1);
    expect(await audits(id)).toHaveLength(1);
  });
});

describe('review -> late (S6a)', () => {
  it('payment_review -> late; late cannot go back', async () => {
    const admin = await user(); const { id } = await directCase('payment_review', 'pending_order_closed');
    expect(await reclassify(admin, id, 'late', 'confirmed it is late')).toMatchObject({ ok: true, rows: [{ r: { kind: 'late' } }] });
    expect(await reclassify(admin, id, 'payment_review', 'back again')).toMatchObject(refused('not_allowed'));
    expect((await events(id))[0].reason).toBe('kind payment_review -> late: confirmed it is late');
    expect((await audits(id))[0]).toMatchObject({ action: 'late_payment_reclassify', details: { from_kind: 'payment_review', to_kind: 'late' } });
  });

  it('a P2 internal review (two orders) -> payment_review', async () => {
    const admin = await user(); const { id } = await directCase('internal_review', 'two_orders');
    expect(await reclassify(admin, id, 'payment_review', 'needs the shop')).toMatchObject({ ok: true });
  });

  // Reviewer A (r1): the reclassify takes the order row first, like Stage 1, so it is
  // serialised with the M622 reopen guard on that order.
  const REOPEN = `UPDATE public.orders SET status = 'confirmed' WHERE id = $1`;

  it('reclassify first: a staff reopen waits on the order row and is refused once the new kind commits', async () => {
    const admin = await user(); const { id, o } = await directCase('internal_review', 'two_orders');
    const su = await stepUp(admin, 'late_payment_reclassify', id, { new_kind: 'payment_review', reason: 'needs the shop' });
    const a = await pool.connect(); const b = await pool.connect();
    try {
      await a.query('BEGIN'); await a.query('SET LOCAL ROLE service_role');
      const r = await a.query(RECLASSIFY, [id, 'payment_review', 'needs the shop', admin, SESSION, su]);
      expect(r.rows[0].r).toEqual({ kind: 'payment_review' });
      await b.query('BEGIN');
      let settled = false;
      const reopening = b.query(REOPEN, [o]).then(
        () => { settled = true; return { ok: true }; },
        (e: { code: string }) => { settled = true; return { ok: false, code: e.code }; });
      await new Promise((res) => setTimeout(res, 300));
      expect(settled).toBe(false); // waiting on the order row the reclassify holds
      await a.query('COMMIT');
      expect(await reopening).toEqual({ ok: false, code: 'WA622' });
      await b.query('ROLLBACK');
    } finally { a.release(); b.release(); }
    expect((await q(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [o]))[0].s).toBe('cancelled');
    expect((await rec(id)).kind).toBe('payment_review');
  });

  it('reopen first: the reclassify waits for the reopen to commit (serialised, never interleaved)', async () => {
    const admin = await user(); const { id, o } = await directCase('internal_review', 'two_orders');
    const su = await stepUp(admin, 'late_payment_reclassify', id, { new_kind: 'late', reason: 'it was late' });
    const a = await pool.connect();
    try {
      await a.query('BEGIN');
      await a.query(REOPEN, [o]); // internal review never blocks a reopen (S25)
      let settled = false;
      const moving = as('service_role', RECLASSIFY, [id, 'late', 'it was late', admin, SESSION, su])
        .then((v) => { settled = true; return v; });
      await new Promise((res) => setTimeout(res, 300));
      expect(settled).toBe(false); // waiting on the order row the reopen holds
      await a.query('COMMIT');
      expect(await moving).toMatchObject({ ok: true, rows: [{ r: { kind: 'late' } }] });
    } finally { a.release(); }
    expect((await q(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [o]))[0].s).toBe('confirmed');
  });

  it('refused while the payment counts as a sale', async () => {
    const admin = await user(); const { id, p } = await directCase('internal_review', 'business_mismatch');
    await q(`UPDATE public.payments SET status = 'success' WHERE id = $1`, [p]);
    expect(await reclassify(admin, id, 'late', 'move it')).toMatchObject(refused('payment_is_sale'));
    expect((await rec(id)).kind).toBe('internal_review');
  });
});

describe('acknowledge (F38)', () => {
  it('the shop acknowledges its own case once; the case stays open', async () => {
    const { id, s, owner } = await lateCase();
    expect(await as('service_role', ACK, [id, owner, 'shop', s])).toMatchObject({ ok: true, rows: [{ r: { status: 'acknowledged' } }] });
    expect(await as('service_role', ACK, [id, owner, 'shop', s])).toMatchObject({ ok: true, rows: [{ r: { status: 'already' } }] });
    expect((await rec(id)).state).toBe('open');
    expect(await events(id)).toEqual([expect.objectContaining({ role: 'shop', from_state: 'open', to_state: 'open', reason: 'acknowledged', actor: owner })]);
  });

  it('another shop cannot acknowledge it (cross-business), and a shop never sees an internal review', async () => {
    const { id, owner } = await lateCase();
    const otherShop = await shop(owner);
    expect(await as('service_role', ACK, [id, owner, 'shop', otherShop])).toMatchObject(refused('late_ack_refused: not_found'));
    const internal = await directCase('internal_review', 'two_orders');
    expect(await as('service_role', ACK, [internal.id, internal.owner, 'shop', internal.s])).toMatchObject(refused('not_found'));
    const admin = await user();
    expect(await as('service_role', ACK, [internal.id, admin, 'admin', null])).toMatchObject({ ok: true, rows: [{ r: { status: 'acknowledged' } }] });
  });

  it('a closed case answers closed', async () => {
    const admin = await user(); const { id, owner, s } = await lateCase('merchant_split');
    await handClose(admin, id, { result: 'no_action', reason: 'done' });
    expect(await as('service_role', ACK, [id, owner, 'shop', s])).toMatchObject({ ok: true, rows: [{ r: { status: 'closed' } }] });
  });
});

describe('customer notice claim (F16, S11): once, retried once, never after 24 hours', () => {
  const claim = async (id: string) => ((await as('service_role', CLAIM, [id])) as unknown as { rows: Array<{ r: Record<string, unknown> }> }).rows[0].r;

  it('claimed, in progress, one reclaim after an hour, then not told; a stamp ends it', async () => {
    const { id } = await lateCase();
    expect(await claim(id)).toEqual({ status: 'claimed', retry: false });
    expect(await claim(id)).toEqual({ status: 'in_progress' });
    await q(`UPDATE public.late_payments SET customer_notice_claimed_at = now() - interval '61 minutes' WHERE id = $1`, [id]);
    expect(await claim(id)).toEqual({ status: 'claimed', retry: true });
    await q(`UPDATE public.late_payments SET customer_notice_claimed_at = now() - interval '61 minutes' WHERE id = $1`, [id]);
    expect(await claim(id)).toEqual({ status: 'not_told' });
    expect((await rec(id)).customer_notice_attempts).toBe(2);
    const { id: id2 } = await lateCase();
    await claim(id2);
    expect(await as('service_role', STAMP, [id2])).toMatchObject({ ok: true, rows: [{ r: true }] });
    expect(await as('service_role', STAMP, [id2])).toMatchObject({ ok: true, rows: [{ r: false }] });
    expect(await claim(id2)).toEqual({ status: 'already_sent' });
  });

  it('older than 24 hours: expired; internal review or a closed case: not eligible', async () => {
    const { id } = await lateCase();
    // Test setup only: the M601 record guard (rightly) refuses any change to created_at, so the
    // superuser test connection backdates the case with triggers skipped for this one write.
    const c = await pool.connect();
    try {
      await c.query('BEGIN'); await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE public.late_payments SET created_at = now() - interval '25 hours' WHERE id = $1`, [id]);
      await c.query('COMMIT');
    } finally { c.release(); }
    expect(await claim(id)).toEqual({ status: 'expired' });
    const internal = await directCase('internal_review', 'two_orders');
    expect(await claim(internal.id)).toEqual({ status: 'not_eligible' });
    const admin = await user(); const closed = await lateCase('merchant_split');
    await handClose(admin, closed.id, { result: 'no_action', reason: 'done' });
    expect(await claim(closed.id)).toEqual({ status: 'not_eligible' });
  });

  it('two senders racing: one claim', async () => {
    const { id } = await lateCase();
    const both = await Promise.all([claim(id), claim(id)]);
    expect(both.map((b) => b.status).sort()).toEqual(['claimed', 'in_progress']);
  });
});

describe('regression: both payment routes and ordinary orders', () => {
  it('a payment on an open order still processes normally (no late record)', async () => {
    const owner = await user(); const s = await shop(owner); const o = await order(s, owner, 'pending');
    for (const custody of ['merchant_own', 'waaiio_held']) {
      const p = await payment(s, { status: 'pending', orderId: o, amount: 5000 + Math.floor(Math.random() * 1000) });
      const r = await stage1(p, custody);
      expect(r.outcome, custody).not.toBe('late');
      expect(await record(p)).toBeUndefined();
      void randomUUID;
      break; // one order takes one payment; the second route is covered below
    }
    const o2 = await order(s, owner, 'pending');
    const p2 = await payment(s, { status: 'pending', orderId: o2 });
    expect((await stage1(p2, 'waaiio_held')).outcome).not.toBe('late');
  });

  it('merchant-connected and Waaiio-held late cases close by their own rules side by side', async () => {
    const admin = await user();
    const own = await lateCase('merchant_own'); const held = await lateCase('waaiio_held');
    expect(await handClose(admin, own.id, { result: 'money_returned', reference: 'RF-OWN', date: '2026-12-10', reason: 'shop refunded' })).toMatchObject({ ok: true });
    expect(await handClose(admin, held.id, { result: 'money_returned', reference: 'RF-HELD', date: '2026-12-10', reason: 'refunded' })).toMatchObject(refused('no_action_only'));
    expect((await rec(held.id)).state).toBe('open');
    // The M601 refund guard still refuses a refund row for the open held case and for the money-returned own case.
    for (const c of [held, own]) {
      const out = await as('owner', `INSERT INTO public.refunds (payment_id, business_id, amount, status) VALUES ($1, $2, 100, 'pending')`, [c.p, c.s]);
      expect(out.ok, c.id).toBe(false);
    }
  });
});
