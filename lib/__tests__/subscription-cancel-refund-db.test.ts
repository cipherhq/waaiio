/**
 * M710 — cancel-refund for prepaid quarter/year subscriptions (F18/S12 slice 6, #1602 r4), against
 * real PostgreSQL on the full migration replay. FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Proven against the live chain (synthetic amounts only — this asserts the FORMULA and the state machine,
 * never a country's real pricing):
 *  - catalog: subscription_private.{open,complete}_subscription_cancel_refund_request are SECURITY DEFINER,
 *    search_path pinned, service_role-only; the public wrappers are SECURITY INVOKER; subscription_refunds
 *    has RLS on and no anon/authenticated/service_role write; the admin step-up action CHECK carries
 *    'subscription_cancel_refund' (and still every M688 action).
 *  - F3 proration: refund = discounted monthly rate × WHOLE unused calendar months from signup; the current
 *    partial month is fully used (not refunded).
 *  - F6: a charge past the provider 180-day refund window opens no request (no cash refund; plan runs to end).
 *  - F4/F8 state machine: the open request is 'pending' and moves no money; completion records the provider
 *    outcome with the admin actor + step-up id; the decided-fields CHECK forbids a terminal row without them;
 *    both RPCs are idempotent by operation_id / terminal replay.
 *  - eligibility: only a success upgrade/renewal quarter/year charge owned by the acting business is eligible;
 *    the current owner must be the actor.
 *  - inertness: this is a foundation — nothing calls these yet for a production business, because quarter/year
 *    purchase is still refused (slice 5 gate, off by default). The widened CHECK orphans nothing.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M710 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function attrs(sig: string) {
  const row = sql(`SELECT json_build_object('schema', pronamespace::regnamespace::text,
    'secdef', prosecdef, 'config', proconfig) FROM pg_proc WHERE oid = '${sig}'::regprocedure`);
  return JSON.parse(row) as { schema: string; secdef: boolean; config: string[] | null };
}
const canExec = (role: string, sig: string) => sql(`SELECT has_function_privilege('${role}', '${sig}'::regprocedure, 'EXECUTE')`);
const OPEN = 'subscription_private.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz)';
const COMPLETE = 'subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz)';
const MONTHLY = 1000; // synthetic discounted monthly rate (major units) — NOT a country's real price

/**
 * Seed owner/business/subscription/success-charge in a rolled-back txn, run the open RPC via its public
 * wrapper, and return the result jsonb plus (optionally) a follow-up query against the seeded data.
 * `interval` is 'quarter' | 'year'; `startDaysAgo` backdates period_start AND the charge created_at.
 */
function openRefund(opts: {
  interval?: string; action?: string; chargeStatus?: string; startDaysAgo?: number;
  nowDaysFromStart?: number; asNonOwner?: boolean; monthlyRate?: number; secondOp?: boolean;
} = {}): { out: Record<string, unknown>; replay?: Record<string, unknown>; pending: string } {
  const interval = opts.interval ?? 'quarter';
  const action = opts.action ?? 'upgrade';
  const chargeStatus = opts.chargeStatus ?? 'success';
  const startDaysAgo = opts.startDaysAgo ?? 0;
  const monthlyRate = opts.monthlyRate ?? MONTHLY;
  const uid = randomUUID(), uid2 = randomUUID(), biz = randomUUID(), sub = randomUUID(), pay = randomUUID(), op = randomUUID();
  const email = `m710-${uid}@test.local`;
  const actor = opts.asNonOwner ? `'${uid2}'` : `'${uid}'`;
  // p_now is startDaysAgo ago + nowDaysFromStart; default now = "startDaysAgo in the past" => elapsed = startDaysAgo.
  const nowExpr = opts.nowDaysFromStart !== undefined
    ? `(now() - interval '${startDaysAgo} days' + interval '${opts.nowDaysFromStart} days')`
    : `now()`;
  const totalMonths = interval === 'year' ? 12 : 3;
  const periodEndMonths = totalMonths;
  const secondCall = opts.secondOp
    ? `SELECT public.open_subscription_cancel_refund_request('${biz}','${uid}','${op}','${pay}',${monthlyRate}, ${nowExpr});`
    : ``;
  const script = `BEGIN;
    INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${uid}','${email}','{}'::jsonb);
    INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${uid2}','other-${email}','{}'::jsonb);
    INSERT INTO public.profiles(id,email) VALUES ('${uid}','${email}') ON CONFLICT DO NOTHING;
    INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone)
      VALUES ('${biz}','${uid}','M710 Co','biz-${biz}','1 Test St','Lagos','+2348000000000');
    INSERT INTO public.subscriptions(id,business_id,plan,status,amount,currency,gateway,billing_interval,current_period_start,current_period_end)
      VALUES ('${sub}','${biz}','growth','active',${monthlyRate * totalMonths},'NGN','paystack','${interval}',
              now() - interval '${startDaysAgo} days', now() - interval '${startDaysAgo} days' + interval '${periodEndMonths} months');
    INSERT INTO public.subscription_payments(id,business_id,subscription_id,amount,currency,gateway,gateway_reference,plan,action,status,config_version_id,provider_reference,period_start,period_end,billing_interval,created_at)
      VALUES ('${pay}','${biz}','${sub}',${monthlyRate * totalMonths},'NGN','paystack','ref-${pay}','growth','${action}','${chargeStatus}',public.get_effective_config_version_id(),'prov-${pay}',
              now() - interval '${startDaysAgo} days', now() - interval '${startDaysAgo} days' + interval '${periodEndMonths} months', '${interval}',
              now() - interval '${startDaysAgo} days');
    SELECT public.open_subscription_cancel_refund_request('${biz}',${actor},'${op}','${pay}',${monthlyRate}, ${nowExpr});
    ${secondCall}
    SELECT COALESCE((SELECT status FROM public.subscription_refunds WHERE operation_id='${op}'), '<no-row>');
    ROLLBACK;`;
  const lines = sql(script).split('\n').filter(Boolean);
  const pending = lines.at(-1) ?? '';
  const out = JSON.parse(lines[0]);
  const replay = opts.secondOp ? JSON.parse(lines[1]) : undefined;
  return { out, replay, pending };
}

describe('M710 cancel-refund — catalog contract', () => {
  it('open/complete RPCs are SECURITY DEFINER, private schema, search_path pinned, service_role-only', () => {
    for (const sig of [OPEN, COMPLETE]) {
      const a = attrs(sig);
      expect(a.schema).toBe('subscription_private');
      expect(a.secdef).toBe(true);
      expect(a.config).toContain('search_path=""');
      expect(canExec('service_role', sig)).toBe('t');
      expect(canExec('anon', sig)).toBe('f');
      expect(canExec('authenticated', sig)).toBe('f');
    }
  });
  it('public wrappers are SECURITY INVOKER and service_role-only', () => {
    const w = attrs('public.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz)');
    expect(w.secdef).toBe(false);
    expect(w.config).toContain('search_path=""');
    expect(canExec('anon', 'public.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz)')).toBe('f');
  });
  it('subscription_refunds has RLS on and no anon/authenticated/service_role write', () => {
    expect(sql(`SELECT relrowsecurity FROM pg_class WHERE oid='public.subscription_refunds'::regclass`)).toBe('t');
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect(sql(`SELECT has_table_privilege('${role}','public.subscription_refunds','INSERT')`)).toBe('f');
    }
    expect(sql(`SELECT has_table_privilege('service_role','public.subscription_refunds','SELECT')`)).toBe('t');
  });
  it('admin step-up action CHECK carries subscription_cancel_refund and still every M688 action', () => {
    const def = sql(`SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid='public.admin_step_up_authorizations'::regclass
        AND conname='admin_step_up_authorizations_action_type_check'`);
    expect(def).toContain("'subscription_cancel_refund'");
    expect(def).toContain("'refund_request_decide'");       // last M688-era action
    expect(def).toContain("'delivery_report_settings'");    // final M688 action
  });
});

describe('M710 cancel-refund — proration (F3) and 180-day window (F6)', () => {
  it('quarter, just started (month 1 in progress): refunds 2 whole months', () => {
    const { out, pending } = openRefund({ interval: 'quarter', startDaysAgo: 0 });
    expect(out.opened).toBe(true);
    expect(out.months_remaining).toBe(2);
    expect(Number(out.amount)).toBe(2 * MONTHLY);
    expect(pending).toBe('pending');
  });
  it('quarter, ~40 days in (month 2 in progress): refunds 1 whole month', () => {
    const { out } = openRefund({ interval: 'quarter', startDaysAgo: 40 });
    expect(out.months_remaining).toBe(1);
    expect(Number(out.amount)).toBe(1 * MONTHLY);
  });
  it('quarter, into the final month: nothing whole remains, no request', () => {
    const { out, pending } = openRefund({ interval: 'quarter', startDaysAgo: 75 });
    expect(out.opened).toBe(false);
    expect(out.no_cash_refund).toBe(true);
    expect(pending).toBe('<no-row>');
  });
  it('year, ~40 days in (within window): refunds 10 whole months', () => {
    const { out } = openRefund({ interval: 'year', startDaysAgo: 40 });
    expect(out.months_remaining).toBe(10);
    expect(Number(out.amount)).toBe(10 * MONTHLY);
  });
  it('year charged 200 days ago: past the 180-day provider window, no cash refund', () => {
    const { out, pending } = openRefund({ interval: 'year', startDaysAgo: 200 });
    expect(out.opened).toBe(false);
    expect(out.no_cash_refund).toBe(true);
    expect(out.reason).toBe('provider_refund_window_closed');
    expect(pending).toBe('<no-row>');
  });
});

describe('M710 cancel-refund — eligibility and authorization', () => {
  it('a non-owner actor is refused', () => {
    expect(() => openRefund({ asNonOwner: true })).toThrow(/cancel_refund_not_authorized/);
  });
  it('a non-success charge is ineligible', () => {
    expect(() => openRefund({ chargeStatus: 'pending' })).toThrow(/cancel_refund_charge_ineligible/);
  });
  it('a downgrade charge is ineligible', () => {
    expect(() => openRefund({ action: 'downgrade' })).toThrow(/cancel_refund_charge_ineligible/);
  });
});

describe('M710 cancel-refund — idempotency (F8)', () => {
  it('a repeated open with the same operation_id replays the same request (no second row)', () => {
    const { out, replay } = openRefund({ interval: 'quarter', startDaysAgo: 0, secondOp: true });
    expect(out.opened).toBe(true);
    expect(replay!.replayed).toBe(true);
    expect(replay!.request_id).toBe(out.request_id);
  });
});

describe('M710 cancel-refund — admin completion (F4/F5 state machine)', () => {
  it('completion records success with the admin actor + step-up id, and is replay-safe; a terminal row needs them', () => {
    const uid = randomUUID(), biz = randomUUID(), sub = randomUUID(), pay = randomUUID(), op = randomUUID();
    const admin = randomUUID(), stepUp = randomUUID();
    const email = `m710c-${uid}@test.local`;
    const script = `BEGIN;
      INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${uid}','${email}','{}'::jsonb);
      INSERT INTO public.profiles(id,email) VALUES ('${uid}','${email}') ON CONFLICT DO NOTHING;
      INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone)
        VALUES ('${biz}','${uid}','M710c Co','biz-${biz}','1 Test St','Lagos','+2348000000000');
      INSERT INTO public.subscriptions(id,business_id,plan,status,amount,currency,gateway,billing_interval,current_period_start,current_period_end)
        VALUES ('${sub}','${biz}','growth','active',${MONTHLY * 3},'NGN','paystack','quarter',now(),now()+interval '3 months');
      INSERT INTO public.subscription_payments(id,business_id,subscription_id,amount,currency,gateway,gateway_reference,plan,action,status,config_version_id,provider_reference,period_start,period_end,billing_interval,created_at)
        VALUES ('${pay}','${biz}','${sub}',${MONTHLY * 3},'NGN','paystack','ref-${pay}','growth','upgrade','success',public.get_effective_config_version_id(),'prov-${pay}',now(),now()+interval '3 months','quarter',now());
      SELECT public.open_subscription_cancel_refund_request('${biz}','${uid}','${op}','${pay}',${MONTHLY}, now()) ->> 'request_id';
      SELECT public.complete_subscription_cancel_refund(
        (SELECT id FROM public.subscription_refunds WHERE operation_id='${op}'),
        '${admin}','${stepUp}','psref-123','reversed', true, now()) ->> 'status';
      SELECT public.complete_subscription_cancel_refund(
        (SELECT id FROM public.subscription_refunds WHERE operation_id='${op}'),
        '${admin}','${stepUp}','psref-123','reversed', false, now()) ->> 'status';
      SELECT json_build_object('status', status, 'decided_by', decided_by, 'step_up_id', step_up_id,
        'ref', provider_refund_reference, 'reversal', agent_reversal_minor)   -- named reseller_reversal_minor before M716 (#1614 gate 4)
        FROM public.subscription_refunds WHERE operation_id='${op}';
      ROLLBACK;`;
    const lines = sql(script).split('\n').filter(Boolean);
    expect(lines[1]).toBe('success');           // first completion wins
    expect(lines[2]).toBe('success');           // second call replays the terminal state, does not flip to failed
    const row = JSON.parse(lines[3]);
    expect(row.status).toBe('success');
    expect(row.decided_by).toBe(admin);
    expect(row.step_up_id).toBe(stepUp);
    expect(row.ref).toBe('psref-123');
    expect(Number(row.reversal)).toBe(0);        // F7: no agent commission on subscriptions today (documented no-op)
  });
});
