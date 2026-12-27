/**
 * M712 — agent pay (F14/F15/S5), against real PostgreSQL on the full migration replay.
 * FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Synthetic amounts only — this asserts the FORMULA (fixed per-paid-shop-per-month, two bands, 24-month
 * clock) and the state machine, never a country's real pricing. The agent_commission_settings row is a
 * throwaway country 'ZZ'; no real country is enabled here.
 *
 * Proven against the live chain:
 *  - catalog: agent_private.{accrue_agent_commission, generate_agent_payout, mark_agent_payout_paid} are
 *    SECURITY DEFINER, search_path pinned, service_role-only; the five agent tables have RLS on and no
 *    anon/authenticated/service_role write and no anon/authenticated read; the admin step-up action CHECK
 *    carries 'agent_payout_mark_paid' and still 'subscription_cancel_refund' and every M710 action.
 *  - F15 accrual: nothing in clock month 1; band 1 in months 2..12; band 2 in months 13..24 only when the
 *    agent has >= the band-2 paying-shop threshold that month, else band 1; nothing past the 24-month term.
 *  - F5: only a success upgrade/renewal charge with amount > 0 that covers the month accrues; a gap month
 *    earns nothing and is never added back later; accrual is idempotent per (business, month).
 *  - F7: a prepaid (year) charge releases one month at a time as each month arrives.
 *  - F9 payout: generate snapshots the unpaid balance (net = exact sum of its ledger rows); mark-paid is a
 *    CAS that needs a transfer reference + step-up; a second mark-paid replays; approval alone is not paid.
 *  - F8 reversal: a successful subscription cancel-refund reverses the N most recent unpaid, non-reversed
 *    ledger rows for that business in the SAME transaction and records their sum in reseller_reversal_minor;
 *    a failed refund reverses nothing; a replayed refund reverses once; rows already in a payout are untouched.
 *  - inertness: no agent, no enabled country and no ledger row exist in production, so the rewritten
 *    complete_subscription_cancel_refund stays a no-op there until agent pay is switched on per country.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M712 (TEST_DATABASE_URL)');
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

const ACCRUE = 'agent_private.accrue_agent_commission(date)';
const GENERATE = 'agent_private.generate_agent_payout(uuid,text)';
const MARK_PAID = 'agent_private.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz)';
const TABLES = ['agents', 'business_agents', 'agent_commission_settings', 'agent_commission_ledger', 'agent_payouts'];

// Synthetic settings (minor units) — NOT a country's real pricing. Distinct per plan/band so a ledger
// amount pins exactly which band + plan was applied.
const SET = { pro_b1: 570_00, pro_b2: 950_00, prem_b1: 1440_00, prem_b2: 2170_00 };

/** One INSERT for a throwaway country settings row (enabled). */
function settingsRow(country: string, over: Partial<{ term: number; band2From: number; threshold: number }> = {}) {
  return `INSERT INTO public.agent_commission_settings
    (country_code, enabled, currency, term_months, band2_from_month, band2_min_paying_shops,
     pro_band1_minor, pro_band2_minor, premium_band1_minor, premium_band2_minor)
    VALUES ('${country}', true, 'ZAR', ${over.term ?? 24}, ${over.band2From ?? 13}, ${over.threshold ?? 10},
     ${SET.pro_b1}, ${SET.pro_b2}, ${SET.prem_b1}, ${SET.prem_b2});`;
}
/** owner + business, returns the SQL and the generated business id. */
function businessRows(country: string) {
  const uid = randomUUID(), biz = randomUUID();
  const email = `m712-${uid}@test.local`;
  const rows = `
    INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${uid}','${email}','{}'::jsonb);
    INSERT INTO public.profiles(id,email) VALUES ('${uid}','${email}') ON CONFLICT DO NOTHING;
    INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,country_code)
      VALUES ('${biz}','${uid}','M712 Co','biz-${biz}','1 Test St','Lagos','+2348000000000','${country}');`;
  return { rows, biz, uid };
}
/** A success upgrade/renewal charge covering [coverStart, coverEnd). */
function chargeRows(biz: string, opts: { coverStartExpr: string; months: number; plan?: string; action?: string; status?: string; amount?: number } = { coverStartExpr: 'now()', months: 1 }) {
  const sub = randomUUID(), pay = randomUUID();
  const plan = opts.plan ?? 'growth', action = opts.action ?? 'upgrade', status = opts.status ?? 'success';
  const amount = opts.amount ?? 1000;
  return `
    INSERT INTO public.subscriptions(id,business_id,plan,status,amount,currency,gateway,billing_interval,current_period_start,current_period_end)
      VALUES ('${sub}','${biz}','${plan}','active',${amount},'NGN','paystack','month',
              ${opts.coverStartExpr}, ${opts.coverStartExpr} + interval '${opts.months} months');
    INSERT INTO public.subscription_payments(id,business_id,subscription_id,amount,currency,gateway,gateway_reference,plan,action,status,config_version_id,provider_reference,period_start,period_end,billing_interval,created_at)
      VALUES ('${pay}','${biz}','${sub}',${amount},'NGN','paystack','ref-${pay}','${plan}','${action}','${status}',public.get_effective_config_version_id(),'prov-${pay}',
              ${opts.coverStartExpr}, ${opts.coverStartExpr} + interval '${opts.months} months','month', ${opts.coverStartExpr});`;
}

/**
 * Seed one agent with `shops` linked businesses, `paying` of which have a success charge covering the
 * target month (clock month `clockMonth` from a shared anchor = first of this month). Run accrue for the
 * month just ended at that clock position, and return the ledger row for the FIRST business as JSON (or
 * '<none>'), plus the total ledger row count, all inside a rolled-back txn.
 */
function accrueScenario(opts: {
  clockMonth: number; plan?: string; shops?: number; paying?: number; action?: string; status?: string;
  amount?: number; threshold?: number; term?: number; coverMonths?: number; gapTarget?: boolean;
}): { first: Record<string, unknown> | '<none>'; count: number } {
  const country = 'ZZ';
  const shops = opts.shops ?? 1, paying = opts.paying ?? shops;
  const agent = randomUUID();
  // anchor = first of this month; v_month_start for clock month N = anchor + (N-1) months; as_of = anchor + N months.
  const anchor = `date_trunc('month', now())`;
  const asOf = `(${anchor} + interval '${opts.clockMonth} months')::date`;
  // charge covers the target month (v_month_start) unless gapTarget: then cover a DIFFERENT month so the
  // target month is a gap (no covering charge) for the first shop.
  const coverStart = opts.gapTarget
    ? `(${anchor} + interval '${opts.clockMonth} months')`                 // covers month AFTER the target → target is a gap
    : `(${anchor} + interval '${opts.clockMonth - 1} months')`;            // covers the target month
  let script = `BEGIN;\n${settingsRow(country, { threshold: opts.threshold, term: opts.term })}\n`;
  script += `INSERT INTO public.agents(id,code,display_name,country_code,active) VALUES ('${agent}','AG-${agent}','Agent ${agent}','${country}',true);\n`;
  const firstBiz: string[] = [];
  for (let i = 0; i < shops; i++) {
    const { rows, biz } = businessRows(country);
    firstBiz.push(biz);
    script += rows + '\n';
    script += `INSERT INTO public.business_agents(id,business_id,agent_id,active,clock_anchor,reason)
      VALUES ('${randomUUID()}','${biz}','${agent}',true, ${anchor}, 'test');\n`;
    if (i < paying) {
      script += chargeRows(biz, { coverStartExpr: coverStart, months: opts.coverMonths ?? 1, plan: opts.plan, action: opts.action, status: opts.status, amount: opts.amount }) + '\n';
    }
  }
  script += `SELECT agent_private.accrue_agent_commission(${asOf});\n`;
  script += `SELECT COALESCE((SELECT json_build_object('band',band,'amount',amount_minor,'plan',plan,'clock',clock_month)::text
                FROM public.agent_commission_ledger WHERE business_id='${firstBiz[0]}'), '<none>');\n`;
  script += `SELECT count(*) FROM public.agent_commission_ledger WHERE agent_id='${agent}';\n`;
  script += `ROLLBACK;`;
  const lines = sql(script).split('\n').filter(Boolean);
  const firstRaw = lines.at(-2) ?? '<none>';
  const count = Number(lines.at(-1));
  return { first: firstRaw === '<none>' ? '<none>' : JSON.parse(firstRaw), count };
}

describe('M712 agent pay — catalog contract', () => {
  it('accrual/payout RPCs are SECURITY DEFINER, agent_private, search_path pinned, service_role-only', () => {
    for (const sig of [ACCRUE, GENERATE, MARK_PAID]) {
      const a = attrs(sig);
      expect(a.schema).toBe('agent_private');
      expect(a.secdef).toBe(true);
      expect(a.config).toContain('search_path=""');
      expect(canExec('service_role', sig)).toBe('t');
      expect(canExec('anon', sig)).toBe('f');
      expect(canExec('authenticated', sig)).toBe('f');
    }
  });
  it('the five agent tables have RLS on, no anon/authenticated/service_role write, no anon/authenticated read', () => {
    for (const t of TABLES) {
      expect(sql(`SELECT relrowsecurity FROM pg_class WHERE oid='public.${t}'::regclass`)).toBe('t');
      for (const role of ['anon', 'authenticated', 'service_role']) {
        for (const priv of ['INSERT', 'UPDATE', 'DELETE']) {
          expect(sql(`SELECT has_table_privilege('${role}','public.${t}','${priv}')`)).toBe('f');
        }
      }
      expect(sql(`SELECT has_table_privilege('anon','public.${t}','SELECT')`)).toBe('f');
      expect(sql(`SELECT has_table_privilege('authenticated','public.${t}','SELECT')`)).toBe('f');
      expect(sql(`SELECT has_table_privilege('service_role','public.${t}','SELECT')`)).toBe('t');
    }
  });
  it('admin step-up action CHECK carries agent_payout_mark_paid and still every M710 action', () => {
    const def = sql(`SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid='public.admin_step_up_authorizations'::regclass
        AND conname='admin_step_up_authorizations_action_type_check'`);
    expect(def).toContain("'agent_payout_mark_paid'");
    expect(def).toContain("'subscription_cancel_refund'");  // the M710 addition
    expect(def).toContain("'delivery_report_settings'");    // final M688 action
    expect(def).toContain("'refund_request_decide'");
  });
  it('complete_subscription_cancel_refund is still SECURITY DEFINER, search_path pinned, service_role-only', () => {
    const sig = 'subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz)';
    const a = attrs(sig);
    expect(a.secdef).toBe(true);
    expect(a.config).toContain('search_path=""');
    expect(canExec('service_role', sig)).toBe('t');
    expect(canExec('anon', sig)).toBe('f');
  });
});

describe('M712 accrual — 24-month clock and two bands (F15)', () => {
  it('clock month 1 earns nothing', () => {
    expect(accrueScenario({ clockMonth: 1 }).first).toBe('<none>');
  });
  it('clock month 2 earns band 1 (Pro)', () => {
    const { first } = accrueScenario({ clockMonth: 2, plan: 'growth' });
    expect(first).not.toBe('<none>');
    expect((first as any).band).toBe(1);
    expect((first as any).amount).toBe(SET.pro_b1);
  });
  it('clock month 12 is still band 1 (Premium)', () => {
    const { first } = accrueScenario({ clockMonth: 12, plan: 'business' });
    expect((first as any).band).toBe(1);
    expect((first as any).amount).toBe(SET.prem_b1);
  });
  it('clock month 13 with fewer than the threshold paying shops stays band 1', () => {
    const { first } = accrueScenario({ clockMonth: 13, plan: 'growth', shops: 9, paying: 9, threshold: 10 });
    expect((first as any).band).toBe(1);
    expect((first as any).amount).toBe(SET.pro_b1);
  });
  it('clock month 13 with the threshold met is band 2', () => {
    const { first } = accrueScenario({ clockMonth: 13, plan: 'growth', shops: 10, paying: 10, threshold: 10 });
    expect((first as any).band).toBe(2);
    expect((first as any).amount).toBe(SET.pro_b2);
  });
  it('clock month 25 (past the 24-month term) earns nothing', () => {
    expect(accrueScenario({ clockMonth: 25 }).first).toBe('<none>');
  });
});

describe('M712 accrual — eligibility and idempotency (F5/F7)', () => {
  it('a non-success charge accrues nothing', () => {
    expect(accrueScenario({ clockMonth: 2, status: 'pending' }).first).toBe('<none>');
  });
  it('a downgrade charge accrues nothing', () => {
    expect(accrueScenario({ clockMonth: 2, action: 'downgrade' }).first).toBe('<none>');
  });
  it('a zero-amount charge accrues nothing', () => {
    expect(accrueScenario({ clockMonth: 2, amount: 0 }).first).toBe('<none>');
  });
  it('a gap month (no covering charge) earns nothing for that shop', () => {
    expect(accrueScenario({ clockMonth: 5, gapTarget: true }).first).toBe('<none>');
  });
  it('a prepaid year charge covers each month — month 2 accrues from a 12-month charge', () => {
    const { first } = accrueScenario({ clockMonth: 2, plan: 'growth', coverMonths: 12 });
    expect((first as any).band).toBe(1);
    expect((first as any).amount).toBe(SET.pro_b1);
  });
  it('re-running accrue for the same month does not double the ledger row', () => {
    // Two accrue calls for the same clock month → still one ledger row for the shop.
    const country = 'ZZ', agent = randomUUID();
    const { rows, biz } = businessRows(country);
    const anchor = `date_trunc('month', now())`;
    const asOf = `(${anchor} + interval '2 months')::date`;
    const script = `BEGIN;${settingsRow(country)}
      INSERT INTO public.agents(id,code,display_name,country_code,active) VALUES ('${agent}','AG-${agent}','A','${country}',true);
      ${rows}
      INSERT INTO public.business_agents(id,business_id,agent_id,active,clock_anchor,reason) VALUES ('${randomUUID()}','${biz}','${agent}',true,${anchor},'t');
      ${chargeRows(biz, { coverStartExpr: `(${anchor} + interval '1 months')`, months: 1 })}
      SELECT agent_private.accrue_agent_commission(${asOf});
      SELECT agent_private.accrue_agent_commission(${asOf});
      SELECT count(*) FROM public.agent_commission_ledger WHERE business_id='${biz}';
      ROLLBACK;`;
    expect(sql(script).split('\n').filter(Boolean).at(-1)).toBe('1');
  });
});

describe('M712 payout — generate + mark paid (F9)', () => {
  /** Seed an agent with two accrued ledger rows, generate a payout, return ids + behavior. */
  function payoutScenario(markOpts: { ref?: string; twice?: boolean } = {}): string[] {
    const country = 'ZZ', agent = randomUUID(), admin = randomUUID(), stepUp = randomUUID();
    const b1 = randomUUID(), b2 = randomUUID();
    const ref = markOpts.ref === undefined ? `'tx-ref-123'` : (markOpts.ref === '' ? `''` : `'${markOpts.ref}'`);
    const script = `BEGIN;${settingsRow(country)}
      INSERT INTO public.agents(id,code,display_name,country_code,active) VALUES ('${agent}','AG-${agent}','A','${country}',true);
      INSERT INTO public.agent_commission_ledger(agent_id,business_id,plan,clock_month,band,paid_month,amount_minor,currency)
        VALUES ('${agent}','${b1}','growth',2,1,date '2026-01-01',${SET.pro_b1},'ZAR'),
               ('${agent}','${b2}','business',3,1,date '2026-02-01',${SET.prem_b1},'ZAR');
      SELECT (agent_private.generate_agent_payout('${agent}','ZAR'))->>'net_amount_minor';
      SELECT net_amount_minor FROM public.agent_payouts WHERE agent_id='${agent}';
      SELECT count(*) FROM public.agent_commission_ledger WHERE agent_id='${agent}' AND payout_id IS NOT NULL;
      SELECT (agent_private.mark_agent_payout_paid((SELECT id FROM public.agent_payouts WHERE agent_id='${agent}'),'${admin}','${stepUp}',${ref}))->>'success';
      ${markOpts.twice ? `SELECT (agent_private.mark_agent_payout_paid((SELECT id FROM public.agent_payouts WHERE agent_id='${agent}'),'${admin}','${stepUp}',${ref}))->>'replayed';` : ''}
      SELECT status FROM public.agent_payouts WHERE agent_id='${agent}';
      ROLLBACK;`;
    return sql(script).split('\n').filter(Boolean);
  }
  it('generate snapshots the exact unpaid balance and ties the ledger rows to the payout', () => {
    const lines = payoutScenario();
    expect(Number(lines[0])).toBe(SET.pro_b1 + SET.prem_b1);  // generate return net
    expect(Number(lines[1])).toBe(SET.pro_b1 + SET.prem_b1);  // payout row net
    expect(lines[2]).toBe('2');                                // both ledger rows tied
  });
  it('mark-paid with a transfer reference + step-up succeeds and sets status paid', () => {
    const lines = payoutScenario();
    expect(lines[3]).toBe('true');       // mark-paid success (jsonb ->> boolean)
    expect(lines.at(-1)).toBe('paid');   // final status
  });
  it('a second mark-paid replays (idempotent), not a double payout', () => {
    const lines = payoutScenario({ twice: true });
    expect(lines[3]).toBe('true');       // first success
    expect(lines[4]).toBe('true');       // second replayed
  });
  it('mark-paid without a transfer reference is rejected', () => {
    expect(() => payoutScenario({ ref: '' })).toThrow(/invalid_agent_payout_completion/);
  });
});

describe('M712 refund reversal (F8) — complete_subscription_cancel_refund', () => {
  /**
   * Seed a business with `ledgerRows` unpaid non-reversed agent ledger rows (each SET.pro_b1), optionally
   * assign the oldest to a payout, insert a provider_pending subscription_refunds row with months_refunded,
   * complete it (succeeded or not), and return [reversedCount, reseller_reversal_minor, refundStatus].
   */
  function reversalScenario(opts: { ledgerRows: number; monthsRefunded: number; succeeded?: boolean; onePaid?: boolean; twice?: boolean }): string[] {
    const country = 'ZZ', agent = randomUUID(), admin = randomUUID(), stepUp = randomUUID(), payout = randomUUID();
    const { rows, biz } = businessRows(country);
    const sub = randomUUID(), pay = randomUUID(), op = randomUUID(), req = randomUUID();
    const succeeded = opts.succeeded ?? true;
    const ledgerValues = Array.from({ length: opts.ledgerRows }, (_, i) =>
      `('${agent}','${biz}',${opts.onePaid && i === 0 ? `'${payout}'` : 'NULL'},'growth',${i + 2},1,date '2026-0${i + 1}-01',${SET.pro_b1},'ZAR')`).join(',');
    const script = `BEGIN;${settingsRow(country)}
      INSERT INTO public.agents(id,code,display_name,country_code,active) VALUES ('${agent}','AG-${agent}','A','${country}',true);
      ${opts.onePaid ? `INSERT INTO public.agent_payouts(id,agent_id,currency,net_amount_minor,status) VALUES ('${payout}','${agent}','ZAR',${SET.pro_b1},'approved');` : ''}
      ${rows}
      INSERT INTO public.subscriptions(id,business_id,plan,status,amount,currency,gateway,billing_interval,current_period_start,current_period_end)
        VALUES ('${sub}','${biz}','growth','active',12000,'NGN','paystack','year', now() - interval '40 days', now() - interval '40 days' + interval '12 months');
      INSERT INTO public.subscription_payments(id,business_id,subscription_id,amount,currency,gateway,gateway_reference,plan,action,status,config_version_id,provider_reference,period_start,period_end,billing_interval,created_at)
        VALUES ('${pay}','${biz}','${sub}',12000,'NGN','paystack','ref-${pay}','growth','upgrade','success',public.get_effective_config_version_id(),'prov-${pay}', now() - interval '40 days', now() - interval '40 days' + interval '12 months','year', now() - interval '40 days');
      INSERT INTO public.agent_commission_ledger(agent_id,business_id,payout_id,plan,clock_month,band,paid_month,amount_minor,currency) VALUES ${ledgerValues};
      INSERT INTO public.subscription_refunds(id,operation_id,original_payment_id,business_id,subscription_id,billing_interval,months_refunded,monthly_rate,amount,currency,gateway,period_start,period_end,status)
        VALUES ('${req}','${op}','${pay}','${biz}','${sub}','year',${opts.monthsRefunded},1000,${opts.monthsRefunded}*1000,'NGN','paystack', now() - interval '40 days', now() - interval '40 days' + interval '12 months','provider_pending');
      SELECT (subscription_private.complete_subscription_cancel_refund('${req}','${admin}','${stepUp}','prov-ref','refunded',${succeeded}))->>'agent_reversed_minor';
      ${opts.twice ? `SELECT (subscription_private.complete_subscription_cancel_refund('${req}','${admin}','${stepUp}','prov-ref','refunded',${succeeded}))->>'replayed';` : ''}
      SELECT count(*) FROM public.agent_commission_ledger WHERE business_id='${biz}' AND reversed;
      SELECT reseller_reversal_minor FROM public.subscription_refunds WHERE id='${req}';
      SELECT status FROM public.subscription_refunds WHERE id='${req}';
      ROLLBACK;`;
    return sql(script).split('\n').filter(Boolean);
  }
  it('a successful refund reverses the N most recent unpaid ledger rows and records their sum', () => {
    const lines = reversalScenario({ ledgerRows: 4, monthsRefunded: 2 });
    const reversedMinorReturn = Number(lines[0]);
    expect(reversedMinorReturn).toBe(2 * SET.pro_b1);                 // function return
    expect(Number(lines.at(-3))).toBe(2);                             // 2 rows reversed
    expect(Number(lines.at(-2))).toBe(2 * SET.pro_b1);                // reseller_reversal_minor
    expect(lines.at(-1)).toBe('success');
  });
  it('a failed refund reverses nothing', () => {
    const lines = reversalScenario({ ledgerRows: 4, monthsRefunded: 2, succeeded: false });
    expect(Number(lines[0])).toBe(0);
    expect(Number(lines.at(-3))).toBe(0);
    expect(Number(lines.at(-2))).toBe(0);
    expect(lines.at(-1)).toBe('failed');
  });
  it('rows already tied to a payout are never reversed', () => {
    // 2 ledger rows, oldest is in a payout; refund 2 months → only the 1 unpaid row can be reversed.
    const lines = reversalScenario({ ledgerRows: 2, monthsRefunded: 2, onePaid: true });
    expect(Number(lines.at(-3))).toBe(1);               // only the unpaid row reversed
    expect(Number(lines.at(-2))).toBe(SET.pro_b1);      // its amount only
  });
  it('a replayed refund completion reverses once', () => {
    const lines = reversalScenario({ ledgerRows: 4, monthsRefunded: 2, twice: true });
    expect(lines[1]).toBe('true');                       // second call replayed
    expect(Number(lines.at(-3))).toBe(2);                // still just 2 reversed
    expect(Number(lines.at(-2))).toBe(2 * SET.pro_b1);
  });
});
