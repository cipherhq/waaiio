/**
 * M572: payout creation from the one sum, and record sent / cancel unsent
 * for approved bank payouts that confirm refuses (real PostgreSQL, every
 * migration replayed with production default privileges: a clone of the
 * catalog oracle's database). Functions are called as service_role through
 * their public.svc_* wrappers, as the app will call them.
 *
 * AT-12a: the four figures of every created payout add up (sales, fees,
 * "refunds and earlier amounts" = net - sales + fees, paid) and are never
 * negative; a changed figure, an unfinished week, a week that exists and a
 * week whose stopping refund is unfinished are refused; held payouts for the
 * first payout under the sum, money from a payout that did not go through, and
 * split shops (whose direct sales stay out).
 * AT-18a: record sent (reference, attestation, no money line, shortfall
 * audited; only when confirm refuses) and cancel unsent (stopped, rebuildable).
 * Step-ups are consumed inside the functions: a replay for another action, a
 * wrong target, other parameters, an expired step-up and a second use are
 * each refused; the TypeScript and SQL parameter hashes are equal.
 *
 * NG sale 100,000: Waaiio 3% = 3,000, Paystack 1,600, merchant 95,400.
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({}) }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@/lib/admin-mfa-transport', () => ({ verifyTotpOnSingleConnection: async () => { throw new Error('not used'); } }));
import { hashOperationParams } from '@/lib/admin-step-up';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the payout create and settle tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
const pool = new pg.Pool({ connectionString: url, max: 6 });
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
const owner = randomUUID();
const SESSION = 'session-572';

afterAll(async () => { await pool.end(); });
beforeAll(async () => {
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${owner}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}', 'Create', 'Owner', 'create-${owner}@test.local') ON CONFLICT DO NOTHING;`);
});

const WEEK = { 1: '2026-11-02', 2: '2026-11-09', 3: '2026-11-16', 4: '2026-11-23' } as const;
type W = 1 | 2 | 3 | 4;
const at = (week: W, day: number) => new Date(Date.parse(`${WEEK[week]}T10:00:00Z`) + day * 86400000).toISOString();
const start = (week: W) => `${WEEK[week]}T00:00:00Z`;
const end = (week: W) => new Date(Date.parse(start(week)) + 7 * 86400000).toISOString();

async function shop(mode = 'platform_managed'): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, 'Create shop', 'create-' || $1::text, '1 St', 'Lagos', '+2348000000572', 'active', 'free', 'NG', $3)`, [id, owner, mode]);
  return id;
}
type Sale = { id: string; shop: string; amount: number };
async function sale(sh: string, o: { amount?: number; at?: string; direct?: boolean } = {}): Promise<Sale> {
  const id = randomUUID(), amount = o.amount ?? 100000, when = o.at ?? at(1, 1);
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, gateway_fee)
    VALUES ($1::uuid, $2, $3, 'NGN', 'paystack', 'cs-' || $1::text, 'success', $4, $4, 1600)`, [id, sh, amount, when]);
  await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
    VALUES ($1, $2, $3, $4, 3, 0, $5, 1600, false, 'free', $6)`, [sh, id, o.direct ?? false, amount, amount * 0.03, when]);
  return { id, shop: sh, amount };
}
async function payoutRow(sh: string, o: { status: string; net: number; week: W; method?: string | null; oneSum?: boolean }): Promise<string> {
  const [p] = await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency, transfer_method, one_sum)
    VALUES ($1, ($2::timestamptz)::date, ($3::timestamptz)::date - 1, $2, $3, $4, 0, $4, $5, 'NGN', $6, $7) RETURNING id`,
  [sh, start(o.week), end(o.week), o.net, o.status, o.method ?? null, o.oneSum ?? false]);
  return p.id;
}
async function asService<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(text, values); await c.query('COMMIT'); return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
/** A refund finished without the claim (nothing stopped by it). */
async function settled(s: Sale, amount: number): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at, gateway_refund_reference)
    VALUES ($1::uuid, $2, $3, $4, 'provider_success_unfinalized', 'paystack', 'partial', $5, now(), 'rf-' || $1::text)`, [id, s.id, s.shop, amount, owner]);
  await asService('SELECT public.finalize_refund_execution($1)', [id]);
  return id;
}
const create = async (sh: string, week: W, extra: Record<string, unknown> = {}) =>
  (await asService<{ r: Record<string, unknown> }>('SELECT public.svc_create_payout($1) AS r', [JSON.stringify({
    business_id: sh, currency: 'NGN', period_start: WEEK[week], period_end: end(week).slice(0, 10),
    covered_from: start(week), covered_to: end(week), status: 'pending', flags: [], ...extra })]))[0].r;
const row = async (id: string) => (await q(`SELECT status, net_amount, gross_amount, platform_fee, gateway_fee, hold_reason, one_sum,
  stopped_by_refund_id, transfer_reference, decision_step_up_id FROM public.business_payouts WHERE id = $1`, [id]))[0];

describe('AT-12a create a payout from the one sum', () => {
  it('first payout under the sum: held with its reason; net is payable; the four figures add up', async () => {
    const sh = await shop();
    await sale(sh, { at: at(1, 1) }); await sale(sh, { at: at(1, 2) });
    const r = await create(sh, 1);
    expect(r).toMatchObject({ status: 'held', hold_reason: 'first_payout_new_sum', net_amount: 190800, gross_amount: 200000, platform_fee: 6000, gateway_fee: 3200 });
    const p = await row(r.payout_id as string);
    expect(p).toMatchObject({ status: 'held', one_sum: true, net_amount: 190800 });
    expect(p.net_amount - p.gross_amount + p.platform_fee + p.gateway_fee).toBe(0); // "refunds and earlier amounts"
  });

  it('F28: the next week is pending; 100,000 sales, 3,400 fees, -40,000 refunds, 56,600 paid', async () => {
    const sh = await shop();
    await sale(sh, { at: at(1, 1) });
    await create(sh, 1);
    const s2 = await sale(sh, { at: at(2, 1) });
    await settled(s2, 40000);
    const r = await create(sh, 2);
    expect(r).toMatchObject({ status: 'pending', hold_reason: null, net_amount: 56600, gross_amount: 100000 });
    const p = await row(r.payout_id as string);
    expect([p.gross_amount, p.platform_fee + p.gateway_fee, p.net_amount - p.gross_amount + p.platform_fee + p.gateway_fee, p.net_amount])
      .toEqual([100000, 3400, -40000, 56600]);
    expect(p.net_amount).toBeGreaterThanOrEqual(0);
  });

  it('refuses a changed figure, nothing to pay, an unfinished week and a week that exists (a rejected week is not remade)', async () => {
    const sh = await shop();
    await sale(sh, { at: at(1, 1) });
    await expect(create(sh, 1, { net_amount: 95000 })).rejects.toThrow(/payout_create_refused: figure_changed/);
    await expect(create(await shop(), 1)).rejects.toThrow(/payout_create_refused: nothing_to_pay/);
    const future = new Date(Date.now() + 86400000).toISOString();
    await expect(create(sh, 1, { covered_to: future, period_end: future.slice(0, 10) })).rejects.toThrow(/payout_create_refused: week_not_finished/);
    const r = await create(sh, 1, { net_amount: 95400 });
    expect(r.net_amount).toBe(95400);
    await expect(create(sh, 1)).rejects.toThrow(/payout_create_refused: week_exists/);
    await q(`UPDATE public.business_payouts SET status = 'rejected', rejected_reason = 'admin' WHERE id = $1`, [r.payout_id]);
    await expect(create(sh, 1)).rejects.toThrow(/payout_create_refused: week_exists/);
  });

  it('a week stopped by a refund is refused while the refund is unfinished and rebuilt once it finishes (F42)', async () => {
    const sh = await shop();
    const s = await sale(sh, { at: at(1, 1) });
    await sale(sh, { at: at(1, 2) });
    const p = await payoutRow(sh, { status: 'pending', net: 190800, week: 1, oneSum: true });
    const refund = randomUUID();
    await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
      VALUES ($1::uuid, $2, $3, 40000, 'pending', 'paystack', 'partial', $4)`, [refund, s.id, sh, owner]);
    await asService('SELECT claimed FROM public.claim_refund_dispatch($1)', [refund]);
    expect(await row(p)).toMatchObject({ status: 'rejected', stopped_by_refund_id: refund });
    await expect(create(sh, 1)).rejects.toThrow(/payout_create_refused: refund_unfinished/);
    await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized', gateway_refund_reference = 'rf' WHERE id = $1`, [refund]);
    await asService('SELECT public.finalize_refund_execution($1)', [refund]);
    // Its only earlier payout under the sum was stopped, so the rebuild is still the first one: held (F31).
    expect(await create(sh, 1)).toMatchObject({ status: 'held', hold_reason: 'first_payout_new_sum', net_amount: 152000 });
  });

  /** Claim a payout for a provider transfer (being sent); for Paystack, its success event then marks it paid. All through the real functions. */
  async function sendAndPay(payout: string, provider: 'paystack' | 'stripe') {
    // Supply the real eligible account and tier expected by the current claim; the financial reversal assertions are unchanged.
    const [{business_id}] = await q('SELECT business_id FROM business_payouts WHERE id=$1',[payout]);
    await q("UPDATE businesses SET verification_level='full' WHERE id=$1",[business_id]);
    const [account] = await q(`INSERT INTO payout_accounts(business_id,gateway,is_active,verified_at,country_code,bank_code,account_number,account_name,stripe_account_id) VALUES($1,$2,true,now(),'NG',$3,$4,$5,$6) RETURNING id`,
      [business_id,provider,provider === 'paystack' ? 'TEST' : null,provider === 'paystack' ? '0000000000' : null,provider === 'paystack' ? 'Fixture' : null,provider === 'stripe' ? 'acct_fixture' : null]);
    await q('UPDATE business_payouts SET payout_account_id=$1 WHERE id=$2',[account.id,payout]);
    const [c] = await asService(`SELECT * FROM public.claim_payout_for_transfer($1, $2, NULL)`, [payout, provider === 'paystack' ? 'paystack_transfer' : 'stripe_transfer']);
    expect(c).toBeTruthy();
    if (provider === 'paystack') {
      expect((await asService<{ r: unknown }>(`SELECT public.svc_apply_paystack_transfer_status($1, 'transfer.success') AS r`, [payout]))[0].r).toEqual({ result: 'applied' });
    }
  }
  const reverse = async (payout: string, provider: 'paystack' | 'stripe') => provider === 'paystack'
    ? (await asService<{ r: unknown }>(`SELECT public.svc_apply_paystack_transfer_status($1, 'transfer.reversed', 'Bank returned it') AS r`, [payout]))[0].r
    : (await asService<{ r: Record<string, unknown> }>(`SELECT public.svc_apply_stripe_transfer_status($1, 9540000, 9540000, true) AS r`, [payout]))[0].r;

  for (const provider of ['paystack', 'stripe'] as const) {
    it(`F26 (${provider}): a sent payout reversed after a newer payout exists makes the next one held with its reason`, async () => {
      const sh = await shop();
      await sale(sh, { at: at(1, 1) });
      const first = await create(sh, 1);               // held: first payout under the sum
      await sendAndPay(first.payout_id as string, provider);
      await sale(sh, { at: at(2, 1) });
      expect(await create(sh, 2)).toMatchObject({ status: 'pending', hold_reason: null, net_amount: 95400 });
      expect(await reverse(first.payout_id as string, provider)).toMatchObject({ result: 'applied' }); // status failed, dated by the trigger
      await sale(sh, { at: at(3, 1) });
      expect(await create(sh, 3)).toMatchObject({ status: 'held', hold_reason: 'payout_did_not_go_through', net_amount: 190800 });
    });
  }

  it('a stopped first payout (F31) is rebuilt still held as the first payout under the sum', async () => {
    const sh = await shop();
    const s = await sale(sh, { at: at(1, 1) });
    await sale(sh, { at: at(1, 2) });
    const first = await create(sh, 1);
    expect(first).toMatchObject({ status: 'held', hold_reason: 'first_payout_new_sum' });
    const refund = randomUUID();
    await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
      VALUES ($1::uuid, $2, $3, 40000, 'pending', 'paystack', 'partial', $4)`, [refund, s.id, sh, owner]);
    await asService('SELECT claimed FROM public.claim_refund_dispatch($1)', [refund]);
    expect(await row(first.payout_id as string)).toMatchObject({ status: 'rejected', stopped_by_refund_id: refund });
    await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized', gateway_refund_reference = 'rf' WHERE id = $1`, [refund]);
    await asService('SELECT public.finalize_refund_execution($1)', [refund]);
    expect(await create(sh, 1)).toMatchObject({ status: 'held', hold_reason: 'first_payout_new_sum', net_amount: 152000 });
  });

  it('a stopped payout held for money that did not go through (F26) is rebuilt still held with that reason', async () => {
    const sh = await shop();
    await sale(sh, { at: at(1, 1) });
    const first = await create(sh, 1);
    await sendAndPay(first.payout_id as string, 'paystack');
    await sale(sh, { at: at(2, 1) });
    await create(sh, 2);
    await reverse(first.payout_id as string, 'paystack');
    const s3 = await sale(sh, { at: at(3, 1) });
    const third = await create(sh, 3);
    expect(third).toMatchObject({ status: 'held', hold_reason: 'payout_did_not_go_through' });
    const refund = randomUUID();
    await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
      VALUES ($1::uuid, $2, $3, 40000, 'pending', 'paystack', 'partial', $4)`, [refund, s3.id, sh, owner]);
    await asService('SELECT claimed FROM public.claim_refund_dispatch($1)', [refund]);
    expect(await row(third.payout_id as string)).toMatchObject({ status: 'rejected', stopped_by_refund_id: refund });
    await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized', gateway_refund_reference = 'rf' WHERE id = $1`, [refund]);
    await asService('SELECT public.finalize_refund_execution($1)', [refund]);
    expect(await create(sh, 3)).toMatchObject({ status: 'held', hold_reason: 'payout_did_not_go_through' });
  });

  it('B22: a shop now on split is still paid its held money, created held; its direct (split) sales stay out', async () => {
    const sh = await shop('split');
    await sale(sh, { at: at(1, 1) });
    await sale(sh, { at: at(1, 2), direct: true });
    await payoutRow(sh, { status: 'paid', net: 0, week: 4, oneSum: true }); // not the first under the sum
    const r = await create(sh, 1);
    expect(r).toMatchObject({ status: 'held', hold_reason: null, net_amount: 95400, gross_amount: 100000 });
  });

  it('refuses a shop whose figures are refused, with the reason', async () => {
    const sh = await shop();
    await sale(sh, { at: at(1, 1) });
    await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status)
      VALUES ($1, '2026-10-01', '2026-10-07', 1, 0, 1, 'rejected')`, [sh]);
    await expect(create(sh, 1)).rejects.toThrow(/payout_create_refused: old_records/);
  });

  it('only the functions write payouts and their marks: service_role cannot insert or set one_sum, the event mark or the decision step-up', async () => {
    const sh = await shop();
    const p = await payoutRow(sh, { status: 'pending', net: 1, week: 1 });
    await expect(asService(`INSERT INTO public.business_payouts (business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status, currency)
      VALUES ($1, '2026-10-01', '2026-10-07', 1, 0, 1, 'pending', 'NGN')`, [sh])).rejects.toThrow(/permission denied/);
    for (const set of ['one_sum = true', `decision_step_up_id = '${randomUUID()}'`, 'stopped_by_outside_event_id = NULL']) {
      await expect(asService(`UPDATE public.business_payouts SET ${set} WHERE id = $1`, [p])).rejects.toThrow(/permission denied/);
    }
  });
});

/** A step-up grant prepared for this admin and session, verified `verifiedAgo` minutes ago. */
async function stepUp(action: string, target: string, params: Record<string, unknown>, o: { verifiedAgo?: number } = {}): Promise<string> {
  const [s] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
    VALUES ($1, $2, $3, $4, $5, now() - ($6 || ' minutes')::interval, now() + interval '5 minutes') RETURNING id`,
  [owner, SESSION, action, target, hashOperationParams(params), String(o.verifiedAgo ?? 0)]);
  return s.id;
}

/** An approved bank payout of 95,400 whose sale was then refunded in full: confirm refuses it (owed -1,600 without it). */
async function unconfirmable() {
  const sh = await shop();
  const s = await sale(sh, { at: at(1, 1) });
  const p = await payoutRow(sh, { status: 'approved', net: 95400, week: 1, method: 'manual_bank', oneSum: true });
  const refund = await settled(s, 100000);
  await expect(asService(`SELECT * FROM public.confirm_manual_settlement($1, 'BANK-1', true, $2)`, [p, owner])).rejects.toThrow(/insufficient_balance|payout_exceeds_owed_now/);
  return { sh, s, p, refund };
}
const recordSent = (p: string, su: string, reference: string) =>
  asService<{ r: Record<string, unknown> }>('SELECT public.svc_record_payout_sent($1, $2, $3, $4, $5, true) AS r', [p, owner, SESSION, su, reference]).then(r => r[0].r);
const cancelUnsent = (p: string, su: string, reason: string) =>
  asService<{ r: Record<string, unknown> }>('SELECT public.svc_cancel_unsent_payout($1, $2, $3, $4, $5, true) AS r', [p, owner, SESSION, su, reason]).then(r => r[0].r);
const lineCount = async (sh: string) => (await q('SELECT count(*)::int AS n FROM public.payout_adjustments WHERE business_id = $1', [sh]))[0].n;

describe('AT-18a record sent and cancel unsent (B9)', () => {
  it('"I already sent it": paid with the reference, no money line, the shortfall audited', async () => {
    const { sh, p } = await unconfirmable();
    const lines = await lineCount(sh);
    const su = await stepUp('payout_record_sent', p, { attestation: true, reference: 'BANK-77' });
    expect(await recordSent(p, su, '  BANK-77 ')).toEqual({ status: 'paid', shortfall: 97000 });
    expect(await row(p)).toMatchObject({ status: 'paid', transfer_reference: 'BANK-77', decision_step_up_id: su });
    expect(await lineCount(sh)).toBe(lines);
    const [audit] = await q(`SELECT details FROM public.admin_audit_logs WHERE entity_id = $1 AND action = 'payout_recorded_sent'`, [p]);
    expect(audit.details).toMatchObject({ shortfall: 97000, transfer_reference: 'BANK-77', step_up_id: su });
  });

  it('"I have not sent it": stopped (rejected, marked with the refund) and the week can be rebuilt', async () => {
    const { sh, p, refund } = await unconfirmable();
    const su = await stepUp('payout_cancel_unsent', p, { attestation: true, reason: 'Transfer never left the bank' });
    expect(await cancelUnsent(p, su, 'Transfer never left the bank')).toEqual({ status: 'rejected', stopped: true });
    expect(await row(p)).toMatchObject({ status: 'rejected', stopped_by_refund_id: refund, decision_step_up_id: su });
    await expect(create(sh, 1)).rejects.toThrow(/payout_create_refused: nothing_to_pay/); // owed -1,600: nothing to rebuild yet
  });

  it('"I have not sent it" when only an outside refund is the cause: marked with the event, rebuilt once the event is resolved', async () => {
    const sh = await shop();
    const s = await sale(sh, { at: at(1, 1) });
    const p = await payoutRow(sh, { status: 'approved', net: 95400, week: 1, method: 'manual_bank', oneSum: true });
    const [{ r: reported }] = await asService<{ r: { state: string; event_id: string } }>(
      `SELECT public.svc_report_outside_refund('paystack', 'rf_cancel_outside', $1, 40000) AS r`, [s.id]);
    expect(reported.state).toBe('reported');
    const su = await stepUp('payout_cancel_unsent', p, { attestation: true, reason: 'Not sent' });
    expect(await cancelUnsent(p, su, 'Not sent')).toEqual({ status: 'rejected', stopped: true });
    expect((await q(`SELECT status, stopped_by_refund_id, stopped_by_outside_event_id FROM public.business_payouts WHERE id = $1`, [p]))[0])
      .toEqual({ status: 'rejected', stopped_by_refund_id: null, stopped_by_outside_event_id: reported.event_id });
    await expect(create(sh, 1)).rejects.toThrow(/payout_create_refused: refund_unfinished/);
    const closeSu = (await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
      VALUES ($1, $2, 'refund_outside_close', $3, $4, now(), now() + interval '5 minutes') RETURNING id`,
    [owner, SESSION, reported.event_id, hashOperationParams({ reason: 'Not a refund' })]))[0].id;
    await asService('SELECT public.svc_close_outside_refund($1, $2, $3, $4, $5)', [reported.event_id, owner, SESSION, closeSu, 'Not a refund']);
    expect(await create(sh, 1)).toMatchObject({ status: 'held', hold_reason: 'first_payout_new_sum', net_amount: 95400 });
  });

  it('only when confirm refuses: a payout within owed now is refused; a bad reference, no attestation and a pending payout are refused', async () => {
    const sh = await shop();
    await sale(sh, { at: at(1, 1) });
    const p = await payoutRow(sh, { status: 'approved', net: 95400, week: 1, method: 'manual_bank', oneSum: true });
    const su = await stepUp('payout_record_sent', p, { attestation: true, reference: 'R' });
    await expect(recordSent(p, su, 'R')).rejects.toThrow(/payout_confirm_would_pass/);
    await expect(recordSent(p, su, '')).rejects.toThrow(/transfer_reference_required/);
    await expect(recordSent(p, su, 'x'.repeat(101))).rejects.toThrow(/transfer_reference_required/);
    await expect(asService('SELECT public.svc_record_payout_sent($1, $2, $3, $4, $5, false)', [p, owner, SESSION, su, 'R'])).rejects.toThrow(/attestation_required/);
    const pending = await payoutRow(sh, { status: 'pending', net: 1, week: 2 });
    await expect(recordSent(pending, su, 'R')).rejects.toThrow(/payout_not_approved_bank/);
  });
});

describe('step-ups consumed inside the function (M496 pattern)', () => {
  it('refuses a replay for another action, a wrong target, other parameters, an expired step-up and a second use', async () => {
    const { p } = await unconfirmable();
    const other = await unconfirmable();
    const forCancel = await stepUp('payout_cancel_unsent', p, { attestation: true, reference: 'BANK-9' });
    await expect(recordSent(p, forCancel, 'BANK-9')).rejects.toThrow(/step_up_invalid/);
    const forOther = await stepUp('payout_record_sent', other.p, { attestation: true, reference: 'BANK-9' });
    await expect(recordSent(p, forOther, 'BANK-9')).rejects.toThrow(/step_up_invalid/);
    const otherParams = await stepUp('payout_record_sent', p, { attestation: true, reference: 'BANK-8' });
    await expect(recordSent(p, otherParams, 'BANK-9')).rejects.toThrow(/step_up_invalid/);
    const expired = await stepUp('payout_record_sent', p, { attestation: true, reference: 'BANK-9' }, { verifiedAgo: 6 });
    await expect(recordSent(p, expired, 'BANK-9')).rejects.toThrow(/step_up_stale/);
    const good = await stepUp('payout_record_sent', p, { attestation: true, reference: 'BANK-9' });
    await q(`UPDATE public.admin_step_up_authorizations SET consumed_at = now() WHERE id = $1`, [good]);
    await expect(recordSent(p, good, 'BANK-9')).rejects.toThrow(/step_up_consumed/);
    expect(await row(p)).toMatchObject({ status: 'approved' });
    // Nothing above consumed a grant it refused.
    expect((await q(`SELECT count(*)::int AS n FROM public.admin_step_up_authorizations WHERE id = ANY($1) AND consumed_at IS NOT NULL`,
      [[forCancel, forOther, otherParams, expired]]))[0].n).toBe(0);
  });

  it('a consumed step-up cannot be used again, even for the same decision', async () => {
    const { p } = await unconfirmable();
    const su = await stepUp('payout_record_sent', p, { attestation: true, reference: 'BANK-5' });
    await recordSent(p, su, 'BANK-5');
    await expect(cancelUnsent(p, su, 'again')).rejects.toThrow(/payout_not_approved_bank|step_up_/);
    const { p: p2 } = await unconfirmable();
    await expect(recordSent(p2, su, 'BANK-5')).rejects.toThrow(/step_up_invalid|step_up_consumed/);
  });

  it('the TypeScript and SQL parameter hashes are equal, quotes, slashes, accents and line breaks included', async () => {
    for (const reference of ['Réf "7" / ü', 'line\nbreak', 'tab\there', 'emoji ✅ 🏦', 'back\\slash']) {
      const { p } = await unconfirmable();
      const su = await stepUp('payout_record_sent', p, { attestation: true, reference });
      expect(await recordSent(p, su, reference)).toMatchObject({ status: 'paid' });
    }
    const { p } = await unconfirmable();
    const reason = 'Not sent: "bank" closed\nfor the day';
    const su = await stepUp('payout_cancel_unsent', p, { attestation: true, reason });
    expect(await cancelUnsent(p, su, reason)).toMatchObject({ status: 'rejected' });
  });
});
