/**
 * Refund fix harness world: one shop per case, the app's real refund routes and
 * SQL on a disposable replayed database, synthetic providers (fetch stub).
 * Each test file declares the module mocks (vi.mock is hoisted per file) and
 * points them at `h`.
 *
 * From M570 the app cannot create payouts, so "paid" payouts are written here
 * as the database owner. Settlement lines do not depend on payouts.
 *
 * From refund fix PR 5 a shop's refund that would leave it owing waits for an
 * admin. A world made with `approveWaiting: true` has such a refund approved
 * by an admin through the real decision function (step-up consumed in the
 * database) and sent at once, as the approve route does (r7: "the harness
 * approves it"), so the money outcome of each case is unchanged.
 */
import { vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import pg from 'pg';
import { createPgSupabase } from '../helpers/pg-supabase';

type Row = Record<string, any>;

export const h: Row = { service: null, auth: null, owner: null, provider: {} as Row, calls: [] as string[] };

export const WEEK: Record<number, string> = { 1: '2026-11-02', 2: '2026-11-09', 3: '2026-11-16', 4: '2026-11-23', 5: '2026-11-30' };
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
export const day = (week: number, dow: number, time = '10:00:00') => addDays(WEEK[week], dow) + 'T' + time + 'Z';

/** Synthetic Paystack and Stripe: refunds answer as `h.provider.refund` says (default: done). */
export function fetchStub() {
  return vi.fn(async (input: unknown, init: Row = {}) => {
    const u = new URL(String(input));
    h.calls.push((init.method || 'GET').toUpperCase() + ' ' + u.host + u.pathname);
    const ok = (b: unknown, status = 200) => ({ ok: status < 400, status, json: async () => b, text: async () => JSON.stringify(b), headers: new Headers() });
    if (u.host === 'api.paystack.co') {
      if (u.pathname === '/refund') {
        // The amount each refund asked the provider for (kobo; null when none was sent), F54.
        ((h.sentAmounts ??= []) as unknown[]).push(JSON.parse(String(init.body ?? '{}')).amount ?? null);
        return ok({ status: true, data: { id: 'psr_' + randomUUID().slice(0, 8), status: h.provider.refund ?? 'processed' } });
      }
      if (u.pathname.startsWith('/refund/')) {
        const id = u.pathname.slice(8);
        // A per-refund answer (refundQueryById) wins over the one for all refunds.
        return ok({ status: true, data: { id, status: (h.provider.refundQueryById as Row | undefined)?.[id] ?? h.provider.refundQuery ?? 'processed' } });
      }
    }
    if (u.host === 'api.stripe.com') {
      if (u.pathname.startsWith('/v1/payment_intents/')) {
        const id = u.pathname.slice('/v1/payment_intents/'.length);
        const proof = (h.provider.paymentIntents as Row | undefined)?.[id];
        if (!proof) throw new Error('missing synthetic payment intent');
        return ok(proof);
      }
      if (u.pathname === '/v1/refunds') {
        // The idempotency key each Stripe refund request carried (refund fix PR 7a: a resumed send reuses it).
        ((h.idempotencyKeys ??= []) as unknown[]).push(((init.headers ?? {}) as Row)['Idempotency-Key'] ?? null);
        const body = new URLSearchParams(init.body as string);
        const paymentIntent = body.get('payment_intent');
        const proof = (h.provider.paymentIntents as Row | undefined)?.[String(paymentIntent)];
        return ok({ id: 're_' + randomUUID().slice(0, 8), status: h.provider.refund ?? 'succeeded', object: 'refund',
          payment_intent: paymentIntent, currency: proof?.currency, amount: Number(body.get('amount')) });
      }
      if (u.pathname.startsWith('/v1/refunds/')) return ok({ id: 're_q', status: 'succeeded' });
    }
    throw new Error('unexpected network call ' + u.host + u.pathname);
  });
}

/**
 * Supabase's hosted default privileges on tables that the replay creates before
 * the oracle switches them on (production has them). Where M570 to M573 are
 * installed, their grant changes are applied again afterwards, as production
 * applies them on top of the hosted grants.
 */
export async function hostedGrants(pool: pg.Pool) {
  await pool.query(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO service_role;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO service_role;`);
  const [m570] = (await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.payout_adjustments'::regclass
    AND attname = 'refund_id' AND NOT attisdropped) AS present`)).rows;
  if (m570.present) {
    await pool.query(`REVOKE ALL ON public.payout_adjustments FROM service_role;
      GRANT SELECT ON public.payout_adjustments TO service_role;
      GRANT UPDATE (applied_to_payout_id) ON public.payout_adjustments TO service_role;
      REVOKE INSERT ON public.business_payouts FROM service_role;`);
  }
  // M571: service_role updates payouts on the earlier columns only, never the marks.
  const [m571] = (await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.business_payouts'::regclass
    AND attname = 'stopped_by_refund_id' AND NOT attisdropped) AS present`)).rows;
  if (m571.present) {
    await pool.query(`DO $g$ DECLARE v text; BEGIN
      SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO v FROM pg_attribute
       WHERE attrelid = 'public.business_payouts'::regclass AND attnum > 0 AND NOT attisdropped
         AND attname NOT IN ('stopped_by_refund_id', 'hold_reason', 'stopped_by_outside_event_id', 'one_sum', 'decision_step_up_id',
                             'withheld_at', 'withheld_by', 'released_at', 'released_by');
      REVOKE UPDATE ON public.business_payouts FROM service_role;
      EXECUTE format('GRANT UPDATE (%s) ON public.business_payouts TO service_role', v);
    END $g$;`);
  }
  // M572: outside refund events are written only by functions.
  const [m572] = (await pool.query(`SELECT to_regclass('public.outside_refund_events') IS NOT NULL AS present`)).rows;
  if (m572.present) {
    await pool.query(`REVOKE ALL ON public.outside_refund_events FROM PUBLIC, anon, authenticated, service_role;
      GRANT SELECT ON public.outside_refund_events TO service_role;`);
  }
  // M573: refund approval columns, write-offs, approvers and email marks are written only by functions.
  const [m573] = (await pool.query(`SELECT to_regclass('public.debt_write_offs') IS NOT NULL AS present`)).rows;
  if (m573.present) {
    await pool.query(`REVOKE ALL ON public.platform_owner_approvers, public.debt_write_offs, public.payout_email_marks
        FROM PUBLIC, anon, authenticated, service_role;
      GRANT SELECT ON public.platform_owner_approvers, public.debt_write_offs, public.payout_email_marks TO service_role;
      DO $g$ DECLARE v text; BEGIN
        SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO v FROM pg_attribute
         WHERE attrelid = 'public.refunds'::regclass AND attnum > 0 AND NOT attisdropped
           AND attname NOT IN ('approved_at', 'approved_by', 'decision_step_up_id', 'accepted_at', 'checked_at', 'debt_rechecked_at', 'recovery_dispatch_token'); -- Authority-only columns (M581, M673)
        REVOKE INSERT, UPDATE ON public.refunds FROM service_role;
        EXECUTE format('GRANT INSERT (%s), UPDATE (%s) ON public.refunds TO service_role', v, v);
      END $g$;`);
  }
}

export type Sale ={ id: string; amount: number; gw: number; fee: number; pct: number; taxed: boolean; currency: string; label: string };

export class World {
  biz = randomUUID(); owner = randomUUID();
  log: string[] = [];
  payments: Sale[] = [];
  /** Shop refunds the harness approved because they waited (refund fix PR 5), each with whether its sale had been paid out. */
  approvals: { label: string; amount: number; paidOut: boolean }[] = [];
  constructor(public pool: pg.Pool, public opt: Row = {}) {}
  q = async (sql: string, a: unknown[] = []) => (await this.pool.query(sql, a)).rows as Row[];

  async init(name: string) {
    await this.q('INSERT INTO auth.users(id,email) VALUES($1,$2)', [this.owner, this.owner + '@test.local']);
    await this.q('INSERT INTO public.profiles(id,email) VALUES($1,$2) ON CONFLICT (id) DO NOTHING', [this.owner, this.owner + '@test.local']);
    const cc = this.opt.country ?? 'NG';
    await this.q(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,status,wa_method,country_code,timezone,payout_mode,verification_level,payout_limit_monthly,custom_fee_percentage,custom_fee_flat,created_at)
      VALUES($1::uuid,$2,$3,'s-'||$1::text,'x','x','0','active','transfer',$4,$5,'platform_managed','full',999999999,3,0,'2026-01-01')`,
      [this.biz, this.owner, name.slice(0, 80), cc, cc === 'US' ? 'America/New_York' : 'Africa/Lagos']);
    h.service = createPgSupabase(this.pool);
    h.auth = { ...createPgSupabase(this.pool), auth: { getUser: async () => ({ data: { user: { id: this.owner } }, error: null }) } };
    h.owner = this.owner; h.provider = {}; h.calls.length = 0;
  }

  /** A paid booking (or taxed order) and its fee row, recorded by the app's own recordPlatformFee. */
  async pay(o: Row = {}): Promise<Sale> {
    const us = this.opt.country === 'US';
    const amount = o.amount ?? 100000, gateway = us ? 'stripe' : 'paystack', currency = us ? 'USD' : 'NGN', at = o.at ?? day(1, 2);
    const gw = o.gw ?? (gateway === 'paystack' ? Math.min(2000, amount * 0.015 + 100) : 0);
    let id = randomUUID(); let booking: string | undefined; let order: string | undefined;
    const meta = { payment_origin: 'platform' };
    if (o.taxed) {
      order = randomUUID();
      const unit = Math.round(amount * 100 * 0.8);
      const [quote] = await this.q('SELECT public.calculate_merchant_tax_quote_980($1,$2,$3,0) AS s', [JSON.stringify({ enabled: true, label: 'VAT', rateBps: 2500, priceMode: 'exclusive' }), currency,
        JSON.stringify([{ id: 'item', description: 'x', quantity: 1, unitAmount: unit, lineDiscountAmount: 0, tax: { treatment: 'inherit' } }])]);
      await this.q("INSERT INTO public.orders(id,reference_code,business_id,user_id,status,total_amount,tax_snapshot) VALUES($1::uuid,'O'||left($1::text,8),$2,$3,'confirmed',$4,$5)", [order, this.biz, this.owner, amount, JSON.stringify(quote.s)]);
      const { data, error } = await h.service.rpc('reserve_merchant_tax_payment_980', { p_payment: { business_id: this.biz, order_id: order, amount, currency, gateway, gateway_reference: 'ref_' + order, metadata: meta } });
      if (error) throw new Error(error.message);
      id = data.payment.id;
      const b = await h.service.rpc('bind_merchant_tax_fee_980', { p_payment_id: id }); if (b.error) throw new Error(b.error.message);
      await this.q("UPDATE public.payments SET provider_init_state='dispatched' WHERE id=$1", [id]);
      await this.q("UPDATE public.payments SET status='success',gateway_fee=$2 WHERE id=$1", [id, gw]);
    } else {
      booking = randomUUID();
      await this.q("INSERT INTO public.bookings(id,reference_code,business_id,user_id,date,time,party_size,status,deposit_status,deposit_amount,total_amount) VALUES($1::uuid,'B'||left($1::text,8),$2,$3,'2026-12-20','10:00',1,'confirmed','paid',$4,$4)", [booking, this.biz, this.owner, amount]);
      await this.q("INSERT INTO public.payments(id,business_id,booking_id,user_id,amount,currency,gateway,gateway_reference,status,metadata,gateway_fee,created_at,paid_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'success',$9,$10,$11,$11)",
        [id, this.biz, booking, this.owner, amount, currency, gateway, (us ? 'pi_' : 'ref_') + id, JSON.stringify(meta), gw, at]);
    }
    const { recordPlatformFee } = await import('@/lib/payments/process-success');
    await recordPlatformFee(h.service, { paymentId: id, bookingId: booking, orderId: order, businessId: this.biz, paymentAmount: amount, gatewayFee: gw, paymentRouting: 'platform', providerSplit: false });
    await this.q('UPDATE public.platform_fees SET created_at=$2 WHERE payment_id=$1', [id, at]);
    const [fee] = await this.q('SELECT * FROM public.platform_fees WHERE payment_id=$1', [id]);
    if (!fee || fee.is_direct_transfer !== false) throw new Error('expected a Waaiio-held fee row');
    const s: Sale = { id, amount, gw: Number(fee.gateway_fee), fee: Number(fee.fee_total), pct: Number(fee.fee_percentage), taxed: !!o.taxed, currency, label: o.label ?? 'A' };
    this.payments.push(s); return s;
  }

  /** An admin approves a waiting refund (the real function, a real step-up), then it is sent at once. */
  async approveWaitingRefund(refundId: string): Promise<Row> {
    const admin = '00000000-0000-0000-0000-0000000000a5', session = 'harness-approval';
    await this.q(`ALTER TABLE auth.users DISABLE TRIGGER ALL; INSERT INTO auth.users (id) VALUES ('${admin}') ON CONFLICT DO NOTHING;
      ALTER TABLE auth.users ENABLE TRIGGER ALL;
      INSERT INTO public.profiles (id, email) VALUES ('${admin}', 'harness-admin@test.local') ON CONFLICT DO NOTHING;`);
    const [r] = await this.q('SELECT amount FROM public.refunds WHERE id=$1', [refundId]);
    // The canonical text the database builds for an approval (M573 decide_waiting_refund).
    const canonical = `{"amount":${JSON.stringify(Number(r.amount).toFixed(2))},"decision":"approve","reason":"Harness approval"}`;
    const [g] = await this.q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
      VALUES ($1, $2, 'refund_debt_approve', $3, $4, now(), now() + interval '5 minutes') RETURNING id`,
      [admin, session, refundId, createHash('sha256').update(canonical, 'utf8').digest('hex')]);
    const { error } = await h.service.rpc('svc_decide_waiting_refund', {
      p_refund_id: refundId, p_admin_id: admin, p_session_id: session, p_step_up_id: g.id, p_decision: 'approve', p_reason: 'Harness approval',
    });
    if (error) throw new Error(`harness approval failed: ${error.message}`);
    const { dispatchApprovedRefund } = await import('@/lib/payments/refund-handler');
    return dispatchApprovedRefund(refundId);
  }

  /** The merchant (dashboard) or admin refund route, as the app calls it. */
  async refund(p: Sale, amount: number, via: 'dashboard' | 'admin' = 'dashboard'): Promise<Row> {
    const body: Row = { paymentId: p.id, businessId: this.biz, amount, reason: 'test', stepUpId: 'su' };
    if (p.taxed) {
      const [pr] = await this.q('SELECT amount,refund_amount FROM public.payments WHERE id=$1', [p.id]);
      if (amount < Number(pr.amount) - Number(pr.refund_amount || 0)) { body.taxSelection = { mode: 'lines', lines: [{ id: 'item', grossAmount: Math.round(amount * 100) }] }; body.requestId = randomUUID(); }
    }
    const req = new NextRequest('http://localhost/api/payments/refund', { method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer t' } });
    const mod = via === 'dashboard' ? await import('@/app/api/payments/refund/route') : await import('@/app/api/admin/payments/refund/route');
    const res = await mod.POST(req); const j = await res.json();
    this.log.push(`refund ${p.label} ${amount} via ${via} -> ${res.status} ${j.error ?? j.state ?? 'ok'}`);
    if (via === 'dashboard' && j.state === 'awaiting_approval' && this.opt.approveWaiting && j.refundId) {
      // Was the sale in a payout whose money had left or was leaving (B34: only such a sale's
      // refund can leave refund money owed)? Recorded so each case can assert it.
      const [{ paid_out }] = await this.q(`SELECT EXISTS (SELECT 1 FROM public.platform_fees f JOIN public.business_payouts b
          ON b.business_id = f.business_id
         AND f.created_at >= COALESCE(b.covered_from, b.period_start::timestamptz)
         AND f.created_at < COALESCE(b.covered_to, (b.period_end + 1)::timestamptz)
         AND (b.status IN ('paid', 'processing', 'review_required') OR (b.status = 'approved' AND b.transfer_method IS NOT NULL)
              OR (b.withheld_at IS NOT NULL AND b.released_at IS NULL))
        WHERE f.payment_id = $1 AND f.is_direct_transfer = false) AS paid_out`, [p.id]);
      this.approvals.push({ label: p.label, amount, paidOut: !!paid_out });
      const sent = await this.approveWaitingRefund(j.refundId);
      this.log.push(`refund ${p.label} ${amount} approved by an admin -> ${sent.state}`);
      return { ...sent, success: sent.success, state: sent.state, refundId: j.refundId, approved: true, status: res.status };
    }
    return { ...j, status: res.status };
  }

  /** A paid payout covering the given dates, written as the database owner. */
  async paidPayout(from: string, to: string, net = 0) {
    await this.q(`INSERT INTO public.business_payouts(business_id,period_start,period_end,covered_from,covered_to,gross_amount,platform_fee,net_amount,status,currency)
      VALUES($1,$2::date,$3::date,$2::timestamptz,($3::date + 1)::timestamptz,$4,0,$4,'paid',$5)`, [this.biz, from, to, net, this.payments[0]?.currency ?? 'NGN']);
  }

  /** The sale's lines, oldest first; refund_id read through to_jsonb so the file runs before M570. */
  async lines(p: Sale) {
    return (await this.q(`SELECT a.amount::numeric::float8 AS amount, (to_jsonb(a) ->> 'refund_id') AS refund_id, a.tax_refund_id, a.payout_id
      FROM public.payout_adjustments a WHERE a.payment_id=$1 ORDER BY a.created_at, a.id`, [p.id]));
  }

  /** The sale's settlement on its own: kept fee row (sale - Waaiio fee - provider fee) plus every line. */
  async owed(p: Sale): Promise<number> {
    const [r] = await this.q(`SELECT COALESCE((SELECT sum(f.transaction_amount - CASE WHEN f.waived THEN 0 ELSE f.fee_total END - f.gateway_fee)
        FROM public.platform_fees f WHERE f.payment_id=$1 AND f.is_direct_transfer=false AND f.refunded_at IS NULL),0)
      + COALESCE((SELECT sum(amount) FROM public.payout_adjustments WHERE payment_id=$1),0) AS v`, [p.id]);
    return round(Number(r.v));
  }

  /** What the Owner's rule says the merchant keeps for this sale after `refunded` in total (provider fee stays with the merchant). */
  rule(p: Sale, refunded: number): number {
    const full = refunded >= p.amount;
    const basis = p.taxed ? 0.8 : 1;
    const feeKept = full ? 0 : p.fee - Math.round(p.pct * refunded * basis) / 100;
    return round(p.amount - refunded - feeKept - p.gw);
  }
}
export const round = (n: number) => Math.round(n * 100) / 100;
