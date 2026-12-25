/**
 * M692 — quarterly discount scalar + per-country billing discount (F18/S12), real PostgreSQL 17 on
 * the full migration replay (catalog-oracle clone, applied by scripts/ci-bootstrap-test-db.sh). FAILS,
 * never skips, when TEST_DATABASE_URL is missing.
 *
 * Billing discount is read only in TypeScript (resolveCountryDiscount, covered by
 * country-billing-discount.test.ts), so M692 adds no SQL resolver and touches no fee function. This
 * proves the migration's jobs against the live chain:
 *  - catalog: the two validators exist with the right namespace, security, search_path and grants;
 *    every config-snapshot writer carries the new `country_discount` key; attributes are preserved;
 *    the quarterly_discount_percentage scalar is seeded.
 *  - validator semantics: a well-formed value passes; each malformed shape is rejected with a reason.
 *  - functional save: a real admin save through svc_save_commercial_config persists the key in the
 *    config snapshot (so it survives a save — inert by default, it is simply absent), and a malformed
 *    value is refused on that same path.
 *  - re-running M692 is a no-op (idempotent).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M692 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m692 = readFileSync('supabase/migrations/692_country_billing_discount.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlMayFail(statement: string): string {
  try { return sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const VALIDATORS = [
  'private.country_discount_problem(jsonb)',
  'private.country_discount_block_problem(jsonb)',
  'private.discount_percentage_problem(jsonb)',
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

describe('M692 per-country billing discount (real PostgreSQL, full migration history)', () => {
  describe('1. catalog final state', () => {
    it('the validators exist, SECURITY INVOKER, search_path pinned, no browser/service grant', () => {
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

    it('every config-snapshot writer carries the country_discount key', () => {
      for (const sig of WRITERS) {
        expect(sql(`SELECT prosrc LIKE '%country_discount%' FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('t');
      }
      // Guard: every function that writes a config snapshot must carry the key, or a save drops it.
      expect(sql(`SELECT count(*) FROM pg_proc WHERE prosrc ~ 'INSERT\\s+INTO\\s+(public\\.)?platform_config_versions'
        AND prosrc NOT LIKE '%country_discount%'`)).toBe('0');
    });

    it('quarterly_discount_percentage is classified commercial in every writer v_commercial_keys', () => {
      for (const sig of WRITERS) {
        expect(sql(`SELECT prosrc LIKE '%quarterly_discount_percentage%' FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('t');
      }
    });

    it('M692 adds no SQL resolver and touches no fee function (TS-only reader)', () => {
      expect(sql(`SELECT count(*) FROM pg_proc WHERE proname LIKE 'country_discount_for%'`)).toBe('0');
      // validate_fee_basis is untouched by M692.
      expect(sql(`SELECT prosrc LIKE '%country_discount%' FROM pg_proc WHERE proname = 'validate_fee_basis'`)).toBe('f');
    });

    it('seeds the quarterly_discount_percentage scalar (default 5)', () => {
      expect(sql(`SELECT value #>> '{}' FROM public.platform_settings WHERE key = 'quarterly_discount_percentage'`)).toBe('5');
    });
  });

  describe('2. validator semantics', () => {
    const problem = (v: string) => sql(`SELECT COALESCE(private.country_discount_problem('${v}'::jsonb), 'NULL')`);
    it('accepts well-formed values (by_country, default, 0, empty)', () => {
      expect(problem(`{"by_country":{"XX":{"annual":40,"quarterly":10}},"default":{"annual":25}}`)).toBe('NULL');
      expect(problem(`{"by_country":{"GB":{"quarterly":0}}}`)).toBe('NULL');
      expect(problem(`{}`)).toBe('NULL');
    });
    it('rejects an out-of-range discount (negative and above 100)', () => {
      expect(problem(`{"default":{"annual":-1}}`)).toContain('between 0 and 100');
      expect(problem(`{"default":{"annual":101}}`)).toContain('between 0 and 100');
    });
    it('rejects a non-number discount', () => {
      expect(problem(`{"default":{"annual":"10"}}`)).toContain('must be a number');
    });
    it('rejects a non-integer (fractional) discount', () => {
      expect(problem(`{"default":{"quarterly":7.5}}`)).toContain('whole number');
    });
    it('rejects an unknown interval key', () => {
      expect(problem(`{"default":{"monthly":5}}`)).toContain('one of annual, quarterly');
    });
    it('rejects an unknown country code and an unknown top-level key', () => {
      expect(problem(`{"by_country":{"Nigeria":{"annual":40}}}`)).toContain('invalid country');
      expect(problem(`{"nope":{"annual":40}}`)).toContain('unknown key');
    });
  });

  describe('3. functional save through the real admin config-writer path', () => {
    const admin = randomUUID();
    /** Save country_discount as admin inside a rolled-back txn; return the value read back from the new snapshot. */
    function saveAndReadBack(value: string): string {
      return sql(`BEGIN;
        INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${admin}', '${admin}@test.local', '{"role":"admin"}'::jsonb)
          ON CONFLICT (id) DO UPDATE SET raw_app_meta_data = EXCLUDED.raw_app_meta_data;
        INSERT INTO public.profiles (id, email) VALUES ('${admin}', '${admin}@test.local') ON CONFLICT DO NOTHING;
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, 'country_discount', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        RESET ROLE;
        SELECT config_snapshot -> 'country_discount' FROM public.platform_config_versions ORDER BY created_at DESC LIMIT 1;
        ROLLBACK;`).split('\n').filter(Boolean).at(-1) ?? '';
    }
    function saveExpectFail(value: string): string {
      return sqlMayFail(`BEGIN;
        INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${admin}', '${admin}@test.local', '{"role":"admin"}'::jsonb)
          ON CONFLICT (id) DO UPDATE SET raw_app_meta_data = EXCLUDED.raw_app_meta_data;
        INSERT INTO public.profiles (id, email) VALUES ('${admin}', '${admin}@test.local') ON CONFLICT DO NOTHING;
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, 'country_discount', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        ROLLBACK;`);
    }

    it('a well-formed country_discount persists in the config snapshot with the exact saved structure', () => {
      const back = saveAndReadBack(`{"by_country":{"XX":{"annual":40,"quarterly":10}},"default":{"quarterly":0}}`);
      expect(JSON.parse(back)).toEqual({ by_country: { XX: { annual: 40, quarterly: 10 } }, default: { quarterly: 0 } });
    });
    it('a malformed country_discount is refused on the real save path', () => {
      expect(saveExpectFail(`{"by_country":{"XX":{"annual":150}}}`)).toContain('country_discount');
    });
  });

  describe('5. quarterly_discount_percentage integer 0-100 enforced on every write path', () => {
    const admin = randomUUID();
    const seed = `INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${admin}', '${admin}@test.local', '{"role":"admin"}'::jsonb)
        ON CONFLICT (id) DO UPDATE SET raw_app_meta_data = EXCLUDED.raw_app_meta_data;
      INSERT INTO public.profiles (id, email) VALUES ('${admin}', '${admin}@test.local') ON CONFLICT DO NOTHING;`;
    /** Save a scalar key through the versioned (step-up-protected) save; throws on DB error. */
    function saveScalar(key: string, value: string): string {
      return sql(`BEGIN;
        ${seed}
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, '${key}', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        RESET ROLE;
        ROLLBACK;`);
    }
    function saveScalarMayFail(key: string, value: string): string {
      return sqlMayFail(`BEGIN;
        ${seed}
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, '${key}', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        ROLLBACK;`);
    }

    it('the versioned save accepts 0, 5 and 100', () => {
      for (const v of ['0', '5', '100']) expect(() => saveScalar('quarterly_discount_percentage', v)).not.toThrow();
    });
    it('the versioned save refuses -1, 101, 7.5, text and null', () => {
      for (const bad of ['-1', '101', '7.5', '"5"', 'null']) {
        expect(saveScalarMayFail('quarterly_discount_percentage', bad)).toContain('quarterly_discount_percentage');
      }
    });
    it('a direct (non-versioned) write of a bad value is refused by the guard trigger', () => {
      const err = sqlMayFail(`BEGIN;
        SET LOCAL ROLE service_role;
        UPDATE public.platform_settings SET value = '999'::jsonb WHERE key = 'quarterly_discount_percentage';
        ROLLBACK;`);
      expect(err.toLowerCase()).toMatch(/quarterly_discount_percentage|commercial key/);
    });
    it('saving an annual_discount_percentage value still works exactly as before', () => {
      expect(() => saveScalar('annual_discount_percentage', '25')).not.toThrow();
    });
  });

  describe('4. idempotency', () => {
    const snap = `SELECT json_object_agg(sig, body) FROM (SELECT oid::regprocedure::text AS sig,
      encode(sha256(convert_to(pg_get_functiondef(oid),'UTF8')),'hex') AS body
      FROM pg_proc WHERE oid = ANY (ARRAY[${WRITERS.map(s => `'${s}'::regprocedure`).join(',')}])) p;`;
    const bodyOnly = (m: string) => m.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
    it('re-running M692 changes no writer body', () => {
      const before = sql(snap);
      const after = sql(`BEGIN;\n${bodyOnly(m692)}\n${snap}\nROLLBACK;`).split('\n').filter(Boolean).at(-1)!;
      expect(after).toBe(before);
    });
  });
});
