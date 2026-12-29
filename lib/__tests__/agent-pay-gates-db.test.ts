/**
 * M716 — agent pay enablement gates (#1614 "Enablement gates for agent pay", items 1–6 and 8), against real
 * PostgreSQL on the full migration replay. FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Synthetic amounts and a throwaway country ('ZX') only — no real country is enabled here.
 *
 * Proven:
 *  - inert: the migration seeds no agent_commission_settings row.
 *  - gate 5 (Owner decision 2026-12-29): a month that ended before the shop was linked is not credited; the
 *    month the link happened in is; a new agent after a switch gets nothing for months before its link.
 *  - Owner decision 2026-12-29 ("Old agent earns May"): the agent who held the shop for a month earns it, even
 *    when its link ended (switch or removal) after that month ended but before it was accrued. The band-2
 *    paying-shop count uses the same "held the month" rule.
 *  - gate 3 (B2): two accrual runs at the same time write one row and report 1 + 0, not 1 + 1.
 *  - gate 2: accrual and refund completion on the same payment serialize, in both orders, in two real
 *    sessions: refund first → the refunded month is never accrued; accrual first → its row is reversed.
 *  - gate 1: a refund that waits on a payout generation leaves the row the payout took untouched.
 *  - gate 4 (B3): the reversed total is written to subscription_refunds.agent_reversal_minor; the old
 *    reseller_reversal_minor name is gone.
 *  - gate 6: M712's public generate/mark-paid wrappers no longer exist and no public function calls the
 *    ungated agent_private payout writes; agent_private stays closed to PUBLIC/anon/authenticated.
 *  - gate 8: admin_agent_detail returns the country's term_months.
 *  - Owner decision 2026-12-29 ("shop cant change agent"): linking a shop that has, or ever had, an agent to a
 *    DIFFERENT agent is refused before the step-up is used, and changes nothing; re-linking the same agent and
 *    removing the agent still work.
 *  - rollback: docs/ops/716-agent-pay-enablement-gates-rollback.sql restores every rewritten body exactly,
 *    the old column name and M712's wrappers with their grants (run in a transaction that is rolled back).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { agentStepUpParams } from '@/lib/agents/admin';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M716 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIG = '716';
const ROLLBACK = join(__dirname, '..', '..', 'docs', 'ops', `${MIG}-agent-pay-enablement-gates-rollback.sql`);
const REFUND_FN = 'subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz)';
/** md5(prosrc) of the bodies M716 rewrote in place, as their live owners (M715, M712, M715) left them. */
const BEFORE = {
  link: '8c0af77b5d14e3112c2aaa70cff0cb3f',
  accrue: 'f0ef62b61bf04588a443a64472abedc2',
  refund: 'fd20a9528c4bb59eecaeac5bd102ef48',
  detail: '1c329aa245fcbc2fa515dca601e1d243',
};
const PRO_B1 = 57000;
const AS_OF = `date '2026-06-15'`;          // the month just ended is May 2026

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
const lines = (out: string) => out.split('\n').filter(Boolean);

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
async function waitFor(cond: string, what: string) {
  for (let i = 0; i < 200; i++) {
    if (sql(`SELECT count(*) FROM pg_stat_activity WHERE ${cond}`) === '1') return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const SETTINGS = `INSERT INTO public.agent_commission_settings
    (country_code, enabled, currency, pro_band1_minor, pro_band2_minor, premium_band1_minor, premium_band2_minor)
    VALUES ('ZX', true, 'ZAR', ${PRO_B1}, 95000, 144000, 217000) ON CONFLICT (country_code) DO NOTHING;`;

interface Shop { biz: string; agent: string; pay: string; sub: string; admin: string }
/**
 * A shop in 'ZX' on a yearly growth plan paid 2026-03-01 → 2027-03-01 (so May 2026 is clock month 3, band 1),
 * linked to `agent` at `assignedAt`. `extra` runs before the link (e.g. an earlier, ended link).
 */
function shopRows(o: { assignedAt: string; agent?: string; extraLinks?: (biz: string) => string }): { s: Shop; script: string } {
  const s: Shop = { biz: randomUUID(), agent: o.agent ?? randomUUID(), pay: randomUUID(), sub: randomUUID(), admin: randomUUID() };
  const uid = randomUUID(), email = `m${MIG}-${uid}@test.local`;
  const script = `${SETTINGS}
    INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${uid}','${email}','{}'::jsonb);
    INSERT INTO public.profiles(id,email) VALUES ('${uid}','${email}') ON CONFLICT DO NOTHING;
    INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,country_code)
      VALUES ('${s.biz}','${uid}','M${MIG} Co','biz-${s.biz}','1 Test St','Lagos','+2348000000000','ZX');
    ${o.agent ? '' : `INSERT INTO public.agents(id,code,display_name,country_code,active) VALUES ('${s.agent}','AG-${s.agent.slice(0, 8)}','Agent','ZX',true);`}
    INSERT INTO public.subscriptions(id,business_id,plan,status,amount,currency,gateway,billing_interval,current_period_start,current_period_end)
      VALUES ('${s.sub}','${s.biz}','growth','active',12000,'NGN','paystack','year', date '2026-03-01', date '2027-03-01');
    INSERT INTO public.subscription_payments(id,business_id,subscription_id,amount,currency,gateway,gateway_reference,plan,action,status,config_version_id,provider_reference,period_start,period_end,billing_interval,created_at)
      VALUES ('${s.pay}','${s.biz}','${s.sub}',12000,'NGN','paystack','ref-${s.pay}','growth','upgrade','success',public.get_effective_config_version_id(),'prov-${s.pay}', date '2026-03-01', date '2027-03-01','year', date '2026-03-01');
    ${o.extraLinks ? o.extraLinks(s.biz) : ''}
    INSERT INTO public.business_agents(business_id,agent_id,active,clock_anchor,assigned_at,reason)
      VALUES ('${s.biz}','${s.agent}',true, timestamptz '2026-03-01 00:00+00', ${o.assignedAt},'t');`;
  return { s, script };
}
/** A pending refund of the last `months` months of the shop's yearly payment (covers May 2026 when months ≥ 10). */
function refundRow(s: Shop, req: string, months: number) {
  return `INSERT INTO public.subscription_refunds(id,operation_id,original_payment_id,business_id,subscription_id,billing_interval,months_refunded,monthly_rate,amount,currency,gateway,period_start,period_end,status)
    VALUES ('${req}','${randomUUID()}','${s.pay}','${s.biz}','${s.sub}','year',${months},1000,${months}*1000,'NGN','paystack', date '2026-03-01', date '2027-03-01','provider_pending');`;
}
const completeRefund = (s: Shop, req: string) =>
  `SELECT (${REFUND_FN.split('(')[0]}('${req}','${s.admin}','${randomUUID()}','prov-ref','refunded',true))->>'agent_reversed_minor';`;
const ledgerFor = (s: Shop) =>
  `SELECT count(*) || '|' || count(*) FILTER (WHERE reversed) || '|' || count(*) FILTER (WHERE payout_id IS NOT NULL)
     FROM public.agent_commission_ledger WHERE business_id = '${s.biz}';`;

describe(`M${MIG} inert`, () => {
  it('seeds no agent_commission_settings row (no country is enabled by the migration)', () => {
    expect(sql(`SELECT count(*) FROM public.agent_commission_settings`)).toBe('0');
  });
});

describe(`M${MIG} catalog (gates 4, 6, 8)`, () => {
  it('gate 6: M712\u2019s ungated public payout wrappers are gone; agent_private stays closed', () => {
    expect(sql(`SELECT coalesce(to_regprocedure('public.generate_agent_payout(uuid,text)')::text,'gone')
      || '|' || coalesce(to_regprocedure('public.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz)')::text,'gone')`)).toBe('gone|gone');
    expect(sql(`SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.prosrc ~ 'agent_private\\.(generate_agent_payout|mark_agent_payout_paid)\\('`)).toBe('0');
    // The only public payout paths are the step-up-gated M715 admin wrappers.
    expect(sql(`SELECT string_agg(p.proname, ',' ORDER BY p.proname) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.prosrc ~ 'agent_private\\.admin_(generate_agent_payout|mark_agent_payout_paid)\\('`)).toBe('admin_generate_agent_payout,admin_mark_agent_payout_paid');
    expect(sql(`SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'agent_private'::regnamespace
      AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
           OR NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=""'])`)).toBe('0');
  });

  it('gate 4: the reversal column is agent_reversal_minor; reseller_reversal_minor no longer exists', () => {
    expect(sql(`SELECT string_agg(column_name, ',' ORDER BY column_name) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'subscription_refunds' AND column_name LIKE '%reversal_minor'`)).toBe('agent_reversal_minor');
  });

  it('gate 8: admin_agent_detail returns the country\u2019s term_months', () => {
    const { s, script } = shopRows({ assignedAt: `timestamptz '2026-03-01 00:00+00'` });
    const out = sql(`BEGIN; ${script}
      UPDATE public.agent_commission_settings SET term_months = 18 WHERE country_code = 'ZX';
      SELECT (agent_private.admin_agent_detail('${s.agent}'))->'country_setting'->>'term_months';
      ROLLBACK;`);
    expect(out).toBe('18');
  });

  it('every in-place rewrite changed its body and kept its grants', () => {
    const r = sql(`SELECT string_agg((md5(prosrc) <> b.before)::text || ':' || has_function_privilege('service_role', p.oid, 'EXECUTE')
        || ':' || has_function_privilege('anon', p.oid, 'EXECUTE') || ':' || has_function_privilege('authenticated', p.oid, 'EXECUTE'), ',' ORDER BY b.ord)
      FROM (VALUES (1, 'agent_private.accrue_agent_commission(date)', '${BEFORE.accrue}'),
                   (2, '${REFUND_FN}', '${BEFORE.refund}'),
                   (3, 'agent_private.admin_agent_detail(uuid)', '${BEFORE.detail}'),
                   (4, 'agent_private.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text)', '${BEFORE.link}')) b(ord, sig, before)
      JOIN pg_proc p ON p.oid = b.sig::regprocedure`);
    expect(r).toBe('true:true:false:false,true:true:false:false,true:true:false:false,true:true:false:false');
  });
});

describe(`M${MIG} gate 5: an agent earns only for months that ended after the shop was linked (Owner 2026-12-29)`, () => {
  function accrueMay(assignedAt: string, extra?: (agentOld: string, biz: string) => string) {
    const old = randomUUID();
    const { s, script } = shopRows({ assignedAt, extraLinks: extra ? (biz => extra(old, biz)) : undefined });
    const pre = extra ? `INSERT INTO public.agents(id,code,display_name,country_code,active) VALUES ('${old}','AG-${old.slice(0, 8)}','Old','ZX',true);` : '';
    const out = lines(sql(`BEGIN; ${pre} ${script}
      SELECT agent_private.accrue_agent_commission(${AS_OF});
      SELECT coalesce(string_agg(agent_id::text || '|' || paid_month || '|' || amount_minor, ','), 'none')
        FROM public.agent_commission_ledger WHERE business_id = '${s.biz}';
      ROLLBACK;`));
    return { s, old, written: out[0], rows: out[1] };
  }

  it('a shop linked after May ended earns its agent nothing for May', () => {
    const r = accrueMay(`timestamptz '2026-06-02 09:00+00'`);
    expect(r.written).toBe('0');
    expect(r.rows).toBe('none');
  });

  it('a shop linked during May earns its agent May (the month ended after the link)', () => {
    const r = accrueMay(`timestamptz '2026-05-20 09:00+00'`);
    expect(r.written).toBe('1');
    expect(r.rows).toBe(`${r.s.agent}|2026-05-01|${PRO_B1}`);
  });

  // Owner decision 2026-12-29 ("Old agent earns May"): the agent who held the shop for the month earns it.
  // Switching is refused through the admin path (below); these fixtures write link history directly.
  const oldLink = (ended: string) => (old: string, biz: string) =>
    `INSERT INTO public.business_agents(business_id,agent_id,active,clock_anchor,assigned_at,ended_at,reason)
       VALUES ('${biz}','${old}',false, timestamptz '2026-03-01 00:00+00',
               timestamptz '2026-01-01 00:00+00', ${ended},'old');`;

  it('moved in June, before May was accrued: the old agent earns May and the new agent does not', () => {
    const r = accrueMay(`timestamptz '2026-06-02 09:00+00'`, oldLink(`timestamptz '2026-06-02 09:00+00'`));
    expect(r.written).toBe('1');
    expect(r.rows).toBe(`${r.old}|2026-05-01|${PRO_B1}`);   // old agent paid for the month it held
    expect(r.rows).not.toContain(r.s.agent);                  // new agent not paid for May
  });

  it('moved during May: the new agent earns May (linked that month) and the old agent does not', () => {
    const r = accrueMay(`timestamptz '2026-05-20 09:00+00'`, oldLink(`timestamptz '2026-05-20 09:00+00'`));
    expect(r.written).toBe('1');
    expect(r.rows).toBe(`${r.s.agent}|2026-05-01|${PRO_B1}`);
  });

  it('agent removed in June, before May was accrued: that agent still earns May; removed during May: nobody does', () => {
    const run = (ended: string) => {
      const { s, script } = shopRows({ assignedAt: `timestamptz '2026-01-01 00:00+00'` });
      const out = lines(sql(`BEGIN; ${script}
        UPDATE public.business_agents SET active = false, ended_at = ${ended} WHERE business_id = '${s.biz}';
        SELECT agent_private.accrue_agent_commission(${AS_OF});
        SELECT coalesce(string_agg(agent_id::text || '|' || paid_month, ','), 'none')
          FROM public.agent_commission_ledger WHERE business_id = '${s.biz}';
        ROLLBACK;`));
      return { s, rows: out.at(-1) };
    };
    const june = run(`timestamptz '2026-06-02 09:00+00'`);
    expect(june.rows).toBe(`${june.s.agent}|2026-05-01`);
    expect(run(`timestamptz '2026-05-20 09:00+00'`).rows).toBe('none');
  });
});

describe(`M${MIG} band 2 counts only the agent's shops that held the month`, () => {
  /** Shop 1 (linked March) and shop 2 for the same agent; band 2 from clock month 2 with 2 paying shops. */
  function mayBandForShop1(shop2: (biz: string) => string) {
    const one = shopRows({ assignedAt: `timestamptz '2026-03-01 00:00+00'` });
    const two = shopRows({ assignedAt: `timestamptz '2026-01-01 00:00+00'`, agent: one.s.agent });
    const out = lines(sql(`BEGIN; ${one.script} ${two.script} ${shop2(two.s.biz)}
      UPDATE public.agent_commission_settings SET band2_from_month = 2, band2_min_paying_shops = 2 WHERE country_code = 'ZX';
      SELECT agent_private.accrue_agent_commission(${AS_OF});
      SELECT band || '|' || amount_minor FROM public.agent_commission_ledger WHERE business_id = '${one.s.biz}';
      ROLLBACK;`));
    return out.at(-1);
  }

  it('a shop linked after May ended does NOT count toward May\u2019s band 2', () => {
    expect(mayBandForShop1(biz => `UPDATE public.business_agents SET assigned_at = timestamptz '2026-06-02 09:00+00' WHERE business_id = '${biz}';`))
      .toBe(`1|${PRO_B1}`);
  });

  it('a link that held May and ended after it DOES count toward May\u2019s band 2', () => {
    expect(mayBandForShop1(biz => `UPDATE public.business_agents SET active = false, ended_at = timestamptz '2026-06-02 09:00+00' WHERE business_id = '${biz}';`))
      .toBe('2|95000');
  });

  it('a link that ended during May does not count', () => {
    expect(mayBandForShop1(biz => `UPDATE public.business_agents SET active = false, ended_at = timestamptz '2026-05-20 09:00+00' WHERE business_id = '${biz}';`))
      .toBe(`1|${PRO_B1}`);
  });
});

describe(`M${MIG} Owner decision 2026-12-29: a shop can't change agent`, () => {
  const hash = (params: Record<string, unknown>) => createHash('sha256').update(stableStringify(params)).digest('hex');
  function adminRow(id: string) {
    const email = `m${MIG}-admin-${id}@test.local`;
    return `INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${id}','${email}','{"role":"admin"}'::jsonb);
      INSERT INTO public.profiles(id,email) VALUES ('${id}','${email}') ON CONFLICT DO NOTHING;`;
  }
  /** A fresh step-up for the exact link inputs, then the admin link call. */
  function link(admin: string, biz: string, agent: string | null, reason: string, su = randomUUID()) {
    return `INSERT INTO public.admin_step_up_authorizations(id,admin_user_id,session_id,action_type,target_id,params_hash,verified_at,expires_at)
        VALUES ('${su}','${admin}','s','agent_manage','${biz}','${hash(agentStepUpParams.link(agent, reason))}', now(), now() + interval '5 minutes');
      SELECT public.admin_set_business_agent('${admin}','s','${su}','${biz}',${agent ? `'${agent}'` : 'NULL'},'${reason}')::text;`;
  }
  function scenario(steps: (ids: { admin: string; s: Shop; other: string }) => string) {
    const admin = randomUUID(), other = randomUUID();
    const { s, script } = shopRows({ assignedAt: `now()` });
    // shopRows links s.agent directly; start from a shop with NO link so every link goes through the admin path.
    const base = `BEGIN; ${script} DELETE FROM public.business_agents WHERE business_id = '${s.biz}'; ${adminRow(admin)}
      INSERT INTO public.agents(id,code,display_name,country_code,active) VALUES ('${other}','AG-${other.slice(0, 8)}','Other','ZX',true);`;
    return { admin, s, other, base, body: steps({ admin, s, other }) };
  }
  const errorOf = (script: string) => {
    try { sql(script); } catch (e) { return String((e as { stderr?: string }).stderr ?? e); }
    throw new Error('expected the script to fail');
  };

  it('a shop with an active agent cannot be linked to a different agent', () => {
    const r = scenario(({ admin, s, other }) => `${link(admin, s.biz, s.agent, 'signed them up')} ${link(admin, s.biz, other, 'moving them')}`);
    expect(errorOf(`${r.base} ${r.body} ROLLBACK;`)).toContain('agent_refused: shop_has_agent');
  });

  it('a shop whose agent was removed still cannot be linked to a different agent', () => {
    const r = scenario(({ admin, s, other }) => `${link(admin, s.biz, s.agent, 'signed them up')} ${link(admin, s.biz, null, 'agent left')}
      ${link(admin, s.biz, other, 'new agent')}`);
    expect(errorOf(`${r.base} ${r.body} ROLLBACK;`)).toContain('agent_refused: shop_has_agent');
  });

  it('the refusal changes nothing and does not use up the step-up', () => {
    const su = randomUUID();
    const r = scenario(({ admin, s }) => link(admin, s.biz, s.agent, 'signed them up'));
    // The refused call runs inside a DO block that catches only the expected refusal, so the rest of the
    // transaction can read what is left behind.
    const refused = link(r.admin, r.s.biz, r.other, 'moving them', su).split('SELECT public.admin_set_business_agent')[0];
    const out = lines(sql(`${r.base} ${r.body} ${refused}
      DO $t$ BEGIN
        PERFORM public.admin_set_business_agent('${r.admin}','s','${su}','${r.s.biz}','${r.other}','moving them');
        RAISE EXCEPTION 'not refused';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM NOT LIKE '%shop_has_agent%' THEN RAISE; END IF;
      END $t$;
      SELECT string_agg(agent_id::text || ':' || active, ',') FROM public.business_agents WHERE business_id = '${r.s.biz}';
      SELECT (consumed_at IS NULL)::text FROM public.admin_step_up_authorizations WHERE id = '${su}';
      SELECT count(*) FROM public.admin_audit_logs WHERE entity_id = '${r.s.biz}';
      ROLLBACK;`));
    expect(out.at(-3)).toBe(`${r.s.agent}:true`);       // still the first agent, nothing ended or added
    expect(out.at(-2)).toBe('true');                    // the step-up for the refused link is unused
    expect(out.at(-1)).toBe('1');                       // only the first link's audit row
  });

  it('two admins linking one shop to different agents at the same moment: exactly one link', async () => {
    const r = scenario(() => '');
    sql(`${r.base} COMMIT;`);
    const tag = (t: string) => `m${MIG}-${t}-${r.s.biz.slice(0, 8)}`;
    const a = session(tag('la'), `BEGIN; ${link(r.admin, r.s.biz, r.s.agent, 'first admin')} SELECT pg_sleep(3); COMMIT;`);
    await waitFor(`application_name = '${tag('la')}' AND query LIKE '%pg_sleep%' AND state = 'active'`, 'A to hold the shop');
    const b = session(tag('lb'), `BEGIN; ${link(r.admin, r.s.biz, r.other, 'second admin')} COMMIT;`).then(() => 'linked', e => String(e));
    await waitFor(`application_name = '${tag('lb')}' AND wait_event_type = 'Lock'`, 'B to wait on A');
    const [ra, rb] = await Promise.all([a, b]);
    expect(JSON.parse(lines(ra)[0]).changed).toBe(true);
    expect(rb).toContain('agent_refused: shop_has_agent');
    expect(sql(`SELECT string_agg(agent_id::text || ':' || active, ',') FROM public.business_agents WHERE business_id = '${r.s.biz}'`))
      .toBe(`${r.s.agent}:true`);
  }, 30_000);

  it('re-linking the same agent after removal is still allowed', () => {
    const r = scenario(({ admin, s }) => `${link(admin, s.biz, s.agent, 'signed them up')} ${link(admin, s.biz, null, 'paused')}
      ${link(admin, s.biz, s.agent, 'back again')}`);
    const out = lines(sql(`${r.base} ${r.body}
      SELECT string_agg(active::text, ',' ORDER BY assigned_at, active) FROM public.business_agents WHERE business_id = '${r.s.biz}';
      ROLLBACK;`));
    expect(out.slice(0, 3).map(l => JSON.parse(l).changed)).toEqual([true, true, true]);
    expect(out.at(-1)).toBe('false,true');
  });
});

describe(`M${MIG} concurrency (gates 1, 2, 3) — two real sessions`, () => {
  /** Commits a shop (and anything extra) so two sessions can see it. */
  function commitShop(assignedAt = `timestamptz '2026-03-01 00:00+00'`): Shop {
    const { s, script } = shopRows({ assignedAt });
    sql(`BEGIN; ${script} COMMIT;`);
    return s;
  }
  const app = (tag: string, s: Shop) => `m${MIG}-${tag}-${s.biz.slice(0, 8)}`;

  it('gate 3: two accrual runs at once write one row and report 1 + 0', async () => {
    const s = commitShop();
    const a = session(app('g3a', s), `BEGIN; SELECT agent_private.accrue_agent_commission(${AS_OF}); SELECT pg_sleep(3); COMMIT;`);
    await waitFor(`application_name = '${app('g3a', s)}' AND query LIKE '%pg_sleep%' AND state = 'active'`, 'A to hold its row');
    const b = session(app('g3b', s), `SELECT agent_private.accrue_agent_commission(${AS_OF});`);
    await waitFor(`application_name = '${app('g3b', s)}' AND wait_event_type = 'Lock'`, 'B to wait on A\u2019s row');
    const [ra, rb] = (await Promise.all([a, b])).map(o => lines(o)[0]);
    // Other committed shops in this file may accrue in the same run; only this shop's count matters, so
    // compare totals: A wrote this shop's row (and possibly others), B wrote nothing for it.
    expect(Number(ra)).toBeGreaterThanOrEqual(1);
    expect(sql(ledgerFor(s))).toBe('1|0|0');
    expect(Number(rb)).toBe(0);
  }, 30_000);

  it('gate 2, refund first: the refunded month is never accrued', async () => {
    const s = commitShop(), req = randomUUID();
    sql(`BEGIN; ${refundRow(s, req, 10)} COMMIT;`);   // last 10 of 12 months → May 2026 onwards
    const a = session(app('g2r', s), `BEGIN; ${completeRefund(s, req)} SELECT pg_sleep(3); COMMIT;`);
    await waitFor(`application_name = '${app('g2r', s)}' AND query LIKE '%pg_sleep%' AND state = 'active'`, 'the refund to hold the payment');
    const b = session(app('g2a', s), `SELECT agent_private.accrue_agent_commission(${AS_OF});`);
    await waitFor(`application_name = '${app('g2a', s)}' AND wait_event_type = 'Lock'`, 'the accrual to wait on the refund');
    await Promise.all([a, b]);
    expect(sql(ledgerFor(s))).toBe('0|0|0');
  }, 30_000);

  it('gate 2, accrual first: the refund waits and then reverses the row the accrual wrote', async () => {
    const s = commitShop(), req = randomUUID();
    sql(`BEGIN; ${refundRow(s, req, 10)} COMMIT;`);
    const a = session(app('g2a2', s), `BEGIN; SELECT agent_private.accrue_agent_commission(${AS_OF}); SELECT pg_sleep(3); COMMIT;`);
    await waitFor(`application_name = '${app('g2a2', s)}' AND query LIKE '%pg_sleep%' AND state = 'active'`, 'the accrual to hold the payment');
    const b = session(app('g2r2', s), `BEGIN; ${completeRefund(s, req)} COMMIT;`);
    await waitFor(`application_name = '${app('g2r2', s)}' AND wait_event_type = 'Lock'`, 'the refund to wait on the accrual');
    const [, rb] = await Promise.all([a, b]);
    expect(Number(lines(rb)[0])).toBe(PRO_B1);
    expect(sql(ledgerFor(s))).toBe('1|1|0');
    expect(sql(`SELECT agent_reversal_minor FROM public.subscription_refunds WHERE id = '${req}'`)).toBe(String(PRO_B1));
  }, 30_000);

  it('gate 1: a refund that waits on a payout generation leaves the row the payout took untouched', async () => {
    const s = commitShop(), req = randomUUID();
    sql(`BEGIN; SELECT agent_private.accrue_agent_commission(${AS_OF}); ${refundRow(s, req, 10)} COMMIT;`);
    expect(sql(ledgerFor(s))).toBe('1|0|0');
    const a = session(app('g1g', s), `BEGIN; SELECT (agent_private.generate_agent_payout('${s.agent}','ZAR'))->>'net_amount_minor'; SELECT pg_sleep(3); COMMIT;`);
    await waitFor(`application_name = '${app('g1g', s)}' AND query LIKE '%pg_sleep%' AND state = 'active'`, 'generation to hold the ledger row');
    const b = session(app('g1r', s), `BEGIN; ${completeRefund(s, req)} COMMIT;`);
    await waitFor(`application_name = '${app('g1r', s)}' AND wait_event_type = 'Lock'`, 'the refund to wait on generation');
    const [ra, rb] = await Promise.all([a, b]);
    expect(Number(lines(ra)[0])).toBe(PRO_B1);          // the payout took the row
    expect(Number(lines(rb)[0])).toBe(0);               // the refund reversed nothing
    expect(sql(ledgerFor(s))).toBe('1|0|1');            // still unreversed, still in the payout
    expect(sql(`SELECT net_amount_minor FROM public.agent_payouts WHERE agent_id = '${s.agent}'`)).toBe(String(PRO_B1));
  }, 30_000);
});

describe(`M${MIG} rollback runbook`, () => {
  it('restores every rewritten body exactly, the old column name and M712\u2019s wrappers with their grants', () => {
    const script = readFileSync(ROLLBACK, 'utf8');
    expect(script.trimEnd().endsWith('COMMIT;')).toBe(true);
    const checks = `
      SELECT string_agg(md5(prosrc), ',' ORDER BY b.ord) FROM (VALUES
        (1, 'agent_private.accrue_agent_commission(date)'), (2, '${REFUND_FN}'), (3, 'agent_private.admin_agent_detail(uuid)'),
        (4, 'agent_private.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text)')) b(ord, sig)
        JOIN pg_proc p ON p.oid = b.sig::regprocedure;
      SELECT string_agg(column_name, ',') FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'subscription_refunds' AND column_name LIKE '%reversal_minor';
      SELECT string_agg(has_function_privilege('service_role', f::regprocedure, 'EXECUTE') || ':' || has_function_privilege('anon', f::regprocedure, 'EXECUTE')
          || ':' || has_function_privilege('authenticated', f::regprocedure, 'EXECUTE'), ',')
        FROM unnest(ARRAY['public.generate_agent_payout(uuid,text)', 'public.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz)']) f;
      ROLLBACK;`;
    const out = lines(sql(script.replace(/COMMIT;\s*$/, checks)));
    expect(out[0]).toBe(`${BEFORE.accrue},${BEFORE.refund},${BEFORE.detail},${BEFORE.link}`);
    expect(out[1]).toBe('reseller_reversal_minor');
    expect(out[2]).toBe('true:false:false,true:false:false');
  });
});
