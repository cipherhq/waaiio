/**
 * M691 — per-country plan price (F1), real PostgreSQL 17 on the full migration replay
 * (catalog-oracle clone, applied by scripts/ci-bootstrap-test-db.sh). FAILS, never skips, when
 * TEST_DATABASE_URL is missing.
 *
 * Plan price is read only in TypeScript (resolveCountryPlanPrice, covered by country-plan-price.test.ts),
 * so M691 adds no SQL resolver and touches no fee function. This proves the migration's two jobs
 * against the live chain:
 *  - catalog: the two validators exist with the right namespace, security, search_path and grants;
 *    every config-snapshot writer carries the new `country_plan_price` key; attributes are preserved.
 *  - validator semantics: a well-formed value passes; each malformed shape is rejected with a reason.
 *  - functional save: a real admin save through svc_save_commercial_config persists the key in the
 *    config snapshot (so it survives a save — inert by default, it is simply absent), and a malformed
 *    value is refused on that same path.
 *  - re-running M691 is a no-op (idempotent).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M691 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m691 = readFileSync('supabase/migrations/691_country_plan_price_per_country.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlMayFail(statement: string): string {
  try { return sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const VALIDATORS = [
  'private.country_plan_price_problem(jsonb)',
  'private.country_plan_price_block_problem(jsonb)',
] as const;
const WRITERS = [
  'public.guard_commercial_settings()',
  'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
  'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
  'public.switch_country_provider(text,text,uuid,uuid)',
  'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
] as const;

function attrs(sig: string) {
  const row = sql(`SELECT json_build_object(
    'schema', pronamespace::regnamespace::text, 'secdef', prosecdef, 'config', proconfig,
    'owner', pg_get_userbyid(proowner), 'acl', COALESCE(proacl::text,''))
    FROM pg_proc WHERE oid = '${sig}'::regprocedure`);
  return JSON.parse(row) as { schema: string; secdef: boolean; config: string[] | null; owner: string; acl: string };
}
const canExec = (role: string, sig: string) => sql(`SELECT has_function_privilege('${role}', '${sig}'::regprocedure, 'EXECUTE')`);

describe('M691 per-country plan price (real PostgreSQL, full migration history)', () => {
  describe('1. catalog final state', () => {
    it('the two validators exist, SECURITY INVOKER, search_path pinned, no browser/service grant', () => {
      for (const sig of VALIDATORS) {
        const a = attrs(sig);
        expect(a.schema).toBe('private');
        expect(a.secdef).toBe(false); // SECURITY INVOKER — they only read their jsonb argument
        expect(a.config).toEqual(['search_path=""']);
        expect(canExec('anon', sig)).toBe('f');
        expect(canExec('authenticated', sig)).toBe('f');
        expect(canExec('service_role', sig)).toBe('f');
        expect(canExec('public', sig)).toBe('f');
      }
    });

    it('every config-snapshot writer carries the country_plan_price key', () => {
      for (const sig of WRITERS) {
        expect(sql(`SELECT prosrc LIKE '%country_plan_price%' FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('t');
      }
      // Guard: every function that writes a config snapshot must carry the key, or a save drops it.
      expect(sql(`SELECT count(*) FROM pg_proc WHERE prosrc ~ 'INSERT\\s+INTO\\s+(public\\.)?platform_config_versions'
        AND prosrc NOT LIKE '%country_plan_price%'`)).toBe('0');
    });

    it('M691 adds no SQL resolver and touches no fee function (TS-only reader)', () => {
      expect(sql(`SELECT count(*) FROM pg_proc WHERE proname LIKE 'country_plan_price_for%'`)).toBe('0');
      // validate_fee_basis and bind_merchant_tax_fee_980 are untouched by M691.
      expect(sql(`SELECT prosrc LIKE '%country_plan_price%' FROM pg_proc WHERE proname = 'validate_fee_basis'`)).toBe('f');
    });
  });

  describe('2. validator semantics', () => {
    const problem = (v: string) => sql(`SELECT COALESCE(private.country_plan_price_problem('${v}'::jsonb), 'NULL')`);
    it('accepts a well-formed NG value (price + optional provider refs, business price-only)', () => {
      expect(problem(`{"by_country":{"NG":{"growth":{"price":18999,"provider_plan_refs":{"paystack":"PLN_x"}},"business":{"price":47999}}}}`)).toBe('NULL');
      expect(problem(`{"default":{"growth":{"price":10000}}}`)).toBe('NULL');
      expect(problem(`{}`)).toBe('NULL');
    });
    it('rejects a non-positive price', () => {
      expect(problem(`{"default":{"growth":{"price":0}}}`)).toContain('greater than 0');
    });
    it('rejects a non-number price', () => {
      expect(problem(`{"default":{"growth":{"price":"18999"}}}`)).toContain('must be a number');
    });
    it('rejects an unknown tier', () => {
      expect(problem(`{"default":{"platinum":{"price":100}}}`)).toContain('one of free, growth, business');
    });
    it('rejects an unknown provider ref and an empty ref', () => {
      expect(problem(`{"default":{"growth":{"price":100,"provider_plan_refs":{"gocardless":"x"}}}}`)).toContain('unknown provider');
      expect(problem(`{"default":{"growth":{"price":100,"provider_plan_refs":{"paystack":""}}}}`)).toContain('non-empty string');
    });
    it('rejects an unknown country code and an unknown tier key', () => {
      expect(problem(`{"by_country":{"Nigeria":{"growth":{"price":100}}}}`)).toContain('invalid country');
      expect(problem(`{"default":{"growth":{"price":100,"feeFlat":5}}}`)).toContain('unknown key');
    });
  });

  describe('3. functional save through the real admin config-writer path', () => {
    const admin = randomUUID();
    /** Save country_plan_price as admin inside a rolled-back txn; return the value read back from the new snapshot. */
    function saveAndReadBack(value: string): string {
      return sql(`BEGIN;
        INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${admin}', '${admin}@test.local', '{"role":"admin"}'::jsonb)
          ON CONFLICT (id) DO UPDATE SET raw_app_meta_data = EXCLUDED.raw_app_meta_data;
        INSERT INTO public.profiles (id, email) VALUES ('${admin}', '${admin}@test.local') ON CONFLICT DO NOTHING;
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, 'country_plan_price', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        RESET ROLE;
        SELECT config_snapshot -> 'country_plan_price' FROM public.platform_config_versions ORDER BY created_at DESC LIMIT 1;
        ROLLBACK;`).split('\n').filter(Boolean).at(-1) ?? '';
    }
    function saveExpectFail(value: string): string {
      return sqlMayFail(`BEGIN;
        INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${admin}', '${admin}@test.local', '{"role":"admin"}'::jsonb)
          ON CONFLICT (id) DO UPDATE SET raw_app_meta_data = EXCLUDED.raw_app_meta_data;
        INSERT INTO public.profiles (id, email) VALUES ('${admin}', '${admin}@test.local') ON CONFLICT DO NOTHING;
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, 'country_plan_price', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        ROLLBACK;`);
    }

    it('a well-formed country_plan_price persists in the config snapshot', () => {
      const back = saveAndReadBack(`{"by_country":{"NG":{"growth":{"price":18999}}}}`);
      expect(back).toContain('18999');
    });
    it('a malformed country_plan_price is refused on the real save path', () => {
      expect(saveExpectFail(`{"by_country":{"NG":{"growth":{"price":-5}}}}`)).toContain('country_plan_price');
    });
  });

  describe('4. idempotency', () => {
    const snap = `SELECT json_object_agg(sig, body) FROM (SELECT oid::regprocedure::text AS sig,
      encode(sha256(convert_to(pg_get_functiondef(oid),'UTF8')),'hex') AS body
      FROM pg_proc WHERE oid = ANY (ARRAY[${WRITERS.map(s => `'${s}'::regprocedure`).join(',')}])) p;`;
    const bodyOnly = (m: string) => m.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
    it('re-running M691 changes no writer body', () => {
      const before = sql(snap);
      const after = sql(`BEGIN;\n${bodyOnly(m691)}\n${snap}\nROLLBACK;`).split('\n').filter(Boolean).at(-1)!;
      expect(after).toBe(before);
    });
  });
});
