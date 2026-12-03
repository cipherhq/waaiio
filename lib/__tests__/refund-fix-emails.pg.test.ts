/**
 * Refund fix PR 6a on real PostgreSQL (every migration replayed with production
 * default privileges: a clone of the catalog oracle's database), through the
 * app's real refund routes and senders, with synthetic providers.
 *
 * M580 read functions:
 *   preview        W1 / N2 figures (provider fee, Waaiio fee given back), part
 *                  refunds, a waived fee, no recorded provider fee, not held
 *   debt email     N32 for a fee-only full refund of an unpaid sale; W13 for a
 *                  paid-out sale (W13 wins when both fit); none without a debt;
 *                  each refund at most one email (W13 and N32 share a mark)
 *   switch-on      one fee-only refund: N32; three: one N36 (3, NGN 4,800);
 *                  once ever (the platform run mark): later runs send nothing,
 *                  two workers run it once; refunds checked when they happened
 *                  (A14's first refund, an absorbed refund) are never emailed
 *                  by it; payouts off: nothing sent or claimed at the time
 *   W16 clause     no debt email while the debt exists only because an approved
 *                  bank payout is still waiting for its answer; after "I already
 *                  sent it" W13 goes once, after "I have not sent it" none
 *   W10 timing     only for payouts stopped after the switch-on run (B20); none
 *                  when the refund failed; once after an outside refund is recorded
 *   two workers    N32 for one refund sent once
 *   W10            once per stopped payout after its rebuild, with the new
 *                  amount; none when the refund was declined
 *   marks          W10 needs its payout (of that shop and currency); the M573
 *                  unique keys still hold
 * Split shops get no debt email (F66).
 * N11             the bank-account reminder of a Stripe-held shop says Waaiio
 *                  checks and pays every week; a Paystack shop keeps its words
 *
 * NG sale 100,000: Waaiio 3% = 3,000, Paystack 1,600, merchant 95,400.
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => {
  const placeholder = ['not', 'a', 'real', 'key'].join('-'); // synthetic providers only
  process.env.PAYSTACK_SECRET_KEY = placeholder; process.env.STRIPE_SECRET_KEY = placeholder;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
  process.env.ENABLE_PAYOUTS = 'true';
  return { mails: [] as { to: string; subject: string; html: string }[] };
});
const ADMIN = '00000000-0000-0000-0000-000000000006';
const SESSION = 'session-pr6a';
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/client', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: ADMIN, userId: ADMIN, role: 'admin', aal: 'aal2', sessionId: SESSION }) }));
vi.mock('@/lib/admin-step-up', async (orig) => ({ ...(await orig() as object), consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => 'consumed' }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => {} }));
vi.mock('@/lib/email/client', () => ({ sendEmail: async (m: { to: string; subject: string; html: string }) => { s.mails.push(m); return { success: true }; } }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { World, fetchStub, hostedGrants, h, type Sale } from './fixtures/refund-fix-world';
import { hashOperationParams } from '@/lib/admin-step-up';
import { sendRefundDebtEmail, sendSwitchOnEmails } from '@/lib/payouts/refund-emails';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the refund email tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8 }); await hostedGrants(pool); vi.stubGlobal('fetch', fetchStub());
  await pool.query(`ALTER TABLE auth.users DISABLE TRIGGER ALL; INSERT INTO auth.users (id) VALUES ('${ADMIN}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, email) VALUES ('${ADMIN}', 'admin-pr6a@test.local') ON CONFLICT DO NOTHING;`);
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });
beforeEach(() => { process.env.ENABLE_PAYOUTS = 'true'; });
afterEach(() => { vi.useRealTimers(); s.mails.length = 0; h.provider = {}; });

function at(iso: string) { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(iso)); }
async function shop(name: string) {
  const w = new World(pool); await w.init(name);
  await q(`INSERT INTO public.payout_accounts (business_id, gateway, is_active, verified_at, bank_code, account_number, account_name)
    VALUES ($1, 'paystack', true, now(), '058', '0000000000', 'Test')`, [w.biz]);
  return w;
}
const mailsTo = (w: World) => s.mails.filter(m => m.to === `${w.owner}@test.local`);
const plain = (t: string) => t.replace(/[\u00a0\u202f]/g, ' ');
const subjects = (w: World) => mailsTo(w).map(m => plain(m.subject));
const marks = async (biz: string) => q(`SELECT kind, refund_id, payout_id, sent_at IS NOT NULL AS sent FROM public.payout_email_marks WHERE business_id = $1 ORDER BY created_at, id`, [biz]);
const preview = async (sale: Sale, biz: string, amount: number) => {
  const { data, error } = await h.service.rpc('svc_refund_preview', { p_payment_id: sale.id, p_business_id: biz, p_amount: amount });
  if (error) throw new Error(error.message);
  return data;
};
async function generate() {
  const { POST } = await import('@/app/api/admin/payouts/generate/route');
  const res = await POST(new NextRequest('http://localhost/api/admin/payouts/generate', { method: 'POST', body: JSON.stringify({ stepUpId: 'su' }) }));
  return { ...(await res.json()), http: res.status };
}
const open = async (biz: string) => q(`SELECT id, net_amount FROM public.business_payouts WHERE business_id = $1 AND status IN ('pending', 'held', 'approved') ORDER BY created_at, id`, [biz]);

/**
 * The switch-on time (M581: the platform payouts_on mark) and the switch-on run are
 * once ever: each test starts before payouts were switched on and before the run.
 */
const resetSwitchOnRun = () => q(`DELETE FROM public.payout_email_marks WHERE kind IN ('switch_on_run', 'payouts_on')`);
/** Payouts switched on a minute ago (the switch-on run has happened). */
const switchedOn = async () => {
  await resetSwitchOnRun();
  await q(`INSERT INTO public.payout_email_marks (kind, claimed_at, sent_at) VALUES ('payouts_on', now() - interval '1 minute', now() - interval '1 minute'),
    ('switch_on_run', now() - interval '1 minute', now())`);
};
/** Payouts switched on a minute ago; the switch-on run has not happened yet. */
const payoutsOnSince = () => q(`INSERT INTO public.payout_email_marks (kind, claimed_at, sent_at) VALUES ('payouts_on', now() - interval '1 minute', now() - interval '1 minute')`);
const runMarks = () => q(`SELECT claimed_at IS NOT NULL AS claimed, sent_at IS NOT NULL AS finished FROM public.payout_email_marks WHERE kind = 'switch_on_run'`);

const N32 = 'A refund of NGN 100,000 was made before we paid you for that sale. Your payment provider keeps its fee of NGN 1,600, which will come out of your next payouts.';

describe('M580 refund preview (W1, W2, W3, N2)', () => {
  it('full and part refunds, the Waaiio fee given back, a waived fee, no recorded provider fee, a sale not held', async () => {
    const w = await shop('preview');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await preview(a, w.biz, 100000)).toEqual({ held: true, currency: 'NGN', full: true, partly_refunded_before: false,
      provider_fee: 1600, fee_recorded: true, waived: false, waaiio_fee_returned: 3000 });
    expect(await preview(a, w.biz, 40000)).toMatchObject({ full: false, partly_refunded_before: false });
    // After 40,000 back (Waaiio's fee down by 1,200), the rest gives back the remaining 1,800 (N2).
    expect(await w.refund(a, 40000)).toMatchObject({ status: 200, state: 'success' });
    expect(await preview(a, w.biz, 60000)).toMatchObject({ full: true, partly_refunded_before: true, provider_fee: 1600, waaiio_fee_returned: 1800 });

    const waived = await w.pay({ at: '2026-11-04T10:00:00Z', label: 'W' });
    await q('UPDATE public.platform_fees SET waived = true WHERE payment_id = $1', [waived.id]);
    expect(await preview(waived, w.biz, 100000)).toMatchObject({ waived: true, waaiio_fee_returned: 0 });

    const noFee = await w.pay({ at: '2026-11-05T10:00:00Z', gw: 0, label: 'Z' });
    expect(await preview(noFee, w.biz, 100000)).toMatchObject({ fee_recorded: false, provider_fee: 0, waaiio_fee_returned: 3000 });

    // A payment with no Waaiio-held fee row (paid straight to the shop): nothing to preview.
    const [direct] = await q(`INSERT INTO public.payments (business_id, user_id, amount, currency, gateway, gateway_reference, status, metadata)
      VALUES ($1, $2, 50000, 'NGN', 'paystack', 'ref_direct_' || gen_random_uuid(), 'success', '{}') RETURNING id`, [w.biz, w.owner]);
    expect(await preview({ ...noFee, id: direct.id }, w.biz, 50000)).toEqual({ held: false, currency: 'NGN' });

    const other = await shop('preview-other');
    const { error } = await h.service.rpc('svc_refund_preview', { p_payment_id: a.id, p_business_id: other.biz, p_amount: 1000 });
    expect(error?.message).toContain('refund_preview_invalid');
  });
});

describe('M580 W13 and N32 when the provider accepts a refund (F62)', () => {
  it('N32 once for a fee-only full refund of an unpaid sale; pressing again sends nothing more', async () => {
    const w = await shop('n32-fee-only');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await w.refund(a, 100000)).toMatchObject({ status: 200, state: 'success' });
    expect(subjects(w)).toEqual([N32]);
    expect(plain(mailsTo(w)[0].html)).toContain(N32);
    const refundId = (await q('SELECT id FROM public.refunds WHERE payment_id = $1', [a.id]))[0].id;
    expect(await marks(w.biz)).toEqual([{ kind: 'N32', refund_id: refundId, payout_id: null, sent: true }]);
    expect(await sendRefundDebtEmail(h.service, refundId)).toBe('skipped');
    expect(mailsTo(w)).toHaveLength(1);
  });

  it('W13 for a paid-out sale with the whole debt; W13 wins when the debt also equals the fee', async () => {
    const w = await shop('w13-paid-out');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    expect(await w.refund(a, 100000, 'admin')).toMatchObject({ status: 200, state: 'success' });
    expect(subjects(w)).toEqual(['A refund of NGN 100,000 was made after we paid you for that sale. NGN 97,000 will come out of your next payouts.']);

    // Paid-out sale A refunded in full while unpaid sale B covers all but the fee: debt 1,600, W13 (not N32).
    const both = await shop('w13-wins');
    const sa = await both.pay({ at: '2026-11-03T10:00:00Z' });
    await both.paidPayout('2026-11-02', '2026-11-08', 95400);
    await both.pay({ at: '2026-11-10T10:00:00Z', label: 'B' });
    expect(await both.refund(sa, 100000, 'admin')).toMatchObject({ state: 'success' });
    expect(subjects(both)).toEqual(['A refund of NGN 100,000 was made after we paid you for that sale. NGN 1,600 will come out of your next payouts.']);
    expect((await marks(both.biz)).map(m => m.kind)).toEqual(['W13']);
  });

  it('no email when the refund leaves no debt; no email to a shop on split payments', async () => {
    const w = await shop('no-debt');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await w.refund(a, 40000)).toMatchObject({ state: 'success' });
    expect(mailsTo(w)).toEqual([]);
    // Checked when it happened (payouts on), so the switch-on run never emails it later.
    expect((await marks(w.biz)).map(m => [m.kind, m.sent])).toEqual([['debt_checked', true]]);

    const split = await shop('split-shop');
    const b = await split.pay({ at: '2026-11-03T10:00:00Z' });
    await split.paidPayout('2026-11-02', '2026-11-08', 95400);
    await q(`UPDATE public.businesses SET payout_mode = 'direct_split' WHERE id = $1`, [split.biz]);
    const refundId = (await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, initiated_by_role)
      VALUES ($1, $2, 100000, 'x', 'provider_pending', 'admin') RETURNING id`, [b.id, split.biz]))[0].id;
    expect(await sendRefundDebtEmail(h.service, refundId)).toBe('skipped');
    expect(mailsTo(split)).toEqual([]);
  });

  it('two workers at once send N32 for one refund once', async () => {
    process.env.ENABLE_PAYOUTS = 'false';
    const w = await shop('n32-two-workers');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' });
    process.env.ENABLE_PAYOUTS = 'true';
    const refundId = (await q('SELECT id FROM public.refunds WHERE payment_id = $1', [a.id]))[0].id;
    const results = await Promise.all([sendRefundDebtEmail(h.service, refundId), sendRefundDebtEmail(h.service, refundId)]);
    expect(results.sort()).toEqual(['sent', 'skipped']);
    expect(subjects(w)).toEqual([N32]);
  });

  it('a completing refund after a part refund: N32 (its effect counts the kept amount it removed)', async () => {
    const w = await shop('n32-completing');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await w.refund(a, 40000)).toMatchObject({ state: 'success' });
    expect(mailsTo(w)).toEqual([]);
    expect(await w.refund(a, 60000)).toMatchObject({ state: 'success' });
    // N32 names the refund that completed the sale, and that sale's fee.
    expect(subjects(w)).toEqual(['A refund of NGN 60,000 was made before we paid you for that sale. Your payment provider keeps its fee of NGN 1,600, which will come out of your next payouts.']);
  });

  it('a pending refund counts by its own effect: the debt shown is 1,600, not 100,000', async () => {
    const w = await shop('pending-effect');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    h.provider.refund = 'pending';
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'provider_pending' });
    const refundId = (await q('SELECT id FROM public.refunds WHERE payment_id = $1', [a.id]))[0].id;
    const { data } = await h.service.rpc('svc_refund_debt_email', { p_refund_id: refundId });
    expect(data).toMatchObject({ kind: 'N32', debt: 1600, fee: 1600, refund_amount: 100000 });
    expect(subjects(w)).toEqual([N32]);
  });
});

describe('M580 switch-on (F62, B30)', () => {
  beforeEach(async () => { await resetSwitchOnRun(); });
  it('payouts off: nothing sent or claimed; at switch-on one shop with one fee-only refund gets N32 once', async () => {
    process.env.ENABLE_PAYOUTS = 'false';
    const w = await shop('switch-on-one');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' });
    expect(mailsTo(w)).toEqual([]);
    expect(await marks(w.biz)).toEqual([]);
    process.env.ENABLE_PAYOUTS = 'true';
    expect(await sendSwitchOnEmails(h.service)).toMatchObject({ ran: true });
    expect(subjects(w)).toEqual([N32]);
    // M581: the refund the email names gets its N32 mark, so nothing later emails it again.
    expect((await marks(w.biz)).map(m => [m.kind, m.sent])).toEqual([['switch_on', true], ['N32', true]]);
    expect(await runMarks()).toEqual([{ claimed: true, finished: true }]);
    expect(await sendSwitchOnEmails(h.service)).toMatchObject({ ran: false });
    expect(mailsTo(w)).toHaveLength(1);
  });

  it('three fee-only refunds: one N36 with the count and total; two workers at once send it once; never again', async () => {
    process.env.ENABLE_PAYOUTS = 'false';
    const w = await shop('switch-on-three');
    for (const [i, d] of ['2026-11-03', '2026-11-04', '2026-11-05'].entries()) {
      const sale = await w.pay({ at: `${d}T10:00:00Z`, label: `S${i}` });
      expect(await w.refund(sale, 100000)).toMatchObject({ state: 'success' });
    }
    process.env.ENABLE_PAYOUTS = 'true';
    // M581: a run not yet finished is carried on by any worker; the per-shop mark keeps it to one email.
    const runs = await Promise.all([sendSwitchOnEmails(h.service), sendSwitchOnEmails(h.service)]);
    expect(runs.some(r => r.ran)).toBe(true);
    expect(runs.reduce((n, r) => n + r.sent, 0)).toBe(1);
    expect(await runMarks()).toEqual([{ claimed: true, finished: true }]);
    expect(subjects(w)).toEqual(['3 refunds were made before we paid you for those sales. Your payment provider keeps its fees of NGN 4,800 in total, which will come out of your next payouts.']);
    await sendSwitchOnEmails(h.service);
    expect(mailsTo(w)).toHaveLength(1);
  });

  it('A14 with payouts on: the first refund made no debt (checked, no email), the second gets N32; the first weekly run sends no second email', async () => {
    await payoutsOnSince();
    const w = await shop('a14-on');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    const b = await w.pay({ at: '2026-11-04T10:00:00Z', label: 'B' });
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' }); // B still covers it: no debt
    expect(mailsTo(w)).toEqual([]);
    expect(await w.refund(b, 100000)).toMatchObject({ state: 'success' }); // now owes 3,200, fee-only
    expect(subjects(w)).toEqual([N32]);
    expect((await marks(w.biz)).map(m => m.kind)).toEqual(['debt_checked', 'N32']);
    expect(await sendSwitchOnEmails(h.service)).toMatchObject({ ran: true, sent: 0 });
    expect(mailsTo(w)).toHaveLength(1);
  });

  it('an absorbed refund, then a W13 refund: the first weekly run sends no duplicate W13', async () => {
    await payoutsOnSince();
    const w = await shop('absorbed');
    const x = await w.pay({ at: '2026-11-03T10:00:00Z', label: 'X' });
    const y = await w.pay({ at: '2026-11-04T10:00:00Z', label: 'Y' });
    await w.paidPayout('2026-11-02', '2026-11-08', 190800);
    await w.pay({ at: '2026-11-10T10:00:00Z', label: 'U' }); // unpaid, owed 95,400
    expect(await w.refund(x, 40000, 'admin')).toMatchObject({ state: 'success' }); // absorbed: still owed 56,600
    expect(mailsTo(w)).toEqual([]);
    expect(await w.refund(y, 100000, 'admin')).toMatchObject({ state: 'success' }); // owes 40,400: W13
    expect(subjects(w)).toEqual(['A refund of NGN 100,000 was made after we paid you for that sale. NGN 40,400 will come out of your next payouts.']);
    expect(await sendSwitchOnEmails(h.service)).toMatchObject({ ran: true, sent: 0 });
    expect(mailsTo(w)).toHaveLength(1);
  });

  it('payouts on throughout: a paid-out part refund R1 leaves no debt, a later fee-only R2 gets N32; the next weekly run sends nothing', async () => {
    await payoutsOnSince();
    const w = await shop('b-r1-r2');
    const x = await w.pay({ at: '2026-11-03T10:00:00Z', label: 'X' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    await w.pay({ at: '2026-11-10T10:00:00Z', label: 'V' });
    const u = await w.pay({ at: '2026-11-11T10:00:00Z', label: 'U' });
    // R1: 98,350.52 of the paid-out sale X takes off exactly 95,400 (Waaiio's fee back: 2,950.52); V and U still cover it.
    expect(await w.refund(x, 98350.52, 'admin')).toMatchObject({ state: 'success' });
    expect(mailsTo(w)).toEqual([]);
    // R2: U in full; the shop now owes only U's 1,600 fee: fee-only, goes at once, N32.
    expect(await w.refund(u, 100000)).toMatchObject({ state: 'success' });
    expect(subjects(w)).toEqual([N32]);
    expect(await sendSwitchOnEmails(h.service)).toMatchObject({ ran: true, sent: 0 });
    expect(await sendSwitchOnEmails(h.service)).toMatchObject({ ran: false });
    expect(mailsTo(w)).toHaveLength(1);
  });

  it('later weekly runs never send switch-on emails, even for refunds made while payouts were off', async () => {
    expect(await sendSwitchOnEmails(h.service)).toMatchObject({ ran: true });
    process.env.ENABLE_PAYOUTS = 'false';
    const w = await shop('after-the-run');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' });
    process.env.ENABLE_PAYOUTS = 'true';
    expect(await sendSwitchOnEmails(h.service)).toEqual({ ran: false, sent: 0, skipped: 0, failed: 0, open: 0 });
    expect(mailsTo(w)).toEqual([]);
    expect(await marks(w.biz)).toEqual([]);
  });

  it('a debt already emailed at the time gets no switch-on email', async () => {
    await payoutsOnSince();
    const w = await shop('switch-on-already');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'success' });
    expect(subjects(w)).toEqual([N32]);
    await sendSwitchOnEmails(h.service);
    expect(mailsTo(w)).toHaveLength(1);
    const { data } = await h.service.rpc('svc_switch_on_email', { p_business_id: w.biz, p_currency: 'NGN' });
    expect(data).toEqual({ kind: null });
  });
});

describe('M580 the W16 clause (F62)', () => {
  /** A shop paid by an approved bank payout not yet confirmed, then a 40,000 admin refund of its sale. */
  async function waitingForAnswer(name: string) {
    const w = await shop(name);
    const s1 = await w.pay({ at: '2026-11-03T10:00:00Z' });
    const [payout] = await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount,
        status, currency, transfer_method, approved_at, approved_by, payout_account_id)
      VALUES ($1, '2026-11-02', '2026-11-08', '2026-11-02T00:00:00Z', '2026-11-09T00:00:00Z', 95400, 0, 95400, 'approved', 'NGN', 'manual_bank', now(), $2,
        (SELECT id FROM public.payout_accounts WHERE business_id = $1 LIMIT 1)) RETURNING id`, [w.biz, ADMIN]);
    expect(await w.refund(s1, 40000, 'admin')).toMatchObject({ state: 'success' }); // owes 38,800 only if that payout was sent
    const refundId = (await q('SELECT id FROM public.refunds WHERE payment_id = $1', [s1.id]))[0].id as string;
    return { w, payout: payout.id as string, refundId };
  }
  async function answer(route: 'record-sent' | 'cancel-unsent', payout: string, body: Record<string, unknown>, params: Record<string, unknown>) {
    const [g] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, now(), now() + interval '5 minutes') RETURNING id`,
      [ADMIN, SESSION, route === 'record-sent' ? 'payout_record_sent' : 'payout_cancel_unsent', payout, hashOperationParams(params)]);
    const mod = route === 'record-sent' ? await import('@/app/api/admin/payouts/[id]/record-sent/route') : await import('@/app/api/admin/payouts/[id]/cancel-unsent/route');
    const res = await mod.POST(new NextRequest(`http://localhost/${route}`, { method: 'POST', body: JSON.stringify({ ...body, stepUpId: g.id }) }), { params: Promise.resolve({ id: payout }) });
    return { http: res.status, ...(await res.json()) };
  }

  it('no W13 while the only reason is the unanswered bank payout; "I already sent it": W13 once', async () => {
    const { w, payout, refundId } = await waitingForAnswer('w16-sent');
    expect(mailsTo(w)).toEqual([]);
    expect((await h.service.rpc('svc_refund_debt_email', { p_refund_id: refundId })).data).toMatchObject({ kind: null, reason: 'bank_payout_unanswered' });
    // Not checked yet: the answer decides; M581 records which payout holds it back.
    expect((await marks(w.biz)).map(m => [m.kind, m.refund_id, m.payout_id])).toEqual([['debt_held', refundId, payout]]);
    expect(await answer('record-sent', payout, { reference: 'BANK-1', attestation: true }, { attestation: true, reference: 'BANK-1' })).toMatchObject({ http: 200, status: 'paid' });
    expect(subjects(w)).toEqual(['A refund of NGN 40,000 was made after we paid you for that sale. NGN 38,800 will come out of your next payouts.']);
    expect(await sendRefundDebtEmail(h.service, refundId)).toBe('skipped');
    expect(mailsTo(w)).toHaveLength(1);
  });

  it('"I have not sent it": the payout is stopped and rebuilt, no W13; the refund is recorded as checked', async () => {
    const { w, payout, refundId } = await waitingForAnswer('w16-not-sent');
    expect(await answer('cancel-unsent', payout, { reason: 'Not sent', attestation: true }, { attestation: true, reason: 'Not sent' })).toMatchObject({ http: 200, status: 'rejected' });
    expect(mailsTo(w).filter(m => m.subject.startsWith('A refund of'))).toEqual([]);
    expect((await marks(w.biz)).filter(m => m.refund_id === refundId).map(m => m.kind)).toEqual(['debt_held', 'debt_checked']);
  });
});

describe('M580 W10 and the marks', () => {
  beforeEach(async () => { await switchedOn(); });

  it('W10 once per stopped payout after its rebuild, with the new amount', async () => {
    const w = await shop('w10-shop');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    const b = await w.pay({ at: '2026-11-10T10:00:00Z', label: 'B' });
    at('2026-11-18T12:00:00Z'); await generate(); vi.useRealTimers();
    const [payout] = await open(w.biz);
    expect(Number(payout.net_amount)).toBe(95400);
    expect(await w.refund(b, 40000, 'admin')).toMatchObject({ state: 'success' });
    expect((await open(w.biz)).map(p => Number(p.net_amount))).toEqual([56600]);
    expect(mailsTo(w).map(m => plain(m.subject))).toEqual(['Your payout changed: w10-shop']);
    expect(plain(mailsTo(w)[0].html)).toContain('A refund was made while your payout of NGN 95,400 was waiting. The new amount is NGN 56,600. There is nothing to do.');
    expect((await marks(w.biz)).filter(m => m.kind === 'W10').map(m => [m.kind, m.payout_id, m.sent])).toEqual([['W10', payout.id, true]]);
  });

  it('no W10 when the refund was declined: the payout comes back unchanged', async () => {
    const w = await shop('w10-declined');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    await w.pay({ at: '2026-11-10T10:00:00Z' });
    at('2026-11-18T12:00:00Z'); await generate(); vi.useRealTimers();
    expect(await w.refund(a, 100000)).toMatchObject({ state: 'awaiting_approval' });
    const refund = (await q('SELECT id FROM public.refunds WHERE payment_id = $1', [a.id]))[0].id as string;
    const [g] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
      VALUES ($1, $2, 'refund_debt_approve', $3, $4, now(), now() + interval '5 minutes') RETURNING id`,
      [ADMIN, SESSION, refund, hashOperationParams({ decision: 'decline', reason: 'Not a real return' })]);
    const { POST } = await import('@/app/api/admin/refunds/[id]/decide/route');
    const res = await POST(new NextRequest('http://localhost/decide', { method: 'POST', body: JSON.stringify({ decision: 'decline', reason: 'Not a real return', stepUpId: g.id }) }),
      { params: Promise.resolve({ id: refund }) });
    expect(res.status).toBe(200);
    expect((await open(w.biz)).map(p => Number(p.net_amount))).toEqual([95400]);
    expect(subjects(w)).toEqual(['Your refund of NGN 100,000 was not approved: Not a real return. Please contact Waaiio.']);
    expect((await marks(w.biz)).filter(m => m.kind === 'W10')).toEqual([]);
  });

  it('W10 once after a refund made outside Waaiio is recorded', async () => {
    const w = await shop('w10-outside');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    const b = await w.pay({ at: '2026-11-10T10:00:00Z', label: 'B' });
    at('2026-11-18T12:00:00Z'); await generate(); vi.useRealTimers();
    const [payout] = await open(w.biz);
    const reported = (await q(`SELECT public.svc_report_outside_refund('paystack', 'rf_out_w10', $1, 40000) AS r`, [b.id]))[0].r;
    expect(reported).toMatchObject({ state: 'reported' });
    expect(await open(w.biz)).toEqual([]); // stopped while reported
    const eventId = reported.event_id as string;
    const [g] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
      VALUES ($1, $2, 'refund_record_outside', $3, $4, now(), now() + interval '5 minutes') RETURNING id`,
      [ADMIN, SESSION, eventId, hashOperationParams({ amount: '40000.00' })]);
    const recorded = (await q(`SELECT public.svc_record_outside_refund($1, $2, $3, $4, 'rf_out_w10', 'succeeded', 40000) AS r`, [eventId, ADMIN, SESSION, g.id]))[0].r;
    expect(recorded).toMatchObject({ status: 'recorded' });
    const { rebuildStoppedPayouts } = await import('@/lib/payouts/rebuild');
    await rebuildStoppedPayouts(h.service, { eventId });
    expect((await open(w.biz)).map(p => Number(p.net_amount))).toEqual([56600]);
    const w10 = mailsTo(w).filter(m => m.subject === 'Your payout changed: w10-outside');
    expect(w10).toHaveLength(1);
    expect(plain(w10[0].html)).toContain('A refund was made while your payout of NGN 95,400 was waiting. The new amount is NGN 56,600. There is nothing to do.');
    expect((await marks(w.biz)).filter(m => m.kind === 'W10').map(m => m.payout_id)).toEqual([payout.id]);
    await rebuildStoppedPayouts(h.service, { eventId });
    expect(mailsTo(w).filter(m => m.subject === 'Your payout changed: w10-outside')).toHaveLength(1);
  });

  it('no W10 when the refund failed: the payout comes back unchanged', async () => {
    const w = await shop('w10-failed');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    const b = await w.pay({ at: '2026-11-10T10:00:00Z', label: 'B' });
    at('2026-11-18T12:00:00Z'); await generate(); vi.useRealTimers();
    h.provider.refund = 'failed';
    expect(await w.refund(b, 40000, 'admin')).toMatchObject({ state: 'failed' });
    expect((await open(w.biz)).map(p => Number(p.net_amount))).toEqual([95400]);
    expect(mailsTo(w)).toEqual([]);
    expect((await marks(w.biz)).filter(m => m.kind === 'W10')).toEqual([]);
  });

  it('B20: a payout stopped while payouts were off never gets a W10 later, even if its refund finishes after the switch-on', async () => {
    await resetSwitchOnRun();
    process.env.ENABLE_PAYOUTS = 'false';
    const w = await shop('w10-stopped-while-off');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    const b = await w.pay({ at: '2026-11-10T10:00:00Z', label: 'B' });
    at('2026-11-18T12:00:00Z'); await generate(); vi.useRealTimers();
    h.provider.refund = 'pending';
    expect(await w.refund(b, 40000, 'admin')).toMatchObject({ state: 'provider_pending' }); // stops the payout, payouts off
    expect(await open(w.biz)).toEqual([]);
    process.env.ENABLE_PAYOUTS = 'true';
    expect(await sendSwitchOnEmails(h.service)).toMatchObject({ ran: true });
    h.provider = { refundQuery: 'processed' };
    await w.refund(b, 40000, 'admin'); // the provider has finished it: finalized and rebuilt now
    expect((await open(w.biz)).map(p => Number(p.net_amount))).toEqual([56600]);
    expect(mailsTo(w).filter(m => m.subject.startsWith('Your payout changed'))).toEqual([]);
  });

  it('a W10 mark needs its own payout of that shop and currency; the M573 keys still hold', async () => {
    const w = await shop('marks');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.paidPayout('2026-11-02', '2026-11-08', 95400);
    const [payout] = await q('SELECT id FROM public.business_payouts WHERE business_id = $1', [w.biz]);
    const other = await shop('marks-other');
    const claim = (args: Record<string, unknown>) => h.service.rpc('svc_claim_email_mark', { p_refund_id: null, p_payout_id: null, ...args });
    expect((await claim({ p_kind: 'W10', p_business_id: w.biz, p_currency: 'NGN' })).error?.message).toContain('email_mark_invalid');
    expect((await claim({ p_kind: 'W10', p_business_id: other.biz, p_currency: 'NGN', p_payout_id: payout.id })).error?.message).toContain('email_mark_invalid');
    expect((await claim({ p_kind: 'W10', p_business_id: w.biz, p_currency: 'USD', p_payout_id: payout.id })).error?.message).toContain('email_mark_invalid');
    const first = await claim({ p_kind: 'W10', p_business_id: w.biz, p_currency: 'NGN', p_payout_id: payout.id });
    expect(first.data).toMatchObject({ status: 'claimed', kind: 'W10' });
    expect((await claim({ p_kind: 'W10', p_business_id: w.biz, p_currency: 'NGN', p_payout_id: payout.id })).data).toMatchObject({ status: 'in_progress' });
    // W13 and N32 still share one key per refund; switch_on is once per shop and currency.
    const refundId = (await q(`INSERT INTO public.refunds (payment_id, business_id, amount, reason, status, initiated_by_role)
      VALUES ($1, $2, 1000, 'x', 'success', 'admin') RETURNING id`, [a.id, w.biz]))[0].id;
    expect((await claim({ p_kind: 'W13', p_business_id: w.biz, p_currency: 'NGN', p_refund_id: refundId })).data).toMatchObject({ status: 'claimed' });
    expect((await claim({ p_kind: 'N32', p_business_id: w.biz, p_currency: 'NGN', p_refund_id: refundId })).data).toMatchObject({ status: 'in_progress', kind: 'W13' });
    expect((await claim({ p_kind: 'switch_on', p_business_id: w.biz, p_currency: 'NGN' })).data).toMatchObject({ status: 'claimed' });
    expect((await claim({ p_kind: 'switch_on', p_business_id: w.biz, p_currency: 'NGN' })).data).toMatchObject({ status: 'in_progress' });
    expect((await claim({ p_kind: 'switch_on', p_business_id: w.biz, p_currency: 'NGN', p_payout_id: payout.id })).error?.message).toContain('email_mark_invalid');
    // A direct insert of a W10 mark without its payout is refused by the table itself.
    await expect(q(`INSERT INTO public.payout_email_marks (kind, business_id, currency) VALUES ('W10', $1, 'NGN')`, [w.biz])).rejects.toThrow(/payout_email_mark_target/);
  });
});

describe('N11 in the bank-account reminder', () => {
  it('a Stripe-held shop (US) gets N11 instead of "get paid automatically"; a Paystack shop keeps its words', async () => {
    const us = new World(pool, { country: 'US' }); await us.init('n11-us');
    await us.pay({ amount: 10000, at: '2026-11-03T10:00:00Z' }); await us.pay({ amount: 10000, at: '2026-11-04T10:00:00Z', label: 'B' });
    const ng = new World(pool); await ng.init('n11-ng');
    await ng.pay({ at: '2026-11-03T10:00:00Z' }); await ng.pay({ at: '2026-11-04T10:00:00Z', label: 'B' });
    const { GET } = await import('@/app/api/cron/payout-nudge/route');
    expect((await GET(new NextRequest('http://localhost/api/cron/payout-nudge'))).status).toBe(200);
    const usMail = plain(mailsTo(us)[0].html);
    expect(usMail).toContain('Add your bank account. We check and pay you every week.');
    expect(usMail).not.toContain('get paid automatically');
    const ngMail = plain(mailsTo(ng)[0].html);
    expect(ngMail).toContain('Connect your bank account to get paid automatically every week.');
    expect(ngMail).not.toContain('We check and pay you every week.');
  });
});
