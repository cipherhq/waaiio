/**
 * M588 and the refund-request decisions (Owner decision 2026-12-04 "Yes, fix
 * first"; coordinator Option A). Real PostgreSQL on a disposable local database
 * this test creates and drops; the real route handlers and the real
 * consumeStepUp run against it (service client = pg-backed stand-in).
 *
 * Migration (RELEASE_GATE_V2 §2, final state):
 * - the CHECK keeps every action M572 allowed, in order, and adds
 *   'refund_request_decide'; unknown actions still fail; one CHECK only; the
 *   table is otherwise identical; the file touches only that CHECK plus its
 *   verify block; it applies twice.
 * Reject (POST /api/admin/refund-requests/[id]/decide):
 * - admin with a matching single-use step-up rejects a pending request, audited;
 * - a request that is not pending changes nothing and the step-up is not used;
 * - a reused or mismatched step-up is refused and nothing changes;
 * - support, finance and operations get 403;
 * - a missing or blank reason gets 400 (Owner 2026-12-06, "Required"); the
 *   reason is trimmed, bound into the step-up and kept in admin_notes and the audit.
 * Concurrent decisions: two rejects at once record one decision. Approve claims
 * the request ('processing') before any money moves (Owner 2026-12-07, D1–D3):
 * a reject or second approve meanwhile gets 409 "already being refunded"; a
 * refund known not paid returns it to pending; an unknown outcome keeps it
 * in progress; "refund paid, request rejected" never happens.
 * Approve (POST /api/admin/payments/refund with refundRequestId):
 * - the request is marked approved only after the refund succeeds, only for the
 *   same payment and shop, and the request is bound into the step-up;
 * - the refund itself is called exactly as before, for both custody routes.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => ({
  role: 'admin', service: null as unknown,
  audits: [] as Array<{ action: string; entityId?: string | null; details?: Record<string, unknown> | null }>,
  processRefund: vi.fn(), adminCalls: [] as unknown[],
  shopEmail: vi.fn(), customerNotice: vi.fn(),
}));
const ADMIN = '00000000-0000-0000-0000-000000000588';
const SESSION = 'session-588';

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => s.service }));
vi.mock('@/lib/admin-auth', () => ({
  // The real role gate is unchanged; this stand-in enforces the role list the route asks for.
  requirePlatformAdmin: async (_req: unknown, opts?: { requiredRole?: string | string[] }) => {
    s.adminCalls.push(opts);
    const allowed = ([] as string[]).concat(opts?.requiredRole ?? ['admin', 'support', 'finance', 'operations']);
    return allowed.includes(s.role) ? { id: ADMIN, userId: ADMIN, role: s.role, aal: 'aal2', sessionId: SESSION } : null;
  },
}));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async (e: { action: string }) => { s.audits.push(e); return {}; } }));
vi.mock('@/lib/payments/refund-handler', () => ({ processRefund: s.processRefund }));
// The reject's shop email and customer notice (item 3) are proved in refund-request-reject-notify.test.ts;
// this database has no businesses or payments tables, so here they are counted, not run.
vi.mock('@/lib/payments/refund-approval-notify', async orig => ({ ...(await orig() as object), sendRefundRequestRejectedEmail: s.shopEmail }));
vi.mock('@/lib/refund-requests/reject-customer-notice', () => ({ notifyCustomerOfRejectedRequest: s.customerNotice }));
vi.mock('@supabase/supabase-js', async orig => ({ ...(await orig() as object), createClient: () => ({ rls: true }) }));

import { createPgSupabase } from './helpers/pg-supabase';
import { hashOperationParams } from '@/lib/admin-step-up';
import { POST as decide } from '@/app/api/admin/refund-requests/[id]/decide/route';
import { POST as refund } from '@/app/api/admin/payments/refund/route';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M588 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const migration = (file: string) => readFileSync(`supabase/migrations/${file}`, 'utf8');
const database = `m588_${randomUUID().replaceAll('-', '')}`;
const BIZ = '11111111-1111-4111-8111-111111111111';
const OTHER_BIZ = '22222222-2222-4222-8222-222222222222';
const PAY = '33333333-3333-4333-8333-333333333333';
const OTHER_PAY = '44444444-4444-4444-8444-444444444444';

function checkList(sql: string): string[] {
  const match = sql.match(/admin_step_up_authorizations_action_type_check\s+CHECK \(action_type IN \(([^)]*)\)\)/);
  if (!match) throw new Error('action_type CHECK not found');
  return [...match[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
}

let control: pg.Client;
let pool: pg.Pool;
const q = (text: string, params?: unknown[]) => pool.query(text, params);
let before: unknown;

/** Everything about the step-up table except the action_type CHECK. */
async function tableState() {
  const rel = `'public.admin_step_up_authorizations'::regclass`;
  const [columns, grants, rls, policies, triggers, constraints] = await Promise.all([
    q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema='public' AND table_name='admin_step_up_authorizations' ORDER BY ordinal_position`),
    q(`SELECT grantee, privilege_type FROM information_schema.role_table_grants
       WHERE table_schema='public' AND table_name='admin_step_up_authorizations' ORDER BY grantee, privilege_type`),
    q(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid=${rel}`),
    q(`SELECT polname, polcmd, pg_get_expr(polqual, polrelid) AS qual FROM pg_policy WHERE polrelid=${rel} ORDER BY polname`),
    q(`SELECT tgname FROM pg_trigger WHERE tgrelid=${rel} AND NOT tgisinternal ORDER BY tgname`),
    q(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid=${rel} AND conname <> 'admin_step_up_authorizations_action_type_check' ORDER BY conname`),
  ]);
  return { columns: columns.rows, grants: grants.rows, rls: rls.rows, policies: policies.rows, triggers: triggers.rows, constraints: constraints.rows };
}

beforeAll(async () => {
  control = new pg.Client({ connectionString: url });
  await control.connect();
  await control.query(`CREATE DATABASE ${database}`);
  const parsed = new URL(url!);
  parsed.pathname = `/${database}`;
  pool = new pg.Pool({ connectionString: parsed.toString(), max: 4, statement_timeout: 5000 });
  // DROP DATABASE ... WITH (FORCE) at the end terminates any connection still open
  // (57P01); that is the teardown, not a test failure.
  pool.on('error', () => {});
  await q('CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY)');
  for (const role of ['anon', 'authenticated', 'service_role']) {
    if (!(await q('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount) await q(`CREATE ROLE ${role}`);
  }
  // The canonical step-up table (M439), then the CHECK as M572 last defined it.
  const m439 = migration('439_admin_mfa_enforcement.sql');
  const start = m439.indexOf('CREATE TABLE IF NOT EXISTS public.admin_step_up_authorizations');
  const end = m439.indexOf('-- §2.');
  if (start < 0 || end <= start) throw new Error('Canonical M439 section markers changed');
  await q(m439.slice(start, end));
  const m572 = migration('572_payout_create_and_outside_refunds.sql');
  const s1 = m572.indexOf('-- ── 2. Step-up actions ──');
  const s2 = m572.indexOf('-- ── 3.');
  if (s1 < 0 || s2 <= s1) throw new Error('M572 step-up section markers changed');
  await q(m572.slice(s1, s2));
  await q('INSERT INTO auth.users(id) VALUES ($1)', [ADMIN]);

  before = await tableState();
  await q(migration('588_refund_request_decide_step_up.sql'));
  await q(migration('588_refund_request_decide_step_up.sql'));

  // refund_requests as M108 created it (references dropped: no businesses/payments tables here).
  const m108 = migration('108_refund_requests.sql');
  const create = m108.slice(m108.indexOf('CREATE TABLE IF NOT EXISTS refund_requests'), m108.indexOf(');', m108.indexOf('CREATE TABLE IF NOT EXISTS refund_requests')) + 2)
    .replace(/REFERENCES [a-z_.]+\([a-z_]+\)( ON DELETE [A-Z ]+?)?(?=[,\n])/g, '');
  await q(create.replace('CREATE TABLE IF NOT EXISTS refund_requests', 'CREATE TABLE public.refund_requests'));
  // The refund a request follows (M591), applied whole on minimal refunds and audit tables.
  await q(`CREATE SCHEMA IF NOT EXISTS private;
    CREATE TABLE public.refunds (id uuid PRIMARY KEY, payment_id uuid NOT NULL, amount numeric NOT NULL, status text NOT NULL,
      initiated_by uuid, initiated_by_role text);
    CREATE TABLE public.admin_audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid, action varchar(50) NOT NULL,
      entity_type varchar(50), entity_id uuid, details jsonb DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now())`);
  await q(migration('591_refund_request_follow_refund.sql'));
  await q(migration('591_refund_request_follow_refund.sql'));

  // The current refund route classifies a managed direct bank payment before
  // continuing to M588/M591. Install the exact read-only M647 classifier in
  // this minimal historical fixture. The two legacy payments have no web tender.
  await q(`CREATE TABLE public.payments (
    id uuid PRIMARY KEY, order_id uuid, business_id uuid NOT NULL, gateway text NOT NULL);
    CREATE TABLE public.web_order_tenders (
    order_id uuid PRIMARY KEY, winner_payment_id uuid, business_id uuid NOT NULL, state text NOT NULL)`);
  await q(`INSERT INTO public.payments(id,business_id,gateway) VALUES
    ($1,$2,'stripe'),($3,$4,'paystack')`, [PAY,BIZ,OTHER_PAY,OTHER_BIZ]);
  const m647 = migration('647_web_bank_service_authority.sql');
  const classifierStart = m647.indexOf('CREATE OR REPLACE FUNCTION private.web_bank_service_refund_mode_647(');
  const classifierEnd = m647.indexOf('CREATE OR REPLACE FUNCTION private.web_bank_service_receipt_contact_647(');
  const grantsStart = m647.indexOf('ALTER FUNCTION private.web_bank_service_refund_mode_647(');
  const grantsEnd = m647.indexOf('ALTER FUNCTION private.web_bank_service_receipt_contact_647(');
  if (classifierStart < 0 || classifierEnd <= classifierStart || grantsStart < 0 || grantsEnd <= grantsStart) {
    throw new Error('Canonical M647 classifier section markers changed');
  }
  await q(m647.slice(classifierStart, classifierEnd));
  await q(m647.slice(grantsStart, grantsEnd));
  await q('GRANT USAGE ON SCHEMA private TO service_role');
  // Production gives service_role table access through Supabase default privileges.
  await q('GRANT SELECT, INSERT, UPDATE ON public.refund_requests TO service_role');
  s.service = createPgSupabase(pool);
}, 60000);

afterAll(async () => {
  await pool?.end().catch(() => {});
  await control?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await control?.end();
}, 35_000);

beforeEach(async () => {
  s.role = 'admin'; s.audits = []; s.adminCalls = [];
  s.processRefund.mockReset().mockResolvedValue({ success: true, refundId: 'ref-1', state: 'success', isDirectSplit: false });
  s.shopEmail.mockReset().mockResolvedValue({ amountText: '₦5,000.00' });
  s.customerNotice.mockReset().mockResolvedValue({ customer_notified: 'whatsapp' });
  await q('DELETE FROM public.refund_requests');
  await q('DELETE FROM public.refunds');
  await q('DELETE FROM public.admin_audit_logs');
  await q('DELETE FROM public.admin_step_up_authorizations');
});

const insertGrant = async (action: string, target: string | null, params: Record<string, unknown>, extra: { verified?: boolean; consumed?: boolean } = {}) => {
  const id = randomUUID();
  await q(`INSERT INTO public.admin_step_up_authorizations(id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at, consumed_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + interval '5 minutes')`,
  [id, ADMIN, SESSION, action, target, hashOperationParams(params), extra.verified === false ? null : new Date(), extra.consumed ? new Date() : null]);
  return id;
};
const consumed = async (id: string) => (await q('SELECT consumed_at FROM public.admin_step_up_authorizations WHERE id=$1', [id])).rows[0].consumed_at !== null;
const request = async (over: Record<string, unknown> = {}) => {
  const row = { id: randomUUID(), business_id: BIZ, payment_id: PAY, customer_phone: '2348000000000', customer_name: 'Ada', amount: 5000, reason: 'late', status: 'pending', ...over };
  await q(`INSERT INTO public.refund_requests(id, business_id, payment_id, customer_phone, customer_name, amount, reason, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [row.id, row.business_id, row.payment_id, row.customer_phone, row.customer_name, row.amount, row.reason, row.status]);
  return row.id as string;
};
const requestRow = async (id: string) => (await q('SELECT status, reviewed_by, reviewed_at, admin_notes, refund_id FROM public.refund_requests WHERE id=$1', [id])).rows[0];
// A refund row as processRefund leaves it for this approval (the real refund handler is replaced in this suite).
const refundRow = async (status: string, over: { payment_id?: string; amount?: number; initiated_by?: string; initiated_by_role?: string } = {}) => {
  const id = randomUUID();
  await q('INSERT INTO public.refunds (id, payment_id, amount, status, initiated_by, initiated_by_role) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, over.payment_id ?? PAY, over.amount ?? 5000, status, over.initiated_by ?? ADMIN, over.initiated_by_role ?? 'admin']);
  return id;
};
// Audit rows the database (M591) writes for a request.
const dbAudits = async (id: string) => (await q(`SELECT action, details FROM public.admin_audit_logs WHERE entity_id = $1 ORDER BY created_at`, [id])).rows;
const post = (path: string, body: unknown) => new NextRequest(`https://staging.waaiio.com${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' }, body: JSON.stringify(body),
});
const reject = (id: string, body: Record<string, unknown>) => decide(post(`/api/admin/refund-requests/${id}/decide`, body), { params: Promise.resolve({ id }) });
const refundCall = (body: Record<string, unknown>) => refund(post('/api/admin/payments/refund', body));
// A reject needs a reason (Owner 2026-12-06); it is stored in admin_notes and the audit only.
const WHY = 'Duplicate of an earlier request';
const REFUND = { paymentId: PAY, businessId: BIZ, amount: 5000, reason: 'Approved refund request' };
const refundParams = (extra: Record<string, unknown> = {}) => ({ businessId: BIZ, amount: 5000, reason: 'Approved refund request', ...extra });

describe('M588: the step-up action CHECK (final state)', () => {
  it('keeps every action M572 allowed, in order, and adds exactly refund_request_decide', async () => {
    const earlier = checkList(migration('572_payout_create_and_outside_refunds.sql'));
    expect(earlier.length).toBeGreaterThan(30);
    expect(checkList(migration('588_refund_request_decide_step_up.sql'))).toEqual([...earlier, 'refund_request_decide']);
    for (const action of [...earlier, 'refund_request_decide']) await insertGrant(action, null, {});
  });

  it('M572 was the last migration before M588 to define this CHECK', () => {
    const files = readdirSync('supabase/migrations');
    const defining = files.filter(f => /^\d+_/.test(f) && parseInt(f, 10) < 588)
      .filter(f => /ADD CONSTRAINT admin_step_up_authorizations_action_type_check/.test(migration(f)))
      .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    expect(defining.at(-1)).toBe('572_payout_create_and_outside_refunds.sql');
  });

  it('still rejects unknown actions', async () => {
    await expect(insertGrant('refund_request_decide_all', null, {})).rejects.toMatchObject({ code: '23514' });
  });

  it('leaves exactly one CHECK on action_type', async () => {
    const { rows } = await q(`SELECT count(*)::int AS n FROM pg_constraint
      WHERE conrelid = 'public.admin_step_up_authorizations'::regclass AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%action_type%'`);
    expect(rows[0].n).toBe(1);
  });

  it('changes nothing else: columns, grants, RLS, policies, triggers and other constraints are identical', async () => {
    expect(await tableState()).toEqual(before);
  });

  it('the migration file touches only that CHECK, plus its verify block', () => {
    const sql = migration('588_refund_request_decide_step_up.sql').replace(/--.*$/gm, '');
    const body = sql.slice(0, sql.indexOf('DO $$')) + sql.slice(sql.indexOf('END $$') + 'END $$'.length);
    const statements = body.split(';').map(x => x.trim()).filter(Boolean);
    expect(statements).toEqual([
      'BEGIN',
      expect.stringMatching(/^ALTER TABLE public\.admin_step_up_authorizations\s+DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check$/),
      expect.stringMatching(/^ALTER TABLE public\.admin_step_up_authorizations\s+ADD CONSTRAINT admin_step_up_authorizations_action_type_check\s+CHECK/),
      'COMMIT',
    ]);
    expect(sql.slice(sql.indexOf('DO $$'), sql.indexOf('END $$'))).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|GRANT|REVOKE)\b/);
  });
});

describe('Reject a refund request (server route, step-up, audit)', () => {
  it('admin with a matching step-up rejects a pending request; the step-up is used once; it is audited', async () => {
    const id = await request();
    const grant = await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY });
    const res = await reject(id, { decision: 'reject', reason: WHY, stepUpId: grant });
    expect(res.status).toBe(200);
    expect(await requestRow(id)).toMatchObject({ status: 'rejected', reviewed_by: ADMIN, admin_notes: WHY });
    expect(await consumed(grant)).toBe(true);
    expect(s.audits.map(a => a.action)).toEqual(['step_up_consumed', 'refund_request_rejected', 'refund_request_customer_notified']);
    expect(s.audits.find(a => a.action === 'refund_request_rejected')?.details).toMatchObject({ reason: WHY });
    expect(s.adminCalls.at(-1)).toEqual({ requiredRole: 'admin' });
  });

  it('a request that is not pending changes nothing, and the step-up is not used up', async () => {
    for (const status of ['approved', 'rejected']) {
      const id = await request({ status });
      const grant = await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY });
      const res = await reject(id, { decision: 'reject', reason: WHY, stepUpId: grant });
      expect(res.status).toBe(409);
      expect(await requestRow(id)).toMatchObject({ status, reviewed_by: null, reviewed_at: null });
      expect(await consumed(grant)).toBe(false);
    }
    expect(s.audits).toEqual([]);
  });

  it('a reused step-up is refused and nothing changes', async () => {
    const first = await request();
    const grant = await insertGrant('refund_request_decide', first, { decision: 'reject', reason: WHY });
    expect((await reject(first, { decision: 'reject', reason: WHY, stepUpId: grant })).status).toBe(200);
    await q(`UPDATE public.refund_requests SET status='pending', reviewed_by=NULL, reviewed_at=NULL WHERE id=$1`, [first]);
    const res = await reject(first, { decision: 'reject', reason: WHY, stepUpId: grant });
    expect(res.status).toBe(403);
    expect(await requestRow(first)).toMatchObject({ status: 'pending', reviewed_by: null });
  });

  it('a mismatched step-up (other action, other request, other reason, unverified) is refused and nothing changes', async () => {
    const id = await request();
    const other = await request();
    const cases = [
      await insertGrant('refund', id, { decision: 'reject', reason: WHY }),
      await insertGrant('refund_request_decide', other, { decision: 'reject', reason: WHY }),
      await insertGrant('refund_request_decide', id, { decision: 'reject', reason: 'different' }),
      await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY }, { verified: false }),
    ];
    for (const grant of cases) {
      const res = await reject(id, { decision: 'reject', reason: WHY, stepUpId: grant });
      expect(res.status).toBe(403);
      expect(await consumed(grant)).toBe(false);
    }
    expect(await requestRow(id)).toMatchObject({ status: 'pending', reviewed_by: null });
    expect(s.audits.filter(a => a.action === 'refund_request_rejected')).toEqual([]);
  });

  for (const role of ['support', 'finance', 'operations']) it(`${role} gets 403 and nothing is read or changed`, async () => {
    s.role = role;
    const id = await request();
    const grant = await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY });
    expect((await reject(id, { decision: 'reject', reason: WHY, stepUpId: grant })).status).toBe(403);
    expect(await requestRow(id)).toMatchObject({ status: 'pending' });
    expect(await consumed(grant)).toBe(false);
  });

  it('refuses a decision other than reject, a bad id and a missing step-up before reading', async () => {
    const id = await request();
    expect((await reject(id, { decision: 'approve', stepUpId: 'x' })).status).toBe(400);
    expect((await decide(post('/api/admin/refund-requests/not-a-uuid/decide', { decision: 'reject' }), { params: Promise.resolve({ id: 'not-a-uuid' }) })).status).toBe(400);
    expect((await reject(id, { decision: 'reject', reason: WHY })).status).toBe(403);
    expect(await requestRow(id)).toMatchObject({ status: 'pending' });
  });

  it('a missing, empty or blank reason gets 400; nothing changes and the step-up is not used up', async () => {
    const id = await request();
    for (const reason of [undefined, null, '', '   ', '\n\t']) {
      const grant = await insertGrant('refund_request_decide', id, { decision: 'reject', reason: '' });
      const res = await reject(id, { decision: 'reject', ...(reason === undefined ? {} : { reason }), stepUpId: grant });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'Rejection reason is required', code: 'reason_required' });
      expect(await consumed(grant)).toBe(false);
    }
    expect(await requestRow(id)).toMatchObject({ status: 'pending', reviewed_by: null, admin_notes: null });
    expect(s.audits).toEqual([]);
  });

  it('the reason is trimmed, matched to the step-up and stored trimmed', async () => {
    const id = await request();
    const grant = await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY });
    expect((await reject(id, { decision: 'reject', reason: `  ${WHY}  `, stepUpId: grant })).status).toBe(200);
    expect(await requestRow(id)).toMatchObject({ status: 'rejected', admin_notes: WHY });
  });
});

describe('Concurrent decisions on one request (real PostgreSQL)', () => {
  it('two rejects at once: exactly one succeeds, the other gets 409; one audit', async () => {
    const id = await request();
    const [a, b] = [await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY }),
      await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY })];
    const results = await Promise.all([a, b].map(grant => reject(id, { decision: 'reject', reason: WHY, stepUpId: grant })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await requestRow(id)).toMatchObject({ status: 'rejected', reviewed_by: ADMIN, admin_notes: WHY });
    expect(s.audits.filter(x => x.action === 'refund_request_rejected')).toHaveLength(1);
    expect(s.audits.filter(x => x.action === 'refund_request_customer_notified')).toHaveLength(1);
    expect(s.shopEmail).toHaveBeenCalledTimes(1);
    expect(s.customerNotice).toHaveBeenCalledTimes(1);
  });

  it('the real route against real PostgreSQL calls the shop email and the customer notice exactly once on the winning reject, and never on 409 or 400', async () => {
    const id = await request();
    const grant = await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY });
    expect((await reject(id, { decision: 'reject', reason: WHY, stepUpId: grant })).status).toBe(200);
    expect(s.shopEmail).toHaveBeenCalledTimes(1);
    expect(s.shopEmail.mock.calls[0][1]).toMatchObject({ id, business_id: BIZ, payment_id: PAY, amount: 5000, customer_name: 'Ada' });
    expect(s.shopEmail.mock.calls[0][2]).toBe(WHY);
    expect(s.customerNotice).toHaveBeenCalledTimes(1);
    expect(s.customerNotice.mock.calls[0][1]).toMatchObject({ id, business_id: BIZ, customer_phone: '2348000000000' });
    expect(s.customerNotice.mock.calls[0][2]).toBe('₦5,000.00');
    // A second reject of the same request (409) and a blank reason (400) send nothing.
    const again = await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY });
    expect((await reject(id, { decision: 'reject', reason: WHY, stepUpId: again })).status).toBe(409);
    const other = await request();
    const blank = await insertGrant('refund_request_decide', other, { decision: 'reject', reason: '' });
    expect((await reject(other, { decision: 'reject', reason: '  ', stepUpId: blank })).status).toBe(400);
    expect(s.shopEmail).toHaveBeenCalledTimes(1);
    expect(s.customerNotice).toHaveBeenCalledTimes(1);
  });

  it('an approval racing a reject: a paid refund never ends rejected; the refund is made only after a claim; one decision', async () => {
    for (let round = 0; round < 12; round++) {
      s.audits = [];
      s.processRefund.mockClear();
      const id = await request();
      const rejectGrant = await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY });
      const refundGrant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      const [rejected, refunded] = await Promise.all([
        reject(id, { decision: 'reject', reason: WHY, stepUpId: rejectGrant }),
        refundCall({ ...REFUND, stepUpId: refundGrant, refundRequestId: id }),
      ]);
      const row = await requestRow(id);
      const decisions = s.audits.filter(x => x.action === 'refund_request_rejected' || x.action === 'refund_request_approved');
      expect(decisions).toHaveLength(1);
      if (row.status === 'rejected') {
        // The reject won: no refund was made at all.
        expect(rejected.status).toBe(200);
        expect(refunded.status).toBe(409);
        expect(s.processRefund).not.toHaveBeenCalled();
        expect(decisions[0].action).toBe('refund_request_rejected');
      } else {
        expect(row.status).toBe('approved');
        expect(refunded.status).toBe(200);
        expect((await refunded.json()).refundRequest).toBe('approved');
        expect(rejected.status).toBe(409);
        expect(s.processRefund).toHaveBeenCalledTimes(1);
        expect(decisions[0].action).toBe('refund_request_approved');
      }
    }
  });

  it('two approvals at once: exactly one claims and pays; the other gets 409', async () => {
    const id = await request();
    const [a, b] = [await insertGrant('refund', PAY, refundParams({ refundRequestId: id })), await insertGrant('refund', PAY, refundParams({ refundRequestId: id }))];
    const results = await Promise.all([a, b].map(grant => refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(s.processRefund).toHaveBeenCalledTimes(1);
    expect(await requestRow(id)).toMatchObject({ status: 'approved', reviewed_by: ADMIN });
    expect(s.audits.filter(x => x.action === 'refund_request_approved')).toHaveLength(1);
  });
});

describe('Approve a refund request (admin refund route)', () => {
  it('marks the request approved only after the refund succeeds, for the same payment; the request is bound into the step-up; audited', async () => {
    const id = await request();
    const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
    const res = await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, refundRequest: 'approved' });
    expect(await requestRow(id)).toMatchObject({ status: 'approved', reviewed_by: ADMIN });
    expect(s.audits.map(a => a.action)).toEqual(['step_up_consumed', 'refund_approved', 'refund_request_approved']);
  });

  it('claims the request (processing, reviewer set) before any money moves', async () => {
    const id = await request();
    let atPayment: unknown;
    s.processRefund.mockImplementationOnce(async () => {
      atPayment = await requestRow(id);
      return { success: true, refundId: 'ref-claim', state: 'success', isDirectSplit: false };
    });
    const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
    expect((await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id })).status).toBe(200);
    expect(atPayment).toMatchObject({ status: 'processing', reviewed_by: ADMIN });
    expect(await requestRow(id)).toMatchObject({ status: 'approved', reviewed_by: ADMIN });
  });

  it('a refund known not paid (failed, declined, held for approval) returns the request to pending (no approval, no audit)', async () => {
    for (const result of [
      { success: false, errorMessage: 'declined', state: 'failed' },
      { success: false, errorMessage: 'not approved', state: 'declined' },
      { success: true, state: 'awaiting_approval', refundId: 'held' },
    ]) {
      s.processRefund.mockResolvedValueOnce(result);
      const id = await request();
      const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      const res = await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
      expect(res.status).not.toBe(200);
      expect(await requestRow(id)).toMatchObject({ status: 'pending', reviewed_by: null, reviewed_at: null });
      expect(s.audits.filter(a => a.action === 'refund_request_released' && a.entityId === id)).toHaveLength(1);
    }
    expect(s.audits.filter(a => a.action === 'refund_request_approved')).toEqual([]);
  });

  it('an unfinished refund links the request and keeps it in progress; reject and approve then get 409 "already being refunded"', async () => {
    for (const state of ['provider_ambiguous', 'provider_success_unfinalized', 'provider_pending', 'pending']) {
      const refundId = await refundRow(state);
      s.processRefund.mockResolvedValueOnce({ success: false, errorMessage: 'unknown', state, refundId });
      const id = await request();
      const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      expect((await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id })).status).not.toBe(200);
      expect(await requestRow(id)).toMatchObject({ status: 'processing', reviewed_by: ADMIN, refund_id: refundId });

      const rejectGrant = await insertGrant('refund_request_decide', id, { decision: 'reject', reason: WHY });
      const rejected = await reject(id, { decision: 'reject', reason: WHY, stepUpId: rejectGrant });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toEqual({ error: 'This refund request is already being refunded.', code: 'refund_request_processing' });
      expect(await consumed(rejectGrant)).toBe(false);

      s.processRefund.mockClear();
      const again = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      const approved = await refundCall({ ...REFUND, stepUpId: again, refundRequestId: id });
      expect(approved.status).toBe(409);
      expect(await approved.json()).toEqual({ error: 'This refund request is already being refunded.', code: 'refund_request_processing' });
      expect(await consumed(again)).toBe(false);
      expect(s.processRefund).not.toHaveBeenCalled();
      expect(await requestRow(id)).toMatchObject({ status: 'processing' });
    }
    expect(s.audits.filter(a => a.action === 'refund_request_approved' || a.action === 'refund_request_rejected')).toEqual([]);
  });

  it('an error during the refund keeps the request in progress, unlinked (fixed by hand, no retry)', async () => {
    s.processRefund.mockRejectedValueOnce(new Error('provider timeout'));
    const id = await request();
    const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
    expect((await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id })).status).toBe(500);
    expect(await requestRow(id)).toMatchObject({ status: 'processing', reviewed_by: ADMIN, refund_id: null });
    expect(s.processRefund).toHaveBeenCalledTimes(1);
  });

  it('a refund that settled before the link: the one re-read applies it (success or shop-settled: approved; failed or declined: pending)', async () => {
    for (const [settled, expected] of [['success', 'approved'], ['merchant_settled', 'approved'], ['failed', 'pending'], ['declined', 'pending']] as const) {
      s.audits = [];
      const refundId = await refundRow(settled);
      s.processRefund.mockResolvedValueOnce({ success: false, errorMessage: 'pending at provider', state: 'provider_pending', refundId });
      const id = await request();
      const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
      const row = await requestRow(id);
      expect(row.status).toBe(expected);
      if (expected === 'approved') {
        expect(row).toMatchObject({ reviewed_by: ADMIN, refund_id: refundId });
        expect((await dbAudits(id)).map(a => a.action)).toEqual(['refund_request_approved']);
      } else {
        expect(row).toMatchObject({ reviewed_by: null, reviewed_at: null, refund_id: null });
        expect((await dbAudits(id)).map(a => a.action)).toEqual(['refund_request_released']);
      }
      expect(s.audits.filter(a => a.action === 'refund_request_approved')).toEqual([]);
    }
  });

  it('a refund this approval did not make (another admin, a shop refund, another amount or payment) is never linked; the request stays for a manual decision', async () => {
    const OTHER_ADMIN = randomUUID();
    for (const over of [{ initiated_by: OTHER_ADMIN }, { initiated_by_role: 'business' }, { amount: 4999 }, { payment_id: OTHER_PAY }]) {
      const refundId = await refundRow('success', over);
      s.processRefund.mockResolvedValueOnce({ success: false, errorMessage: 'resumed', state: 'provider_pending', refundId });
      const id = await request();
      const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
      expect(await requestRow(id)).toMatchObject({ status: 'processing', reviewed_by: ADMIN, refund_id: null });
      expect(await dbAudits(id)).toEqual([]);
    }
  });

  it('a stale write from an earlier approval never touches a newer approval\'s hold (claim token)', async () => {
    const id = await request();
    const first = await refundRow('provider_pending');
    const second = await refundRow('provider_pending');
    let nested: Response | undefined;
    // The first approval's refund fails at the provider; meanwhile the request is approved again.
    s.processRefund.mockImplementationOnce(async () => {
      await q(`UPDATE public.refund_requests SET status = 'pending', reviewed_by = NULL, reviewed_at = NULL, claim_token = NULL WHERE id = $1`, [id]);
      const again = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      nested = await refundCall({ ...REFUND, stepUpId: again, refundRequestId: id });
      return { success: false, errorMessage: 'declined at provider', state: 'failed', refundId: first };
    });
    s.processRefund.mockImplementationOnce(async () => ({ success: false, errorMessage: 'pending', state: 'provider_pending', refundId: second }));
    const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
    await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
    expect(nested?.status).not.toBe(200);
    // The first approval's release found nothing to release: the second approval still holds the request.
    expect(await requestRow(id)).toMatchObject({ status: 'processing', reviewed_by: ADMIN, refund_id: second });
    expect(s.audits.filter(a => a.action === 'refund_request_released')).toEqual([]);
  });

  it('after the route links it, the request follows a later refund status change (M591 trigger): success approves, failure releases', async () => {
    for (const [later, expected] of [['success', 'approved'], ['failed', 'pending']] as const) {
      const refundId = await refundRow('provider_pending');
      s.processRefund.mockResolvedValueOnce({ success: false, errorMessage: 'pending at provider', state: 'provider_pending', refundId });
      const id = await request();
      const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
      expect(await requestRow(id)).toMatchObject({ status: 'processing', refund_id: refundId });
      await q(`UPDATE public.refunds SET status = $2 WHERE id = $1`, [refundId, later]);
      expect((await requestRow(id)).status).toBe(expected);
      expect((await dbAudits(id)).map(a => a.action)).toEqual([expected === 'approved' ? 'refund_request_approved' : 'refund_request_released']);
    }
  });

  it('a refund the shop still owes or an admin resolved by hand leaves the request in progress (Owner Q-D4a)', async () => {
    for (const status of ['merchant_obligation', 'admin_resolved']) {
      const refundId = await refundRow(status);
      s.processRefund.mockResolvedValueOnce({ success: false, errorMessage: 'not finished', state: 'provider_pending', refundId });
      const id = await request();
      const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
      expect(await requestRow(id)).toMatchObject({ status: 'processing', refund_id: refundId });
    }
  });

  it('a request for another payment or shop, or already decided, is refused before the step-up and the refund', async () => {
    for (const over of [{ payment_id: OTHER_PAY }, { business_id: OTHER_BIZ }, { status: 'rejected' }]) {
      const id = await request(over);
      const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      const res = await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
      expect(res.status).toBe(409);
      expect(await consumed(grant)).toBe(false);
      expect((await requestRow(id)).status).toBe(over.status ?? 'pending');
    }
    expect(s.processRefund).not.toHaveBeenCalled();
  });

  it('a step-up prepared without the request does not authorize approving it', async () => {
    const id = await request();
    const grant = await insertGrant('refund', PAY, refundParams());
    const res = await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
    expect(res.status).toBe(403);
    expect(s.processRefund).not.toHaveBeenCalled();
    expect(await requestRow(id)).toMatchObject({ status: 'pending' });
  });

  it('both custody routes: the refund is called exactly as before, and isDirectSplit passes through unchanged', async () => {
    for (const isDirectSplit of [false, true]) {
      s.processRefund.mockClear().mockResolvedValueOnce({ success: true, refundId: `ref-${isDirectSplit}`, state: 'success', isDirectSplit });
      const id = await request();
      const grant = await insertGrant('refund', PAY, refundParams({ refundRequestId: id }));
      const res = await refundCall({ ...REFUND, stepUpId: grant, refundRequestId: id });
      expect(await res.json()).toMatchObject({ success: true, isDirectSplit, refundRequest: 'approved' });
      expect(s.processRefund).toHaveBeenCalledTimes(1);
      const args = s.processRefund.mock.calls[0][0];
      expect(Object.keys(args).sort()).toEqual(['amount', 'businessId', 'initiatedBy', 'initiatedByRole', 'paymentId', 'reason', 'requestId', 'supabase', 'taxSelection']);
      expect(args).toMatchObject({ paymentId: PAY, businessId: BIZ, amount: 5000, initiatedBy: ADMIN, initiatedByRole: 'admin' });
    }
  });

  it('a refund without a request is unchanged: no request read or written', async () => {
    const grant = await insertGrant('refund', PAY, refundParams());
    const res = await refundCall({ ...REFUND, stepUpId: grant });
    expect(res.status).toBe(200);
    expect((await res.json()).refundRequest).toBeUndefined();
    expect(s.audits.map(a => a.action)).toEqual(['step_up_consumed', 'refund_approved']);
  });
});
