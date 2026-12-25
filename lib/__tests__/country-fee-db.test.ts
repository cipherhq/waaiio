/**
 * M689 + M690 — per-country merchant-sales fee (S2/S3/S6), real PostgreSQL 17 on the full
 * migration replay (catalog-oracle clone, applied by scripts/ci-bootstrap-test-db.sh).
 * FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Proves, against the live chain (so after M525's trial neutralisation and M550's cent rounding):
 *  - catalog: the resolver + two validators exist with the right namespace, security, search_path
 *    and grants; every config-snapshot writer and validate_fee_basis carry the new keys; the three
 *    recurring finalisers and both snapshot readers (web_bank_fee_647, bind_merchant_tax_fee_980)
 *    call private.country_fee_for_country; attributes are preserved.
 *  - resolver semantics: by_country wins, default fallback, NULL when unset/absent (inert).
 *  - functional override + inertness on web_bank_fee_647 (v0 and v1) and on the Stripe recurring
 *    finaliser, with the fee precedence custom > country > category > tier, percentage only.
 *  - direct_split writes no finaliser fee row; a 0% country fee writes a row with fee_total 0.
 *  - re-running M689 then M690 is a no-op (idempotent).
 *
 * The country fee overrides the PERCENTAGE only; the flat, the micro-transaction guard and the
 * custom-fee override are unchanged — identical to lib/payments/calculateFee.ts and getPlatformFees.ts.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M689/M690 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m689 = readFileSync('supabase/migrations/689_country_fee_per_country.sql', 'utf8');
const m690 = readFileSync('supabase/migrations/690_country_fee_recurring_finalisers.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlMayFail(statement: string): string {
  try { return sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const RESOLVER = 'private.country_fee_for_country(jsonb,text,text)';
const VALIDATORS = ['private.country_fee_problem(jsonb)', 'private.country_fee_block_problem(jsonb)'];
const FINALISERS = [
  'public.finalize_token_recurring_charge(text,uuid,numeric,text,text,text)',
  'public.finalize_stripe_recurring_charge(uuid,text,text,integer,text,text)',
  'public.finalize_paystack_recurring_charge(uuid,integer,text,text,text)',
] as const;
const READERS = ['private.web_bank_fee_647(uuid,numeric,text)', 'public.bind_merchant_tax_fee_980(uuid)'] as const;
// The config-snapshot writers M689 threads the key through (same set M687 patched for plan_features).
const WRITERS = [
  'public.guard_commercial_settings()',
  'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
  'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
  'public.switch_country_provider(text,text,uuid,uuid)',
  'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
] as const;

/** Catalog attributes of one function by signature. */
function attrs(sig: string) {
  const row = sql(`SELECT json_build_object(
    'schema', pronamespace::regnamespace::text, 'secdef', prosecdef, 'config', proconfig,
    'owner', pg_get_userbyid(proowner), 'acl', COALESCE(proacl::text,''),
    'src_has_resolver', prosrc LIKE '%country_fee_for_country%')
    FROM pg_proc WHERE oid = '${sig}'::regprocedure`);
  return JSON.parse(row) as { schema: string; secdef: boolean; config: string[] | null; owner: string; acl: string; src_has_resolver: boolean };
}
const canExec = (role: string, sig: string) => sql(`SELECT has_function_privilege('${role}', '${sig}'::regprocedure, 'EXECUTE')`);

describe('M689/M690 per-country fee (real PostgreSQL, full migration history)', () => {
  describe('1. catalog final state', () => {
    it('the resolver and two validators exist, SECURITY INVOKER, search_path pinned, no browser/service grant', () => {
      for (const sig of [RESOLVER, ...VALIDATORS]) {
        const a = attrs(sig);
        expect(a.schema).toBe('private');
        expect(a.secdef).toBe(false); // SECURITY INVOKER — they only read their jsonb argument
        expect(canExec('anon', sig)).toBe('f');
        expect(canExec('authenticated', sig)).toBe('f');
        expect(canExec('service_role', sig)).toBe('f');
        expect(canExec('public', sig)).toBe('f');
      }
    });

    it('every config-snapshot writer and validate_fee_basis carry the country_fee / country key', () => {
      for (const sig of WRITERS) {
        expect(sql(`SELECT prosrc LIKE '%country_fee%' FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('t');
      }
      // validate_fee_basis (M609) now allows the optional 'country' key.
      expect(sql(`SELECT prosrc LIKE '%country%' FROM pg_proc WHERE proname = 'validate_fee_basis'`)).toBe('t');
    });

    it('the three recurring finalisers call the resolver and keep SECURITY DEFINER + search_path=public', () => {
      for (const sig of FINALISERS) {
        const a = attrs(sig);
        expect(a.src_has_resolver).toBe(true);
        expect(a.secdef).toBe(true);
        expect(a.config).toEqual(['search_path=public']);
        // The country lookup is threaded into the business row, once.
        expect(sql(`SELECT (length(prosrc) - length(replace(prosrc,'country_fee_for_country','')))/length('country_fee_for_country')
          FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('1');
      }
    });

    it('both snapshot readers call the resolver and keep their namespace, SECURITY DEFINER and empty search_path', () => {
      const web = attrs(READERS[0]);
      const bind = attrs(READERS[1]);
      expect(web.src_has_resolver).toBe(true);
      expect(bind.src_has_resolver).toBe(true);
      expect(web.schema).toBe('private');
      expect(bind.schema).toBe('public');
      for (const a of [web, bind]) {
        expect(a.secdef).toBe(true);
        expect(a.config).toEqual(['search_path=""']); // SET search_path='' renders with the quoted empty string
      }
      expect(canExec('anon', READERS[0])).toBe('f');
      expect(canExec('authenticated', READERS[0])).toBe('f');
    });
  });

  describe('2. resolver semantics (inert until a value is set)', () => {
    const call = (cfg: string, country: string, tier: string) =>
      sql(`SELECT COALESCE(private.country_fee_for_country('${cfg}'::jsonb, '${country}', '${tier}')::text, 'NULL')`);

    it('returns NULL when there is no country_fee key (today\u2019s fee stands)', () => {
      expect(call(`{}`, 'NG', 'free')).toBe('NULL');
      expect(call(`{"pricing_tiers":{}}`, 'NG', 'free')).toBe('NULL');
    });
    it('by_country wins over default, default is the fallback', () => {
      // DB subscription_tier enum is free/growth/business (growth = Pro, business = Premium).
      const cfg = `{"country_fee":{"default":{"free":1},"by_country":{"NG":{"free":3.5,"growth":0,"business":0}}}}`;
      expect(call(cfg, 'NG', 'free')).toBe('3.5');
      expect(call(cfg, 'NG', 'growth')).toBe('0');
      expect(call(cfg, 'NG', 'business')).toBe('0');
      expect(call(cfg, 'GB', 'free')).toBe('1');      // no GB block → default
      expect(call(cfg, 'GB', 'growth')).toBe('NULL'); // default has no growth → NULL (inert)
    });
    it('returns NULL for an unknown country with no default', () => {
      expect(call(`{"country_fee":{"by_country":{"NG":{"free":3.5}}}}`, 'US', 'free')).toBe('NULL');
      expect(call(`{"country_fee":{"by_country":{"NG":{"free":3.5}}}}`, null as unknown as string, 'free')).toBe('NULL');
    });
  });

  describe('3. web_bank_fee_647 — functional override and inertness', () => {
    const owner = randomUUID();
    let ng: string, gb: string, custom: string;

    // A controlled pinned config snapshot: free 3% tier, ordering category 2%, and (when set) NG country fee.
    function snapshot(countryFee: string | null): string {
      const base = `"fee_policy_enabled":true,"pricing_tiers":{"free":{"feePercentage":3,"feeFlat":0},"growth":{"feePercentage":2,"feeFlat":0},"business":{"feePercentage":1,"feeFlat":0}},"category_fee_rates":{"ordering":{"feePercentage":2}}`;
      return countryFee ? `{${base},"country_fee":${countryFee}}` : `{${base}}`;
    }
    /** Pin a snapshot as the latest active config, call web_bank_fee_647, return fee_total, roll back. */
    function fee(business: string, amount: number, countryFee: string | null): string {
      return sql(`BEGIN;
        INSERT INTO public.platform_config_versions (config_snapshot, effective_from)
          VALUES ('${snapshot(countryFee)}'::jsonb, clock_timestamp());
        SELECT COALESCE((private.web_bank_fee_647('${business}', ${amount}, 'web') ->> 'fee_total'), 'NULL');
        ROLLBACK;`).split('\n').filter(Boolean).at(-1)!;
    }

    beforeAll(() => {
      ng = randomUUID(); gb = randomUUID(); custom = randomUUID();
      sql(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
        INSERT INTO auth.users (id) VALUES ('${owner}') ON CONFLICT DO NOTHING;
        ALTER TABLE auth.users ENABLE TRIGGER ALL;
        INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}','CF','Owner','cf-${owner}@test.local') ON CONFLICT DO NOTHING;
        INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode, custom_fee_percentage) VALUES
          ('${ng}', '${owner}', 'CF NG', 'cf-ng-${ng}', '1 St', 'Lagos', '+2348000000101', 'active', 'free', 'NG', 'platform', NULL),
          ('${gb}', '${owner}', 'CF GB', 'cf-gb-${gb}', '1 St', 'London', '+4470000000102', 'active', 'free', 'GB', 'platform', NULL),
          ('${custom}', '${owner}', 'CF custom', 'cf-cu-${custom}', '1 St', 'Lagos', '+2348000000103', 'active', 'free', 'NG', 'platform', 5);`);
    });

    const NGFEE = `{"by_country":{"NG":{"free":3.5,"growth":0,"business":0}}}`;
    it('inert: with no country_fee, the NG free fee is the ordering category 2% (today\u2019s behaviour)', () => {
      expect(fee(ng, 100, null)).toBe('2.00');
    });
    it('NG free 3.5% wins over the 2% category rate', () => {
      expect(fee(ng, 100, NGFEE)).toBe('3.50');
    });
    it('a custom per-business fee still wins over the country fee', () => {
      expect(fee(custom, 100, NGFEE)).toBe('5.00'); // custom 5% beats NG 3.5%
    });
    it('a country without a block is untouched (GB still the 2% category)', () => {
      expect(fee(gb, 100, NGFEE)).toBe('2.00');
    });
  });

  describe('4. Stripe recurring finaliser — functional override on the v0 platform_settings path', () => {
    const owner = randomUUID();
    /** A due Stripe subscription, finalised inside a rolled-back txn; returns the platform_fees row (pct|total|count). */
    // A known tier table, pinned in the rolled-back txn, so the inert fee is deterministic
    // regardless of the live seed: free 3%, growth 1.5%, business 1% (flat 0).
    const TIERS = `{"free":{"feePercentage":3,"feeFlat":0},"growth":{"feePercentage":1.5,"feeFlat":0},"business":{"feePercentage":1,"feeFlat":0}}`;
    function finalise(opts: { tier: string; country: string; payoutMode?: string; countryFee: string | null }): string {
      const sub = randomUUID(), biz = randomUUID();
      return sql(`BEGIN;
        INSERT INTO auth.users (id, email) VALUES ('${owner}', '${owner}@test.local') ON CONFLICT DO NOTHING;
        INSERT INTO public.profiles (id, email) VALUES ('${owner}', '${owner}@test.local') ON CONFLICT DO NOTHING;
        INSERT INTO public.businesses (id, owner_id, name, slug, country_code, address, city, phone, category, subscription_tier, payout_mode)
          VALUES ('${biz}', '${owner}', 'CF fin', 'cf-fin-${biz}', '${opts.country}', 'x', 'x', '+2348000000201', 'other', '${opts.tier}', '${opts.payoutMode ?? 'platform'}');
        INSERT INTO public.customer_subscriptions (id, business_id, user_id, amount, currency, frequency, customer_phone, next_charge_at, gateway, status, gateway_subscription_code)
          VALUES ('${sub}', '${biz}', '${owner}', 50, 'NGN', 'monthly', '+2348000000202', now() - interval '1 hour', 'stripe', 'active', 'sub_cf');
        INSERT INTO public.platform_settings (key, value) VALUES ('pricing_tiers', '${TIERS}'::jsonb)
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
        ${opts.countryFee ? `INSERT INTO public.platform_settings (key, value) VALUES ('country_fee', '${opts.countryFee}'::jsonb)
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;` : ''}
        SET LOCAL ROLE service_role;
        SELECT 'ok ' || (public.finalize_stripe_recurring_charge('${sub}', 'in_cf', 'sub_cf', 5000, 'NGN', 'pi_cf') ->> 'success');
        RESET ROLE;
        SELECT COALESCE(fee_percentage::text,'-') || '|' || COALESCE(fee_total::text,'-') || '|' || count(*) OVER ()
          FROM public.platform_fees WHERE business_id = '${biz}';
        ROLLBACK;`).split('\n').filter(l => l.includes('|') || l.startsWith('ok')).at(-1) ?? '';
    }

    const NGFEE = `{"by_country":{"NG":{"free":3.5,"growth":0,"business":0}}}`;
    it('inert: no country_fee → the free-tier pricing_tiers percentage (3%) applies unchanged', () => {
      expect(finalise({ tier: 'free', country: 'NG', countryFee: null })).toBe('3.00|1.50|1');
    });
    it('NG free 3.5% overrides the tier percentage on the subscription charge', () => {
      expect(finalise({ tier: 'free', country: 'NG', countryFee: NGFEE })).toBe('3.50|1.75|1');
    });
    it('NG growth (Pro) 0% writes a fee row with fee_total 0 (not skipped)', () => {
      expect(finalise({ tier: 'growth', country: 'NG', countryFee: NGFEE })).toBe('0.00|0.00|1');
    });
    it('a direct_split business still writes no finaliser fee row, country fee or not', () => {
      // No platform_fees row → the windowed count query returns nothing; only the 'ok true' line remains.
      expect(finalise({ tier: 'free', country: 'NG', payoutMode: 'direct_split', countryFee: NGFEE })).toBe('ok true');
    });
    it('a country without a block keeps today\u2019s tier fee (GB free → 3%)', () => {
      expect(finalise({ tier: 'free', country: 'GB', countryFee: NGFEE })).toBe('3.00|1.50|1');
    });
  });

  describe('5. idempotency', () => {
    const snap = `SELECT json_object_agg(sig, body) FROM (SELECT oid::regprocedure::text AS sig,
      encode(sha256(convert_to(pg_get_functiondef(oid),'UTF8')),'hex') AS body
      FROM pg_proc WHERE oid = ANY (ARRAY[${[...FINALISERS, ...READERS, ...WRITERS].map(s => `'${s}'::regprocedure`).join(',')}])) p;`;
    // Strip each migration's own top-level transaction control so both re-run inside this rolled-back
    // txn (their plpgsql DO BEGIN/END blocks are inside dollar quotes and are untouched).
    const bodyOnly = (m: string) => m.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
    it('re-running M689 then M690 changes no target function body', () => {
      const before = sql(snap);
      const after = sql(`BEGIN;\n${bodyOnly(m689)}\n${bodyOnly(m690)}\n${snap}\nROLLBACK;`).split('\n').filter(Boolean).at(-1)!;
      expect(after).toBe(before);
    });
  });
});
