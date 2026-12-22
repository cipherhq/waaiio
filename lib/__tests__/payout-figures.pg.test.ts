/**
 * M571: payout figures from one database function, and the stop at sending
 * (real PostgreSQL, every migration replayed with production default
 * privileges: a clone of the catalog oracle's database).
 *
 * Figures are read through public.svc_payout_figures as service_role; refunds
 * are sent through public.claim_refund_dispatch and finished through
 * public.finalize_refund_execution, both as service_role, as the app calls them.
 * Payouts are written as the database owner (the app cannot create them after M570).
 *
 * NG sale 100,000: Waaiio 3% = 3,000, Paystack 1,600, merchant 95,400.
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the payout figures tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
const pool = new pg.Pool({ connectionString: url, max: 6 });
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
const owner = randomUUID();

afterAll(async () => { await pool.end(); });
beforeAll(async () => {
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${owner}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}', 'Figures', 'Owner', 'figures-${owner}@test.local') ON CONFLICT DO NOTHING;`);
});

/** Week starts (UTC) and a time inside a week. */
const WEEK = { 1: '2026-11-02', 2: '2026-11-09', 3: '2026-11-16', 4: '2026-11-23' } as const;
const at = (week: 1 | 2 | 3 | 4, day: number, time = '10:00:00') =>
  new Date(Date.parse(`${WEEK[week]}T${time}Z`) + day * 86400000).toISOString();
const weekEnd = (week: 1 | 2 | 3 | 4) => new Date(Date.parse(`${WEEK[week]}T00:00:00Z`) + 7 * 86400000).toISOString();

async function shop(o: { country?: string; mode?: string } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, 'Figures shop', 'figures-' || $1::text, '1 St', 'Lagos', '+2348000000571', 'active', 'free', $3, $4)`,
  [id, owner, o.country ?? 'NG', o.mode ?? 'platform_managed']);
  return id;
}

type Sale = { id: string; shop: string; amount: number; currency: string };
/** A paid sale. Its fee row decides custody: direct=false is Waaiio-held; noFee leaves the payment with no fee row (a late payment). */
async function sale(shopId: string, o: { amount?: number; at?: string; direct?: boolean; currency?: string; gw?: number; waived?: boolean; noFee?: boolean } = {}): Promise<Sale> {
  const id = randomUUID();
  const amount = o.amount ?? 100000, currency = o.currency ?? 'NGN', when = o.at ?? at(1, 1);
  const gw = o.gw ?? (currency === 'NGN' ? 1600 : 0);
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, gateway_fee)
    VALUES ($1::uuid, $2, $3, $4, 'paystack', 'fig-' || $1::text, 'success', $5, $5, $6)`, [id, shopId, amount, currency, when, gw]);
  if (!o.noFee) {
    await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
      VALUES ($1, $2, $3, $4, 3, 0, $5, $6, $7, 'free', $8)`, [shopId, id, o.direct ?? false, amount, Math.round(amount * 3) / 100, gw, o.waived ?? false, when]);
  }
  return { id, shop: shopId, amount, currency };
}

/** A payout row for [from, to), written as the database owner. */
async function payout(shopId: string, o: { status: string; net: number; from?: string; to?: string; method?: string | null; currency?: string }): Promise<string> {
  const from = o.from ?? `${WEEK[1]}T00:00:00Z`, to = o.to ?? weekEnd(1);
  const [p] = await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency, transfer_method)
    VALUES ($1, ($2::timestamptz AT TIME ZONE 'UTC')::date, (($3::timestamptz AT TIME ZONE 'UTC')::date - 1), $2, $3, $4, 0, $4, $5, $6, $7) RETURNING id`,
  [shopId, from, to, o.net, o.status, o.currency ?? 'NGN', o.method ?? null]);
  return p.id;
}

/** Older records (from before M500's provenance guard), written as the database owner. */
async function legacy(sql: string, values: unknown[] = []) {
  await q('ALTER TABLE public.platform_fees DISABLE TRIGGER guard_accounting_fee_provenance');
  try { await q(sql, values); } finally { await q('ALTER TABLE public.platform_fees ENABLE TRIGGER guard_accounting_fee_provenance'); }
}

async function asService<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(text, values);
    await c.query('COMMIT');
    return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

/** A refund sent to the provider through the app's claim (the stop runs here). */
async function send(s: Sale, amount: number): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
    VALUES ($1::uuid, $2, $3, $4, 'pending', 'paystack', $5, $6)`, [id, s.id, s.shop, amount, amount >= s.amount ? 'full' : 'partial', owner]);
  const [c] = await asService<{ claimed: boolean }>('SELECT claimed FROM public.claim_refund_dispatch($1)', [id]);
  expect(c.claimed).toBe(true);
  return id;
}
/** The provider confirmed it; the app finalizes it (line written, hold-back ends). */
async function finish(refundId: string) {
  await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized', gateway_refund_reference = 'rf-' || id::text WHERE id = $1`, [refundId]);
  const [r] = await asService<{ r: { finalized: boolean } }>('SELECT public.finalize_refund_execution($1) AS r', [refundId]);
  expect(r.r.finalized).toBe(true);
}
/** A refund finished without passing through the claim (no stop), for figure-only cases. */
async function settled(s: Sale, amount: number) {
  const id = randomUUID();
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at, gateway_refund_reference)
    VALUES ($1::uuid, $2, $3, $4, 'provider_success_unfinalized', 'paystack', 'partial', $5, now(), 'rf-' || $1::text)`, [id, s.id, s.shop, amount, owner]);
  await asService('SELECT public.finalize_refund_execution($1)', [id]);
}

type Figures = { owed_now: number; hold_back: number; owed_at_week_end?: number; owed_now_without_payout?: number; payable?: number; refused?: string };
async function figures(shopId: string, payoutId: string | null = null, currency = 'NGN'): Promise<Figures> {
  const [r] = await asService<{ f: Figures }>('SELECT public.svc_payout_figures($1, $2, $3) AS f', [shopId, currency, payoutId]);
  return r.f;
}
async function row(payoutId: string) {
  const [r] = await q(`SELECT status, net_amount, (to_jsonb(b) ->> 'stopped_by_refund_id') AS stopped_by FROM public.business_payouts b WHERE id = $1`, [payoutId]);
  return r as { status: string; net_amount: number; stopped_by: string | null };
}
async function stops(payoutId: string) {
  return q(`SELECT actor_id, details FROM public.admin_audit_logs WHERE entity_id = $1 AND action = 'payout_stopped_by_refund' ORDER BY created_at`, [payoutId]);
}

describe('AT-08, AT-09 figures over dates (F21, F22, B8, A13)', () => {
  it('F21: a Lagos Monday 00:30 sale refunded in full after a paid payout is taken once, whichever way the week is cut', async () => {
    for (const [from, to] of [['2026-11-08T23:00:00Z', '2026-11-15T23:00:00Z'], ['2026-11-09T00:00:00Z', '2026-11-16T00:00:00Z']]) {
      const sh = await shop();
      const s = await sale(sh, { at: '2026-11-08T23:30:00Z' }); // Monday 9 November, 00:30 in Lagos
      await payout(sh, { status: 'paid', net: 95400, from, to });
      await settled(s, 100000);
      expect((await figures(sh)).owed_now).toBe(-97000);
    }
  });

  it('F22, B8: a payout covers finished weeks only and never more than owed now', async () => {
    const sh = await shop();
    const a = await sale(sh, { at: at(1, 1) });
    const b = await sale(sh, { at: at(2, 1) });
    const p = await payout(sh, { status: 'pending', net: 95400 });
    expect(await figures(sh, p)).toMatchObject({ owed_at_week_end: 95400, owed_now_without_payout: 190800, payable: 95400 });
    await settled(b, 100000); // the next week's sale is refunded in full: owed now without P is 95,400 - 1,600
    expect(await figures(sh, p)).toMatchObject({ owed_at_week_end: 95400, owed_now_without_payout: 93800, payable: 93800 });
    expect(a.amount).toBe(100000);
  });

  it('A13: two open weeks; a 1,000 refund of a week-2 sale leaves week 1 alone and stops week 2, rebuilt later at 94,430', async () => {
    const sh = await shop();
    await sale(sh, { at: at(1, 1) });
    const s2 = await sale(sh, { at: at(2, 1) });
    const w1 = await payout(sh, { status: 'pending', net: 95400 });
    const w2 = await payout(sh, { status: 'pending', net: 95400, from: `${WEEK[2]}T00:00:00Z`, to: weekEnd(2) });
    const r = await send(s2, 1000);
    expect(await row(w1)).toMatchObject({ status: 'pending', stopped_by: null });
    expect(await row(w2)).toMatchObject({ status: 'rejected', stopped_by: r });
    expect((await figures(sh, w1)).payable).toBe(95400);
    await finish(r);
    expect((await figures(sh)).owed_now).toBe(94430); // 100,000 - 1,000 - 2,970 - 1,600 for week 2
  });
});

/** Two sales of 100,000 in week 1 and one payout of 190,800 for that week. */
async function twoSales(status: string | null, method: string | null = null) {
  const sh = await shop();
  const a = await sale(sh, { at: at(1, 1) });
  const b = await sale(sh, { at: at(1, 2) });
  const p = status ? await payout(sh, { status, net: 190800, method }) : null;
  return { sh, a, b, p };
}

describe('AT-15a a refund meets an open payout (§2.4)', () => {
  it('no payout yet: the next payout is right (152,000 after 40,000 back; 93,800 after a full refund)', async () => {
    const one = await twoSales(null);
    await finish(await send(one.a, 40000));
    expect((await figures(one.sh)).owed_now).toBe(152000);
    const two = await twoSales(null);
    await finish(await send(two.a, 100000));
    expect((await figures(two.sh)).owed_now).toBe(93800);
  });

  for (const [status, method] of [['pending', null], ['held', null], ['approved', null]] as const) {
    it(`${status}${status === 'approved' ? ' with no method' : ''}: stopped at sending (rejected, marked, one audit row); hold-back until it finishes; then 152,000`, async () => {
      const { sh, a, p } = await twoSales(status, method);
      expect((await figures(sh)).hold_back).toBe(0);
      const r = await send(a, 40000);
      expect(await row(p!)).toMatchObject({ status: 'rejected', stopped_by: r });
      const audit = await stops(p!);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor_id: owner, details: { refund_id: r, old_status: status, old_amount: 190800, currency: 'NGN' } });
      expect((await figures(sh)).hold_back).toBe(40000);
      await finish(r);
      expect(await figures(sh)).toMatchObject({ hold_back: 0, owed_now: 152000 });
    });
  }

  it('a full refund of one sale stops the payout; finished, the shop is owed 93,800', async () => {
    const { sh, a, p } = await twoSales('pending');
    const r = await send(a, 100000);
    expect(await row(p!)).toMatchObject({ status: 'rejected', stopped_by: r });
    await finish(r);
    expect((await figures(sh)).owed_now).toBe(93800);
  });

  it('unfinished at Paystack: stopped at sending and held back; if the refund fails the shop is owed 190,800 again', async () => {
    const { sh, a, p } = await twoSales('pending');
    const r = await send(a, 40000);
    await q(`UPDATE public.refunds SET status = 'provider_pending' WHERE id = $1`, [r]);
    expect(await row(p!)).toMatchObject({ status: 'rejected', stopped_by: r });
    expect(await figures(sh)).toMatchObject({ hold_back: 40000, owed_now: 150800 });
    await q(`UPDATE public.refunds SET status = 'failed' WHERE id = $1`, [r]);
    expect(await figures(sh)).toMatchObject({ hold_back: 0, owed_now: 190800 });
  });

  it('approved for a manual bank transfer: not stopped; confirming it is then refused because it is more than owed now', async () => {
    const { a, p } = await twoSales('approved', 'manual_bank');
    const r = await send(a, 40000);
    expect(await row(p!)).toMatchObject({ status: 'approved', stopped_by: null });
    expect(await stops(p!)).toEqual([]);
    await expect(asService('SELECT * FROM public.confirm_manual_settlement($1, $2, true, $3)', [p, 'BANK-1', owner]))
      .rejects.toThrow(/payout_exceeds_owed_now/);
    expect(r).toBeTruthy();
  });

  for (const status of ['processing', 'review_required', 'paid', 'rejected', 'failed']) {
    it(`${status}: left as it is; the refund is taken from later payouts`, async () => {
      const { sh, a, p } = await twoSales(status);
      await finish(await send(a, 40000));
      expect(await row(p!)).toMatchObject({ status, stopped_by: null });
      expect(await stops(p!)).toEqual([]);
      const counted = ['processing', 'review_required', 'paid'].includes(status);
      expect((await figures(sh)).owed_now).toBe(counted ? -38800 : 152000);
    });
  }

  it('accounting hold: pending and held payouts are stopped, an approved one is left (the hold guard refuses it)', async () => {
    const sh = await shop();
    const a = await sale(sh, { at: at(1, 1) });
    const pending = await payout(sh, { status: 'pending', net: 1000 });
    const held = await payout(sh, { status: 'held', net: 1000, from: `${WEEK[2]}T00:00:00Z`, to: weekEnd(2) });
    const approved = await payout(sh, { status: 'approved', net: 1000, from: `${WEEK[3]}T00:00:00Z`, to: weekEnd(3) });
    await q(`INSERT INTO public.merchant_accounting_holds (business_id, evidence_sha256) VALUES ($1, repeat('a', 64))`, [sh]);
    expect((await figures(sh)).refused).toBe('accounting_hold');
    const r = await send(a, 40000);
    expect(await row(pending)).toMatchObject({ status: 'rejected', stopped_by: r });
    expect(await row(held)).toMatchObject({ status: 'rejected', stopped_by: r });
    expect(await row(approved)).toMatchObject({ status: 'approved', stopped_by: null });
    expect((await stops(held))[0].details).toMatchObject({ old_status: 'held', cause: 'figures_refused:accounting_hold' });
  });

  it('connected, own-key and split sales (direct fee row): their refund stops nothing and holds nothing back', async () => {
    const sh = await shop();
    const direct = await sale(sh, { at: at(1, 1), direct: true });
    await sale(sh, { at: at(1, 2) });
    const p = await payout(sh, { status: 'pending', net: 95400 });
    await send(direct, 100000);
    expect(await row(p)).toMatchObject({ status: 'pending', stopped_by: null });
    expect(await figures(sh)).toMatchObject({ hold_back: 0, owed_now: 0 });
  });
});

describe('CTO-12: Waaiio-held is decided by the sale\'s own fee row', () => {
  it('a paid payment with no fee row (a late payment) is in no figure; its refund stops no payout and adds no hold-back', async () => {
    const sh = await shop();
    await sale(sh, { at: at(1, 1) });
    const late = await sale(sh, { at: at(1, 2), noFee: true });
    const p = await payout(sh, { status: 'pending', net: 95400 });
    expect(await figures(sh, p)).toMatchObject({ owed_now: 0, owed_now_without_payout: 95400, payable: 95400 });
    await send(late, 100000);
    expect(await row(p)).toMatchObject({ status: 'pending', stopped_by: null });
    expect(await figures(sh)).toMatchObject({ hold_back: 0, owed_now: 0 });
  });
});

describe('AT-17 refusals, each with its reason (F29, N7)', () => {
  it('accounting hold, or enrolled payments after it ends: accounting_hold', async () => {
    const sh = await shop();
    await sale(sh);
    await q(`INSERT INTO public.merchant_accounting_holds (business_id, evidence_sha256) VALUES ($1, repeat('b', 64))`, [sh]);
    expect(await figures(sh)).toEqual({ refused: 'accounting_hold' });
    const s2 = await shop();
    const enrolled = await sale(s2);
    await q(`INSERT INTO public.merchant_accounting_holds (business_id, evidence_sha256, active) VALUES ($1, repeat('c', 64), false)`, [s2]);
    await q(`INSERT INTO public.legacy_refund_accounting_membership (payment_id, business_id, payment_amount, evidence_sha256) VALUES ($1, $2, 100000, repeat('d', 64))`, [enrolled.id, s2]);
    expect(await figures(s2)).toEqual({ refused: 'accounting_hold' });
  });

  it('old records: held fee row with no payment, fee row of unknown custody, payout with no currency, fee row on another shop\'s payment', async () => {
    const noPayment = await shop();
    await legacy(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, tier)
      VALUES ($1, NULL, false, 1000, 3, 0, 30, 0, 'free')`, [noPayment]);
    const unknown = await shop();
    await sale(unknown);
    await legacy(`UPDATE public.platform_fees SET is_direct_transfer = NULL WHERE business_id = $1`, [unknown]);
    const noCurrency = await shop();
    await sale(noCurrency);
    await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status)
      VALUES ($1, '2026-10-01', '2026-10-07', 1, 0, 1, 'rejected')`, [noCurrency]);
    const other = await shop();
    const theirs = await sale(await shop(), { noFee: true });
    await legacy(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, tier)
      VALUES ($1, $2, false, 1000, 3, 0, 30, 0, 'free')`, [other, theirs.id]);
    for (const sh of [noPayment, unknown, noCurrency, other]) expect(await figures(sh)).toEqual({ refused: 'old_records' });
  });

  it('a held sale with a payment currency that is not valid: currency_review', async () => {
    const sh = await shop();
    const s = await sale(sh, { currency: 'ngn', noFee: true });
    await legacy(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, tier)
      VALUES ($1, $2, false, 100000, 3, 0, 3000, 0, 'free')`, [sh, s.id]);
    expect(await figures(sh)).toEqual({ refused: 'currency_review' });
  });

  it('a refused shop: claim returns no payout, the manual approve and release say why, confirm refuses', async () => {
    const sh = await shop();
    await sale(sh);
    const pending = await payout(sh, { status: 'pending', net: 1000 });
    const held = await payout(sh, { status: 'held', net: 1000, from: `${WEEK[2]}T00:00:00Z`, to: weekEnd(2) });
    const manual = await payout(sh, { status: 'approved', net: 1000, method: 'manual_bank', from: `${WEEK[3]}T00:00:00Z`, to: weekEnd(3) });
    await legacy(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, tier)
      VALUES ($1, NULL, false, 10, 3, 0, 0.3, 0, 'free')`, [sh]);
    expect(await asService(`SELECT * FROM public.claim_payout_for_transfer($1, 'paystack_transfer', NULL)`, [pending])).toEqual([]);
    expect((await asService<{ r: unknown }>('SELECT public.svc_approve_manual_payout($1, $2) AS r', [pending, owner]))[0].r)
      .toEqual({ status: 'refused', reason: 'old_records' });
    expect((await asService<{ r: unknown }>('SELECT public.svc_release_held_payout($1) AS r', [held]))[0].r)
      .toEqual({ status: 'refused', reason: 'old_records' });
    await expect(asService(`SELECT * FROM public.confirm_manual_settlement($1, 'BANK-2', true, $2)`, [manual, owner]))
      .rejects.toThrow(/currency_reconciliation_required:fees|payout_figures_refused: old_records/);
    expect(await row(pending)).toMatchObject({ status: 'pending', stopped_by: null });
  });

  /** A pending payout and an approved manual-bank payout for later claim and confirm attempts. */
  async function claimable(sh: string) {
    const pending = await payout(sh, { status: 'pending', net: 1000 });
    const manual = await payout(sh, { status: 'approved', net: 1000, method: 'manual_bank', from: `${WEEK[2]}T00:00:00Z`, to: weekEnd(2) });
    await q("UPDATE businesses SET verification_level='basic' WHERE id=$1", [sh]);
    const [account] = await q("INSERT INTO payout_accounts(business_id,gateway,is_active,verified_at,country_code,bank_code,account_number,account_name) VALUES($1,'paystack',true,now(),'NG','TEST','0000000000','Fixture') RETURNING id", [sh]);
    await q('UPDATE business_payouts SET payout_account_id=$1 WHERE id=$2', [account.id,pending]);
    return { pending, manual };
  }

  it('a deferred refund exception: deferred_refunds; claim returns no payout and confirm refuses with that reason (an accounting hold is left to the hold guard)', async () => {
    const sh = await shop();
    const s = await sale(sh);
    const { pending, manual } = await claimable(sh);
    // An ended hold whose enrolled payment's refund was settled through the exception path.
    const refund = randomUUID();
    await q(`INSERT INTO public.merchant_accounting_holds (business_id, evidence_sha256, active) VALUES ($1, repeat('e', 64), false)`, [sh]);
    await q(`INSERT INTO public.legacy_refund_accounting_membership (payment_id, business_id, payment_amount, evidence_sha256) VALUES ($1, $2, 100000, repeat('f', 64))`, [s.id, sh]);
    await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at)
      VALUES ($1, $2, $3, 1000, 'success', 'paystack', 'partial', $4, now())`, [refund, s.id, sh, owner]);
    await q(`INSERT INTO public.refund_accounting_exceptions (refund_id, payment_id, business_id, amount, currency, provider_evidence, membership_evidence_sha256, hold_epoch)
      VALUES ($1, $2, $3, 1000, 'NGN', '{}'::jsonb, repeat('f', 64), 1)`, [refund, s.id, sh]);
    expect(await figures(sh)).toEqual({ refused: 'deferred_refunds' });
    expect(await asService(`SELECT * FROM public.claim_payout_for_transfer($1, 'paystack_transfer', NULL)`, [pending])).toEqual([]);
    await expect(asService(`SELECT * FROM public.confirm_manual_settlement($1, 'BANK-3', true, $2)`, [manual, owner]))
      .rejects.toThrow(/payout_figures_refused: deferred_refunds/);
    expect(await row(pending)).toMatchObject({ status: 'pending', stopped_by: null });
    expect(await row(manual)).toMatchObject({ status: 'approved', stopped_by: null });

    // For comparison, an active accounting hold is left to the existing hold guard (as before M571).
    const held = await shop();
    await sale(held);
    const h = await claimable(held);
    await q(`INSERT INTO public.merchant_accounting_holds (business_id, evidence_sha256) VALUES ($1, repeat('9', 64))`, [held]);
    expect(await figures(held)).toEqual({ refused: 'accounting_hold' });
    // The hold guard forbids a claim token on a held shop's payout, and any approved payout becoming paid.
    await expect(asService(`SELECT * FROM public.claim_payout_for_transfer($1, 'paystack_transfer', NULL)`, [h.pending]))
      .rejects.toThrow(/^merchant_accounting_prior_authority_mismatch$/);
    await expect(asService(`SELECT * FROM public.confirm_manual_settlement($1, 'BANK-5', true, $2)`, [h.manual, owner]))
      .rejects.toThrow(/^merchant_accounting_held$/);
  });

  it('a settlement line with no currency: old_records; claim returns no payout and confirm refuses', async () => {
    const sh = await shop();
    await sale(sh);
    const { pending, manual } = await claimable(sh);
    const old = await payout(sh, { status: 'rejected', net: 1, from: `${WEEK[3]}T00:00:00Z`, to: weekEnd(3) });
    // An older line from before currencies were required (M500's provenance guard refuses it today).
    await q('ALTER TABLE public.payout_adjustments DISABLE TRIGGER guard_accounting_adjustment_provenance');
    try {
      await q(`INSERT INTO public.payout_adjustments (business_id, payout_id, amount, reason, currency) VALUES ($1, $2, -1, 'older line', NULL)`, [sh, old]);
    } finally { await q('ALTER TABLE public.payout_adjustments ENABLE TRIGGER guard_accounting_adjustment_provenance'); }
    expect(await figures(sh)).toEqual({ refused: 'old_records' });
    expect(await asService(`SELECT * FROM public.claim_payout_for_transfer($1, 'paystack_transfer', NULL)`, [pending])).toEqual([]);
    await expect(asService(`SELECT * FROM public.confirm_manual_settlement($1, 'BANK-4', true, $2)`, [manual, owner]))
      .rejects.toThrow(/currency_reconciliation_required:adjustments|payout_figures_refused: old_records/);
    expect(await row(pending)).toMatchObject({ status: 'pending', stopped_by: null });
  });

});

describe('AT-22a debt over weeks (F60, A11)', () => {
  it('paid 95,400, then a full refund: owed -97,000; then 95,400 of sales: -1,600; then another: 93,800', async () => {
    const sh = await shop();
    const s = await sale(sh, { at: at(1, 1) });
    await payout(sh, { status: 'paid', net: 95400 });
    await settled(s, 100000);
    expect((await figures(sh)).owed_now).toBe(-97000);
    await sale(sh, { at: at(2, 1) });
    expect((await figures(sh)).owed_now).toBe(-1600);
    await sale(sh, { at: at(3, 1) });
    expect((await figures(sh)).owed_now).toBe(93800);
  });

  it('A11: owing 1,600, a 40,000 refund made by an admin deepens the debt to -40,400', async () => {
    const sh = await shop();
    const s = await sale(sh, { at: at(1, 1) });
    await payout(sh, { status: 'paid', net: 95400 });
    await settled(s, 100000);
    const s2 = await sale(sh, { at: at(2, 1) });
    await settled(s2, 40000);
    expect((await figures(sh)).owed_now).toBe(-40400);
  });
});

describe('AT-36a custody per sale (F66)', () => {
  it('sales made on split are never counted, even after the shop switches back; a shop now on split is still figured for its held sales', async () => {
    const sh = await shop();
    await sale(sh, { at: at(1, 1) });
    await sale(sh, { at: at(1, 2), direct: true });
    expect((await figures(sh)).owed_now).toBe(95400);
    for (const mode of ['split', 'platform_managed']) {
      await q('UPDATE public.businesses SET payout_mode = $2 WHERE id = $1', [sh, mode]);
      expect((await figures(sh)).owed_now).toBe(95400);
    }
  });
});

describe('the refund itself', () => {
  it('no stop failed in any case above (a stop that fails would be recorded, never fail the refund)', async () => {
    expect(await q(`SELECT count(*)::int AS n FROM public.admin_audit_logs WHERE action = 'payout_stop_failed'`)).toEqual([{ n: 0 }]);
  });
});
