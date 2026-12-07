/**
 * M573: the step-up parameter hash is the same in TypeScript and SQL (real
 * PostgreSQL, every migration replayed with production default privileges: a
 * clone of the catalog oracle's database).
 *
 * AT-34a (hash): for every decision M573 consumes inside the database (refund
 * approve and decline, release of withheld money, write-off prepare, cancel,
 * approve and decline), a step-up whose params_hash is made by the app's own
 * hashOperationParams is accepted by the function, which builds its canonical
 * text from its own arguments. Reasons with quotes, backslashes, line breaks,
 * control characters, non-ASCII letters and emoji are covered, and the SQL
 * canonical text is compared with stableStringify directly.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({}) }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@/lib/admin-mfa-transport', () => ({ verifyTotpOnSingleConnection: async () => { throw new Error('not used'); } }));
import { hashOperationParams, stableStringify } from '@/lib/admin-step-up';
import { hostedGrants } from './fixtures/refund-fix-world';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the step-up hash parity tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const SESSION = 'session-parity';
const admin = randomUUID();
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
const REASONS = ['Plain reason', 'She said "refund it" \\ twice', 'Line one\nline two\tand a tab', 'Control \u0001 char',
  'Café, naïve, Ọ̀yọ́, 日本語', 'Emoji 💸 and ₦97,000.00', '  spaced  '.trim()];

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 6 });
  await hostedGrants(pool);
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${admin}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${admin}', 'Parity', 'Admin', 'parity-${admin}@test.local') ON CONFLICT DO NOTHING;`);
});
afterAll(async () => { await pool.end(); });

async function asService(text: string, values: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(text, values); await c.query('COMMIT'); return rows[0].r as Record<string, unknown>;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
async function stepUp(action: string, target: string, params: Record<string, unknown>): Promise<string> {
  const [s] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
    VALUES ($1, $2, $3, $4, $5, now(), now() + interval '5 minutes') RETURNING id`, [admin, SESSION, action, target, hashOperationParams(params)]);
  return s.id;
}
async function shop(): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, 'Parity shop', 'parity-' || $1::text, '1 St', 'Lagos', '+2348000000573', 'active', 'free', 'NG', 'platform_managed')`, [id, admin]);
  return id;
}
/** A shop owing 97,000 (realized) with a refund of 1,234.50 waiting for approval and a withheld payout of 95,400. */
async function world() {
  // The reviewed owner step adds the approver (here, so the tests fail, not skip, before M573).
  await q(`INSERT INTO public.platform_owner_approvers (admin_user_id, added_by) VALUES ($1, 'test owner step') ON CONFLICT DO NOTHING`, [admin]);
  const sh = await shop();
  const sales = [randomUUID(), randomUUID()];
  for (const id of sales) {
    await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, gateway_fee)
      VALUES ($1::uuid, $2, 100000, 'NGN', 'paystack', 'parity-' || $1::text, 'success', '2026-11-03T10:00:00Z', '2026-11-03T10:00:00Z', 1600)`, [id, sh]);
    await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
      VALUES ($1, $2, false, 100000, 3, 0, 3000, 1600, false, 'free', '2026-11-03T10:00:00Z')`, [sh, id]);
  }
  await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency)
    VALUES ($1, '2026-11-02', '2026-11-08', '2026-11-02T00:00:00Z', '2026-11-09T00:00:00Z', 190800, 0, 190800, 'paid', 'NGN')`, [sh]);
  // A realized debt to write off: the second paid-out sale refunded in full by an admin (owes 97,000).
  const done = randomUUID();
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, initiated_by_role, dispatched_at, gateway_refund_reference)
    VALUES ($1::uuid, $2, $3, 100000, 'provider_success_unfinalized', 'paystack', 'full', $4, 'admin', now(), 'rf-' || $1::text)`, [done, sales[1], sh, admin]);
  await asService('SELECT public.finalize_refund_execution($1) AS r', [done]);
  const waiting = randomUUID();
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
    VALUES ($1::uuid, $2, $3, 1234.50, 'pending', 'paystack', 'partial', $4)`, [waiting, sales[0], sh, admin]);
  expect(await asService('SELECT to_jsonb(c) AS r FROM public.claim_refund_dispatch($1, NULL, true) c', [waiting])).toMatchObject({ awaiting_approval: true });
  const [p] = await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency)
    VALUES ($1, '2026-11-09', '2026-11-15', '2026-11-09T00:00:00Z', '2026-11-16T00:00:00Z', 95400, 0, 95400, 'pending', 'NGN') RETURNING id`, [sh]);
  await asService('SELECT public.svc_reject_payout_choice($1, $2, true, $3) AS r', [p.id, 'Fraud report', admin]);
  return { sh, waiting, withheld: p.id as string, refundOther: sales[1] };
}

describe('AT-34a step-up parameter hash: TypeScript and SQL agree', () => {
  it('the SQL canonical text equals stableStringify for every reason', async () => {
    for (const reason of REASONS) {
      const ts = stableStringify({ amount: '1234.50', decision: 'approve', reason });
      const [{ sql }] = await q(`SELECT '{"amount":' || to_json(to_char(1234.5::numeric, 'FM999999999999990.00'))::text
        || ',"decision":"approve","reason":' || to_json($1::text)::text || '}' AS sql`, [reason]);
      expect({ reason, sql }).toEqual({ reason, sql: ts });
      const [{ h }] = await q(`SELECT encode(pg_catalog.sha256(convert_to($1, 'UTF8')), 'hex') AS h`, [ts]);
      expect(h).toBe(hashOperationParams({ amount: '1234.50', decision: 'approve', reason }));
    }
  });

  it('refund approve and decline accept a step-up hashed by the app', async () => {
    for (const [i, reason] of REASONS.entries()) {
      const w = await world();
      const decision = i % 2 ? 'decline' : 'approve';
      const params = decision === 'approve' ? { amount: '1234.50', decision, reason } : { decision, reason };
      const su = await stepUp('refund_debt_approve', w.waiting, params);
      expect(await asService('SELECT public.svc_decide_waiting_refund($1, $2, $3, $4, $5, $6) AS r', [w.waiting, admin, SESSION, su, decision, reason]))
        .toMatchObject({ status: decision === 'approve' ? 'approved' : 'declined' });
    }
  });

  it('release of withheld money accepts a step-up hashed by the app', async () => {
    const w = await world();
    const su = await stepUp('payout_release_withheld', w.withheld, { amount: '95400.00' });
    expect(await asService('SELECT public.svc_release_withheld_payout($1, $2, $3, $4) AS r', [w.withheld, admin, SESSION, su])).toMatchObject({ status: 'released' });
  });

  it('write-off prepare, cancel, approve and decline accept step-ups hashed by the app', async () => {
    for (const reason of REASONS) {
      const w = await world();
      const prepare = async (amount: string) => {
        const su = await stepUp('debt_writeoff_prepare', w.sh, { amount, currency: 'NGN', decision: 'prepare', reason });
        return (await asService('SELECT public.svc_prepare_debt_write_off($1, $2, $3, $4, $5, $6, $7) AS r',
          [w.sh, 'NGN', Number(amount), reason, admin, SESSION, su])).write_off_id as string;
      };
      const decide = async (id: string, decision: string, params: Record<string, unknown>, action: string, why: string | null = null) =>
        asService('SELECT public.svc_decide_debt_write_off($1, $2, $3, $4, $5, $6) AS r', [id, decision, admin, SESSION, await stepUp(action, id, params), why]);
      const a = await prepare('1.10');
      expect(await decide(a, 'cancel', { decision: 'cancel' }, 'debt_writeoff_prepare')).toMatchObject({ state: 'cancelled' });
      const b = await prepare('0.01');
      expect(await decide(b, 'decline', { decision: 'decline', reason }, 'debt_writeoff_approve', reason)).toMatchObject({ state: 'declined' });
      const c = await prepare('1234.50');
      expect(await decide(c, 'approve', { amount: '1234.50', decision: 'approve' }, 'debt_writeoff_approve')).toMatchObject({ state: 'approved' });
    }
  });
});
