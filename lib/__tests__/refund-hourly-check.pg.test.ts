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
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => {
  const placeholder = ['not', 'a', 'real', 'key'].join('-'); // synthetic providers only
  process.env.PAYSTACK_SECRET_KEY = placeholder; process.env.STRIPE_SECRET_KEY = placeholder;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
  process.env.ENABLE_PAYOUTS = 'true';
  return { mails: [] as { to: string; subject: string; html: string }[], failSends: 0 };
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
afterEach(() => { s.mails.length = 0; s.failSends = 0; h.provider = {}; (h.calls as string[]).length = 0; });

async function shop(name: string) {
  const w = new World(pool); await w.init(name);
  await q(`INSERT INTO public.payout_accounts (business_id, gateway, is_active, verified_at, bank_code, account_number, account_name)
    VALUES ($1, 'paystack', true, now(), '058', '0000000000', 'Test')`, [w.biz]);
  return w;
}
const plain = (t: string) => t.replace(/[  ]/g, ' ');
const mailsTo = (w: World) => s.mails.filter(m => m.to === `${w.owner}@test.local`).map(m => plain(m.subject));
const refundOf = async (sale: Sale) => (await q(`SELECT id, status, provider_refund_id, approved_at, dispatched_at FROM public.refunds WHERE payment_id = $1 ORDER BY created_at DESC LIMIT 1`, [sale.id]))[0];
const sends = () => (h.calls as string[]).filter(c => c === 'POST api.paystack.co/refund').length;
const asks = () => (h.calls as string[]).filter(c => c.startsWith('GET api.paystack.co/refund/'));
const lines = async (refundId: string) => Number((await q(`SELECT count(*)::int AS n FROM public.payout_adjustments WHERE refund_id = $1`, [refundId]))[0].n);
const marks = async (biz: string) => q(`SELECT kind, refund_id, sent_at IS NOT NULL AS sent, attempts, payload FROM public.payout_email_marks WHERE business_id = $1 ORDER BY created_at, id`, [biz]);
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

    h.provider = { refundQuery: 'processed' };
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
