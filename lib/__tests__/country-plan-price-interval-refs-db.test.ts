/**
 * M707 — per-plan-AND-interval provider plan refs (F18/S12 slice 3), real PostgreSQL 17 on the full
 * migration replay (catalog-oracle clone, applied by scripts/ci-bootstrap-test-db.sh). FAILS, never
 * skips, when TEST_DATABASE_URL is missing.
 *
 * M707 extends exactly one validator — private.country_plan_price_block_problem — to accept a per-tier
 * `provider_plan_refs_by_interval` map, and touches nothing else. The resolver is TypeScript-only
 * (resolveProviderPlanRef, covered by country-plan-price-interval-refs.test.ts). This proves the
 * migration's one job against the live chain:
 *  - catalog: the block validator keeps its namespace, SECURITY INVOKER, search_path and grants; the
 *    sibling wrapper is unchanged; and — the whole claim of Option A — NO config-snapshot writer was
 *    rewritten (none carries the new field; the key rides through them unchanged).
 *  - validator semantics: legacy M691 values still pass; a per-interval value passes; each malformed
 *    shape is rejected with a reason.
 *  - functional save: a real admin save through svc_save_commercial_config of a country_plan_price that
 *    CARRIES provider_plan_refs_by_interval persists it intact in the snapshot (executable proof that
 *    the writers pass the nested value through unchanged), and a malformed value is refused there.
 *  - inertness: M707 changed only the block validator — no payment, activation or writer function
 *    mentions the new field, so no non-month charge is enabled on merge.
 *  - re-running M707 is a no-op on the function body (idempotent).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M707 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m707 = readFileSync('supabase/migrations/707_country_plan_price_interval_refs.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlMayFail(statement: string): string {
  try { return sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const BLOCK = 'private.country_plan_price_block_problem(jsonb)';
const WRAPPER = 'private.country_plan_price_problem(jsonb)';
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
const problem = (v: string) => sql(`SELECT COALESCE(${BLOCK.split('(')[0]}('${v}'::jsonb), 'NULL')`);

describe('M707 per-plan-and-interval provider plan refs (real PostgreSQL, full migration history)', () => {
  describe('1. catalog final state', () => {
    it('the block validator is SECURITY INVOKER, search_path pinned, owner postgres, no browser/service grant', () => {
      const a = attrs(BLOCK);
      expect(a.schema).toBe('private');
      expect(a.secdef).toBe(false); // SECURITY INVOKER — it only reads its jsonb argument
      expect(a.config).toEqual(['search_path=""']);
      expect(a.owner).toBe('postgres');
      expect(canExec('anon', BLOCK)).toBe('f');
      expect(canExec('authenticated', BLOCK)).toBe('f');
      expect(canExec('service_role', BLOCK)).toBe('f');
      expect(canExec('public', BLOCK)).toBe('f');
    });

    it('the sibling wrapper is unchanged (same attrs, still delegates to the block validator)', () => {
      const a = attrs(WRAPPER);
      expect(a.schema).toBe('private');
      expect(a.secdef).toBe(false);
      expect(a.config).toEqual(['search_path=""']);
      expect(sql(`SELECT prosrc LIKE '%country_plan_price_block_problem%' FROM pg_proc WHERE oid = '${WRAPPER}'::regprocedure`)).toBe('t');
      expect(sql(`SELECT prosrc LIKE '%provider_plan_refs_by_interval%' FROM pg_proc WHERE oid = '${WRAPPER}'::regprocedure`)).toBe('f');
    });

    it('Option A holds: NO config-snapshot writer was rewritten for M707 (none carries the new field)', () => {
      for (const sig of WRITERS) {
        expect(sql(`SELECT prosrc LIKE '%provider_plan_refs_by_interval%' FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('f');
        // Each writer still carries the country_plan_price key in its allowlist (so the value rides through).
        expect(sql(`SELECT prosrc LIKE '%country_plan_price%' FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('t');
      }
    });
  });

  describe('2. validator semantics', () => {
    it('accepts a legacy price + flat provider_plan_refs value (M691 values still pass)', () => {
      expect(problem(`{"growth":{"price":18999,"provider_plan_refs":{"paystack":"PLN_m"}}}`)).toBe('NULL');
      expect(problem(`{"business":{"price":47999}}`)).toBe('NULL');
    });
    it('accepts a per-interval value (month/quarter/year, known providers)', () => {
      expect(problem(`{"growth":{"price":18999,"provider_plan_refs_by_interval":{"month":{"paystack":"PLN_m"},"quarter":{"paystack":"PLN_q"},"year":{"stripe":"price_y"}}}}`)).toBe('NULL');
    });
    it('rejects an unknown interval', () => {
      expect(problem(`{"growth":{"price":18999,"provider_plan_refs_by_interval":{"weekly":{"paystack":"PLN_w"}}}}`)).toContain('unknown interval');
    });
    it('rejects an unknown provider inside a per-interval entry', () => {
      expect(problem(`{"growth":{"price":18999,"provider_plan_refs_by_interval":{"quarter":{"nope":"x"}}}}`)).toContain('unknown provider');
    });
    it('rejects an empty per-interval code', () => {
      expect(problem(`{"growth":{"price":18999,"provider_plan_refs_by_interval":{"quarter":{"paystack":""}}}}`)).toContain('non-empty string');
    });
    it('rejects a non-object provider_plan_refs_by_interval', () => {
      expect(problem(`{"growth":{"price":18999,"provider_plan_refs_by_interval":"PLN_q"}}`)).toContain('must be an object');
    });
  });

  describe('3. functional save through the real admin config-writer path', () => {
    const admin = randomUUID();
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

    it('a country_plan_price carrying provider_plan_refs_by_interval saves and reads back intact (writers pass it through)', () => {
      const back = saveAndReadBack(`{"by_country":{"NG":{"growth":{"price":18999,"provider_plan_refs_by_interval":{"quarter":{"paystack":"PLN_q"},"year":{"paystack":"PLN_y"}}}}}}`);
      // The nested per-interval codes survive the whole save path unchanged.
      expect(back).toContain('provider_plan_refs_by_interval');
      expect(back).toContain('PLN_q');
      expect(back).toContain('PLN_y');
    });
    it('a malformed per-interval value is refused on the real save path', () => {
      expect(saveExpectFail(`{"by_country":{"NG":{"growth":{"price":18999,"provider_plan_refs_by_interval":{"weekly":{"paystack":"PLN_w"}}}}}}`)).toContain('country_plan_price');
    });
  });

  describe('4. inertness — M707 enabled no non-month charge', () => {
    it('only the block validator changed: no payment, activation or writer function mentions the new field', () => {
      // The resolver is TypeScript-only; the new field must appear in exactly one SQL function body.
      expect(sql(`SELECT count(*) FROM pg_proc WHERE prosrc LIKE '%provider_plan_refs_by_interval%'`)).toBe('1');
      expect(sql(`SELECT proname FROM pg_proc WHERE prosrc LIKE '%provider_plan_refs_by_interval%'`)).toBe('country_plan_price_block_problem');
      // The month-only payment/activation authority is untouched by M707.
      expect(sql(`SELECT bool_or(prosrc LIKE '%provider_plan_refs_by_interval%') FROM pg_proc WHERE proname = 'activate_paid_subscription'`)).toBe('f');
    });
  });

  describe('5. idempotency', () => {
    const snap = `SELECT encode(sha256(convert_to(pg_get_functiondef('${BLOCK}'::regprocedure),'UTF8')),'hex')`;
    const bodyOnly = (m: string) => m.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
    it('re-running M707 changes no function body', () => {
      const before = sql(snap);
      const after = sql(`BEGIN;\n${bodyOnly(m707)}\n${snap}\nROLLBACK;`).split('\n').filter(Boolean).at(-1)!;
      expect(after).toBe(before);
    });
  });
});
