/**
 * Refund fix PR 5, end to end on real PostgreSQL (every migration replayed with
 * production default privileges: a clone of the catalog oracle's database).
 * The real routes: the shop's refund route, the admin refund route, the new
 * decide, record-sent, cancel-unsent and release-withheld routes, reject with a
 * choice, Generate, approve and confirm. Step-ups that a database function
 * consumes are written the way the admin app prepares them (the app's own
 * hashOperationParams over the parameters it sends), so the function's
 * canonical text and the app's hash meet for real. Synthetic providers.
 *
 * AT-34b a shop refund that would leave a debt waits (N24 once); approve sends
 *        at once; a fault after approval leaves it approved and unsent and the
 *        shop's "Refund" again sends it; decline is final and the payout the
 *        gate stopped is rebuilt; fee-only goes at once with no N24; admin
 *        refunds are never gated; the step-up reason is trimmed of spaces only
 * AT-18b "I already sent it" (shortfall) and "I have not sent it" (rebuilt)
 * AT-35b withhold, then release with a fresh step-up
 * Gate  every first send uses the 3-argument claim: the shop and admin refund
 *        paths work with the 2-argument claim revoked from service_role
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
  return { mails: [] as { to: string; subject: string; html: string }[], audits: [] as { action: string }[] };
});
const ADMIN = '00000000-0000-0000-0000-000000000005';
const SESSION = 'session-pr5';
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/client', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: ADMIN, userId: ADMIN, role: 'admin', aal: 'aal2', sessionId: SESSION }) }));
// Route-side step-ups (approve, confirm, reject, the admin refund) are covered by their own tests; the
// step-ups consumed inside the new database functions are real rows below.
vi.mock('@/lib/admin-step-up', async (orig) => ({ ...(await orig() as object), consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => 'consumed' }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async (e: { action: string }) => { s.audits.push(e); } }));
vi.mock('@/lib/email/client', () => ({ sendEmail: async (m: { to: string; subject: string; html: string }) => { s.mails.push(m); return { success: true }; } }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { World, fetchStub, hostedGrants, h, type Sale } from './fixtures/refund-fix-world';
import { hashOperationParams } from '@/lib/admin-step-up';
import { btrimSpaces } from '@/lib/admin-step-up-db';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the refund approval route tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8 }); await hostedGrants(pool); vi.stubGlobal('fetch', fetchStub());
  await pool.query(`ALTER TABLE auth.users DISABLE TRIGGER ALL; INSERT INTO auth.users (id) VALUES ('${ADMIN}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, email) VALUES ('${ADMIN}', 'admin-pr5@test.local') ON CONFLICT DO NOTHING;`);
  // Payouts were switched on before these refunds (M581: the platform payouts_on mark is the switch-on time).
  await pool.query(`INSERT INTO public.payout_email_marks (kind, claimed_at, sent_at)
    VALUES ('payouts_on', now() - interval '1 day', now() - interval '1 day') ON CONFLICT DO NOTHING`);
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });
afterEach(() => { vi.useRealTimers(); s.mails.length = 0; s.audits.length = 0; h.provider = {}; });

function at(iso: string) { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(iso)); }
async function shop(name: string) {
  const w = new World(pool); await w.init(name);
  await q(`INSERT INTO public.payout_accounts (business_id, gateway, is_active, verified_at, bank_code, account_number, account_name)
    VALUES ($1, 'paystack', true, now(), '058', '0000000000', 'Test')`, [w.biz]);
  return w;
}
/** A step-up the admin prepared for this action, target and parameters (verified, unexpired). */
async function grant(action: string, target: string, params: Record<string, unknown>): Promise<string> {
  const [r] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
    VALUES ($1, $2, $3, $4, $5, now(), now() + interval '5 minutes') RETURNING id`, [ADMIN, SESSION, action, target, hashOperationParams(params)]);
  return r.id;
}
const consumed = async (id: string) => (await q(`SELECT consumed_at IS NOT NULL AS used FROM public.admin_step_up_authorizations WHERE id = $1`, [id]))[0].used;
async function call(path: string, mod: Promise<{ POST: (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response> }>, id: string, body: unknown) {
  const { POST } = await mod;
  const res = await POST(new NextRequest(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  return { ...(await res.json()), http: res.status };
}
const decide = (id: string, body: unknown) => call('/decide', import('@/app/api/admin/refunds/[id]/decide/route'), id, body);
const refundOf = async (sale: Sale) => (await q(`SELECT id, status, approved_at, dispatched_at FROM public.refunds WHERE payment_id = $1 ORDER BY created_at DESC LIMIT 1`, [sale.id]))[0];
const payouts = async (biz: string) => q(`SELECT id, status, net_amount, hold_reason, withheld_at, released_at, stopped_by_refund_id FROM public.business_payouts WHERE business_id = $1 ORDER BY created_at, id`, [biz]);
const open = async (biz: string) => (await payouts(biz)).filter(p => ['pending', 'held', 'approved'].includes(p.status));
async function generate() {
  const { POST } = await import('@/app/api/admin/payouts/generate/route');
  const res = await POST(new NextRequest('http://localhost/api/admin/payouts/generate', { method: 'POST', body: JSON.stringify({ stepUpId: 'su' }) }));
  return { ...(await res.json()), http: res.status };
}
const adminMails = () => s.mails.filter(m => m.to === 'hello@waaiio.com');
const ownerMails = (w: World) => s.mails.filter(m => m.to === `${w.owner}@test.local`).map(m => m.subject.replace(/ /g, ' '));

/** A shop paid 95,400 for its only sale; a full refund of it would leave it owing 97,000. */
async function paidOut(name: string) {
  const w = await shop(name);
  const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
  await w.paidPayout('2026-11-02', '2026-11-08', 95400);
  return { w, a };
}

describe('AT-34b the approval gate through the real routes', () => {
  it('a shop refund that would leave the shop owing waits; admins get N24 once; pressing Refund again changes nothing', async () => {
    const { w, a } = await paidOut('gate-wait');
    expect(await w.refund(a, 100000)).toMatchObject({ status: 200, state: 'awaiting_approval', success: true });
    expect(await refundOf(a)).toMatchObject({ status: 'awaiting_approval', dispatched_at: null });
    expect((h.calls as string[]).filter(c => c.includes('/refund'))).toEqual([]);
    expect(adminMails().map(m => m.subject)).toEqual([`Refund waiting for approval: gate-wait`]);
    expect(adminMails()[0].html.replace(/ /g, ' ')).toContain('gate-wait asked to refund NGN 100,000. It would leave the shop owing NGN 97,000.');
    expect(await w.refund(a, 100000)).toMatchObject({ status: 200, state: 'awaiting_approval' });
    expect(adminMails()).toHaveLength(1);
  });

  it('approve: a reason trimmed like JavaScript .trim() is refused (not consumed); the spaces-only trim is accepted; the refund is sent at once and the shop gets N14', async () => {
    const { w, a } = await paidOut('gate-approve');
    await w.refund(a, 100000);
    const refund = (await refundOf(a)).id as string;
    const typed = '\tChecked with the shop  ';
    const wrong = await grant('refund_debt_approve', refund, { amount: '100000.00', decision: 'approve', reason: typed.trim() });
    expect(await decide(refund, { decision: 'approve', reason: typed, stepUpId: wrong })).toMatchObject({ http: 403, code: 'step_up_required' });
    expect(await consumed(wrong)).toBe(false);
    expect((await refundOf(a)).status).toBe('awaiting_approval');

    const right = await grant('refund_debt_approve', refund, { amount: '100000.00', decision: 'approve', reason: btrimSpaces(typed) });
    expect(await decide(refund, { decision: 'approve', reason: typed, stepUpId: right })).toMatchObject({ http: 200, status: 'approved', owing_now: 97000, state: 'success' });
    expect(await consumed(right)).toBe(true);
    expect(await refundOf(a)).toMatchObject({ status: 'success' });
    // N14, and (refund fix PR 6a) W13 once the provider accepted it: the sale had been paid out.
    expect([...ownerMails(w)].sort()).toEqual(['A refund of NGN 100,000 was made after we paid you for that sale. NGN 97,000 will come out of your next payouts.',
      'Your refund of NGN 100,000 was approved and sent to your customer.']);
    // A decline-prepared step-up cannot decide again, and the refund is no longer waiting.
    const again = await grant('refund_debt_approve', refund, { decision: 'decline', reason: 'x' });
    expect(await decide(refund, { decision: 'decline', reason: 'x', stepUpId: again })).toMatchObject({ http: 409, code: 'refund_not_waiting' });
  });

  it('a fault after approval leaves it approved and unsent (held back); the shop pressing Refund again sends it (F68)', async () => {
    const { w, a } = await paidOut('gate-fault');
    await w.refund(a, 100000);
    const refund = (await refundOf(a)).id as string;
    // The approval commits, then the request dies before sending (no route): the database function alone.
    const su = await grant('refund_debt_approve', refund, { amount: '100000.00', decision: 'approve', reason: 'ok' });
    const c = await pool.connect();
    try {
      await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
      await c.query(`SELECT public.svc_decide_waiting_refund($1, $2, $3, $4, 'approve', 'ok')`, [refund, ADMIN, SESSION, su]);
      await c.query('COMMIT');
    } finally { c.release(); }
    const approved = await refundOf(a);
    expect(approved).toMatchObject({ status: 'pending', dispatched_at: null });
    expect(approved.approved_at).not.toBeNull();
    expect(await w.refund(a, 100000)).toMatchObject({ status: 200, state: 'success' });
    expect((await refundOf(a)).status).toBe('success');
  });

  it('decline: final, nothing sent, the shop gets N14 with the reason, and the payout the gate stopped is rebuilt', async () => {
    const w = await shop('gate-decline');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    await w.pay({ at: '2026-11-10T10:00:00Z' });
    at('2026-11-18T12:00:00Z'); await generate(); vi.useRealTimers();
    expect((await open(w.biz)).map(p => Number(p.net_amount))).toEqual([95400]);
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'awaiting_approval' });
    expect(await open(w.biz)).toEqual([]); // stopped by the waiting refund
    const refund = (await refundOf(a)).id as string;
    const su = await grant('refund_debt_approve', refund, { decision: 'decline', reason: 'Not a real return' });
    expect(await decide(refund, { decision: 'decline', reason: 'Not a real return', stepUpId: su })).toMatchObject({ http: 200, status: 'declined' });
    expect((await refundOf(a)).status).toBe('declined');
    expect((h.calls as string[]).filter(c => c.includes('/refund'))).toEqual([]);
    expect((await open(w.biz)).map(p => Number(p.net_amount))).toEqual([95400]);
    expect(ownerMails(w)).toEqual(['Your refund of NGN 100,000 was not approved: Not a real return. Please contact Waaiio.']);
    // Declined is final for that refund; a new request is a new refund, gated again.
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'awaiting_approval' });
  });

  it('an admin refund of a payment whose shop refund is waiting is refused (409, N22 words): nothing sent, no "refund approved" audit', async () => {
    const { w, a } = await paidOut('gate-admin-collides');
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'awaiting_approval' });
    const providerCalls = (h.calls as string[]).filter(c => c.includes('/refund')).length;
    expect(await w.refund(a, 100000, 'admin')).toMatchObject({ status: 409, code: 'refund_waiting_for_approval', error: 'Waiting for approval' });
    expect((h.calls as string[]).filter(c => c.includes('/refund')).length).toBe(providerCalls);
    expect(s.audits.filter(e => e.action === 'refund_approved')).toEqual([]);
    expect((await refundOf(a)).status).toBe('awaiting_approval');
  });

  it('fee-only goes at once with no N24; an admin refund is never gated', async () => {
    const fee = await shop('gate-fee-only');
    const sale = await fee.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await fee.refund(sale, 100000)).toMatchObject({ status: 200, state: 'success' });
    const { w, a } = await paidOut('gate-admin');
    expect(await w.refund(a, 100000, 'admin')).toMatchObject({ status: 200, state: 'success' });
    expect(adminMails()).toEqual([]);
  });
});

describe('every first send uses the 3-argument claim', () => {
  it('with the 2-argument claim revoked from service_role, the shop and admin refund paths still work', async () => {
    const { w, a } = await paidOut('gate-revoked-admin');
    // Created last: the fixture signs in as the newest shop's owner for the shop route.
    const fee = await shop('gate-revoked');
    const sale = await fee.pay({ at: '2026-11-03T10:00:00Z' });
    await q('REVOKE EXECUTE ON FUNCTION public.claim_refund_dispatch(uuid, uuid) FROM service_role');
    try {
      const [{ can }] = await q(`SELECT has_function_privilege('service_role', 'public.claim_refund_dispatch(uuid, uuid)', 'EXECUTE') AS can`);
      expect(can).toBe(false);
      expect(await fee.refund(sale, 100000)).toMatchObject({ status: 200, state: 'success' });
      expect(await w.refund(a, 100000, 'admin')).toMatchObject({ status: 200, state: 'success' });
    } finally {
      await q('GRANT EXECUTE ON FUNCTION public.claim_refund_dispatch(uuid, uuid) TO service_role');
    }
  });
});

describe('AT-18b "I already sent it" and "I have not sent it" (B9)', () => {
  async function approvedBankPayoutChangedByRefund(name: string) {
    const w = await shop(name);
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    const b = await w.pay({ at: '2026-11-04T10:00:00Z' });
    at('2026-11-11T12:00:00Z'); await generate(); vi.useRealTimers();
    const [p] = await open(w.biz);
    expect(await call('/approve', import('@/app/api/admin/payouts/[id]/approve/route'), p.id, { transfer_method: 'manual_bank', stepUpId: 'su' })).toMatchObject({ http: 200 });
    expect(await w.refund(b, 40000, 'admin')).toMatchObject({ state: 'success' });
    expect(await call('/confirm', import('@/app/api/admin/payouts/[id]/confirm-settlement/route'), p.id, { transfer_reference: 'BANK-1', attestation: true, stepUpId: 'su' }))
      .toMatchObject({ http: 409, code: 'confirm_refused_owed_now' });
    return { w, payout: p.id as string };
  }

  it('sent: recorded as paid with the reference; the shortfall (38,800) comes out of the next payouts (N6)', async () => {
    const { payout } = await approvedBankPayoutChangedByRefund('b9-sent');
    const su = await grant('payout_record_sent', payout, { attestation: true, reference: 'BANK-1' });
    expect(await call('/record-sent', import('@/app/api/admin/payouts/[id]/record-sent/route'), payout, { reference: 'BANK-1', attestation: true, stepUpId: su }))
      .toMatchObject({ http: 200, status: 'paid', shortfall: 38800 });
    expect(await consumed(su)).toBe(true);
  });

  it('not sent: stopped, then rebuilt for its dates at what the shop is owed now (152,000)', async () => {
    const { w, payout } = await approvedBankPayoutChangedByRefund('b9-not-sent');
    const su = await grant('payout_cancel_unsent', payout, { attestation: true, reason: 'Not sent' });
    expect(await call('/cancel-unsent', import('@/app/api/admin/payouts/[id]/cancel-unsent/route'), payout, { reason: 'Not sent', attestation: true, stepUpId: su }))
      .toMatchObject({ http: 200, status: 'rejected' });
    expect((await payouts(w.biz)).find(p => p.id === payout)).toMatchObject({ status: 'rejected' });
    expect((await open(w.biz)).map(p => Number(p.net_amount))).toEqual([152000]);
  });
});

describe('AT-35b reject with a choice, then release', () => {
  it('withheld money is left out until an admin releases it with a fresh step-up bound to the amount', async () => {
    const w = await shop('withhold');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    at('2026-11-11T12:00:00Z'); await generate(); vi.useRealTimers();
    const [p] = await open(w.biz);
    expect(await call('/reject', import('@/app/api/admin/payouts/[id]/reject/route'), p.id, { reason: 'Fraud check', withhold: true, stepUpId: 'su' })).toMatchObject({ http: 200 });
    const rejected = (await payouts(w.biz)).find(x => x.id === p.id)!;
    expect(rejected.status).toBe('rejected');
    expect(rejected.withheld_at).not.toBeNull();
    const release = (id: string, stepUpId?: string) => call('/release', import('@/app/api/admin/payouts/[id]/release-withheld/route'), id, { stepUpId });
    const wrongAmount = await grant('payout_release_withheld', p.id, { amount: '1.00' });
    expect(await release(p.id, wrongAmount)).toMatchObject({ http: 403 });
    const su = await grant('payout_release_withheld', p.id, { amount: '95400.00' });
    expect(await release(p.id, su)).toMatchObject({ http: 200, status: 'released', amount: 95400 });
    expect((await payouts(w.biz)).find(x => x.id === p.id)!.released_at).not.toBeNull();
    expect(await release(p.id, await grant('payout_release_withheld', p.id, { amount: '95400.00' }))).toMatchObject({ http: 409, code: 'release_not_withheld' });
  });
});
