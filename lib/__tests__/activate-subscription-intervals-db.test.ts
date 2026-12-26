/**
 * M708 — activate_paid_subscription accepts quarter and year billing intervals (F18/S12(d)), real
 * PostgreSQL 17 on the full migration replay (catalog-oracle clone). FAILS, never skips, when
 * TEST_DATABASE_URL is missing.
 *
 * M708 widens exactly two interval CHECKs inside activate_paid_subscription (step 2e on the payment
 * evidence and step 6a defence-in-depth on the subscription row) from month-only to month/quarter/year.
 * It changes no amount or period logic: the amount authority stays `v_expected_amount := v_sub.amount`
 * (the provider-backed quote) and current_period_end still comes from the payment's provider-reported
 * period_end. This proves, against the live chain:
 *  - catalog: the function is still SECURITY DEFINER, search_path pinned, service_role-only; its body
 *    carries the two widened CHECKs and no month-only interval rejection remains.
 *  - behaviour: a quarter and a year payment pass BOTH interval CHECKs (the activation fails later, or
 *    succeeds, for reasons unrelated to the interval), a month payment is unchanged, and an unknown
 *    interval ('week') is still rejected with invalid_payment_billing_interval.
 *  - inertness: no non-month purchase can start yet (the gate is TS-only and off by default), so the
 *    widened CHECK orphans nothing; proven by the TS gate tests — here we only prove the acceptance.
 *  - idempotency: re-running M708 changes the function body hash by nothing.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M708 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m708 = readFileSync('supabase/migrations/708_activate_subscription_interval_acceptance.sql', 'utf8');
const SIG = 'public.activate_paid_subscription(uuid)';
const INTERVAL_REJECTIONS = ['invalid_payment_billing_interval', 'invalid_subscription_billing_interval'];

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function attrs(sig: string) {
  const row = sql(`SELECT json_build_object(
    'schema', pronamespace::regnamespace::text, 'secdef', prosecdef, 'config', proconfig,
    'owner', pg_get_userbyid(proowner))
    FROM pg_proc WHERE oid = '${sig}'::regprocedure`);
  return JSON.parse(row) as { schema: string; secdef: boolean; config: string[] | null; owner: string };
}
const canExec = (role: string, sig: string) => sql(`SELECT has_function_privilege('${role}', '${sig}'::regprocedure, 'EXECUTE')`);

/**
 * Seed a minimal owner/business/subscription/payment inside a rolled-back txn, run
 * activate_paid_subscription on the payment and return its 'reason' (or '<activated>' when it activates).
 * subInterval sits on the subscription row (CHECK-constrained to month/quarter/year); payInterval sits on
 * the payment's billing_interval (free TEXT), so an unknown payInterval can be tested against step 2e.
 */
function activateReason(subInterval: string, payInterval: string): string {
  const uid = randomUUID(), biz = randomUUID(), sub = randomUUID(), pay = randomUUID();
  const email = `m708-${uid}@test.local`;
  const out = sql(`BEGIN;
    INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${uid}','${email}','{}'::jsonb);
    INSERT INTO public.profiles(id,email) VALUES ('${uid}','${email}') ON CONFLICT DO NOTHING;
    INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone)
      VALUES ('${biz}','${uid}','M708 Co','biz-${biz}','1 Test St','Lagos','+2348000000000');
    INSERT INTO public.subscriptions(id,business_id,plan,status,amount,currency,gateway,billing_interval,current_period_start,current_period_end)
      VALUES ('${sub}','${biz}','growth','pending',50,'NGN','paystack','${subInterval}',now(),now()+interval '30 days');
    INSERT INTO public.subscription_payments(id,business_id,subscription_id,amount,currency,gateway,gateway_reference,plan,action,status,config_version_id,provider_reference,period_start,period_end,billing_interval)
      VALUES ('${pay}','${biz}','${sub}',5000,'NGN','paystack','ref-${pay}','growth','upgrade','success',public.get_effective_config_version_id(),'prov-${pay}',now(),now()+interval '30 days','${payInterval}');
    SELECT CASE WHEN (public.activate_paid_subscription('${pay}'::uuid)->>'activated') = 'true'
                THEN '<activated>'
                ELSE COALESCE(public.activate_paid_subscription('${pay}'::uuid)->>'reason','<none>') END;
    ROLLBACK;`);
  return out.split('\n').filter(Boolean).at(-1) ?? '';
}

describe('M708 activate_paid_subscription interval acceptance (real PostgreSQL, full migration history)', () => {
  describe('1. catalog final state', () => {
    it('is SECURITY DEFINER, search_path pinned, service_role-only EXECUTE', () => {
      const a = attrs(SIG);
      expect(a.schema).toBe('public');
      expect(a.secdef).toBe(true);
      expect(a.config).toEqual(['search_path=""']);
      expect(a.owner).toBe('postgres');
      expect(canExec('service_role', SIG)).toBe('t');
      expect(canExec('authenticated', SIG)).toBe('f');
      expect(canExec('anon', SIG)).toBe('f');
      expect(canExec('public', SIG)).toBe('f');
    });

    it('the body carries the two widened interval CHECKs and no month-only rejection remains', () => {
      const widened = sql(`SELECT (length(prosrc) - length(replace(prosrc, 'NOT IN (''month'', ''quarter'', ''year'')', '')))
        / length('NOT IN (''month'', ''quarter'', ''year'')') FROM pg_proc WHERE oid = '${SIG}'::regprocedure`);
      expect(widened).toBe('2');
      expect(sql(`SELECT prosrc LIKE '%<> ''month''%' OR prosrc LIKE '%NOT IN (''month'')%' FROM pg_proc WHERE oid = '${SIG}'::regprocedure`)).toBe('f');
    });
  });

  describe('2. interval acceptance behaviour', () => {
    it('a month payment is unchanged: not rejected on the interval', () => {
      expect(INTERVAL_REJECTIONS).not.toContain(activateReason('month', 'month'));
    });
    it('a quarter payment passes both interval CHECKs', () => {
      expect(INTERVAL_REJECTIONS).not.toContain(activateReason('quarter', 'quarter'));
    });
    it('a year payment passes both interval CHECKs', () => {
      expect(INTERVAL_REJECTIONS).not.toContain(activateReason('year', 'year'));
    });
    it('an unknown payment interval is still rejected at step 2e', () => {
      // The subscription row must be CHECK-valid, so only the payment carries the unknown interval.
      expect(activateReason('month', 'week')).toBe('invalid_payment_billing_interval');
    });
  });

  describe('3. idempotency', () => {
    const bodyHash = `SELECT encode(sha256(convert_to(pg_get_functiondef('${SIG}'::regprocedure),'UTF8')),'hex')`;
    const bodyOnly = (m: string) => m.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
    it('re-running M708 changes the function body by nothing', () => {
      const before = sql(bodyHash);
      const after = sql(`BEGIN;\n${bodyOnly(m708)}\n${bodyHash};\nROLLBACK;`).split('\n').filter(Boolean).at(-1)!;
      expect(after).toBe(before);
    });
  });
});
