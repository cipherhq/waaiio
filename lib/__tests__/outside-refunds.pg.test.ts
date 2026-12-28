/**
 * M572: refunds made outside Waaiio (real PostgreSQL, every migration
 * replayed with production default privileges: a clone of the catalog
 * oracle's database). Sales are made by the app's own fee recording
 * (fixtures/refund-fix-world.ts); functions are called as service_role
 * through their public.svc_* wrappers, the taxed resolution as the database
 * owner.
 *
 * AT-20a: own refund matched when its id is saved; an event arriving before
 * the id is saved is deferred, then matched; an event left unmatched after the
 * in-app refund finished becomes reported; a replay is stored once and returns
 * the same state; reported events are held back (figures S3b) and re-check
 * open payouts; record re-reads the provider (every mismatch, over the sale
 * and an active in-app refund refused) and the match trigger leaves the
 * recorded event alone; a taxed event is held back and never written as a
 * refund row by the app; close ends the hold-back; the owner-run taxed
 * resolution reserves, finalizes and closes in one transaction, refuses every
 * app role and each evidence mismatch, and writes its audit row.
 * CTO-12: events of a payment with no fee row (a late payment) or a direct
 * fee row are not stored.
 * Chargeback pickup (r8): the Paystack pickup the webhook calls, end to end on the
 * real report function: a Waaiio-held sale is held with one staff alert and a
 * redelivery adds nothing; a merchant-connected sale (connect routing) is not
 * held; one shop's event never holds another shop back; while an event is open
 * the shop's own refund is refused (F17) and writes no refund row.
 * r8 §6 ledger (reviewer A, 2026-12-28): F17a end to end through the real decide
 * route (a waiting refund, a dispute stored deferred, approve refused, decline,
 * the re-match reports it, staff close or record it: no state without a way out);
 * F13/B3 possible doubles through the real list route and the second full record
 * refused over_remaining in both orders; F6a on the real report and record
 * functions; F16a an event after a payout leaves the shop owing and recording it
 * keeps that debt; F17 lets refunds through with only a deferred event, after a
 * record or close, for a zero-amount return, and the admin route answers in its
 * own words; B5 alerts for a deferred dispute and for a promoted event only once.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

vi.hoisted(() => {
  const placeholder = ['not', 'a', 'real', 'key'].join('-'); // synthetic providers only
  process.env.PAYSTACK_SECRET_KEY = placeholder; process.env.STRIPE_SECRET_KEY = placeholder;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
});
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/client', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
const ADMIN = '00000000-0000-0000-0000-0000000000c8';
// Route-side admin checks for the decide, list and admin refund routes; the step-ups the
// database functions consume are real rows below.
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: ADMIN, userId: ADMIN, role: 'admin', aal: 'aal2', sessionId: 'session-outside' }) }));
vi.mock('@/lib/admin-step-up', async (orig) => ({ ...(await orig() as object), consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => 'consumed' }));
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/admin-mfa-transport', () => ({ verifyTotpOnSingleConnection: async () => { throw new Error('not used'); } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
const mail = vi.hoisted(() => ({ sendEmail: vi.fn(async (_message: Record<string, unknown>) => ({ success: true })) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: mail.sendEmail }));

import { NextRequest } from 'next/server';
import { World, fetchStub, hostedGrants, day, h, type Sale } from './fixtures/refund-fix-world';
import { hashOperationParams } from '@/lib/admin-step-up';
import { pickupPaystackEvent, alertPromotedEvents } from '@/lib/payments/outside-refund-pickup';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the outside refund tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const SESSION = 'session-outside';
beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8 }); await hostedGrants(pool); vi.stubGlobal('fetch', fetchStub());
  await pool.query(`ALTER TABLE auth.users DISABLE TRIGGER ALL; INSERT INTO auth.users (id) VALUES ('${ADMIN}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, email) VALUES ('${ADMIN}', 'admin-outside@test.local') ON CONFLICT DO NOTHING;`);
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

async function asService<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(text, values); await c.query('COMMIT'); return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const one = async (text: string, values: unknown[] = []) => (await asService<{ r: Record<string, unknown> }>(text, values))[0].r;
const report = (gateway: string, id: string, payment: string, amount: number) =>
  one('SELECT public.svc_report_outside_refund($1, $2, $3, $4) AS r', [gateway, id, payment, amount]);
const event = async (id: string) => (await q(`SELECT state, matched_refund_id, recorded_refund_id, taxed, amount FROM public.outside_refund_events WHERE id = $1`, [id]))[0];
const figures = async (w: World) => one(`SELECT public.svc_payout_figures($1, 'NGN') AS r`, [w.biz]);

async function world(name: string) { const w = new World(pool); await w.init(name); return w; }
/** An in-app refund row in the given state. */
async function inApp(w: World, s: Sale, o: { status: string; amount?: number; providerId?: string | null }): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at, provider_refund_id)
    VALUES ($1::uuid, $2, $3, $4, $5, 'paystack', 'partial', $6, now(), $7)`, [id, s.id, w.biz, o.amount ?? 10000, o.status, w.owner, o.providerId ?? null]);
  return id;
}
async function stepUp(action: string, target: string, params: Record<string, unknown>, admin: string): Promise<string> {
  const [s] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
    VALUES ($1, $2, $3, $4, $5, now(), now() + interval '5 minutes') RETURNING id`, [admin, SESSION, action, target, hashOperationParams(params)]);
  return s.id;
}
const record = async (w: World, eventId: string, read: { id: string; status?: string; amount: number }) => {
  const e = await event(eventId);
  const su = await stepUp('refund_record_outside', eventId, { amount: Number(e.amount).toFixed(2) }, w.owner);
  return one('SELECT public.svc_record_outside_refund($1, $2, $3, $4, $5, $6, $7) AS r', [eventId, w.owner, SESSION, su, read.id, read.status ?? 'succeeded', read.amount]);
};
const close = async (w: World, eventId: string, reason = 'Not a refund: provider test event') => {
  const su = await stepUp('refund_outside_close', eventId, { reason }, w.owner);
  return one('SELECT public.svc_close_outside_refund($1, $2, $3, $4, $5) AS r', [eventId, w.owner, SESSION, su, reason]);
};
async function openPayout(w: World, net: number) {
  const [p] = await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency, one_sum)
    VALUES ($1, '2026-11-02', '2026-11-08', '2026-11-02T00:00:00Z', '2026-11-09T00:00:00Z', $2, 0, $2, 'pending', 'NGN', true) RETURNING id`, [w.biz, net]);
  return p.id as string;
}

describe('CTO-12: only Waaiio-held sales (by their own fee row)', () => {
  it('a late payment (no fee row) and a direct sale: the event is not stored and nothing is held back', async () => {
    const w = await world('cto12');
    await w.pay({ at: day(1, 1) });
    const late = randomUUID();
    await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at)
      VALUES ($1::uuid, $2, 50000, 'NGN', 'paystack', 'late-' || $1::text, 'success', now())`, [late, w.biz]);
    expect(await report('paystack', 'rf_late_' + late, late, 50000)).toEqual({ state: 'not_held' });
    const direct = randomUUID();
    await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, gateway_fee)
      VALUES ($1::uuid, $2, 50000, 'NGN', 'paystack', 'direct-' || $1::text, 'success', now(), 0)`, [direct, w.biz]);
    await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier)
      VALUES ($1, $2, true, 50000, 3, 0, 1500, 0, false, 'free')`, [w.biz, direct]);
    expect(await report('paystack', 'rf_direct_' + direct, direct, 1000)).toEqual({ state: 'not_held' });
    expect((await q(`SELECT count(*)::int AS n FROM public.outside_refund_events WHERE business_id = $1`, [w.biz]))[0].n).toBe(0);
    expect(await figures(w)).toMatchObject({ hold_back: 0, outside_refunds: 0 });
  });
});

describe('AT-20a matching, deferring and reporting', () => {
  it('an event for a refund that already saved its provider id is matched', async () => {
    const w = await world('matched');
    const s = await w.pay();
    const refund = await inApp(w, s, { status: 'provider_pending', providerId: 'rf_saved' });
    const r = await report('paystack', 'rf_saved', s.id, 10000);
    expect(r).toMatchObject({ state: 'matched', replay: false });
    expect(await event(r.event_id as string)).toMatchObject({ state: 'matched', matched_refund_id: refund });
  });

  it('an event before the in-app refund saves its id is deferred, then matched when the id is saved (the trigger)', async () => {
    const w = await world('deferred-matched');
    const s = await w.pay();
    const refund = await inApp(w, s, { status: 'pending' });
    const r = await report('paystack', 'rf_later', s.id, 10000);
    expect(r.state).toBe('deferred');
    expect(await figures(w)).toMatchObject({ outside_refunds: 0 });
    await asService(`UPDATE public.refunds SET provider_refund_id = 'rf_later', status = 'provider_pending' WHERE id = $1`, [refund]);
    expect(await event(r.event_id as string)).toMatchObject({ state: 'matched', matched_refund_id: refund });
  });

  it('a deferred event still unmatched after the in-app refund finished becomes reported: held back, open payout stopped', async () => {
    const w = await world('deferred-reported');
    const s = await w.pay({ at: day(1, 1) });
    const p = await openPayout(w, 95400);
    const refund = await inApp(w, s, { status: 'provider_pending', providerId: 'rf_in_app', amount: 1000 });
    const r = await report('paystack', 'rf_outside_extra', s.id, 20000);
    expect(r.state).toBe('deferred');
    expect(await asService('SELECT public.svc_rematch_outside_events($1) AS n', [s.id])).toEqual([{ n: 0 }]);
    await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized', gateway_refund_reference = 'rf_in_app' WHERE id = $1`, [refund]);
    await asService('SELECT public.finalize_refund_execution($1)', [refund]);
    expect(await asService('SELECT public.svc_rematch_outside_events($1) AS n', [s.id])).toEqual([{ n: 1 }]);
    expect((await event(r.event_id as string)).state).toBe('reported');
    expect(await figures(w)).toMatchObject({ outside_refunds: 20000 });
    expect((await q(`SELECT status, stopped_by_outside_event_id FROM public.business_payouts WHERE id = $1`, [p]))[0])
      .toEqual({ status: 'rejected', stopped_by_outside_event_id: r.event_id });
    expect((await q(`SELECT count(*)::int AS n FROM public.admin_audit_logs WHERE entity_id = $1 AND action = 'payout_stopped_by_outside_refund'`, [p]))[0].n).toBe(1);
  });

  it('a replay is stored once and returns the same state', async () => {
    const w = await world('replay');
    const s = await w.pay();
    const first = await report('paystack', 'rf_replay', s.id, 5000);
    const again = await report('paystack', 'rf_replay', s.id, 5000);
    expect(first).toMatchObject({ state: 'reported', replay: false });
    expect(again).toEqual({ state: 'reported', event_id: first.event_id, replay: true });
    expect((await q(`SELECT count(*)::int AS n FROM public.outside_refund_events WHERE provider_refund_id = 'rf_replay'`))[0].n).toBe(1);
    expect(await figures(w)).toMatchObject({ outside_refunds: 5000 });
  });
});

describe('AT-20a record and close', () => {
  it('record: re-read evidence, a refund row finalized as the shop\'s line, the hold-back ends; the match trigger leaves the recorded event alone', async () => {
    const w = await world('record');
    const s = await w.pay();
    const r = await report('paystack', 'rf_rec', s.id, 40000);
    expect(await figures(w)).toMatchObject({ outside_refunds: 40000 });
    const res = await record(w, r.event_id as string, { id: 'rf_rec', amount: 40000 });
    expect(res.status).toBe('recorded');
    // The new refunds row carries the event's provider id, so the match trigger fired on its insert;
    // the event was already recorded and is left as it is.
    const [refundRow] = await q(`SELECT status, provider_refund_id, initiated_by_role FROM public.refunds WHERE id = $1`, [res.refund_id]);
    expect(refundRow).toEqual({ status: 'success', provider_refund_id: 'rf_rec', initiated_by_role: 'admin' });
    expect(await event(r.event_id as string)).toMatchObject({ state: 'recorded', matched_refund_id: null, recorded_refund_id: res.refund_id });
    expect(await figures(w)).toMatchObject({ outside_refunds: 0, hold_back: 0 });
    expect(await w.lines(s)).toEqual([{ amount: -40000, refund_id: res.refund_id, tax_refund_id: null, payout_id: null }]);
  });

  it('record is refused for a different provider id, status or amount, over what is left of the sale, an active in-app refund, and a deferred event', async () => {
    const w = await world('record-refused');
    const s = await w.pay();
    const r = await report('paystack', 'rf_ref', s.id, 30000);
    const id = r.event_id as string;
    expect(await record(w, id, { id: 'rf_other', amount: 30000 })).toMatchObject({ status: 'refused', reason: 'provider_id_mismatch' });
    expect(await record(w, id, { id: 'rf_ref', status: 'pending', amount: 30000 })).toMatchObject({ status: 'refused', reason: 'provider_not_succeeded' });
    expect(await record(w, id, { id: 'rf_ref', amount: 29999 })).toMatchObject({ status: 'refused', reason: 'amount_mismatch' });
    const active = await inApp(w, s, { status: 'provider_pending', providerId: 'rf_active', amount: 1000 });
    expect(await record(w, id, { id: 'rf_ref', amount: 30000 })).toMatchObject({ status: 'refused', reason: 'in_app_refund_active' });
    await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized', gateway_refund_reference = 'rf_active' WHERE id = $1`, [active]);
    await asService('SELECT public.finalize_refund_execution($1)', [active]);
    await inApp(w, s, { status: 'success', amount: 75000 }); // an earlier in-app refund: 24,000 of the sale is left
    expect(await record(w, id, { id: 'rf_ref', amount: 30000 })).toMatchObject({ status: 'refused', reason: 'over_remaining' });
    const s2 = await w.pay();
    await inApp(w, s2, { status: 'pending' });
    const deferred = await report('paystack', 'rf_def', s2.id, 1000);
    expect(await record(w, deferred.event_id as string, { id: 'rf_def', amount: 1000 })).toMatchObject({ status: 'refused', reason: 'not_reported' });
    expect((await event(id)).state).toBe('reported');
  });

  it('close: the hold-back ends; a second close is refused; its step-up is consumed', async () => {
    const w = await world('close');
    const s = await w.pay();
    const r = await report('paystack', 'rf_close', s.id, 7000);
    expect(await close(w, r.event_id as string)).toEqual({ status: 'closed' });
    expect(await figures(w)).toMatchObject({ outside_refunds: 0 });
    expect(await close(w, r.event_id as string)).toMatchObject({ status: 'refused', reason: 'not_open' });
    expect((await q(`SELECT count(*)::int AS n FROM public.admin_step_up_authorizations WHERE target_id = $1 AND consumed_at IS NOT NULL`, [r.event_id]))[0].n).toBe(1);
  });

  it('close accepts only a reported event: a deferred one is refused and stays deferred for the re-match', async () => {
    const w = await world('close-deferred');
    const s = await w.pay();
    await inApp(w, s, { status: 'pending' });
    const r = await report('paystack', 'rf_close_def', s.id, 3000);
    expect(r.state).toBe('deferred');
    expect(await close(w, r.event_id as string)).toMatchObject({ status: 'refused', reason: 'not_open', state: 'deferred' });
    expect((await event(r.event_id as string)).state).toBe('deferred');
  });

  it('record and close need their own step-up: a close grant cannot record, another event\'s grant cannot close', async () => {
    const w = await world('stepups');
    const s = await w.pay();
    const a = (await report('paystack', 'rf_su_a', s.id, 1000)).event_id as string;
    const b = (await report('paystack', 'rf_su_b', s.id, 2000)).event_id as string;
    const closeGrant = await stepUp('refund_outside_close', a, { amount: '1000.00' }, w.owner);
    await expect(one('SELECT public.svc_record_outside_refund($1, $2, $3, $4, $5, $6, $7) AS r', [a, w.owner, SESSION, closeGrant, 'rf_su_a', 'succeeded', 1000]))
      .rejects.toThrow(/step_up_invalid/);
    const forB = await stepUp('refund_outside_close', b, { reason: 'test' }, w.owner);
    await expect(one('SELECT public.svc_close_outside_refund($1, $2, $3, $4, $5) AS r', [a, w.owner, SESSION, forB, 'test'])).rejects.toThrow(/step_up_invalid/);
    expect((await event(a)).state).toBe('reported');
  });
});

describe('AT-20a taxed events', () => {
  it('a taxed event is held back and never becomes a refund row through the app', async () => {
    const w = await world('taxed');
    const s = await w.pay({ taxed: true });
    const r = await report('paystack', 'rf_tax', s.id, s.amount);
    expect(await event(r.event_id as string)).toMatchObject({ state: 'reported', taxed: true });
    expect(await figures(w)).toMatchObject({ outside_refunds: s.amount });
    expect(await record(w, r.event_id as string, { id: 'rf_tax', amount: s.amount })).toMatchObject({ status: 'refused', reason: 'taxed' });
    expect((await q(`SELECT count(*)::int AS n FROM public.refunds WHERE payment_id = $1`, [s.id]))[0].n).toBe(0);
  });

  it('the owner-run resolution: refuses every app role and each evidence mismatch; resolves in one transaction with an audit row', async () => {
    const w = await world('taxed-resolve');
    const s = await w.pay({ taxed: true });
    const id = (await report('paystack', 'rf_tax_r', s.id, s.amount)).event_id as string;
    const good = { provider_refund_id: 'rf_tax_r', status: 'succeeded', amount: s.amount };
    const resolve = (selection: unknown, evidence: unknown) =>
      q('SELECT private.resolve_taxed_outside_refund($1, $2, $3, $4) AS r', [id, JSON.stringify(selection), JSON.stringify(evidence), w.owner]);
    for (const role of ['service_role', 'authenticated', 'anon']) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN'); await c.query(`SET LOCAL ROLE ${role}`);
        await expect(c.query('SELECT private.resolve_taxed_outside_refund($1, $2, $3, $4)', [id, '{"mode":"full"}', JSON.stringify(good), w.owner]))
          .rejects.toThrow(/permission denied/);
      } finally { await c.query('ROLLBACK'); c.release(); }
    }
    await expect(resolve({ mode: 'full' }, { ...good, provider_refund_id: 'rf_x' })).rejects.toThrow(/evidence_mismatch: provider_refund_id/);
    await expect(resolve({ mode: 'full' }, { ...good, status: 'pending' })).rejects.toThrow(/evidence_mismatch: status/);
    await expect(resolve({ mode: 'full' }, { ...good, amount: s.amount - 1 })).rejects.toThrow(/evidence_mismatch: event_amount/);
    await expect(resolve({ mode: 'lines', lines: [{ id: 'item', grossAmount: Math.round(s.amount * 50) }] }, good)).rejects.toThrow(/tax_refund_amount_changed|items_amount/);
    expect((await event(id)).state).toBe('reported');
    expect((await q(`SELECT count(*)::int AS n FROM public.refunds WHERE payment_id = $1`, [s.id]))[0].n).toBe(0);
    const [res] = await resolve({ mode: 'full' }, good);
    expect(res.r.status).toBe('recorded');
    expect(await event(id)).toMatchObject({ state: 'recorded', recorded_refund_id: res.r.refund_id, matched_refund_id: null });
    expect((await q(`SELECT status, provider_refund_id FROM public.refunds WHERE id = $1`, [res.r.refund_id]))[0]).toEqual({ status: 'success', provider_refund_id: 'rf_tax_r' });
    expect(await figures(w)).toMatchObject({ outside_refunds: 0 });
    const [audit] = await q(`SELECT details FROM public.admin_audit_logs WHERE entity_id = $1 AND action = 'taxed_outside_refund_resolved'`, [id]);
    expect(audit.details).toMatchObject({ refund_id: res.r.refund_id, operator: w.owner });
    expect(audit.details.evidence_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('Chargeback pickup r8: the Paystack pickup on the real report function', () => {
  const alerts = () => mail.sendEmail.mock.calls.length;
  const refundEvent = (s: Sale, id: number, minor: number) =>
    ({ id, amount: minor, currency: 'NGN', transaction: { reference: 'ref_' + s.id } });

  it('a refund on a Waaiio-held sale is held with one staff alert; a redelivery stores nothing new and sends nothing', async () => {
    const w = await world('pickup-held');
    const s = await w.pay();
    mail.sendEmail.mockClear();
    expect(await pickupPaystackEvent(h.service, 'refund.processed', refundEvent(s, 990001, 40000))).toBe('ok');
    const [ev] = await q(`SELECT id, state, amount, business_id FROM public.outside_refund_events WHERE gateway = 'paystack' AND provider_refund_id = '990001'`);
    expect(ev).toMatchObject({ state: 'reported', amount: 400, business_id: w.biz });
    expect(await figures(w)).toMatchObject({ outside_refunds: 400 });
    expect(alerts()).toBe(1);
    expect(mail.sendEmail.mock.calls[0][0]).toMatchObject({ to: 'dispute@waaiio.com', idempotencyKey: 'outside-refund-alert/paystack/990001' });
    expect(await pickupPaystackEvent(h.service, 'refund.processed', refundEvent(s, 990001, 40000))).toBe('ok');
    expect((await q(`SELECT count(*)::int AS n FROM public.outside_refund_events WHERE provider_refund_id = '990001'`))[0].n).toBe(1);
    expect(await figures(w)).toMatchObject({ outside_refunds: 400 });
    expect(alerts()).toBe(1);
  });

  it('a chargeback is held under its own dispute_ id, apart from refund ids', async () => {
    const w = await world('pickup-dispute');
    const s = await w.pay();
    expect(await pickupPaystackEvent(h.service, 'charge.dispute.create', { id: 990002, refund_amount: 30000, currency: 'NGN', transaction: { reference: 'ref_' + s.id } })).toBe('ok');
    expect(await pickupPaystackEvent(h.service, 'refund.processed', refundEvent(s, 990002, 1000))).toBe('ok');
    const rows = await q(`SELECT provider_refund_id, amount FROM public.outside_refund_events WHERE payment_id = $1 ORDER BY provider_refund_id`, [s.id]);
    expect(rows).toEqual([{ provider_refund_id: '990002', amount: 10 }, { provider_refund_id: 'dispute_990002', amount: 300 }]);
    expect(await figures(w)).toMatchObject({ outside_refunds: 310 });
  });

  it('both custody routes: a merchant-connected sale is not held and sends no alert; the shop\'s Waaiio-held sale still is', async () => {
    const w = await world('pickup-routes');
    const held = await w.pay();
    const connected = randomUUID();
    await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, metadata, gateway_fee, paid_at)
      VALUES ($1::uuid, $2, 50000, 'NGN', 'paystack', 'ref_' || $1::text, 'success', '{"payment_origin":"byo"}', 0, now())`, [connected, w.biz]);
    const { recordPlatformFee } = await import('@/lib/payments/process-success');
    await recordPlatformFee(h.service, { paymentId: connected, businessId: w.biz, paymentAmount: 50000, gatewayFee: 0, paymentRouting: 'connect', providerSplit: false });
    expect((await q(`SELECT is_direct_transfer FROM public.platform_fees WHERE payment_id = $1`, [connected]))[0]).toEqual({ is_direct_transfer: true });
    mail.sendEmail.mockClear();
    expect(await pickupPaystackEvent(h.service, 'refund.processed', { id: 990003, amount: 500000, currency: 'NGN', transaction: { reference: 'ref_' + connected } })).toBe('ok');
    expect((await q(`SELECT count(*)::int AS n FROM public.outside_refund_events WHERE payment_id = $1`, [connected]))[0].n).toBe(0);
    expect(alerts()).toBe(0);
    expect(await pickupPaystackEvent(h.service, 'refund.processed', refundEvent(held, 990004, 20000))).toBe('ok');
    expect(await figures(w)).toMatchObject({ outside_refunds: 200 });
    expect(alerts()).toBe(1);
  });

  it('cross-business: an event on one shop\'s sale holds back only that shop', async () => {
    const a = await world('pickup-shop-a');
    const sa = await a.pay();
    const b = await world('pickup-shop-b');
    await b.pay();
    expect(await pickupPaystackEvent(h.service, 'refund.processed', refundEvent(sa, 990005, 15000))).toBe('ok');
    expect(await figures(a)).toMatchObject({ outside_refunds: 150 });
    expect(await figures(b)).toMatchObject({ outside_refunds: 0, hold_back: 0 });
  });

  it('F17: while an event is open on the sale, the shop\'s own refund is refused and writes no refund row', async () => {
    const w = await world('pickup-f17');
    const s = await w.pay();
    expect(await pickupPaystackEvent(h.service, 'refund.processed', refundEvent(s, 990006, 10000))).toBe('ok');
    const res = await w.refund(s, 1000);
    expect(res.status).toBe(400);
    expect(res.error).toBe('Waaiio is reviewing a bank dispute or provider refund on this payment. Contact support before refunding.');
    expect((await q(`SELECT count(*)::int AS n FROM public.refunds WHERE payment_id = $1`, [s.id]))[0].n).toBe(0);
  });
});

// ── r8 §6 ledger proofs (reviewer A, 2026-12-28) ──

const staffAlerts = () => mail.sendEmail.mock.calls.map(c => c[0]).filter(m => m.to === 'dispute@waaiio.com');
const ref = (s: Sale) => 'ref_' + s.id;
const dispute = (s: Sale, id: number, minor: number) => ({ id, refund_amount: minor, currency: 'NGN', transaction: { reference: ref(s), amount: s.amount * 100 } });
const providerRefund = (s: Sale, id: number, minor: number) => ({ id, amount: minor, currency: 'NGN', transaction: { reference: ref(s) } });
const eventOf = async (gateway: string, providerId: string) =>
  (await q(`SELECT id, state, amount FROM public.outside_refund_events WHERE gateway = $1 AND provider_refund_id = $2`, [gateway, providerId]))[0];
const rematch = async (s: Sale) => (await asService<{ n: number }>('SELECT public.svc_rematch_outside_events($1) AS n', [s.id]))[0].n;
/** A shop refund waiting for Waaiio's approval (nothing sent yet), as the refund gate leaves it. */
async function waiting(w: World, s: Sale, amount: number): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, initiated_by_role)
    VALUES ($1::uuid, $2, $3, $4, 'awaiting_approval', 'paystack', 'partial', $5, 'business')`, [id, s.id, w.biz, amount, w.owner]);
  return id;
}
async function decide(refundId: string, body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/admin/refunds/[id]/decide/route');
  const res = await POST(new NextRequest('http://localhost/decide', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id: refundId }) });
  return { ...(await res.json()), http: res.status };
}
async function listed(w: World) {
  const { GET } = await import('@/app/api/admin/outside-refunds/route');
  const res = await GET(new NextRequest('http://localhost/api/admin/outside-refunds?state=all'));
  expect(res.status).toBe(200);
  return ((await res.json()).events as Array<Record<string, unknown>>).filter(e => e.business_id === w.biz);
}
/** Marks a sale as a Waaiio Delivery payment of `delivery` (the M609 payment guard needs a quoted delivery order; it is bypassed in this fixture only). */
async function asDelivery(s: Sale, delivery: number) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL session_replication_role = replica');
    await c.query('UPDATE public.payments SET waaiio_delivery_amount = $2 WHERE id = $1', [s.id, delivery]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

describe('r8 F17a: a waiting refund, then a dispute: never stuck', () => {
  it('dispute stored deferred (one alert) → approve refused → decline → re-match reports it (its alert repeats the store-time key) → staff close it', async () => {
    const w = await world('f17a-close');
    const s = await w.pay();
    const refund = await waiting(w, s, 10000);
    mail.sendEmail.mockClear();
    expect(await pickupPaystackEvent(h.service, 'charge.dispute.create', dispute(s, 991001, 3000000))).toBe('ok');
    const ev = await eventOf('paystack', 'dispute_991001');
    expect(ev).toMatchObject({ state: 'deferred', amount: 30000 });
    expect(staffAlerts()).toHaveLength(1);

    const approveGrant = await stepUp('refund_debt_approve', refund, { amount: '10000.00', decision: 'approve', reason: 'ok' }, ADMIN);
    expect(await decide(refund, { decision: 'approve', reason: 'ok', stepUpId: approveGrant })).toMatchObject({
      http: 409, code: 'refund_provider_event_open',
      error: "Can't approve: a provider refund or dispute arrived on this payment. Decline this refund. The shop can ask again once the dispute is resolved.",
    });
    expect((await q(`SELECT status FROM public.refunds WHERE id = $1`, [refund]))[0].status).toBe('awaiting_approval');
    expect(await rematch(s)).toBe(0); // the waiting refund still blocks the re-match

    const declineGrant = await stepUp('refund_debt_approve', refund, { decision: 'decline', reason: 'Dispute open' }, ADMIN);
    expect(await decide(refund, { decision: 'decline', reason: 'Dispute open', stepUpId: declineGrant })).toMatchObject({ http: 200, status: 'declined' });

    expect(await rematch(s)).toBe(1);
    expect((await event(ev.id)).state).toBe('reported');
    expect(await figures(w)).toMatchObject({ outside_refunds: 30000 });
    // The promotion alert repeats the store-time key, so the email service drops it.
    expect(await alertPromotedEvents(h.service, [ev.id])).toBe(1);
    expect(staffAlerts().map(m => m.idempotencyKey)).toEqual(['outside-refund-alert/paystack/dispute_991001', 'outside-refund-alert/paystack/dispute_991001']);

    expect(await close(w, ev.id)).toEqual({ status: 'closed' });
    expect(await figures(w)).toMatchObject({ outside_refunds: 0 });
  });

  it('a refund stored deferred behind a waiting refund sends nothing; once reported by the re-match, one alert; staff record it', async () => {
    const w = await world('f17a-record');
    const s = await w.pay();
    const refund = await waiting(w, s, 10000);
    mail.sendEmail.mockClear();
    expect(await pickupPaystackEvent(h.service, 'refund.processed', providerRefund(s, 991002, 2500000))).toBe('ok');
    const ev = await eventOf('paystack', '991002');
    expect(ev).toMatchObject({ state: 'deferred', amount: 25000 });
    expect(staffAlerts()).toHaveLength(0);

    const declineGrant = await stepUp('refund_debt_approve', refund, { decision: 'decline', reason: 'Provider refund instead' }, ADMIN);
    expect(await decide(refund, { decision: 'decline', reason: 'Provider refund instead', stepUpId: declineGrant })).toMatchObject({ http: 200, status: 'declined' });
    expect(await rematch(s)).toBe(1);
    expect(await alertPromotedEvents(h.service, [ev.id])).toBe(1);
    expect(staffAlerts()).toHaveLength(1);
    expect(staffAlerts()[0]).toMatchObject({ idempotencyKey: 'outside-refund-alert/paystack/991002' });

    expect(await record(w, ev.id, { id: '991002', amount: 25000 })).toMatchObject({ status: 'recorded' });
    expect(await figures(w)).toMatchObject({ outside_refunds: 0, hold_back: 0 });
  });
});

describe('r8 F13/B3: possible doubles', () => {
  it('two equal part events with different ids: both flagged in the list, both recordable', async () => {
    const w = await world('f13-equal');
    const s = await w.pay();
    expect(await pickupPaystackEvent(h.service, 'refund.processed', providerRefund(s, 992001, 1000000))).toBe('ok');
    expect(await pickupPaystackEvent(h.service, 'charge.dispute.create', dispute(s, 992001, 1000000))).toBe('ok');
    const rows = await listed(w);
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.warning === true && r.amount === 10000)).toBe(true);
    const a = await eventOf('paystack', '992001');
    const b = await eventOf('paystack', 'dispute_992001');
    expect(await record(w, a.id, { id: '992001', amount: 10000 })).toMatchObject({ status: 'recorded' });
    expect(await record(w, b.id, { id: 'dispute_992001', amount: 10000 })).toMatchObject({ status: 'recorded' });
    expect(await w.lines(s)).toHaveLength(2);
  });

  it('dispute then refund of the whole sale: flagged; the dispute records, the refund\'s full record is refused over_remaining', async () => {
    const w = await world('f13-dispute-first');
    const s = await w.pay();
    expect(await pickupPaystackEvent(h.service, 'charge.dispute.create', dispute(s, 992002, s.amount * 100))).toBe('ok');
    expect(await pickupPaystackEvent(h.service, 'refund.processed', providerRefund(s, 992002, s.amount * 100))).toBe('ok');
    expect((await listed(w)).every(r => r.warning === true)).toBe(true);
    expect(await record(w, (await eventOf('paystack', 'dispute_992002')).id, { id: 'dispute_992002', amount: s.amount })).toMatchObject({ status: 'recorded' });
    expect(await record(w, (await eventOf('paystack', '992002')).id, { id: '992002', amount: s.amount })).toMatchObject({ status: 'refused', reason: 'over_remaining' });
  });

  it('refund then dispute of the whole sale: the refund records, the dispute\'s full record is refused over_remaining', async () => {
    const w = await world('f13-refund-first');
    const s = await w.pay();
    expect(await pickupPaystackEvent(h.service, 'refund.processed', providerRefund(s, 992003, s.amount * 100))).toBe('ok');
    expect(await pickupPaystackEvent(h.service, 'charge.dispute.create', dispute(s, 992003, s.amount * 100))).toBe('ok');
    expect((await listed(w)).every(r => r.warning === true)).toBe(true);
    expect(await record(w, (await eventOf('paystack', '992003')).id, { id: '992003', amount: s.amount })).toMatchObject({ status: 'recorded' });
    expect(await record(w, (await eventOf('paystack', 'dispute_992003')).id, { id: 'dispute_992003', amount: s.amount })).toMatchObject({ status: 'refused', reason: 'over_remaining' });
  });
});

describe('r8 F6a on the real report and record functions (a Waaiio Delivery payment: 100,000 with 2,300 delivery)', () => {
  it('a whole-amount chargeback stores the items part (97,700), alerts once and is recordable', async () => {
    const w = await world('f6a-whole');
    const s = await w.pay();
    await asDelivery(s, 2300);
    mail.sendEmail.mockClear();
    expect(await pickupPaystackEvent(h.service, 'charge.dispute.create', dispute(s, 993001, s.amount * 100))).toBe('ok');
    const ev = await eventOf('paystack', 'dispute_993001');
    expect(ev).toMatchObject({ state: 'reported', amount: 97700 });
    expect(staffAlerts()).toHaveLength(1);
    expect(await record(w, ev.id, { id: 'dispute_993001', amount: 97700 })).toMatchObject({ status: 'recorded' });
  });

  it('rule 1 during a refund: stored deferred with the items part (alerted); when the refund ends it is reported (its alert repeats the store-time key) and recordable', async () => {
    const w = await world('f6a-deferred');
    const s = await w.pay();
    await asDelivery(s, 2300);
    const inAppRefund = await inApp(w, s, { status: 'pending', amount: 1000 });
    mail.sendEmail.mockClear();
    expect(await pickupPaystackEvent(h.service, 'refund.processed', providerRefund(s, 993002, s.amount * 100))).toBe('ok');
    const ev = await eventOf('paystack', '993002');
    expect(ev).toMatchObject({ state: 'deferred', amount: 97700 });
    expect(staffAlerts()).toHaveLength(1);
    await q(`UPDATE public.refunds SET status = 'failed' WHERE id = $1`, [inAppRefund]);
    expect(await rematch(s)).toBe(1);
    expect((await event(ev.id)).state).toBe('reported');
    expect(await alertPromotedEvents(h.service, [ev.id])).toBe(1);
    expect(staffAlerts().map(m => m.idempotencyKey)).toEqual(['outside-refund-alert/paystack/993002', 'outside-refund-alert/paystack/993002']);
    expect(await record(w, ev.id, { id: '993002', amount: 97700 })).toMatchObject({ status: 'recorded' });
  });

  it('rule 3 during a refund, whose raw amount happens to equal the items part: stored deferred with no alert; alerted when the re-match reports it', async () => {
    const w = await world('f6a-rule3-equal');
    const s = await w.pay();
    await asDelivery(s, 2300);
    const inAppRefund = await inApp(w, s, { status: 'pending', amount: 1000 });
    mail.sendEmail.mockClear();
    expect(await pickupPaystackEvent(h.service, 'refund.processed', providerRefund(s, 993004, 9770000))).toBe('ok');
    const ev = await eventOf('paystack', '993004');
    expect(ev).toMatchObject({ state: 'deferred', amount: 97700 });
    expect(staffAlerts()).toHaveLength(0);
    await q(`UPDATE public.refunds SET status = 'failed' WHERE id = $1`, [inAppRefund]);
    expect(await rematch(s)).toBe(1);
    expect(await alertPromotedEvents(h.service, [ev.id])).toBe(1);
    expect(staffAlerts()).toHaveLength(1);
    expect(staffAlerts()[0]).toMatchObject({ idempotencyKey: 'outside-refund-alert/paystack/993004' });
    expect(staffAlerts()[0].subject).toContain('held');
  });

  it('a part chargeback stores no event; staff get one manual alert', async () => {
    const w = await world('f6a-part');
    const s = await w.pay();
    await asDelivery(s, 2300);
    mail.sendEmail.mockClear();
    expect(await pickupPaystackEvent(h.service, 'charge.dispute.create', dispute(s, 993003, 500000))).toBe('ok');
    expect((await q(`SELECT count(*)::int AS n FROM public.outside_refund_events WHERE payment_id = $1`, [s.id]))[0].n).toBe(0);
    expect(staffAlerts()).toHaveLength(1);
    expect(staffAlerts()[0].subject).toContain('needs manual handling');
  });
});

describe('r8 F16a: an event after the payout', () => {
  it('leaves the shop owing (owed below zero) and recording it keeps that debt (less the Waaiio fee the refund returns)', async () => {
    const w = await world('f16a');
    const s = await w.pay({ at: day(1, 2) });
    const before = await figures(w);
    await w.paidPayout('2026-11-02', '2026-11-08', Number(before.owed_now));
    expect(Number((await figures(w)).owed_now)).toBe(0);
    expect(await pickupPaystackEvent(h.service, 'refund.processed', providerRefund(s, 994001, 2000000))).toBe('ok');
    expect(await figures(w)).toMatchObject({ owed_now: -20000, outside_refunds: 20000 });
    const ev = await eventOf('paystack', '994001');
    expect(await record(w, ev.id, { id: '994001', amount: 20000 })).toMatchObject({ status: 'recorded' });
    // The refund line takes 20,000; Waaiio's fee on it goes back to the shop (Owner fee rule), so 19,400 stays owed.
    const owing = -20000 + Math.round(s.pct * 20000) / 100;
    expect(owing).toBeLessThan(0);
    expect(await figures(w)).toMatchObject({ owed_now: owing, outside_refunds: 0, hold_back: 0, debt_view: owing });
    expect(await w.lines(s)).toEqual(expect.arrayContaining([expect.objectContaining({ amount: -20000, payout_id: null })]));
  });
});

describe('r8 F17: what stays allowed', () => {
  it('only a deferred event on the sale: the shop\'s refund goes through', async () => {
    const w = await world('f17-deferred');
    const s = await w.pay();
    const inAppRefund = await inApp(w, s, { status: 'pending', amount: 1000 });
    expect((await report('paystack', 'rf_f17_def', s.id, 2000)).state).toBe('deferred');
    await q(`UPDATE public.refunds SET status = 'failed' WHERE id = $1`, [inAppRefund]);
    const res = await w.refund(s, 1000);
    expect(res.status).toBe(200);
    expect(res.error).toBeUndefined();
  });

  it('after the event is closed, and after it is recorded, the shop\'s refund goes through', async () => {
    const w = await world('f17-after');
    const s = await w.pay();
    const a = await report('paystack', 'rf_f17_close', s.id, 1000);
    expect((await w.refund(s, 1000)).status).toBe(400);
    expect(await close(w, a.event_id as string)).toEqual({ status: 'closed' });
    expect(await w.refund(s, 1000)).toMatchObject({ status: 200 });
    const b = await report('paystack', 'rf_f17_rec', s.id, 2000);
    expect(await record(w, b.event_id as string, { id: 'rf_f17_rec', amount: 2000 })).toMatchObject({ status: 'recorded' });
    expect(await w.refund(s, 1000)).toMatchObject({ status: 200 });
  });

  it('the admin refund route refuses with the admin words', async () => {
    const w = await world('f17-admin');
    const s = await w.pay();
    await report('paystack', 'rf_f17_admin', s.id, 1000);
    const res = await w.refund(s, 1000, 'admin');
    expect(res.status).toBe(400);
    expect(res.error).toBe('A provider refund or dispute is already open on this payment. Resolve it in Provider refunds & disputes first.');
    expect((await q(`SELECT count(*)::int AS n FROM public.refunds WHERE payment_id = $1`, [s.id]))[0].n).toBe(0);
  });
});
