/**
 * Refund fix PR 7a on real PostgreSQL (every migration replayed with production
 * default privileges: a clone of the catalog oracle's database), through the
 * app's real hourly job (GET /api/cron/refund-hourly) and refund routes, with
 * synthetic providers (no network).
 *
 *   unknown result   a refund whose outcome is unknown and which has a provider
 *                    id is asked about (read only, never sent again) and finished
 *                    through reconcile_ambiguous_refund; still unknown: unchanged;
 *                    no provider id: never asked
 *   pending          a failure at the provider: failed; a second run changes nothing
 *   approved unsent  sent once only after 15 minutes; N14 once; refunds waiting
 *                    for approval are never touched
 *   outside events   a deferred event is matched again once the in-app refund is
 *                    finished, and becomes reported
 *   switch-on        a run left unfinished is carried on by the next hourly run;
 *                    the email marks the refunds it names; nothing twice
 *   refused figures  nothing recorded at the time; the hourly job checks again
 *   retries          an email whose send failed is sent again once, an hour
 *                    later, from its saved subject and text, to the owner looked
 *                    up now; a mark claimed before 7a (nothing saved) is not sent
 *   two workers      two runs at once send and finish each refund once
 *
 * NG sale 100,000: Waaiio 3% = 3,000, Paystack 1,600, merchant 95,400.
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => {
  const placeholder = ['not', 'a', 'real', 'key'].join('-'); // synthetic providers only
  process.env.PAYSTACK_SECRET_KEY = placeholder; process.env.STRIPE_SECRET_KEY = placeholder;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
  process.env.ENABLE_PAYOUTS = 'true';
  return { mails: [] as { to: string; subject: string; html: string }[], failSends: 0, failTo: new Map<string, number>() };
});
const ADMIN = '00000000-0000-0000-0000-000000000007';
const SESSION = 'session-pr7a';
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/client', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: ADMIN, userId: ADMIN, role: 'admin', aal: 'aal2', sessionId: SESSION }) }));
vi.mock('@/lib/admin-step-up', async (orig) => ({ ...(await orig() as object), consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => 'consumed' }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => {} }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (m: { to: string; subject: string; html: string }) => {
    if (s.failSends > 0) { s.failSends -= 1; return { success: false }; }
    const left = s.failTo.get(m.to) ?? 0; // fail the next sends to this one address only
    if (left > 0) { s.failTo.set(m.to, left - 1); return { success: false }; }
    s.mails.push(m); return { success: true };
  },
}));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { World, fetchStub, hostedGrants, h, type Sale } from './fixtures/refund-fix-world';
import { hashOperationParams } from '@/lib/admin-step-up';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the refund hourly job tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8 }); await hostedGrants(pool); vi.stubGlobal('fetch', fetchStub());
  await pool.query(`ALTER TABLE auth.users DISABLE TRIGGER ALL; INSERT INTO auth.users (id) VALUES ('${ADMIN}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, email) VALUES ('${ADMIN}', 'admin-pr7a@test.local') ON CONFLICT DO NOTHING;`);
  // Payouts were switched on, and the switch-on run finished, before these refunds.
  await pool.query(`INSERT INTO public.payout_email_marks (kind, claimed_at, sent_at) VALUES
    ('payouts_on', now() - interval '1 day', now() - interval '1 day'), ('switch_on_run', now() - interval '1 day', now() - interval '1 day')`);
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });
afterEach(() => { s.mails.length = 0; s.failSends = 0; s.failTo.clear(); h.provider = {}; (h.calls as string[]).length = 0; });

async function shop(name: string, gateway: 'paystack' | 'stripe' = 'paystack') {
  const w = new World(pool, gateway === 'stripe' ? { country: 'US' } : {}); await w.init(name);
  await q(`INSERT INTO public.payout_accounts (business_id, gateway, is_active, verified_at, bank_code, account_number, account_name)
    VALUES ($1, $2, true, now(), '058', '0000000000', 'Test')`, [w.biz, gateway]);
  return w;
}
const plain = (t: string) => t.replace(/[  ]/g, ' ');
const mailsTo = (w: World) => s.mails.filter(m => m.to === `${w.owner}@test.local`).map(m => plain(m.subject));
const refundOf = async (sale: Sale) => (await q(`SELECT id, status, provider_refund_id, approved_at, dispatched_at FROM public.refunds WHERE payment_id = $1 ORDER BY created_at DESC LIMIT 1`, [sale.id]))[0];
const sends = () => (h.calls as string[]).filter(c => c === 'POST api.paystack.co/refund').length;
const asks = () => (h.calls as string[]).filter(c => c.startsWith('GET api.paystack.co/refund/'));
const lines = async (refundId: string) => Number((await q(`SELECT count(*)::int AS n FROM public.payout_adjustments WHERE refund_id = $1`, [refundId]))[0].n);
const marks = async (biz: string) => q(`SELECT kind, refund_id, sent_at IS NOT NULL AS sent, attempts, payload FROM public.payout_email_marks WHERE business_id = $1 ORDER BY created_at, id`, [biz]);
/**
 * The next hourly run: 55 minutes on, a little under an hour (runs drift), so items
 * the job looked at must be due again by then. A cutoff of a full hour would fail here.
 */
const anHourLater = () => q(`UPDATE public.refunds SET checked_at = checked_at - interval '55 minutes' WHERE checked_at IS NOT NULL;
  UPDATE public.outside_refund_events SET checked_at = checked_at - interval '55 minutes' WHERE checked_at IS NOT NULL`);
async function hourly() {
  const { GET } = await import('@/app/api/cron/refund-hourly/route');
  const res = await GET(new NextRequest('http://localhost/api/cron/refund-hourly'));
  return { http: res.status, ...(await res.json()) };
}
/** A refund the provider took but whose outcome came back unknown (as the send path records it). */
async function unknownOutcome(w: World, sale: Sale, providerRefundId: string | null) {
  const [r] = await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, gateway, refund_type, provider_refund_id, dispatched_at, initiated_by_role)
    VALUES ($1, $2, 100000, 'x', 'provider_ambiguous', 'paystack', 'full', $3, now(), 'admin') RETURNING id`, [sale.id, w.biz, providerRefundId]);
  return r.id as string;
}
async function approve(refundId: string) {
  const reason = 'Checked with the shop';
  const [g] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
    VALUES ($1, $2, 'refund_debt_approve', $3, $4, now(), now() + interval '5 minutes') RETURNING id`,
    [ADMIN, SESSION, refundId, hashOperationParams({ amount: '100000.00', decision: 'approve', reason })]);
  // The database decision only (as the decide route makes it), without the send that follows it.
  await q(`SELECT public.svc_decide_waiting_refund($1, $2, $3, $4, 'approve', $5)`, [refundId, ADMIN, SESSION, g.id, reason]);
}

const N32 = 'A refund of NGN 100,000 was made before we paid you for that sale. Your payment provider keeps its fee of NGN 1,600, which will come out of your next payouts.';

describe('unknown results and pending refunds (F52, F50)', () => {
  it('unknown with a provider id: asked, read only; still unknown: unchanged; then finished once the provider knows; no provider id: never asked', async () => {
    const w = await shop('hourly-unknown');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    const b = await w.pay({ at: '2026-11-04T10:00:00Z', label: 'B' });
    const known = await unknownOutcome(w, a, 'psr_unknown_1');
    const noId = await unknownOutcome(w, b, null);

    h.provider = { refundQuery: 'pending' };
    expect(await hourly()).toMatchObject({ http: 200, errors: 0 });
    expect((await q(`SELECT status FROM public.refunds WHERE id = $1`, [known]))[0].status).toBe('provider_ambiguous');
    expect(asks()).toEqual(['GET api.paystack.co/refund/psr_unknown_1']);

    // Looked at this hour: the next run within the hour leaves it alone.
    expect(await hourly()).toMatchObject({ http: 200, not_finished: 0, errors: 0 });
    h.provider = { refundQuery: 'processed' };
    await anHourLater();
    expect(await hourly()).toMatchObject({ http: 200, finished: 1, errors: 0 });
    expect((await q(`SELECT status FROM public.refunds WHERE id = $1`, [known]))[0].status).toBe('success');
    expect(await lines(known)).toBe(1);
    expect(mailsTo(w)).toEqual([N32]); // the debt email of a finished refund, once
    expect((await q(`SELECT status FROM public.refunds WHERE id = $1`, [noId]))[0].status).toBe('provider_ambiguous');
    expect(asks().filter(c => !c.endsWith('psr_unknown_1'))).toEqual([]);
    expect(sends()).toBe(0); // nothing is ever sent again

    (h.calls as string[]).length = 0;
    expect(await hourly()).toMatchObject({ finished: 0, not_finished: 0 });
    expect(asks()).toEqual([]);
    expect(mailsTo(w)).toEqual([N32]);
  });

  it('the database step moves only an unknown refund with a provider id', async () => {
    const w = await shop('hourly-reconcile-rules');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    const noId = await unknownOutcome(w, a, null);
    const call = async (id: string) => (await q(`SELECT public.svc_reconcile_ambiguous_refund($1, 'processed', 'terminal_success') AS r`, [id]))[0].r;
    expect(await call(noId)).toEqual({ reconciled: false, reason: 'no_provider_refund_id' });
    await q(`UPDATE public.refunds SET status = 'failed' WHERE id = $1`, [noId]);
    expect(await call(noId)).toMatchObject({ reconciled: false, reason: 'not_ambiguous', current_status: 'failed' });
    const b = await w.pay({ at: '2026-11-04T10:00:00Z', label: 'B' });
    const failing = await unknownOutcome(w, b, 'psr_unknown_2');
    expect((await q(`SELECT public.svc_reconcile_ambiguous_refund($1, 'failed', 'terminal_failure') AS r`, [failing]))[0].r).toMatchObject({ reconciled: true });
    expect((await q(`SELECT status FROM public.refunds WHERE id = $1`, [failing]))[0].status).toBe('failed');
  });

  it('pending at the provider, then failed: recorded as failed; a second run changes nothing', async () => {
    const w = await shop('hourly-pending-failed');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    h.provider = { refund: 'pending' };
    expect(await w.refund(a, 40000)).toMatchObject({ state: 'provider_pending' });
    const r = await refundOf(a);
    expect(r.provider_refund_id).toBeTruthy();
    h.provider = { refundQuery: 'failed' };
    await hourly();
    expect((await refundOf(a)).status).toBe('failed');
    expect(await lines(r.id)).toBe(0);
    (h.calls as string[]).length = 0;
    await hourly();
    expect(asks()).toEqual([]);
    expect(sends()).toBe(0);
  });
});

describe('approved and unsent (F68)', () => {
  it('sent once, and only after 15 minutes; N14 once; a refund waiting for approval is never touched', async () => {
    const w = await shop('hourly-approved');
    const [a, b, c] = [await w.pay({ at: '2026-11-03T10:00:00Z' }), await w.pay({ at: '2026-11-03T11:00:00Z', label: 'B' }), await w.pay({ at: '2026-11-03T12:00:00Z', label: 'C' })];
    await w.paidPayout('2026-11-02', '2026-11-08', 286200);
    for (const sale of [a, b, c]) expect(await w.refund(sale, 100000)).toMatchObject({ state: 'awaiting_approval' });
    const [ra, rb, rc] = [await refundOf(a), await refundOf(b), await refundOf(c)];
    await approve(ra.id); await approve(rb.id);
    await q(`UPDATE public.refunds SET approved_at = now() - interval '16 minutes' WHERE id = $1`, [ra.id]);
    await q(`UPDATE public.refunds SET approved_at = now() - interval '14 minutes' WHERE id = $1`, [rb.id]);
    (h.calls as string[]).length = 0;

    expect(await hourly()).toMatchObject({ http: 200, dispatched: 1, errors: 0 });
    expect(sends()).toBe(1);
    expect((await refundOf(a)).status).toBe('success');
    expect(await refundOf(b)).toMatchObject({ status: 'pending', dispatched_at: null });
    expect((await refundOf(c)).status).toBe('awaiting_approval');
    const approved = 'Your refund of NGN 100,000 was approved and sent to your customer.';
    expect(mailsTo(w).filter(m => m === approved)).toHaveLength(1);
    expect((await marks(w.biz)).filter(m => m.kind === 'N14').map(m => [m.refund_id, m.sent])).toEqual([[ra.id, true]]);

    await hourly();
    expect(sends()).toBe(1);
    expect(mailsTo(w).filter(m => m === approved)).toHaveLength(1);
  });
});

describe('deferred outside refund events (F50 d)', () => {
  it('matched again once the in-app refund is finished: reported, and the payouts stay stopped', async () => {
    const w = await shop('hourly-deferred');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    h.provider = { refund: 'pending' };
    expect(await w.refund(a, 40000)).toMatchObject({ state: 'provider_pending' });
    const reported = (await q(`SELECT public.svc_report_outside_refund('paystack', 'rf_out_hourly', $1, 10000) AS r`, [a.id]))[0].r;
    expect(reported).toMatchObject({ state: 'deferred' });
    h.provider = { refundQuery: 'processed' };
    expect(await hourly()).toMatchObject({ http: 200, finished: 1, rematched: 1, errors: 0 });
    expect((await q(`SELECT state FROM public.outside_refund_events WHERE id = $1`, [reported.event_id]))[0].state).toBe('reported');
    expect(await hourly()).toMatchObject({ rematched: 0 });
  });
});

describe('switch-on and debt checks (R8)', () => {
  it('a switch-on run left unfinished is carried on by the next hourly run; the email marks the refund it names; nothing twice', async () => {
    const w = await shop('hourly-switch-on');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    // Made while payouts were off: no email, nothing claimed.
    await q(`DELETE FROM public.payout_email_marks WHERE kind IN ('payouts_on', 'switch_on_run')`);
    process.env.ENABLE_PAYOUTS = 'false';
    try { expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' }); } finally { process.env.ENABLE_PAYOUTS = 'true'; }
    expect(mailsTo(w)).toEqual([]);
    // Switched on; a run started and stopped part-way (claimed, never finished).
    await q(`INSERT INTO public.payout_email_marks (kind, claimed_at) VALUES ('payouts_on', now()), ('switch_on_run', now() - interval '2 hours')`);
    await q(`UPDATE public.payout_email_marks SET sent_at = claimed_at WHERE kind = 'payouts_on'`);
    const refundId = (await refundOf(a)).id;
    const run = await hourly();
    // (Other shops in this file may owe from refunds that are now before the switch-on time too.)
    expect(run).toMatchObject({ http: 200, switch_on_emails: { ran: true } });
    expect(mailsTo(w)).toEqual([N32]);
    expect((await marks(w.biz)).map(m => [m.kind, m.refund_id, m.sent])).toEqual([['switch_on', null, true], ['N32', refundId, true]]);
    expect((await q(`SELECT sent_at IS NOT NULL AS done FROM public.payout_email_marks WHERE kind = 'switch_on_run'`))[0].done).toBe(true);
    expect(await hourly()).toMatchObject({ switch_on_emails: { ran: false } });
    expect(mailsTo(w)).toEqual([N32]);
  });

  it('refused figures at the time: nothing recorded; the hourly job checks the refund again once they are back', async () => {
    const w = await shop('hourly-refused');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    await q('SELECT accounting_private.enroll_merchant_accounting_hold($1, $2, $3)', [w.biz, 'a'.repeat(64), ADMIN]);
    expect(await w.refund(a, 100000, 'admin')).toMatchObject({ status: 200 });
    const refundId = (await refundOf(a)).id;
    expect((await refundOf(a)).status).toBe('success');
    expect((await marks(w.biz)).filter(m => m.refund_id === refundId)).toEqual([]);
    expect(mailsTo(w)).toEqual([]);
    await q('UPDATE public.merchant_accounting_holds SET active = false WHERE business_id = $1', [w.biz]);
    await q('DELETE FROM public.legacy_refund_accounting_membership WHERE business_id = $1', [w.biz]);
    expect(await hourly()).toMatchObject({ http: 200 });
    expect(mailsTo(w)).toEqual([N32]);
    expect((await marks(w.biz)).filter(m => m.refund_id === refundId).map(m => [m.kind, m.sent])).toEqual([['N32', true]]);
    await hourly();
    expect(mailsTo(w)).toEqual([N32]);
  });
});

describe('email retries (R6)', () => {
  it('a failed send is sent again once, an hour later, from the saved subject and text, to the owner looked up now; nothing saved: not sent', async () => {
    const w = await shop('hourly-retry');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    s.failSends = 1;
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' });
    expect(mailsTo(w)).toEqual([]);
    const [mark] = (await marks(w.biz)).filter(m => m.kind === 'N32');
    expect(mark).toMatchObject({ sent: false, attempts: 1 });
    // Only the subject and the text are kept: never the address.
    expect(Object.keys(mark.payload).sort()).toEqual(['subject', 'text']);
    expect(plain(mark.payload.text)).toBe(N32);
    expect(JSON.stringify(mark.payload)).not.toContain('@');

    // Not yet an hour: nothing.
    await hourly();
    expect(s.mails).toEqual([]);
    // An hour later, with a new owner address.
    await q(`UPDATE public.payout_email_marks SET claimed_at = now() - interval '61 minutes' WHERE business_id = $1 AND kind = 'N32'`, [w.biz]);
    await q(`UPDATE public.profiles SET email = $2 WHERE id = $1`, [w.owner, `${w.owner}-new@test.local`]);
    expect(await hourly()).toMatchObject({ retried: { sent: 1, failed: 0 } });
    expect(s.mails.map(m => [m.to, plain(m.subject)])).toEqual([[`${w.owner}-new@test.local`, N32]]);
    expect((await marks(w.biz)).filter(m => m.kind === 'N32').map(m => [m.sent, m.attempts])).toEqual([[true, 2]]);
    await q(`UPDATE public.payout_email_marks SET claimed_at = now() - interval '3 hours' WHERE business_id = $1 AND kind = 'N32'`, [w.biz]);
    await hourly();
    expect(s.mails).toHaveLength(1);

    // A mark claimed before 7a has nothing saved: counted, never sent.
    const b = await w.pay({ at: '2026-11-04T10:00:00Z', label: 'B' });
    h.provider = { refund: 'pending' };
    expect(await w.refund(b, 40000)).toMatchObject({ state: 'provider_pending' });
    const rb = (await refundOf(b)).id;
    await q(`INSERT INTO public.payout_email_marks (kind, refund_id, business_id, currency, claimed_at) VALUES ('W13', $1, $2, 'NGN', now() - interval '2 hours')`, [rb, w.biz]);
    h.provider = { refundQuery: 'pending' };
    expect(await hourly()).toMatchObject({ retried: { sent: 0, no_payload: 1 } });
    expect(s.mails).toHaveLength(1);
  });
});

describe('two workers (F50)', () => {
  it('two hourly runs at once send and finish each refund once', async () => {
    const w = await shop('hourly-two-workers');
    const [a, b] = [await w.pay({ at: '2026-11-03T10:00:00Z' }), await w.pay({ at: '2026-11-03T11:00:00Z', label: 'B' })];
    await w.paidPayout('2026-11-02', '2026-11-08', 190800);
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'awaiting_approval' });
    const ra = (await refundOf(a)).id;
    await approve(ra);
    await q(`UPDATE public.refunds SET approved_at = now() - interval '20 minutes' WHERE id = $1`, [ra]);
    h.provider = { refund: 'pending' };
    expect(await w.refund(b, 40000, 'admin')).toMatchObject({ state: 'provider_pending' });
    const rb = (await refundOf(b)).id;
    h.provider = { refund: 'processed', refundQuery: 'processed' };
    (h.calls as string[]).length = 0;

    const runs = await Promise.all([hourly(), hourly()]);
    expect(runs.map(r => r.http)).toEqual([200, 200]);
    expect(sends()).toBe(1);
    expect((await q(`SELECT id, status FROM public.refunds WHERE id = ANY($1) ORDER BY id`, [[ra, rb]])).map(r => r.status)).toEqual(['success', 'success']);
    expect(await lines(ra)).toBe(1);
    expect(await lines(rb)).toBe(1);
    expect(mailsTo(w).filter(m => m.startsWith('Your refund of'))).toEqual(['Your refund of NGN 100,000 was approved and sent to your customer.']);
    const debtEmails = mailsTo(w).filter(m => m.startsWith('A refund of'));
    expect(new Set(debtEmails).size).toBe(debtEmails.length);
  });
});

describe('switch-on completeness (review round 1)', () => {
  const W13 = 'A refund of NGN 100,000 was made after we paid you for that sale. NGN 97,000 will come out of your next payouts.';
  const debtSubjects = (w: World) => mailsTo(w).filter(m => m.startsWith('A refund of') || /refunds were made/.test(m));
  const restart = async () => { await q(`DELETE FROM public.payout_email_marks WHERE kind IN ('payouts_on', 'switch_on_run')`); };

  it('A: made while payouts were off, waiting for approval during the switch-on run, approved and sent after it: one W13, never two', async () => {
    await restart();
    process.env.ENABLE_PAYOUTS = 'false';
    let w: World; let a: Sale;
    try {
      w = await shop('hourly-switch-on-a');
      a = await w.pay({ at: '2026-11-03T10:00:00Z' });
      await w.paidPayout('2026-11-02', '2026-11-08', 95400);
      expect(await w.refund(a, 100000)).toMatchObject({ state: 'awaiting_approval' });
    } finally { process.env.ENABLE_PAYOUTS = 'true'; }
    await hourly(); // payouts on: the switch-on run passes this shop (nothing accepted yet)
    expect(debtSubjects(w)).toEqual([]);
    const r = await refundOf(a);
    await approve(r.id);
    await q(`UPDATE public.refunds SET approved_at = now() - interval '16 minutes' WHERE id = $1`, [r.id]);
    await hourly(); // sent now, after the switch-on: its own W13 (and N14)
    expect((await refundOf(a)).status).toBe('success');
    // Accepted after the switch-on time (stamped by the M581 trigger when it first became accepted).
    const [t] = await q(`SELECT r.accepted_at > m.claimed_at AS after, r.accepted_at IS NOT NULL AS stamped
      FROM public.refunds r, public.payout_email_marks m WHERE r.id = $1 AND m.kind = 'payouts_on'`, [r.id]);
    expect(t).toEqual({ after: true, stamped: true });
    expect(debtSubjects(w)).toEqual([W13]);
    await anHourLater(); await hourly(); await hourly();
    expect(debtSubjects(w)).toEqual([W13]);
  });

  it('B: a shop whose figures are refused at the switch-on run keeps the run open, and is emailed once they resolve; never twice', async () => {
    await restart();
    process.env.ENABLE_PAYOUTS = 'false';
    let w: World;
    try {
      w = await shop('hourly-switch-on-b');
      const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
      expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' });
    } finally { process.env.ENABLE_PAYOUTS = 'true'; }
    await q('SELECT accounting_private.enroll_merchant_accounting_hold($1, $2, $3)', [w.biz, 'b'.repeat(64), ADMIN]);
    expect(await hourly()).toMatchObject({ switch_on_emails: { ran: true } });
    expect(debtSubjects(w)).toEqual([]);
    expect((await q(`SELECT sent_at IS NULL AS open FROM public.payout_email_marks WHERE kind = 'switch_on_run'`))[0].open).toBe(true);
    await q('UPDATE public.merchant_accounting_holds SET active = false WHERE business_id = $1', [w.biz]);
    await q('DELETE FROM public.legacy_refund_accounting_membership WHERE business_id = $1', [w.biz]);
    await hourly();
    expect(debtSubjects(w)).toEqual([N32]);
    await hourly(); await anHourLater(); await hourly();
    expect(debtSubjects(w)).toEqual([N32]);
  });
});

describe('rotation (review round 1): items that stay unresolved never hold back the rest', () => {
  it('26 refunds stuck at the provider and 1 fresh one: the fresh one is finished by the next run', async () => {
    const w = await shop('hourly-rotation-refunds');
    const stuck: Record<string, string> = {};
    for (let i = 0; i < 26; i++) {
      const sale = await w.pay({ at: '2026-11-03T10:00:00Z', label: `S${i}` });
      await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, gateway, refund_type, provider_refund_id, dispatched_at, initiated_by_role, created_at)
        VALUES ($1, $2, 1000, 'x', 'provider_pending', 'paystack', 'partial', $3, now() - interval '2 days', 'admin', now() - interval '2 days' + make_interval(secs => $4))`,
        [sale.id, w.biz, `psr_stuck_${i}`, i]);
      stuck[`psr_stuck_${i}`] = 'pending';
    }
    const fresh = await w.pay({ at: '2026-11-04T10:00:00Z', label: 'F' });
    const [fr] = await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, gateway, refund_type, provider_refund_id, dispatched_at, initiated_by_role)
      VALUES ($1, $2, 1000, 'x', 'provider_pending', 'paystack', 'partial', 'psr_fresh', now(), 'admin') RETURNING id`, [fresh.id, w.biz]);
    h.provider = { refundQueryById: stuck, refundQuery: 'processed' };
    await hourly();
    expect((await q(`SELECT status FROM public.refunds WHERE id = $1`, [fr.id]))[0].status).toBe('provider_pending'); // 25 older ones first
    await hourly();
    expect((await q(`SELECT status FROM public.refunds WHERE id = $1`, [fr.id]))[0].status).toBe('success');
  });

  it('26 deferred outside events waiting on an active refund and 1 that can be matched: the last one is reported by the next run', async () => {
    const w = await shop('hourly-rotation-events');
    for (let i = 0; i < 26; i++) {
      const sale = await w.pay({ at: '2026-11-03T10:00:00Z', label: `E${i}` });
      await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, gateway, refund_type, initiated_by_role)
        VALUES ($1, $2, 1000, 'x', 'pending', 'paystack', 'partial', 'admin')`, [sale.id, w.biz]);
      expect((await q(`SELECT public.svc_report_outside_refund('paystack', $1, $2, 500) AS r`, [`rf_busy_${i}`, sale.id]))[0].r).toMatchObject({ state: 'deferred' });
    }
    const last = await w.pay({ at: '2026-11-04T10:00:00Z', label: 'L' });
    const [lr] = await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, gateway, refund_type, initiated_by_role)
      VALUES ($1, $2, 1000, 'x', 'pending', 'paystack', 'partial', 'admin') RETURNING id`, [last.id, w.biz]);
    const ev = (await q(`SELECT public.svc_report_outside_refund('paystack', 'rf_last', $1, 500) AS r`, [last.id]))[0].r;
    expect(ev).toMatchObject({ state: 'deferred' });
    await q(`UPDATE public.refunds SET status = 'failed' WHERE id = $1`, [lr.id]); // nothing active on that payment any more
    await hourly();
    expect((await q(`SELECT state FROM public.outside_refund_events WHERE id = $1`, [ev.event_id]))[0].state).toBe('deferred');
    await hourly();
    expect((await q(`SELECT state FROM public.outside_refund_events WHERE id = $1`, [ev.event_id]))[0].state).toBe('reported');
  });

  it('51 older marks with nothing saved never hold back a newer failed email: it is retried in the same run', async () => {
    const w = await shop('hourly-rotation-retries');
    const sale = await w.pay({ at: '2026-11-03T10:00:00Z' });
    for (let i = 0; i < 52; i++) {
      const [r] = await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, initiated_by_role)
        VALUES ($1, $2, 1, 'x', 'success', 'admin') RETURNING id`, [sale.id, w.biz]);
      await q(`INSERT INTO public.payout_email_marks (kind, refund_id, business_id, currency, claimed_at, payload) VALUES ('W13', $1, $2, 'NGN', $3::timestamptz, $4::jsonb)`,
        [r.id, w.biz, i < 51 ? new Date(Date.now() - 5 * 3600_000).toISOString() : new Date(Date.now() - 61 * 60_000).toISOString(),
          i < 51 ? null : JSON.stringify({ subject: 'Saved subject', text: 'Saved text' })]);
    }
    const run = await hourly();
    expect(run.retried.no_payload).toBeGreaterThanOrEqual(51);
    expect(mailsTo(w)).toEqual(['Saved subject']);
  });
});

describe('approved refunds whose send was cut off (F52, F68; coordinator change to R4, option B)', () => {
  const status = async (id: string) => (await q(`SELECT status FROM public.refunds WHERE id = $1`, [id]))[0].status;
  const posts = () => (h.calls as string[]).filter(c => c.startsWith('POST'));
  /** Approved refunds, claimed for sending and then cut off before any provider answer was saved. */
  async function cutOff(name: string, n: number, gateway: 'paystack' | 'stripe', ago: string) {
    const w = await shop(name, gateway);
    const sales: Sale[] = [];
    for (let i = 0; i < n; i++) sales.push(await w.pay({ at: '2026-11-03T10:00:00Z', label: `S${i}`, gw: 1600 }));
    if (gateway==='stripe') h.provider.paymentIntents = Object.fromEntries(sales.map(sale => ['pi_'+sale.id,{id:'pi_'+sale.id,amount:sale.amount*100,currency:'usd',transfer_data:null}]));
    await w.paidPayout('2026-11-02', '2026-11-08', 95400 * n);
    for (const sale of sales) expect(await w.refund(sale, 100000)).toMatchObject({ state: 'awaiting_approval' });
    const ids = (await Promise.all(sales.map(refundOf))).map(r => r.id as string);
    for (const id of ids) await approve(id);
    await q(`UPDATE public.refunds SET dispatched_at = now() - $2::interval WHERE id = ANY($1)`, [ids, ago]);
    (h.calls as string[]).length = 0; h.idempotencyKeys = [];
    return { w, ids };
  }

  it('Tier 1 (Stripe), cut off 20 minutes ago: resumed by the job, exactly one provider refund, with the refund id as its idempotency key', async () => {
    const { ids: [id] } = await cutOff('hourly-cut-off-t1', 1, 'stripe', '20 minutes');
    expect(await hourly()).toMatchObject({ http: 200, errors: 0 });
    expect(await status(id)).toBe('success');
    expect(posts()).toEqual(['POST api.stripe.com/v1/refunds']);
    expect(h.idempotencyKeys).toEqual([id]);
    expect(await lines(id)).toBe(1);
    await anHourLater(); await hourly();
    expect(posts()).toHaveLength(1);
  });

  it('Tier 1 past its 23 hours: listed (outcome unknown), never sent again', async () => {
    const { ids: [id] } = await cutOff('hourly-cut-off-t1-late', 1, 'stripe', '24 hours');
    expect(await hourly()).toMatchObject({ http: 200, cut_off_listed: 1 });
    expect(await status(id)).toBe('provider_ambiguous');
    expect((await q(`SELECT gateway_response->>'error' AS e FROM public.refunds WHERE id = $1`, [id]))[0].e).toBe('replay_window_expired');
    expect(posts()).toEqual([]);
  });

  it('two workers at once: at most one resumes it', async () => {
    const { ids: [id] } = await cutOff('hourly-cut-off-two', 1, 'stripe', '20 minutes');
    await Promise.all([hourly(), hourly()]);
    expect(posts()).toEqual(['POST api.stripe.com/v1/refunds']);
    expect(await status(id)).toBe('success');
    expect(await lines(id)).toBe(1);
  });

  it('Tier 2 (Paystack): listed (outcome unknown), never sent again; what the provider answered is kept (merged)', async () => {
    const { ids: [id] } = await cutOff('hourly-cut-off-t2', 1, 'paystack', '20 minutes');
    await q(`UPDATE public.refunds SET gateway_response = '{"provider_note": "kept"}'::jsonb WHERE id = $1`, [id]);
    expect(await hourly()).toMatchObject({ http: 200, cut_off_listed: 1 });
    expect(await status(id)).toBe('provider_ambiguous');
    expect((await q(`SELECT gateway_response->>'error' AS e, gateway_response->>'provider_note' AS note FROM public.refunds WHERE id = $1`, [id]))[0])
      .toEqual({ e: 'interrupted_dispatch_tier2', note: 'kept' });
    expect(posts()).toEqual([]);
  });

  it('a provider refund id was saved but its status was not: outcome unknown with the id kept, then finished by the provider read; never sent again', async () => {
    const { ids: [id] } = await cutOff('hourly-cut-off-saved-id', 1, 'paystack', '20 minutes');
    await q(`UPDATE public.refunds SET provider_refund_id = 'psr_saved_id' WHERE id = $1`, [id]);
    h.provider = { refundQuery: 'processed' };
    await hourly();
    const [r] = await q(`SELECT status, provider_refund_id, gateway_response->>'error' AS e FROM public.refunds WHERE id = $1`, [id]);
    // Step a ran before the cut-off step this run, so the provider read comes on the next run.
    expect(r).toEqual({ status: 'provider_ambiguous', provider_refund_id: 'psr_saved_id', e: 'status_write_failed_after_provider_answer' });
    await anHourLater(); await hourly();
    expect(await status(id)).toBe('success');
    expect(await lines(id)).toBe(1);
    expect(posts()).toEqual([]);
  });

  it('a refund the shop started (not approved) and cut off is never resent by the job (R4 unchanged for it)', async () => {
    const w = await shop('hourly-cut-off-shop');
    const sale = await w.pay({ at: '2026-11-03T10:00:00Z' });
    const [r] = await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, gateway, refund_type, dispatched_at, initiated_by_role)
      VALUES ($1, $2, 40000, 'x', 'pending', 'stripe', 'partial', now() - interval '20 minutes', 'business') RETURNING id`, [sale.id, w.biz]);
    (h.calls as string[]).length = 0;
    await hourly();
    expect(await status(r.id)).toBe('pending');
    expect(posts()).toEqual([]);
  });
});

describe('N24 retry (coordinator-approved rebuild)', () => {
  it('an N24 whose figures are still refused at its retry is used up (attempts 2) and is never read again', async () => {
    const w = await shop('hourly-n24-refused');
    const sale = await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    s.failSends = 0;
    await q('SELECT accounting_private.enroll_merchant_accounting_hold($1, $2, $3)', [w.biz, 'c'.repeat(64), ADMIN]);
    const [r] = await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, gateway, refund_type, initiated_by_role)
      VALUES ($1, $2, 100000, 'x', 'awaiting_approval', 'paystack', 'full', 'business') RETURNING id`, [sale.id, w.biz]);
    await q(`INSERT INTO public.payout_email_marks (kind, refund_id, business_id, currency, claimed_at) VALUES ('N24', $1, $2, 'NGN', now() - interval '2 hours')`, [r.id, w.biz]);
    const mark = async () => (await q(`SELECT attempts, sent_at IS NULL AS unsent, claimed_at FROM public.payout_email_marks WHERE kind = 'N24' AND refund_id = $1`, [r.id]))[0];
    await hourly();
    const used = await mark();
    expect({ attempts: used.attempts, unsent: used.unsent }).toEqual({ attempts: 2, unsent: true });
    // Hours later it is still never read again: its claim time does not move (a retry would re-claim it).
    await q(`UPDATE public.payout_email_marks SET claimed_at = now() - interval '3 hours' WHERE kind = 'N24' AND refund_id = $1`, [r.id]);
    const before = (await mark()).claimed_at;
    await hourly();
    expect((await mark()).claimed_at).toEqual(before);
    expect(s.mails.filter(m => m.to === 'hello@waaiio.com')).toEqual([]);
  });
});

describe('refunds.accepted_at with the other refunds triggers', () => {
  it('a taxed refund still passes the tax guard; accepted_at is stamped once; the guard still refuses identity changes', async () => {
    const w = await shop('hourly-taxed');
    const t = await w.pay({ at: '2026-11-03T10:00:00Z', amount: 10000, taxed: true });
    expect(await w.refund(t, 1000, 'admin')).toMatchObject({ status: 200, state: 'success' });
    const [r] = await q(`SELECT id, status, accepted_at, tax_allocation IS NOT NULL AS taxed FROM public.refunds WHERE payment_id = $1`, [t.id]);
    expect(r).toMatchObject({ status: 'success', taxed: true });
    expect(r.accepted_at).not.toBeNull();
    // A later status change keeps the first stamp.
    await q(`UPDATE public.refunds SET status = 'success' WHERE id = $1`, [r.id]);
    expect((await q(`SELECT accepted_at FROM public.refunds WHERE id = $1`, [r.id]))[0].accepted_at).toEqual(r.accepted_at);
    await expect(q(`UPDATE public.refunds SET amount = amount + 1 WHERE id = $1`, [r.id])).rejects.toThrow(/tax_refund_identity_immutable/);
  });
});

describe('review round 2: the switch-on run closes, legacy stamps, recheck rotation', () => {
  const runOpen = async () => (await q(`SELECT sent_at IS NULL AS open FROM public.payout_email_marks WHERE kind = 'switch_on_run'`))[0]?.open;
  const restart = async () => { await q(`DELETE FROM public.payout_email_marks WHERE kind IN ('payouts_on', 'switch_on_run')`); };

  it('a shop refused for good with no refund from before the switch-on: the run closes', async () => {
    const w = await shop('hourly-refused-nothing');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    await q('SELECT accounting_private.enroll_merchant_accounting_hold($1, $2, $3)', [w.biz, 'd'.repeat(64), ADMIN]);
    await restart();
    expect(await hourly()).toMatchObject({ http: 200, switch_on_emails: { ran: true, open: 0 } });
    expect(await runOpen()).toBe(false);
  });

  it('a shop refused for good with an unchecked refund from before the switch-on: the run stays open (for 7b\'s list), and recheck and retry still run', async () => {
    await restart();
    process.env.ENABLE_PAYOUTS = 'false';
    let w: World;
    try {
      w = await shop('hourly-refused-pending');
      const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
      expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' });
    } finally { process.env.ENABLE_PAYOUTS = 'true'; }
    await q('SELECT accounting_private.enroll_merchant_accounting_hold($1, $2, $3)', [w.biz, 'e'.repeat(64), ADMIN]);
    const run = await hourly();
    expect(run).toMatchObject({ http: 200, out_of_time: false, switch_on_emails: { ran: true } });
    expect(run.switch_on_emails.open).toBeGreaterThanOrEqual(1);
    expect(run.rechecked).not.toBeNull();
    expect(run.retried).not.toBeNull();
    expect(await runOpen()).toBe(true);
    // What 7b's list reads: the shop's refusal and how many refunds the email could still be about.
    expect((await h.service.rpc('svc_switch_on_email', { p_business_id: w.biz, p_currency: 'NGN' })).data)
      .toMatchObject({ kind: null, refused: 'accounting_hold', pending_refunds: 1 });
    await q('UPDATE public.merchant_accounting_holds SET active = false WHERE business_id = $1', [w.biz]);
    await q('DELETE FROM public.legacy_refund_accounting_membership WHERE business_id = $1', [w.biz]);
  });

  it('a refund accepted before M581 (no stamp) is stamped with when it was accepted then, not with the later update', async () => {
    const w = await shop('hourly-legacy-stamp');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    const [r] = await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, gateway, refund_type, provider_refund_id, dispatched_at, initiated_by_role)
      VALUES ($1, $2, 1000, 'x', 'provider_pending', 'paystack', 'partial', 'psr_legacy', now() - interval '3 days', 'admin') RETURNING id, dispatched_at`, [a.id, w.biz]);
    await q(`UPDATE public.refunds SET accepted_at = NULL WHERE id = $1`, [r.id]); // as before M581 (not a status change: no stamp)
    await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized' WHERE id = $1`, [r.id]);
    expect((await q(`SELECT accepted_at FROM public.refunds WHERE id = $1`, [r.id]))[0].accepted_at).toEqual(r.dispatched_at);
  });

  it('the debt recheck rotates: refunds still refused never hold back the others', async () => {
    const w = await shop('hourly-recheck-rotation');
    const sales = [await w.pay({ at: '2026-11-03T10:00:00Z' }), await w.pay({ at: '2026-11-03T11:00:00Z', label: 'B' }), await w.pay({ at: '2026-11-03T12:00:00Z', label: 'C' })];
    await q('SELECT accounting_private.enroll_merchant_accounting_hold($1, $2, $3)', [w.biz, 'f'.repeat(64), ADMIN]);
    const ids: string[] = [];
    for (const sale of sales) {
      expect(await w.refund(sale, 1000, 'admin')).toMatchObject({ status: 200 });
      ids.push((await refundOf(sale)).id);
    }
    const { recheckUncheckedRefunds } = await import('@/lib/payouts/refund-emails');
    const stamped = async () => (await q(`SELECT count(*)::int AS n FROM public.refunds WHERE id = ANY($1) AND debt_rechecked_at IS NOT NULL`, [ids]))[0].n;
    // Only this shop's refunds are due (every other refund was just rechecked).
    await q(`UPDATE public.refunds SET debt_rechecked_at = now() WHERE id <> ALL($1)`, [ids]);
    await recheckUncheckedRefunds(h.service, 2);
    expect(await stamped()).toBe(2);          // still refused: no mark, but stamped
    await recheckUncheckedRefunds(h.service, 2);
    expect(await stamped()).toBe(3);          // the third gets its turn: the two just checked are skipped
    // The provider read is not delayed by the recheck: its own stamp is untouched.
    expect((await q(`SELECT count(*)::int AS n FROM public.refunds WHERE id = ANY($1) AND checked_at IS NOT NULL`, [ids]))[0].n).toBe(0);
    await q('UPDATE public.merchant_accounting_holds SET active = false WHERE business_id = $1', [w.biz]);
    await q('DELETE FROM public.legacy_refund_accounting_membership WHERE business_id = $1', [w.biz]);
  });
});


describe('review round 3: switch-on candidates and its email retry', () => {
  const runOpen = async () => (await q(`SELECT sent_at IS NULL AS open FROM public.payout_email_marks WHERE kind = 'switch_on_run'`))[0]?.open;
  const restart = async () => { await q(`DELETE FROM public.payout_email_marks WHERE kind IN ('payouts_on', 'switch_on_run')`); };
  /** A fee-only full refund made while payouts were off. */
  async function refundedWhileOff(name: string, split = false) {
    process.env.ENABLE_PAYOUTS = 'false';
    try {
      const w = await shop(name);
      const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
      expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' });
      if (split) await q(`UPDATE public.businesses SET payout_mode = 'direct_split' WHERE id = $1`, [w.biz]);
      return { w, refundId: (await refundOf(a)).id as string };
    } finally { process.env.ENABLE_PAYOUTS = 'true'; }
  }
  const candidates = async () => ((await h.service.rpc('svc_switch_on_candidates')).data as { business_id: string; currency: string }[]);
  /** Every other shop's refunds are already checked, so this shop is the run's only candidate. */
  const onlyThisShop = (w: World) => q(`INSERT INTO public.payout_email_marks (kind, refund_id, business_id, currency, claimed_at, sent_at)
    SELECT 'debt_checked', r.id, r.business_id, p.currency, now(), now() FROM public.refunds r JOIN public.payments p ON p.id = r.payment_id
     WHERE r.business_id <> $1 AND p.currency ~ '^[A-Z]{3}$' AND r.status IN ('success', 'provider_pending', 'provider_success_unfinalized')
       AND NOT EXISTS (SELECT 1 FROM public.payout_email_marks m WHERE m.refund_id = r.id AND m.kind IN ('W13', 'N32', 'debt_checked'))`, [w.biz]);

  it('candidates: only shops with a refund accepted before the switch-on, of a held sale, not yet emailed or checked; never split shops', async () => {
    await restart();
    const a = await refundedWhileOff('cand-a');
    const split = await refundedWhileOff('cand-split', true);
    const marked = await refundedWhileOff('cand-marked');
    await q(`INSERT INTO public.payout_email_marks (kind, refund_id, business_id, currency, claimed_at, sent_at) VALUES ('N32', $1, $2, 'NGN', now(), now())`, [marked.refundId, marked.w.biz]);
    await q(`INSERT INTO public.payout_email_marks (kind, claimed_at, sent_at) VALUES ('payouts_on', now(), now())`);
    const after = await shop('cand-after'); // refunded after the switch-on: its own email, not the switch-on one
    const s2 = await after.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await after.refund(s2, 100000)).toMatchObject({ state: 'success' });
    const ids = (await candidates()).map(c => c.business_id);
    expect(ids).toContain(a.w.biz);
    expect(ids).not.toContain(split.w.biz);
    expect(ids).not.toContain(marked.w.biz);
    expect(ids).not.toContain(after.biz);
    expect((await candidates()).find(c => c.business_id === a.w.biz)?.currency).toBe('NGN');
  });

  it('a failed switch-on email keeps the run open; its one retry sends it once and the run then closes', async () => {
    await restart();
    const { w } = await refundedWhileOff('switch-on-retry');
    await onlyThisShop(w);
    s.failTo.set(`${w.owner}@test.local`, 1);
    await hourly();
    expect(mailsTo(w)).toEqual([]);
    expect(await runOpen()).toBe(true);
    await q(`UPDATE public.payout_email_marks SET claimed_at = claimed_at - interval '61 minutes' WHERE kind = 'switch_on' AND business_id = $1`, [w.biz]);
    await hourly(); // the retry (before the switch-on step) sends it; the switch-on step then finds it sent
    expect(mailsTo(w)).toEqual([N32]);
    expect(await runOpen()).toBe(false);
    await hourly();
    expect(mailsTo(w)).toEqual([N32]);
  });

  it('a switch-on email whose one retry also failed: the run no longer waits for it; the mark stays unsent for 7b\'s list', async () => {
    await restart();
    const { w } = await refundedWhileOff('switch-on-used-up');
    await onlyThisShop(w);
    s.failTo.set(`${w.owner}@test.local`, 2);
    await hourly();
    await q(`UPDATE public.payout_email_marks SET claimed_at = claimed_at - interval '61 minutes' WHERE kind = 'switch_on' AND business_id = $1`, [w.biz]);
    await hourly(); // the retry fails too (attempts 2)
    expect(mailsTo(w)).toEqual([]);
    expect((await q(`SELECT attempts, sent_at IS NULL AS unsent FROM public.payout_email_marks WHERE kind = 'switch_on' AND business_id = $1`, [w.biz]))[0])
      .toEqual({ attempts: 2, unsent: true });
    // The same run's switch-on step found the retry used up: the run no longer waits for this shop.
    expect(await runOpen()).toBe(false);
    await hourly();
    expect(mailsTo(w)).toEqual([]);
  });
});

describe('stuck refund requests (Owner D3, 2026-12-07): one admin email, read only', () => {
  type Mail = { to: string; subject: string; html: string; idempotencyKey?: string };
  const stuckMails = () => (s.mails as Mail[]).filter(m => m.to === 'hello@waaiio.com' && m.idempotencyKey?.startsWith('refund-request-stuck/'));
  /** A customer's refund request, as the admin refund route claims it ('processing'), claimed `minutes` ago. */
  async function request(w: World, paymentId: string, status: string, minutes: number, amount = 100000) {
    const [r] = await q(`INSERT INTO public.refund_requests (business_id, payment_id, customer_phone, customer_name, amount, reason, status, reviewed_at, reviewed_by, claim_token)
      VALUES ($1, $2, '+2340000000000', 'Customer', $3, 'x', $4, now() - make_interval(mins => $5), $6, gen_random_uuid()) RETURNING id, claim_token`,
      [w.biz, paymentId, amount, status, minutes, status === 'pending' ? null : ADMIN]);
    return r as { id: string; claim_token: string };
  }
  /** Every money and request row of these shops, to prove the step changes nothing. */
  const snapshot = async (bizIds: string[]) => q(`SELECT 'request' AS t, to_jsonb(r) AS row FROM public.refund_requests r WHERE r.business_id = ANY($1::uuid[])
    UNION ALL SELECT 'refund', to_jsonb(f) FROM public.refunds f WHERE f.business_id = ANY($1::uuid[])
    UNION ALL SELECT 'payment', to_jsonb(p) FROM public.payments p WHERE p.business_id = ANY($1::uuid[])
    UNION ALL SELECT 'fee', to_jsonb(pf) FROM public.platform_fees pf WHERE pf.business_id = ANY($1::uuid[])
    UNION ALL SELECT 'payout', to_jsonb(bp) FROM public.business_payouts bp WHERE bp.business_id = ANY($1::uuid[])
    UNION ALL SELECT 'mark', to_jsonb(m) FROM public.payout_email_marks m WHERE m.business_id = ANY($1::uuid[])
    UNION ALL SELECT 'audit', to_jsonb(a) FROM public.admin_audit_logs a WHERE a.entity_type = 'refund_request'
      AND a.entity_id IN (SELECT id FROM public.refund_requests WHERE business_id = ANY($1::uuid[]))
    ORDER BY 1, 2`, [bizIds]);
  const closeAll = (ids: string[]) => q(`UPDATE public.refund_requests SET status = 'rejected' WHERE id = ANY($1::uuid[])`, [ids]);

  it('both custody routes: a request in progress over 15 minutes gets one email each with the approved words; nothing else is emailed or changed', async () => {
    // Waaiio-owned route: the sale is paid into Waaiio's Paystack (fee row held by Waaiio).
    const held = await shop('Stuck Held Shop');
    const sale = await held.pay({ at: '2026-11-03T10:00:00Z' });
    // Merchant-connected route: a split shop, its sale paid through its own connected account.
    const split = new World(pool); await split.init('Stuck Split Shop');
    await q(`UPDATE public.businesses SET payout_mode = 'direct_split' WHERE id = $1`, [split.biz]);
    const [splitSale] = await q(`INSERT INTO public.payments (business_id, user_id, amount, currency, gateway, gateway_reference, status, metadata, gateway_fee, paid_at)
      VALUES ($1, $2, 2500, 'USD', 'stripe', 'pi_split_' || gen_random_uuid(), 'success', '{"payment_origin":"connect"}', 0, now()) RETURNING id`, [split.biz, split.owner]);

    const heldStuck = await request(held, sale.id, 'processing', 16);
    const splitStuck = await request(split, splitSale.id, 'processing', 40, 2500);
    const fresh = await request(held, sale.id, 'processing', 14);
    const others = [await request(held, sale.id, 'pending', 120), await request(held, sale.id, 'approved', 120), await request(split, splitSale.id, 'rejected', 120)];
    const before = await snapshot([held.biz, split.biz]);

    expect(await hourly()).toMatchObject({ http: 200, errors: 0, stuck_requests_alerted: 2 });
    expect(stuckMails().map(m => [plain(m.subject), m.idempotencyKey])).toEqual([
      ['Refund stuck in progress: Stuck Split Shop', `refund-request-stuck/${splitStuck.id}/${splitStuck.claim_token}`],
      ['Refund stuck in progress: Stuck Held Shop', `refund-request-stuck/${heldStuck.id}/${heldStuck.claim_token}`],
    ]);
    expect(plain(stuckMails()[1].html)).toContain('A refund request from Stuck Held Shop for NGN 100,000 has shown &quot;Refund in progress&quot; for more than 15 minutes. Check the payment in Admin, Payments and finish it by hand.');
    expect(plain(stuckMails()[0].html)).toContain('for $2,500 has shown');
    // No customer data in the email; shop owners get nothing from this step.
    for (const m of stuckMails()) expect(m.html).not.toMatch(/\+234|0000000000/);
    expect(mailsTo(held)).toEqual([]); expect(mailsTo(split)).toEqual([]);
    // Read only: every money and request row is exactly as before.
    expect(await snapshot([held.biz, split.biz])).toEqual(before);

    // The next run: the same key and words (the provider de-duplicates within a day); still nothing changed.
    const first = stuckMails().map(m => [m.subject, m.html, m.idempotencyKey]);
    s.mails.length = 0;
    await hourly();
    expect(stuckMails().map(m => [m.subject, m.html, m.idempotencyKey])).toEqual(first);
    expect(await snapshot([held.biz, split.biz])).toEqual(before);
    await closeAll([heldStuck.id, splitStuck.id, fresh.id, ...others.map(o => o.id)]);
  });

  it('a payment with no valid currency: the amount says "currency not recorded"; a request that leaves processing is no longer emailed', async () => {
    const w = await shop('Stuck No Currency');
    const [sale] = await q(`INSERT INTO public.payments (business_id, user_id, amount, currency, gateway, gateway_reference, status, metadata, gateway_fee, paid_at)
      VALUES ($1, $2, 100000, 'X1', 'paystack', 'ref_x1_' || gen_random_uuid(), 'success', '{"payment_origin":"platform"}', 0, now()) RETURNING id`, [w.biz, w.owner]);
    const r = await request(w, sale.id, 'processing', 20);
    await hourly();
    expect(stuckMails().map(m => plain(m.html))).toEqual([expect.stringContaining('A refund request from Stuck No Currency for 100,000 (currency not recorded) has shown')]);
    await q(`UPDATE public.refund_requests SET status = 'approved' WHERE id = $1`, [r.id]);
    s.mails.length = 0;
    expect(await hourly()).toMatchObject({ http: 200, stuck_requests_alerted: 0 });
    expect(stuckMails()).toEqual([]);
  });

  it('a failed send is counted as an error and the run still answers 200; the next run tries again', async () => {
    const w = await shop('Stuck Send Fails');
    const sale = await w.pay({ at: '2026-11-03T10:00:00Z' });
    const r = await request(w, sale.id, 'processing', 30);
    s.failTo.set('hello@waaiio.com', 1);
    expect(await hourly()).toMatchObject({ http: 200, errors: 1, stuck_requests_alerted: 0 });
    expect(await hourly()).toMatchObject({ http: 200, errors: 0, stuck_requests_alerted: 1 });
    expect(stuckMails().map(m => m.idempotencyKey)).toEqual([`refund-request-stuck/${r.id}/${r.claim_token}`]);
    await closeAll([r.id]);
  });
});

/** M673: actual durable lease, immutable attempt scope and provider boundary. */
describe('ordinary recovered refund fencing M673', () => {
  async function interrupted(name: string, ago='20 minutes') {
    const w=await shop(name,'stripe');
    const sale=await w.pay({at:'2026-11-03T10:00:00Z',gw:1600});
    await w.paidPayout('2026-11-02','2026-11-08',95400);
    const pending=await w.refund(sale,100000);
    expect(pending.state).toBe('awaiting_approval');
    const id=(await refundOf(sale)).id as string;
    await approve(id);
    await q('UPDATE public.refunds SET dispatched_at=clock_timestamp()-$2::interval WHERE id=$1',[id,ago]);
    h.provider.paymentIntents={['pi_'+sale.id]:{id:'pi_'+sale.id,amount:sale.amount*100,currency:'usd',transfer_data:null}};
    (h.calls as string[]).length=0; h.idempotencyKeys=[];
    return {w,sale,id};
  }
  const rpc=async(name:string,args:Record<string,unknown>)=>{
    const {data,error}=await h.service.rpc(name,args);
    if(error) throw Error(error.message);
    return data;
  };
  const row=async(id:string)=>(await q('SELECT * FROM public.refunds WHERE id=$1',[id]))[0];
  const claim=async(id:string,w:World,sale:Sale,prior:string|null=null,mode='interrupted')=>rpc('svc_claim_refund_recovery_673',{
    p_refund_id:id,p_business_id:w.biz,p_payment_id:sale.id,p_prior:prior,p_mode:mode,p_hourly:false,
  });
  const guard=async(id:string,attempt:any)=>rpc('svc_guard_refund_recovery_673',{p_refund_id:id,p_token:attempt.token,p_scope:attempt.scope});
  const result=async(id:string,attempt:any,outcome='terminal_success',providerId:string|null='re_'+id,providerStatus='succeeded')=>rpc('svc_record_refund_recovery_673',{
    p_refund_id:id,p_token:attempt.token,p_scope:attempt.scope,p_outcome:outcome,p_provider_id:providerId,p_provider_status:providerStatus,
    p_gateway_reference:providerId,p_response:{id:providerId,status:providerStatus},
  });
  const expire=async(id:string)=>q("UPDATE public.refunds SET recovery_claimed_at=clock_timestamp()-interval '6 minutes' WHERE id=$1",[id]);
  const serviceSql=async(sql:string,args:unknown[]=[])=>{
    const c=await pool.connect();try{await c.query('BEGIN');await c.query('SET LOCAL ROLE service_role');return await c.query(sql,args);}finally{await c.query('ROLLBACK');c.release();}
  };
  const stripePosts=()=>h.calls.filter((call:string)=>call==='POST api.stripe.com/v1/refunds');

  it('holds the actual provider send open while two ordinary retry entry points race, then finalizes once',async()=>{
    const {w,sale,id}=await interrupted('lease-route-race');
    const {settleCutOffApprovedRefund}=await import('@/lib/payments/refund-handler');
    const original=globalThis.fetch;
    let signal!:()=>void, release!:()=>void;
    const reached=new Promise<void>(r=>{signal=r;}); const blocked=new Promise<void>(r=>{release=r;});
    const spy=vi.fn(async(...args:Parameters<typeof fetch>)=>{
      if(String(args[0]).endsWith('/v1/refunds')&&args[1]?.method==='POST'){signal();await blocked;}
      return original(...args);
    });
    vi.stubGlobal('fetch',spy);
    let first:Promise<unknown>|undefined;
    try {
      first=settleCutOffApprovedRefund(id);
      await Promise.race([reached,first.then(()=>{throw Error('First recovery did not reach the provider');})]);
      const current=await row(id);
      expect(current.recovery_token).toBeNull();expect(current.recovery_dispatch_token).toBeTruthy();expect(current.recovery_claimed_at).toBeTruthy();
      await settleCutOffApprovedRefund(id);
      await w.refund(sale,100000);
      expect(spy.mock.calls.filter(a=>String(a[0]).endsWith('/v1/refunds')&&a[1]?.method==='POST')).toHaveLength(1);
    } finally {release(); await first; vi.stubGlobal('fetch',original);}
    expect(stripePosts()).toHaveLength(1);expect(h.idempotencyKeys).toEqual([id]);
    expect((await row(id)).status).toBe('success');expect((await row(id)).recovery_claimed_at).toBeNull();expect((await row(id)).recovery_dispatch_token).toBeTruthy();
    expect(await lines(id)).toBe(1);
    expect((await q('SELECT refund_amount FROM public.payments WHERE id=$1',[sale.id]))[0].refund_amount).toBe(100000);
  });

  it('guards initial unclassified sends and retains the legacy lease even after canonical claim consumption',async()=>{
    const {w,sale,id}=await interrupted('lease-old-initial','2 minutes');
    expect(await rpc('recover_interrupted_dispatch',{p_refund_id:id})).toMatchObject({recovered:false,reason:'recovery_lease_active'});
    expect(await claim(id,w,sale)).toMatchObject({claimed:false});
    // The last classified attempt may have left the same cutoff reason on
    // this legacy row; the old worker's genuine status-only result must still work.
    await q("UPDATE public.refunds SET dispatched_at=clock_timestamp()-interval '20 minutes',gateway_response=jsonb_build_object('error','status_write_failed_after_provider_answer') WHERE id=$1",[id]);
    const acquired=await rpc('recover_interrupted_dispatch',{p_refund_id:id});expect(acquired.recovered).toBe(true);
    expect(await rpc('recover_interrupted_dispatch',{p_refund_id:id})).toMatchObject({recovered:false});
    const dispatched=await rpc('claim_refund_dispatch',{p_refund_id:id,p_recovery_token:acquired.recovery_token,p_gate:true});expect(dispatched[0].claimed).toBe(true);
    expect(await rpc('recover_interrupted_dispatch',{p_refund_id:id})).toMatchObject({recovered:false,reason:'recovery_lease_active'});
    expect(await claim(id,w,sale)).toMatchObject({claimed:false});
    const savedReference=await h.service.from('refunds').update({provider_refund_id:'re_legacy_'+id}).eq('id',id);
    expect(savedReference.error).toBeNull();
    await expect(serviceSql("UPDATE public.refunds SET status='provider_ambiguous',gateway_response=jsonb_build_object('error','status_write_failed_after_provider_answer') WHERE id=$1",[id]))
      .rejects.toThrow('refund_recovery_lease_active');
    expect((await row(id)).recovery_claimed_at).toBeTruthy();
    // Old caller's genuine classification clears its legacy in-flight lease. The
    // role transaction commits below through the real service facade.
    const classified=await h.service.from('refunds').update({status:'provider_ambiguous'}).eq('id',id);expect(classified.error).toBeNull();
    expect((await row(id)).recovery_claimed_at).toBeNull();
    expect((await row(id)).gateway_response).toEqual({error:'status_write_failed_after_provider_answer'});
    expect(await claim(id,w,sale,null,'ambiguous')).toMatchObject({claimed:true});
  });

  it('records a genuine expired current result once, keeps marker history and rejects old callbacks/recovery',async()=>{
    const {w,sale,id}=await interrupted('lease-result-after-expiry'); const attempt=await claim(id,w,sale);
    expect(attempt.claimed).toBe(true);expect(await guard(id,attempt)).toMatchObject({allowed:true});
    await expire(id);expect(await guard(id,attempt)).toEqual({allowed:false});
    expect(await result(id,attempt)).toMatchObject({recorded:true,state:'provider_success_unfinalized'});
    expect((await row(id)).recovery_dispatch_token).toBe(attempt.token);expect((await row(id)).recovery_claimed_at).toBeNull();
    expect(await result(id,attempt,'transport_unknown',null,'unknown')).toEqual({recorded:false});
    expect(await rpc('recover_interrupted_dispatch',{p_refund_id:id})).toMatchObject({recovered:false});
    expect(await rpc('recover_ambiguous_refund',{p_refund_id:id})).toMatchObject({recovered:false});
    await expect(serviceSql("UPDATE public.refunds SET status='provider_ambiguous' WHERE id=$1",[id])).rejects.toThrow('refund_recovery_authority_required');
    expect(await rpc('finalize_refund_execution',{p_refund_id:id})).toMatchObject({finalized:true});
    expect(await lines(id)).toBe(1);expect((await row(id)).status).toBe('success');
    expect(await claim(id,w,sale,attempt.token,'ambiguous')).toMatchObject({claimed:false});
  });

  it('replaces only the exact expired history and fences stale success, failure and unknown results',async()=>{
    const {w,sale,id}=await interrupted('lease-replacement');const first=await claim(id,w,sale);
    expect(first.claimed).toBe(true);await expire(id);
    expect(await claim(id,w,sale,null)).toMatchObject({claimed:false});
    const next=await claim(id,w,sale,first.token);expect(next.claimed).toBe(true);expect(next.token).not.toBe(first.token);
    expect(await guard(id,first)).toEqual({allowed:false});
    for(const outcome of ['terminal_success','terminal_failure','transport_unknown']) expect(await result(id,first,outcome)).toEqual({recorded:false});
    expect((await row(id)).recovery_dispatch_token).toBe(next.token);expect((await row(id)).status).toBe('pending');
    expect(await result(id,next)).toMatchObject({recorded:true,state:'provider_success_unfinalized'});
    expect(await rpc('finalize_refund_execution',{p_refund_id:id})).toMatchObject({finalized:true});
    expect(await result(id,first,'transport_unknown')).toEqual({recorded:false});expect(await lines(id)).toBe(1);
  });

  it('preserves a known provider ID on conflicting result and refuses missing accepted evidence',async()=>{
    const {w,sale,id}=await interrupted('lease-provider-id');
    await q("UPDATE public.refunds SET provider_refund_id='re_original',status='provider_ambiguous' WHERE id=$1",[id]);
    const attempt=await claim(id,w,sale,null,'ambiguous');expect(attempt.claimed).toBe(true);
    expect(await result(id,attempt,'terminal_success','re_conflict')).toMatchObject({recorded:true,state:'provider_ambiguous'});
    expect((await row(id)).provider_refund_id).toBe('re_original');expect(await lines(id)).toBe(0);
    const next=await claim(id,w,sale,attempt.token,'ambiguous');expect(next.claimed).toBe(true);
    expect(await result(id,next,'terminal_success',null)).toMatchObject({recorded:true,state:'provider_ambiguous'});
    expect((await row(id)).provider_refund_id).toBe('re_original');expect(await lines(id)).toBe(0);
  });

  it('does not admit a provider POST near original cutoff or lease exhaustion after async provider proof',async()=>{
    const {w,sale,id}=await interrupted('lease-cutoff','22 hours 59 minutes 50 seconds');
    const attempt=await claim(id,w,sale);expect(attempt.claimed).toBe(true);expect(await guard(id,attempt)).toEqual({allowed:false});
    const other=await interrupted('lease-provider-proof-stale');
    const original=globalThis.fetch;vi.stubGlobal('fetch',vi.fn(async(...args:Parameters<typeof fetch>)=>{
      if(String(args[0]).includes('/payment_intents/')) await expire(other.id);
      return original(...args);
    }));
    try {
      const {settleCutOffApprovedRefund}=await import('@/lib/payments/refund-handler');
      expect(await settleCutOffApprovedRefund(other.id)).toMatchObject({success:false,state:'provider_ambiguous'});
      expect(stripePosts()).toEqual([]);expect(await lines(other.id)).toBe(0);
    } finally {vi.stubGlobal('fetch',original);}
  });

  it('requires the exact business, immutable payment context and current provider proof; stale scope cannot emit',async()=>{
    const {w,sale,id}=await interrupted('lease-scope');
    expect(await rpc('svc_claim_refund_recovery_673',{p_refund_id:id,p_business_id:'00000000-0000-0000-0000-000000000008',p_payment_id:sale.id,p_prior:null,p_mode:'interrupted',p_hourly:false})).toMatchObject({claimed:false});
    const attempt=await claim(id,w,sale);expect(attempt.claimed).toBe(true);
    await q("UPDATE public.refunds SET reason='changed' WHERE id=$1",[id]);
    expect(await guard(id,attempt)).toEqual({allowed:false});expect(await result(id,attempt)).toEqual({recorded:false});
    const bad=await interrupted('lease-provider-mismatch');
    h.provider.paymentIntents['pi_'+bad.sale.id].currency='ngn';
    const {settleCutOffApprovedRefund}=await import('@/lib/payments/refund-handler');
    expect(await settleCutOffApprovedRefund(bad.id)).toMatchObject({success:false,state:'provider_ambiguous'});
    expect(stripePosts()).toEqual([]);expect(await lines(bad.id)).toBe(0);
  });

  it('pins connected destination credential revision and rejects foreign or rotated routing',async()=>{
    const {w,sale,id}=await interrupted('lease-connected');
    const [cred]=await q("INSERT INTO public.business_payment_credentials(business_id,gateway,connection_type,connect_account_id,is_active,verified_at) VALUES($1,'stripe','connect','acct_synthetic',true,now()) RETURNING id",[w.biz]);
    await q("UPDATE public.payments SET metadata=metadata||jsonb_build_object('payment_origin','connect','provider_connection_id',$2::text,'connect_account_id','acct_synthetic') WHERE id=$1",[sale.id,cred.id]);
    await q("UPDATE public.refunds SET provider_connection_id=$2::text,connect_account_id='acct_synthetic' WHERE id=$1",[id,cred.id]);
    const attempt=await claim(id,w,sale);expect(attempt.claimed).toBe(true);expect(attempt.scope.destination).toBe('acct_synthetic');expect(await guard(id,attempt)).toMatchObject({allowed:true});
    await q("UPDATE public.business_payment_credentials SET updated_at=clock_timestamp() WHERE id=$1",[cred.id]);
    expect(await guard(id,attempt)).toEqual({allowed:false});expect(await result(id,attempt)).toEqual({recorded:false});
    await expire(id);
    const other=await shop('lease-foreign','stripe');
    await q('UPDATE public.business_payment_credentials SET business_id=$2 WHERE id=$1',[cred.id,other.biz]);
    expect(await claim(id,w,sale,attempt.token)).toMatchObject({claimed:false});
  });

  it('restricts new private authority to the service boundary and denies direct marker writes',async()=>{
    const {id}=await interrupted('lease-acl');
    expect((await q("SELECT has_function_privilege('authenticated','public.svc_claim_refund_recovery_673(uuid,uuid,uuid,uuid,text,boolean)','EXECUTE') AS allowed"))[0].allowed).toBe(false);
    expect((await q("SELECT has_function_privilege('service_role','private.claim_refund_dispatch_673(uuid,uuid,uuid,boolean)','EXECUTE') AS allowed"))[0].allowed).toBe(false);
    await expect(serviceSql('UPDATE public.refunds SET recovery_dispatch_token=gen_random_uuid() WHERE id=$1',[id])).rejects.toThrow();
    expect((await row(id)).recovery_dispatch_token).toBeNull();
  });

  it('refuses the actual rollback after use and keeps the live authority intact',async()=>{
    const {w,sale,id}=await interrupted('lease-rollback-refused');
    const attempt=await claim(id,w,sale);expect(attempt.claimed).toBe(true);
    const c=await pool.connect();
    try {
      await expect(c.query(readFileSync('docs/ops/673-refund-recovery-lease-fence-rollback.sql','utf8'))).rejects.toThrow('refund_recovery_active_or_used');
    } finally {await c.query('ROLLBACK'); c.release();}
    expect((await row(id)).recovery_dispatch_token).toBe(attempt.token);
    expect(await guard(id,attempt)).toMatchObject({allowed:true});
  });

});
