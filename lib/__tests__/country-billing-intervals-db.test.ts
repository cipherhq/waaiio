/**
 * M705 — billing-interval foundation + per-country interval gate (F18/S12 slice 2), real PostgreSQL 17
 * on the full migration replay (catalog-oracle clone, applied by scripts/ci-bootstrap-test-db.sh).
 * FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Interval enablement is read only in TypeScript (resolveCountryIntervals, covered by
 * country-billing-intervals.test.ts), so M705 adds no SQL resolver and touches no fee/activation
 * function. This proves the migration's jobs against the live chain:
 *  - catalog: the two validators exist with the right namespace, security, search_path and grants;
 *    every config-snapshot writer carries the new `country_intervals` key; attributes are preserved;
 *    the billing_interval CHECK now allows exactly month, quarter, year.
 *  - validator semantics: a well-formed value passes; each malformed shape is rejected with a reason.
 *  - functional save: a real admin save through svc_save_commercial_config persists the key in the
 *    config snapshot (inert by default, it is simply absent), and a malformed value is refused there.
 *  - re-running M705 is a no-op on the writer bodies (idempotent).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M705 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m705 = readFileSync('supabase/migrations/705_country_billing_intervals.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlMayFail(statement: string): string {
  try { return sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const VALIDATORS = [
  'private.country_intervals_problem(jsonb)',
  'private.country_intervals_list_problem(jsonb)',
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

describe('M705 billing-interval foundation + per-country gate (real PostgreSQL, full migration history)', () => {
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

    it('every config-snapshot writer carries the country_intervals key', () => {
      for (const sig of WRITERS) {
        expect(sql(`SELECT prosrc LIKE '%country_intervals%' FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('t');
      }
      // Guard: every function that writes a config snapshot must carry the key, or a save drops it.
      expect(sql(`SELECT count(*) FROM pg_proc WHERE prosrc ~ 'INSERT\\s+INTO\\s+(public\\.)?platform_config_versions'
        AND prosrc NOT LIKE '%country_intervals%'`)).toBe('0');
    });

    it('M705 adds no SQL resolver and touches no fee or activation function (TS-only reader)', () => {
      expect(sql(`SELECT count(*) FROM pg_proc WHERE proname LIKE 'country_intervals_for%'`)).toBe('0');
      // validate_fee_basis and activate_paid_subscription are untouched by M705.
      expect(sql(`SELECT prosrc LIKE '%country_intervals%' FROM pg_proc WHERE proname = 'validate_fee_basis'`)).toBe('f');
      expect(sql(`SELECT bool_or(prosrc LIKE '%country_intervals%') FROM pg_proc WHERE proname = 'activate_paid_subscription'`)).toBe('f');
    });

    it('the billing_interval CHECK allows exactly month, quarter and year', () => {
      const def = sql(`SELECT pg_get_constraintdef(oid) FROM pg_constraint
        WHERE conname = 'chk_billing_interval' AND conrelid = 'public.subscriptions'::regclass`);
      expect(def).toContain("'month'");
      expect(def).toContain("'quarter'");
      expect(def).toContain("'year'");
      expect(def).not.toContain("'weekly'");
      // Behavioural: a real rolled-back INSERT is accepted for each allowed cadence and an
      // out-of-range cadence is rejected BY chk_billing_interval itself — not by an incidental FK
      // or NOT NULL failure that could masquerade as a pass. The owner profile and business row are
      // created first so the accept path cannot fail on an unrelated foreign key; the subscriptions
      // insert reuses the pattern in lib/__tests__/subscription-owner-downgrade.pg.test.ts.
      const insertSub = (interval: string) => {
        const uid = randomUUID(), biz = randomUUID(), email = `bi-${uid}@test.local`;
        return `BEGIN;
          INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES ('${uid}','${email}','{}'::jsonb);
          INSERT INTO public.profiles(id,email) VALUES ('${uid}','${email}') ON CONFLICT DO NOTHING;
          INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone)
            VALUES ('${biz}','${uid}','Interval Co','biz-${biz}','1 Test St','Lagos','+2348000000000');
          INSERT INTO public.subscriptions(business_id,plan,amount,current_period_end,billing_interval)
            VALUES ('${biz}','growth',50, now()+interval '30 days','${interval}');
          SELECT 'INSERTED' AS r;
          ROLLBACK;`;
      };
      for (const ok of ['month', 'quarter', 'year']) expect(sql(insertSub(ok))).toBe('INSERTED');
      const rejected = sqlMayFail(insertSub('weekly'));
      expect(rejected).toContain('violates check constraint "chk_billing_interval"');
    });
  });

  describe('2. validator semantics', () => {
    const problem = (v: string) => sql(`SELECT COALESCE(private.country_intervals_problem('${v}'::jsonb), 'NULL')`);
    it('accepts well-formed values (by_country, default, empty, month-only)', () => {
      expect(problem(`{"by_country":{"NG":["month","quarter","year"]},"default":["month"]}`)).toBe('NULL');
      expect(problem(`{"default":["month","year"]}`)).toBe('NULL');
      expect(problem(`{"by_country":{"GB":["month"]}}`)).toBe('NULL');
      expect(problem(`{}`)).toBe('NULL');
    });
    it('rejects an unknown interval value', () => {
      expect(problem(`{"default":["weekly"]}`)).toContain('month, quarter, year');
    });
    it('rejects a non-array interval list', () => {
      expect(problem(`{"default":"month"}`)).toContain('must be an array');
    });
    it('rejects a non-string element', () => {
      expect(problem(`{"default":[5]}`)).toContain('must be a string');
    });
    it('rejects an unknown country code', () => {
      expect(problem(`{"by_country":{"Nigeria":["month"]}}`)).toContain('invalid country');
    });
    it('rejects an unknown top-level key', () => {
      expect(problem(`{"nope":["month"]}`)).toContain('unknown key');
    });
  });

  describe('3. functional save through the real admin config-writer path', () => {
    const admin = randomUUID();
    /** Save country_intervals as admin inside a rolled-back txn; return the value read back from the new snapshot. */
    function saveAndReadBack(value: string): string {
      return sql(`BEGIN;
        INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${admin}', '${admin}@test.local', '{"role":"admin"}'::jsonb)
          ON CONFLICT (id) DO UPDATE SET raw_app_meta_data = EXCLUDED.raw_app_meta_data;
        INSERT INTO public.profiles (id, email) VALUES ('${admin}', '${admin}@test.local') ON CONFLICT DO NOTHING;
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, 'country_intervals', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        RESET ROLE;
        SELECT config_snapshot -> 'country_intervals' FROM public.platform_config_versions ORDER BY created_at DESC LIMIT 1;
        ROLLBACK;`).split('\n').filter(Boolean).at(-1) ?? '';
    }
    function saveExpectFail(value: string): string {
      return sqlMayFail(`BEGIN;
        INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${admin}', '${admin}@test.local', '{"role":"admin"}'::jsonb)
          ON CONFLICT (id) DO UPDATE SET raw_app_meta_data = EXCLUDED.raw_app_meta_data;
        INSERT INTO public.profiles (id, email) VALUES ('${admin}', '${admin}@test.local') ON CONFLICT DO NOTHING;
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, 'country_intervals', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        ROLLBACK;`);
    }

    it('a well-formed country_intervals persists in the config snapshot', () => {
      const back = saveAndReadBack(`{"by_country":{"NG":["month","quarter","year"]}}`);
      expect(back).toContain('quarter');
    });
    it('a malformed country_intervals is refused on the real save path', () => {
      expect(saveExpectFail(`{"by_country":{"NG":["weekly"]}}`)).toContain('country_intervals');
    });
  });

  describe('4. idempotency', () => {
    const snap = `SELECT json_object_agg(sig, body) FROM (SELECT oid::regprocedure::text AS sig,
      encode(sha256(convert_to(pg_get_functiondef(oid),'UTF8')),'hex') AS body
      FROM pg_proc WHERE oid = ANY (ARRAY[${WRITERS.map(s => `'${s}'::regprocedure`).join(',')}])) p;`;
    const bodyOnly = (m: string) => m.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
    it('re-running M705 changes no writer body', () => {
      const before = sql(snap);
      const after = sql(`BEGIN;\n${bodyOnly(m705)}\n${snap}\nROLLBACK;`).split('\n').filter(Boolean).at(-1)!;
      expect(after).toBe(before);
    });
  });
});
