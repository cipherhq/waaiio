/**
 * M715 — agent pay admin (#1614 F14 F1/F2/F9) and the monthly caller, against real PostgreSQL on the full
 * migration replay. FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Synthetic amounts and throwaway countries ('ZZ', 'ZY') only — no real country is enabled here.
 *
 * Proven:
 *  - catalog: every agent_private function is SECURITY DEFINER with search_path pinned and not executable by
 *    PUBLIC/anon/authenticated; the M715 public wrappers are SECURITY INVOKER and service_role-only; the step-up
 *    CHECK is the M712 set plus agent_manage and agent_payout_generate (64 literals).
 *  - step-up is consumed INSIDE each write, bound to admin, session, action, target and the exact inputs. The
 *    hash is built from the SAME TypeScript params objects the admin app prepares (lib/agents/admin.ts +
 *    stableStringify), so this proves the TS ↔ SQL canonical match. Wrong inputs, another admin, a reused or a
 *    stale step-up are all refused and nothing changes.
 *  - F1: only a same-country, active agent can be linked; removing and re-linking a shop's agent never resets
 *    the 24-month clock, and the agent keeps its ledger rows (M716: a shop can never move to a different agent). The monthly caller stamps the clock once on a shop
 *    that paid after it was linked, and never moves it.
 *  - B1: no agent_private function sets a payout 'rejected' (no reject/release path exists).
 *  - F9: generate leaves the payout 'approved' (owed, not paid); mark-paid needs a transfer reference bound into
 *    the step-up; two admins marking the same payout at the same time in two real sessions: exactly one wins,
 *    the other is told it was already paid, one audit row.
 *  - end to end: enabled throwaway country → link → monthly caller accrues band 1 → overview/detail read it →
 *    generate → mark paid.
 *  - inertness: with no enabled country the monthly caller writes no ledger row.
 *  - band 2 (Owner decision 2026-12-29, option A): a shop whose month was refunded does not count toward the
 *    agent's 10 paying shops. 10 paying → the higher rate; 9 paying + 1 refunded → the lower rate.
 *  - rollback: docs/ops/715-agent-pay-admin-rollback.sql, run after M716's rollback (in-place-rewrite order),
 *    returns the catalog to M712 (run in a transaction
 *    that is rolled back) and refuses while a step-up row uses an action it removes.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { agentStepUpParams } from '@/lib/agents/admin';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M715 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
/** Runs a script that must fail; returns the error text. */
function sqlError(statement: string): string {
  try { sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr ?? e); }
  throw new Error('expected the script to fail');
}
const lines = (out: string) => out.split('\n').filter(Boolean);
const hash = (params: Record<string, unknown>) => createHash('sha256').update(stableStringify(params)).digest('hex');
const q = (v: string | null) => (v === null ? 'NULL' : `'${v.replace(/'/g, "''")}'`);

/** auth user + profile (the audit row's actor). */
function adminRows(id: string) {
  const email = `m715-admin-${id}@test.local`;
  return `INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${id}','${email}','{"role":"admin"}'::jsonb);
    INSERT INTO public.profiles(id,email) VALUES ('${id}','${email}') ON CONFLICT DO NOTHING;`;
}
/** A verified, unconsumed step-up. `verifiedAgo` in minutes. */
function stepUpRow(o: { id: string; admin: string; session: string; action: string; target: string | null; params: Record<string, unknown>; verifiedAgo?: number }) {
  return `INSERT INTO public.admin_step_up_authorizations(id,admin_user_id,session_id,action_type,target_id,params_hash,verified_at,expires_at)
    VALUES ('${o.id}','${o.admin}','${o.session}','${o.action}',${q(o.target)},'${hash(o.params)}',
            now() - interval '${o.verifiedAgo ?? 0} minutes', now() + interval '5 minutes');`;
}
function businessRows(biz: string, country: string) {
  const uid = randomUUID(), email = `m715-${uid}@test.local`;
  return `INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${uid}','${email}','{}'::jsonb);
    INSERT INTO public.profiles(id,email) VALUES ('${uid}','${email}') ON CONFLICT DO NOTHING;
    INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,country_code)
      VALUES ('${biz}','${uid}','M715 Co','biz-${biz}','1 Test St','Lagos','+2348000000000','${country}');`;
}
/** A success charge covering [start, start + months). */
function chargeRows(biz: string, startExpr: string, months = 1, plan = 'growth', pay = randomUUID()) {
  const sub = randomUUID();
  // One subscription row per shop (idx_subscriptions_business_unique): a later charge reuses it.
  return `INSERT INTO public.subscriptions(id,business_id,plan,status,amount,currency,gateway,billing_interval,current_period_start,current_period_end)
      VALUES ('${sub}','${biz}','${plan}','active',1000,'NGN','paystack','month',${startExpr},${startExpr} + interval '${months} months')
      ON CONFLICT (business_id) DO NOTHING;
    INSERT INTO public.subscription_payments(id,business_id,subscription_id,amount,currency,gateway,gateway_reference,plan,action,status,config_version_id,provider_reference,period_start,period_end,billing_interval,created_at)
      VALUES ('${pay}','${biz}',(SELECT id FROM public.subscriptions WHERE business_id = '${biz}'),1000,'NGN','paystack','ref-${pay}','${plan}','upgrade','success',public.get_effective_config_version_id(),'prov-${pay}',
              ${startExpr},${startExpr} + interval '${months} months','month',${startExpr});`;
}
const agentRow = (id: string, country: string, active = true) =>
  `INSERT INTO public.agents(id,code,display_name,country_code,active) VALUES ('${id}','AG-${id.slice(0, 8)}','Agent','${country}',${active});`;
const SETTINGS = `INSERT INTO public.agent_commission_settings
    (country_code, enabled, currency, pro_band1_minor, pro_band2_minor, premium_band1_minor, premium_band2_minor)
    VALUES ('ZZ', true, 'ZAR', 57000, 95000, 144000, 217000);`;

const NEW_FNS = [
  'agent_private.admin_create_agent(uuid,text,uuid,text,text,text)',
  'agent_private.admin_update_agent(uuid,text,uuid,uuid,text,boolean,text)',
  'agent_private.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text)',
  'agent_private.admin_generate_agent_payout(uuid,text,uuid,uuid,text)',
  'agent_private.admin_mark_agent_payout_paid(uuid,text,uuid,uuid,text)',
  'agent_private.run_agent_commission_month(date)',
  'agent_private.admin_agent_overview()',
  'agent_private.admin_agent_detail(uuid)',
];
const WRAPPERS = NEW_FNS.map(f => f.replace('agent_private.', 'public.'));

describe('M715 catalog contract', () => {
  it('every agent_private function is SECURITY DEFINER, search_path pinned, never PUBLIC/anon/authenticated', () => {
    const rows = lines(sql(`SELECT p.oid::regprocedure::text || '|' || p.prosecdef || '|' || COALESCE(array_to_string(p.proconfig, ','), '')
        || '|' || has_function_privilege('anon', p.oid, 'EXECUTE') || '|' || has_function_privilege('authenticated', p.oid, 'EXECUTE')
      FROM pg_proc p WHERE p.pronamespace = 'agent_private'::regnamespace ORDER BY 1`));
    expect(rows.length).toBeGreaterThanOrEqual(13);
    for (const r of rows) expect(r.split('|').slice(1)).toEqual(['true', 'search_path=""', 'false', 'false']);
    for (const f of NEW_FNS) {
      expect(sql(`SELECT has_function_privilege('service_role', '${f}'::regprocedure, 'EXECUTE')`)).toBe('t');
    }
    for (const helper of ['agent_private.first_paid_at(uuid)', 'agent_private.shop_clock_anchor(uuid)']) {
      expect(sql(`SELECT has_function_privilege('service_role', '${helper}'::regprocedure, 'EXECUTE')`)).toBe('f');
    }
  });

  it('public wrappers are SECURITY INVOKER, search_path pinned, service_role-only', () => {
    for (const f of WRAPPERS) {
      const r = sql(`SELECT prosecdef || '|' || array_to_string(proconfig, ',') || '|' || has_function_privilege('anon', oid, 'EXECUTE')
        || '|' || has_function_privilege('authenticated', oid, 'EXECUTE') || '|' || has_function_privilege('service_role', oid, 'EXECUTE')
        FROM pg_proc WHERE oid = '${f}'::regprocedure`);
      expect({ f, r }).toEqual({ f, r: 'false|search_path=""|false|false|true' });
    }
  });

  it('the step-up CHECK is the M712 set plus agent_manage and agent_payout_generate', () => {
    const def = sql(`SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'admin_step_up_authorizations_action_type_check'`);
    const literals = [...def.matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
    expect(literals).toHaveLength(64);
    for (const a of ['agent_manage', 'agent_payout_generate', 'agent_payout_mark_paid', 'subscription_cancel_refund', 'delivery_report_settings']) {
      expect(literals).toContain(a);
    }
  });

  it('the M712 accrual is rewritten in place: band-2 count skips refunded months, grants unchanged', () => {
    const r = sql(`SELECT (md5(prosrc) <> '3f8543e9119b66dc9328d474e52f97c7')::text || '|' || (prosrc ~ 'sr2\\.original_payment_id = p2\\.id')::text
      || '|' || has_function_privilege('service_role', oid, 'EXECUTE') || '|' || has_function_privilege('anon', oid, 'EXECUTE')
      || '|' || has_function_privilege('authenticated', oid, 'EXECUTE')
      FROM pg_proc WHERE oid = 'agent_private.accrue_agent_commission(date)'::regprocedure`);
    expect(r).toBe('true|true|true|false|false');
  });

  it('B1: no agent_private function can set a payout rejected (no reject/release path)', () => {
    expect(sql(`SELECT count(*) FROM pg_proc WHERE pronamespace = 'agent_private'::regnamespace AND prosrc ~* 'rejected'`)).toBe('0');
  });
});

describe('M715 step-up consumed inside the write', () => {
  const create = (o: { params?: Record<string, unknown>; code?: string; stepUpAdmin?: string; verifiedAgo?: number }) => {
    const admin = randomUUID(), other = randomUUID(), su = randomUUID();
    const code = o.code ?? `ag-${su.slice(0, 6)}`;
    const params = o.params ?? agentStepUpParams.create(code, 'Ada Agent', 'zz');
    const call = `SELECT public.admin_create_agent('${admin}','sess-1','${su}',${q(code)},'Ada Agent','zz')::text;`;
    return `BEGIN; ${adminRows(admin)} ${adminRows(other)}
      ${stepUpRow({ id: su, admin: o.stepUpAdmin === 'other' ? other : admin, session: 'sess-1', action: 'agent_manage', target: null, params, verifiedAgo: o.verifiedAgo })}
      ${call}
      SELECT code || '|' || country_code || '|' || active FROM public.agents WHERE code = upper(${q(code)});
      SELECT (consumed_at IS NOT NULL)::text FROM public.admin_step_up_authorizations WHERE id = '${su}';
      SELECT action || '|' || entity_type || '|' || (details->>'step_up_id') FROM public.admin_audit_logs WHERE actor_id = '${admin}';
      ROLLBACK;`;
  };

  it('creates the agent (upper-cased ID), consumes the step-up and writes the audit row in one go', () => {
    const out = lines(sql(create({ code: 'ag-one' })));
    expect(JSON.parse(out[0])).toMatchObject({ created: true, code: 'AG-ONE' });
    expect(out[1]).toBe('AG-ONE|ZZ|true');
    expect(out[2]).toBe('true');
    expect(out[3]).toMatch(/^agent_create\|agent\|[0-9a-f-]{36}$/);
  });

  it('refuses a step-up confirmed for different inputs, and creates nothing', () => {
    expect(sqlError(create({ code: 'ag-two', params: agentStepUpParams.create('ag-other', 'Ada Agent', 'zz') }))).toContain('step_up_invalid');
  });

  it('refuses another admin’s step-up', () => {
    expect(sqlError(create({ code: 'ag-three', stepUpAdmin: 'other' }))).toContain('step_up_invalid');
  });

  it('refuses a reused step-up (the same confirmed edit sent twice)', () => {
    const admin = randomUUID(), agent = randomUUID(), su = randomUUID();
    const params = agentStepUpParams.update('New Name', false, 'left the programme');
    const call = `SELECT public.admin_update_agent('${admin}','s','${su}','${agent}','New Name',false,'left the programme')::text;`;
    const base = `BEGIN; ${adminRows(admin)} ${agentRow(agent, 'ZZ')}
      ${stepUpRow({ id: su, admin, session: 's', action: 'agent_manage', target: agent, params })}`;
    const once = lines(sql(`${base} ${call} SELECT display_name || '|' || active FROM public.agents WHERE id = '${agent}'; ROLLBACK;`));
    expect(JSON.parse(once[0])).toMatchObject({ updated: true });
    expect(once[1]).toBe('New Name|false');
    expect(sqlError(`${base} ${call} ${call} ROLLBACK;`)).toContain('step_up_consumed');
  });

  it('refuses a stale step-up (verified more than 5 minutes ago)', () => {
    expect(sqlError(create({ code: 'ag-five', verifiedAgo: 6 }))).toContain('step_up_stale');
  });

  it('a validation refusal spends nothing (bad ID)', () => {
    expect(sqlError(create({ code: '!' }))).toContain('agent_refused: code_invalid');
  });
});

/** Script pieces for one shop and agents, all inside one rolled-back transaction. */
function linkCall(admin: string, biz: string, agent: string | null, reason: string) {
  const su = randomUUID();
  return stepUpRow({ id: su, admin, session: 's', action: 'agent_manage', target: biz, params: agentStepUpParams.link(agent, reason) })
    + `\nSELECT public.admin_set_business_agent('${admin}','s','${su}','${biz}',${q(agent)},${q(reason)})::text;`;
}

describe('M715 shop ↔ agent link (F1)', () => {
  it('only a same-country, active agent can be linked', () => {
    const admin = randomUUID(), biz = randomUUID(), foreign = randomUUID(), off = randomUUID();
    const base = `BEGIN; ${adminRows(admin)} ${businessRows(biz, 'ZZ')} ${agentRow(foreign, 'ZY')} ${agentRow(off, 'ZZ', false)}`;
    expect(sqlError(`${base} ${linkCall(admin, biz, foreign, 'brought them in')} ROLLBACK;`)).toContain('agent_refused: country_mismatch');
    expect(sqlError(`${base} ${linkCall(admin, biz, off, 'brought them in')} ROLLBACK;`)).toContain('agent_refused: agent_inactive');
  });

  it('removing and re-linking a shop’s agent never resets the clock; the agent keeps its earnings', () => {
    // M716 (Owner decision 2026-12-29, "shop cant change agent"): a shop can never move to a DIFFERENT agent
    // (agent-pay-gates-db.test.ts proves that refusal). What stays possible: remove the agent, and re-link the
    // same agent. Neither resets the 24-month clock.
    const admin = randomUUID(), biz = randomUUID(), a1 = randomUUID();
    const first = `(date_trunc('month', now()) - interval '5 months')`;
    const out = lines(sql(`BEGIN; ${adminRows(admin)} ${businessRows(biz, 'ZZ')} ${agentRow(a1, 'ZZ')}
      ${chargeRows(biz, first)}
      ${chargeRows(biz, `(date_trunc('month', now()) - interval '1 month')`)}
      ${linkCall(admin, biz, a1, 'signed them up')}
      INSERT INTO public.agent_commission_ledger(agent_id,business_id,plan,clock_month,band,paid_month,amount_minor,currency)
        VALUES ('${a1}','${biz}','growth',2,1,(date_trunc('month', now()) - interval '4 months')::date,57000,'ZAR');
      ${linkCall(admin, biz, null, 'paused by mistake')}
      ${linkCall(admin, biz, a1, 'back with the same agent')}
      SELECT count(DISTINCT clock_anchor)::text || '|' || (min(clock_anchor) = ${first})::text FROM public.business_agents WHERE business_id = '${biz}';
      SELECT string_agg(active::text, ',' ORDER BY assigned_at) FROM public.business_agents WHERE business_id = '${biz}';
      SELECT agent_id || '|' || amount_minor FROM public.agent_commission_ledger WHERE business_id = '${biz}';
      SELECT string_agg(action, ',' ORDER BY action) FROM public.admin_audit_logs WHERE entity_id = '${biz}';
      ROLLBACK;`));
    const results = out.slice(0, 3).map(l => JSON.parse(l));
    expect(results.map(r => r.changed)).toEqual([true, true, true]);
    expect(out[3]).toBe('1|true');                     // one anchor across every link = the first payment
    expect(out[4]).toBe('false,true');                 // the first link ended (history kept), the re-link is active
    expect(out[5]).toBe(`${a1}|57000`);                // the agent keeps what it earned
    expect(out[6]).toBe('agent_link_remove,agent_link_set,agent_link_set'); // one txn: same created_at, so sorted
  });

  it('linking the agent a shop already has is refused as unchanged', () => {
    const admin = randomUUID(), biz = randomUUID(), a1 = randomUUID();
    expect(sqlError(`BEGIN; ${adminRows(admin)} ${businessRows(biz, 'ZZ')} ${agentRow(a1, 'ZZ')}
      ${linkCall(admin, biz, a1, 'first')} ${linkCall(admin, biz, a1, 'again')} ROLLBACK;`)).toContain('agent_refused: unchanged');
  });

  it('a shop linked before it paid gets its clock stamped once by the monthly caller, never moved after', () => {
    const admin = randomUUID(), biz = randomUUID(), a1 = randomUUID();
    const first = `(date_trunc('month', now()) - interval '2 months')`;
    const out = lines(sql(`BEGIN; ${adminRows(admin)} ${businessRows(biz, 'ZZ')} ${agentRow(a1, 'ZZ')}
      ${linkCall(admin, biz, a1, 'signed before paying')}
      SELECT (clock_anchor IS NULL)::text FROM public.business_agents WHERE business_id = '${biz}' AND active;
      ${chargeRows(biz, first)}
      SELECT public.run_agent_commission_month()::text;
      SELECT (clock_anchor = ${first})::text FROM public.business_agents WHERE business_id = '${biz}' AND active;
      ${chargeRows(biz, `(${first} - interval '6 months')`)}
      SELECT public.run_agent_commission_month()::text;
      SELECT (clock_anchor = ${first})::text FROM public.business_agents WHERE business_id = '${biz}' AND active;
      ROLLBACK;`));
    expect(out[1]).toBe('true');
    expect(JSON.parse(out[2]).anchors_stamped).toBeGreaterThanOrEqual(1);
    expect(out[3]).toBe('true');
    expect(out[5]).toBe('true');                       // a set anchor is never moved
  });

  it('inert: with no enabled country the monthly caller writes no ledger row', () => {
    const admin = randomUUID(), biz = randomUUID(), a1 = randomUUID();
    const out = lines(sql(`BEGIN; ${adminRows(admin)} ${businessRows(biz, 'ZZ')} ${agentRow(a1, 'ZZ')}
      ${chargeRows(biz, `(date_trunc('month', now()) - interval '3 months')`, 6)}
      ${linkCall(admin, biz, a1, 'signed')}
      SELECT public.run_agent_commission_month()::text;
      SELECT count(*) FROM public.agent_commission_ledger WHERE business_id = '${biz}';
      ROLLBACK;`));
    expect(out[2]).toBe('0');
  });
});

describe('M715 end to end: accrue → read → generate → mark paid (F2/F9)', () => {
  it('accrues band 1, shows it in the overview and detail, generates an owed payout and marks it paid', () => {
    const admin = randomUUID(), biz = randomUUID(), a1 = randomUUID(), suGen = randomUUID(), suPaid = randomUUID();
    // First paid month = 2 months ago → the month just ended is clock month 2 (band 1). A 6-month charge covers it.
    const out = lines(sql(`BEGIN; ${SETTINGS} ${adminRows(admin)} ${businessRows(biz, 'ZZ')} ${agentRow(a1, 'ZZ')}
      ${chargeRows(biz, `(date_trunc('month', now()) - interval '2 months')`, 6)}
      ${linkCall(admin, biz, a1, 'signed')}
      -- linked before the month just ended (M716 gate 5: an agent earns only months that ended after the link)
      UPDATE public.business_agents SET assigned_at = date_trunc('month', now()) - interval '1 year' WHERE agent_id = '${a1}';
      SELECT (public.run_agent_commission_month())->>'accrued';
      SELECT band || '|' || clock_month || '|' || amount_minor || '|' || currency FROM public.agent_commission_ledger WHERE business_id = '${biz}';
      SELECT x::text FROM jsonb_array_elements(public.admin_agent_overview()) x WHERE x->>'id' = '${a1}';
      SELECT (public.admin_agent_detail('${a1}')->'shops'->0)::text;
      ${stepUpRow({ id: suGen, admin, session: 's', action: 'agent_payout_generate', target: a1, params: agentStepUpParams.generate('ZAR') })}
      SELECT public.admin_generate_agent_payout('${admin}','s','${suGen}','${a1}','ZAR')::text;
      SELECT status FROM public.agent_payouts WHERE agent_id = '${a1}';
      ${stepUpRow({ id: suPaid, admin, session: 's', action: 'agent_payout_mark_paid', target: `__PAYOUT__`, params: agentStepUpParams.markPaid('BANK-TX-1') })}
      UPDATE public.admin_step_up_authorizations SET target_id = (SELECT id::text FROM public.agent_payouts WHERE agent_id = '${a1}') WHERE id = '${suPaid}';
      SELECT public.admin_mark_agent_payout_paid('${admin}','s','${suPaid}',(SELECT id FROM public.agent_payouts WHERE agent_id = '${a1}'),'BANK-TX-1')::text;
      SELECT status || '|' || transfer_reference || '|' || decided_by || '|' || step_up_id FROM public.agent_payouts WHERE agent_id = '${a1}';
      SELECT string_agg(action, ',' ORDER BY action) FROM public.admin_audit_logs WHERE actor_id = '${admin}' AND action LIKE 'agent_payout%';
      ROLLBACK;`));
    expect(out[1]).toBe('1');
    expect(out[2]).toBe('1|2|57000|ZAR');
    const overview = JSON.parse(out[3]);
    expect(overview).toMatchObject({ shops: 1, paying_shops: 1, active: true });
    expect(overview.money).toEqual([{ currency: 'ZAR', earned_minor: 57000, paid_minor: 0, awaiting_payment_minor: 0, unpaid_minor: 57000, reversed_minor: 0 }]);
    const shop = JSON.parse(out[4]);
    expect(shop).toMatchObject({ business_id: biz, active: true, commission_month: 3, earned: [{ currency: 'ZAR', amount_minor: 57000 }] });
    expect(shop.paid_to_waaiio).toEqual([{ currency: 'NGN', amount_minor: 1000 }]);
    expect(JSON.parse(out[5])).toMatchObject({ created: true, net_amount_minor: 57000 });
    expect(out[6]).toBe('approved');                   // generated = owed, never paid
    expect(JSON.parse(out[7])).toMatchObject({ success: true, status: 'paid', transfer_reference: 'BANK-TX-1' });
    expect(out[8]).toBe(`paid|BANK-TX-1|${admin}|${suPaid}`);
    expect(out[9]).toBe('agent_payout_generate,agent_payout_mark_paid');
  });

  it('mark-paid refuses a transfer reference other than the one confirmed in the step-up', () => {
    const admin = randomUUID(), a1 = randomUUID(), payout = randomUUID(), su = randomUUID();
    expect(sqlError(`BEGIN; ${adminRows(admin)} ${agentRow(a1, 'ZZ')}
      INSERT INTO public.agent_payouts(id,agent_id,currency,net_amount_minor,status) VALUES ('${payout}','${a1}','ZAR',100,'approved');
      ${stepUpRow({ id: su, admin, session: 's', action: 'agent_payout_mark_paid', target: payout, params: agentStepUpParams.markPaid('REF-A') })}
      SELECT public.admin_mark_agent_payout_paid('${admin}','s','${su}','${payout}','REF-B');
      ROLLBACK;`)).toContain('step_up_invalid');
    expect(sqlError(`BEGIN; ${adminRows(admin)} ${agentRow(a1, 'ZZ')}
      INSERT INTO public.agent_payouts(id,agent_id,currency,net_amount_minor,status) VALUES ('${payout}','${a1}','ZAR',100,'approved');
      SELECT public.admin_mark_agent_payout_paid('${admin}','s','${su}','${payout}','  ');
      ROLLBACK;`)).toContain('agent_refused: reference_required');
  });
});

describe('M715 F9: two admins mark the same payout paid at the same time', () => {
  const committed: string[] = [];
  afterAll(() => {
    if (committed.length) {
      sql(`DELETE FROM public.admin_audit_logs WHERE actor_id IN (${committed.map(q).join(',')});`);
    }
  });

  function session(appName: string, script: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const p = spawn('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
        stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PGAPPNAME: appName },
      });
      let out = '', err = '';
      p.stdout.on('data', d => { out += d; });
      p.stderr.on('data', d => { err += d; });
      p.on('close', code => (code === 0 ? resolve(out.trim()) : reject(new Error(err))));
      p.stdin.end(script);
    });
  }

  it('exactly one wins; the other is told it was already paid; one audit row; the winner’s reference is kept', async () => {
    const adminA = randomUUID(), adminB = randomUUID(), a1 = randomUUID(), payout = randomUUID(), suA = randomUUID(), suB = randomUUID();
    committed.push(adminA, adminB);
    sql(`BEGIN; ${adminRows(adminA)} ${adminRows(adminB)} ${agentRow(a1, 'ZZ')}
      INSERT INTO public.agent_payouts(id,agent_id,currency,net_amount_minor,status) VALUES ('${payout}','${a1}','ZAR',57000,'approved');
      ${stepUpRow({ id: suA, admin: adminA, session: 'sa', action: 'agent_payout_mark_paid', target: payout, params: agentStepUpParams.markPaid('REF-A') })}
      ${stepUpRow({ id: suB, admin: adminB, session: 'sb', action: 'agent_payout_mark_paid', target: payout, params: agentStepUpParams.markPaid('REF-B') })}
      COMMIT;`);
    // A marks the payout paid and holds its transaction open (pg_sleep). B starts only once A is sleeping, so
    // A already holds the payout row lock; the test then sees B actually WAITING on that lock before A commits.
    const appA = `m715-f9-a-${payout.slice(0, 8)}`, appB = `m715-f9-b-${payout.slice(0, 8)}`;
    const waitFor = async (cond: string, what: string) => {
      for (let i = 0; i < 200; i++) {
        if (sql(`SELECT count(*) FROM pg_stat_activity WHERE ${cond}`) === '1') return;
        await new Promise(r => setTimeout(r, 25));
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    const a = session(appA, `BEGIN; SELECT public.admin_mark_agent_payout_paid('${adminA}','sa','${suA}','${payout}','REF-A')::text; SELECT pg_sleep(4); COMMIT;`);
    await waitFor(`application_name = '${appA}' AND query LIKE '%pg_sleep%' AND state = 'active'`, 'A to hold the lock');
    const b = session(appB, `BEGIN; SELECT public.admin_mark_agent_payout_paid('${adminB}','sb','${suB}','${payout}','REF-B')::text; COMMIT;`);
    await waitFor(`application_name = '${appB}' AND wait_event_type = 'Lock'`, 'B to block on A');
    const [ra, rb] = (await Promise.all([a, b])).map(o => JSON.parse(lines(o)[0]));
    expect(ra).toMatchObject({ success: true, status: 'paid', transfer_reference: 'REF-A' });
    expect(ra.replayed).toBeUndefined();
    expect(rb).toMatchObject({ success: true, replayed: true, status: 'paid', transfer_reference: 'REF-A' });
    expect(sql(`SELECT status || '|' || transfer_reference || '|' || decided_by FROM public.agent_payouts WHERE id = '${payout}'`)).toBe(`paid|REF-A|${adminA}`);
    expect(sql(`SELECT count(*) FROM public.admin_audit_logs WHERE entity_id = '${payout}' AND action = 'agent_payout_mark_paid'`)).toBe('1');
  }, 30_000);
});

describe('M715 band 2: a refunded month does not count toward the paying-shop threshold (Owner option A)', () => {
  // The month just ended is M. The target shop first paid 13 months before M, so M is its clock month 14
  // (band 2 from month 13, needs 10 paying shops). Nine more shops of the same agent pay for M. The tenth
  // pays for M on a yearly plan; in the refund case its last 11 months (M onwards) were refunded.
  const M = `(date_trunc('month', now()) - interval '1 month')`;
  function script(refundTenth: boolean) {
    const admin = randomUUID(), agent = randomUUID(), target = randomUUID(), tenth = randomUUID(), tenthPay = randomUUID();
    const others = Array.from({ length: 8 }, () => randomUUID());
    let sqlText = `BEGIN; ${SETTINGS} ${adminRows(admin)} ${agentRow(agent, 'ZZ')}
      ${businessRows(target, 'ZZ')} ${chargeRows(target, `(${M} - interval '13 months')`)} ${chargeRows(target, M)}
      ${linkCall(admin, target, agent, 'signed')}`;
    for (const b of others) sqlText += ` ${businessRows(b, 'ZZ')} ${chargeRows(b, M)} ${linkCall(admin, b, agent, 'signed')}`;
    sqlText += ` ${businessRows(tenth, 'ZZ')} ${chargeRows(tenth, `(${M} - interval '2 months')`, 12, 'growth', tenthPay)}
      ${linkCall(admin, tenth, agent, 'signed')}`;
    if (refundTenth) {
      sqlText += `
      INSERT INTO public.subscription_refunds(operation_id,original_payment_id,business_id,billing_interval,months_refunded,monthly_rate,amount,currency,gateway,period_start,period_end,status,decided_by,step_up_id,decided_at)
        VALUES ('${randomUUID()}','${tenthPay}','${tenth}','year',11,100,1100,'NGN','paystack',${M} - interval '2 months',${M} + interval '10 months','success','${admin}','${randomUUID()}',now());`;
    }
    sqlText += `
      -- linked before the month just ended (M716 gate 5: an agent earns only months that ended after the link)
      UPDATE public.business_agents SET assigned_at = date_trunc('month', now()) - interval '1 year' WHERE agent_id = '${agent}';
      SELECT public.run_agent_commission_month()::text;
      SELECT band || '|' || clock_month || '|' || amount_minor FROM public.agent_commission_ledger WHERE business_id = '${target}';
      SELECT count(*) FROM public.agent_commission_ledger WHERE business_id = '${tenth}';
      ROLLBACK;`;
    return lines(sql(sqlText)).slice(-3);           // the link calls print their own results first
  }

  it('10 paying shops: the shop in clock month 14 earns the higher rate', () => {
    const out = script(false);
    expect(out[1]).toBe('2|14|95000');
    expect(out[2]).toBe('1');                          // the tenth shop paid, so it accrues too
  });

  it('9 paying + 1 refunded: the refunded month does not count, so the lower rate', () => {
    const out = script(true);
    expect(out[1]).toBe('1|14|57000');
    expect(out[2]).toBe('0');                          // the refunded month earns nothing either (M712 rule)
  });
});

/** md5(prosrc) of M712's accrue_agent_commission — the body M715's drift guard requires and its rollback restores. */
const M712_ACCRUE_MD5 = '3f8543e9119b66dc9328d474e52f97c7';

describe('M715 rollback runbook', () => {
  // M716 rewrote M715 functions in place, so its rollback must run FIRST (in-place-rewrite order). Its body
  // (without its own BEGIN/COMMIT) is run inside M715's rollback transaction, right after the lock timeout.
  const gates = readFileSync(join(process.cwd(), 'docs/ops/716-agent-pay-enablement-gates-rollback.sql'), 'utf8')
    .replace(/^BEGIN;$/m, '').replace(/^SET LOCAL lock_timeout = '5s';$/m, '').replace(/^COMMIT;$/m, '');
  const script = readFileSync(join(process.cwd(), 'docs/ops/715-agent-pay-admin-rollback.sql'), 'utf8')
    .replace(/^SET LOCAL lock_timeout = '5s';$/m, () => `SET LOCAL lock_timeout = '5s';\n${gates}`);   // a function: '$$' in the SQL must not be read as a replacement pattern
  const M712_CHECK = readFileSync(join(process.cwd(), 'supabase/migrations/712_agent_commission.sql'), 'utf8');

  it('restores the M712 catalog: the new functions go, M712 objects stay, the CHECK and accrual body are M712\'s exactly', () => {
    expect(script.match(/^COMMIT;$/m)).not.toBeNull();
    // The script's own BEGIN opens the transaction; its COMMIT is swapped for checks and a ROLLBACK.
    const out = lines(sql(script.replace(/^COMMIT;$/m, `
      SELECT count(*) FROM pg_proc WHERE proname IN ('admin_create_agent','admin_update_agent','admin_set_business_agent',
        'admin_generate_agent_payout','admin_mark_agent_payout_paid','run_agent_commission_month','admin_agent_overview',
        'admin_agent_detail','shop_clock_anchor','first_paid_at');
      SELECT string_agg(proname, ',' ORDER BY proname) FROM pg_proc WHERE pronamespace = 'agent_private'::regnamespace;
      SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname IN
        ('agents','business_agents','agent_commission_settings','agent_commission_ledger','agent_payouts');
      SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'admin_step_up_authorizations_action_type_check';
      SELECT md5(prosrc) FROM pg_proc WHERE oid = 'agent_private.accrue_agent_commission(date)'::regprocedure;
      ROLLBACK;`)));
    expect(out[0]).toBe('0');
    expect(out[1]).toBe('accrue_agent_commission,generate_agent_payout,mark_agent_payout_paid');
    expect(out[2]).toBe('5');
    const literals = [...out[3].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
    const m712 = [...M712_CHECK.slice(M712_CHECK.indexOf('CHECK (action_type IN (')).split('));')[0].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
    expect(literals).toEqual(m712);
    expect(literals).not.toContain('agent_manage');
    expect(literals).toContain('agent_payout_mark_paid');
    expect(out[4]).toBe(M712_ACCRUE_MD5);              // the in-place rewrite is undone to M712's exact body
    // The live catalog is untouched (the transaction rolled back).
    expect(sql(`SELECT count(*) FROM pg_proc WHERE proname = 'admin_create_agent'`)).toBe('2');
  });

  it('refuses while a step-up row uses agent_manage or agent_payout_generate', () => {
    const admin = randomUUID(), su = randomUUID();
    const seed = `${adminRows(admin)} ${stepUpRow({ id: su, admin, session: 's', action: 'agent_manage', target: null, params: { a: 1 } })}`;
    expect(sqlError(script.replace(/^SET LOCAL lock_timeout = '5s';$/m, `SET LOCAL lock_timeout = '5s'; ${seed}`)))
      .toContain('M715 rollback: agent_manage / agent_payout_generate step-up rows exist');
  });
});
