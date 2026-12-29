/**
 * M718 — the quiet-shop pause setting (`starter_dormancy`, F19) is saveable through the admin
 * commercial-config writer. Real PostgreSQL 17 on the full migration replay (catalog-oracle clone).
 * FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Synthetic only: the countries are throwaway 'ZZ' / 'YY'. Every save runs inside a rolled-back
 * transaction, so the template's config history is never changed.
 *
 * Proven against the live chain:
 *  - catalog: the two validators are SECURITY INVOKER, search_path pinned, executable by no app role;
 *    every config-snapshot writer carries the key; the writers kept their security attributes.
 *  - off by default: the replay writes no starter_dormancy value, and M713's reader resolves every
 *    country to off with the 2-month default.
 *  - save: a real admin save through svc_save_commercial_config stores the value in the new config
 *    snapshot; a malformed value (one that would make M713's ::boolean / ::int reader raise, or an
 *    unknown key) is refused with a "starter_dormancy: ..." reason.
 *  - reader: after the save, M713's country_dormancy_setting and is_starter_dormant pick the value up
 *    (a quiet Starter shop in the switched-on country is paused; another country stays off).
 *  - carry-through: a later save of a different commercial key keeps starter_dormancy in the snapshot.
 *  - re-running M718 changes no writer body (idempotent).
 *  - exact-body guard: M718 rewrites a writer only if its body has the md5 it has on main (M705's
 *    final state); the rollback restores exactly those md5s, after which the key is refused again
 *    and re-applying M718 reproduces the same catalog.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M718 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m718 = readFileSync('supabase/migrations/718_starter_dormancy_saveable.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlMayFail(statement: string): string {
  try { return sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}
const last = (out: string) => out.split('\n').filter(Boolean).at(-1) ?? '';

const VALIDATORS = [
  'private.starter_dormancy_problem(jsonb)',
  'private.starter_dormancy_entry_problem(jsonb,boolean)',
] as const;
const WRITERS = [
  'public.guard_commercial_settings()',
  'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
  'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
  'public.switch_country_provider(text,text,uuid,uuid)',
  'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
] as const;

function attrs(sig: string) {
  return JSON.parse(sql(`SELECT json_build_object(
    'schema', pronamespace::regnamespace::text, 'secdef', prosecdef, 'config', proconfig)
    FROM pg_proc WHERE oid = '${sig}'::regprocedure`)) as { schema: string; secdef: boolean; config: string[] | null };
}
const canExec = (role: string, sig: string) => sql(`SELECT has_function_privilege('${role}', '${sig}'::regprocedure, 'EXECUTE')`);

const admin = randomUUID();
const ADMIN_SETUP = `
  INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${admin}', '${admin}@test.local', '{"role":"admin"}'::jsonb)
    ON CONFLICT (id) DO UPDATE SET raw_app_meta_data = EXCLUDED.raw_app_meta_data;
  INSERT INTO public.profiles (id, email) VALUES ('${admin}', '${admin}@test.local') ON CONFLICT DO NOTHING;`;
const saveStmt = (key: string, value: string) => `
  SET LOCAL ROLE service_role;
  SELECT svc_save_commercial_config('${admin}'::uuid, '${key}', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
  RESET ROLE;`;
/** A Starter (free) shop in `country`, signed up `daysAgo` days ago, with no payments. */
const shopStmt = (biz: string, country: string, daysAgo: number) => {
  const uid = randomUUID();
  return `
  INSERT INTO auth.users(id, email, raw_app_meta_data) VALUES ('${uid}', 'm718-${uid}@test.local', '{}');
  INSERT INTO public.profiles(id, email) VALUES ('${uid}', 'm718-${uid}@test.local') ON CONFLICT DO NOTHING;
  INSERT INTO public.businesses(id, owner_id, name, slug, address, city, phone, country_code, subscription_tier, created_at)
  VALUES ('${biz}', '${uid}', 'M718 shop', 'biz-${biz}', '1 St', 'Testville', '+1555${Math.floor(Math.random() * 1e7)}',
          '${country}', 'free', now() - make_interval(days => ${daysAgo}));`;
};
const AS_OF = `(clock_timestamp() + interval '1 day')`;

describe('M718 starter_dormancy saveable (real PostgreSQL, full migration history)', () => {
  describe('1. catalog final state', () => {
    it('the validators are SECURITY INVOKER, search_path pinned, executable by no app role', () => {
      for (const sig of VALIDATORS) {
        const a = attrs(sig);
        expect(a.schema).toBe('private');
        expect(a.secdef).toBe(false);
        expect(a.config).toEqual(['search_path=""']);
        for (const role of ['anon', 'authenticated', 'service_role', 'public']) expect(canExec(role, sig)).toBe('f');
      }
    });

    it('every config-snapshot writer carries starter_dormancy and kept its security attributes', () => {
      for (const sig of WRITERS) {
        expect(sql(`SELECT prosrc LIKE '%''starter_dormancy'' /* M718: quiet-shop pause per country */%' FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('t');
      }
      expect(sql(`SELECT count(*) FROM pg_proc WHERE prosrc ~ 'INSERT\\s+INTO\\s+(public\\.)?platform_config_versions'
        AND prosrc NOT LIKE '%''starter_dormancy''%'`)).toBe('0');
      // The DEFINER writers stay DEFINER with their pinned search_path; the trigger stays INVOKER.
      expect(attrs('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)').secdef).toBe(true);
      expect(attrs('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)').config?.some(c => c.startsWith('search_path='))).toBe(true);
      expect(attrs('public.guard_commercial_settings()').secdef).toBe(false);
      for (const role of ['anon', 'authenticated']) {
        expect(canExec(role, 'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)')).toBe('f');
      }
    });
  });

  describe('2. off by default', () => {
    it('the replay stores no starter_dormancy value anywhere', () => {
      expect(sql(`SELECT count(*) FROM public.platform_config_versions WHERE config_snapshot ? 'starter_dormancy'`)).toBe('0');
      expect(sql(`SELECT count(*) FROM public.platform_settings WHERE key = 'starter_dormancy'`)).toBe('0');
    });
    it("M713's reader resolves every country to off with the 2-month default", () => {
      for (const cc of ['ZZ', 'YY', 'NG']) {
        expect(JSON.parse(sql(`SELECT starter_dormancy_private.country_dormancy_setting('${cc}', ${AS_OF})`)))
          .toEqual({ enabled: false, months: 2 });
      }
    });
    it('a long-quiet Starter shop is not paused before any save', () => {
      const biz = randomUUID();
      const out = sql(`BEGIN; ${shopStmt(biz, 'ZZ', 400)}
        SELECT starter_dormancy_private.is_starter_dormant('${biz}', ${AS_OF}) ->> 'paused'; ROLLBACK;`);
      expect(last(out)).toBe('false');
    });
  });

  describe('3. validator semantics', () => {
    const problem = (v: string) => sql(`SELECT COALESCE(private.starter_dormancy_problem('${v}'::jsonb), 'NULL')`);
    it('accepts the shapes M713 reads', () => {
      expect(problem(`{}`)).toBe('NULL');
      expect(problem(`{"enabled":false,"months":2}`)).toBe('NULL');
      expect(problem(`{"by_country":{"ZZ":{"enabled":true,"months":3}}}`)).toBe('NULL');
      expect(problem(`{"enabled":false,"by_country":{"ZZ":{"enabled":true},"YY":{"months":120}}}`)).toBe('NULL');
    });
    it('refuses values that would make the reader raise', () => {
      expect(problem(`{"enabled":"yes"}`)).toContain('true or false');
      expect(problem(`{"enabled":null}`)).toContain('true or false');
      expect(problem(`{"by_country":{"ZZ":{"months":"3"}}}`)).toContain('whole number');
      expect(problem(`{"by_country":{"ZZ":{"months":2.5}}}`)).toContain('whole number');
      // jsonb keeps "3.0" (and stores 30e-1 as "3.0"); M713's (->> 'months')::int raises on it.
      expect(problem(`{"months":3.0}`)).toContain('whole number');
      expect(problem(`{"by_country":{"ZZ":{"months":30e-1}}}`)).toContain('whole number');
      expect(problem(`{"months":1e1}`)).toBe('NULL'); // stored as "10"
      expect(problem(`{"months":99999999999}`)).toContain('between 1 and 120');
    });
    it('refuses an out-of-range month, a bad country, an unknown key or a wrong type', () => {
      expect(problem(`{"months":0}`)).toContain('between 1 and 120');
      expect(problem(`{"months":121}`)).toContain('between 1 and 120');
      expect(problem(`{"by_country":{"Nigeria":{"enabled":true}}}`)).toContain('invalid country');
      expect(problem(`{"by_country":{"ZZ":{"enabled":true,"pause":1}}}`)).toContain('unknown key');
      expect(problem(`{"by_country":{"ZZ":{"by_country":{}}}}`)).toContain('unknown key');
      expect(problem(`{"surprise":1}`)).toContain('unknown key');
      expect(problem(`{"by_country":[]}`)).toContain('by_country must be an object');
      expect(problem(`{"by_country":{"ZZ":true}}`)).toContain('must be an object');
      expect(problem(`[]`)).toContain('must be an object');
    });
  });

  describe('4. saving through the real admin config-writer path', () => {
    it('a well-formed value persists in the new config snapshot', () => {
      const out = sql(`BEGIN; ${ADMIN_SETUP} ${saveStmt('starter_dormancy', '{"by_country":{"ZZ":{"enabled":true,"months":3}}}')}
        SELECT config_snapshot -> 'starter_dormancy' FROM public.platform_config_versions ORDER BY effective_from DESC LIMIT 1;
        ROLLBACK;`);
      expect(JSON.parse(last(out))).toEqual({ by_country: { ZZ: { enabled: true, months: 3 } } });
    });

    it.each([
      ['enabled as text', '{"by_country":{"ZZ":{"enabled":"yes"}}}', 'true or false'],
      ['months as text', '{"by_country":{"ZZ":{"enabled":true,"months":"3"}}}', 'whole number'],
      ['months zero', '{"by_country":{"ZZ":{"enabled":true,"months":0}}}', 'between 1 and 120'],
      ['months with a decimal point', '{"enabled":true,"months":3.0}', 'whole number'],
      ['an unknown key', '{"by_country":{"ZZ":{"enabled":true,"pause":1}}}', 'unknown key'],
    ])('refuses %s with a starter_dormancy reason, and stores nothing', (_l, value, reason) => {
      const err = sqlMayFail(`BEGIN; ${ADMIN_SETUP} ${saveStmt('starter_dormancy', value)} ROLLBACK;`);
      expect(err).toContain('starter_dormancy: ');
      expect(err).toContain(reason);
      expect(sql(`SELECT count(*) FROM public.platform_settings WHERE key = 'starter_dormancy'`)).toBe('0');
    });

    it("M713's reader picks the saved value up: the switched-on country pauses a quiet shop, another stays off", () => {
      const quietZZ = randomUUID(), freshZZ = randomUUID(), quietYY = randomUUID();
      const out = sql(`BEGIN; ${ADMIN_SETUP}
        ${shopStmt(quietZZ, 'ZZ', 200)} ${shopStmt(freshZZ, 'ZZ', 30)} ${shopStmt(quietYY, 'YY', 200)}
        ${saveStmt('starter_dormancy', '{"by_country":{"ZZ":{"enabled":true,"months":3}}}')}
        SELECT json_build_object(
          'zz', starter_dormancy_private.country_dormancy_setting('ZZ', ${AS_OF}),
          'yy', starter_dormancy_private.country_dormancy_setting('YY', ${AS_OF}),
          'quietZZ', starter_dormancy_private.is_starter_dormant('${quietZZ}', ${AS_OF}) -> 'paused',
          'freshZZ', starter_dormancy_private.is_starter_dormant('${freshZZ}', ${AS_OF}) -> 'paused',
          'quietYY', starter_dormancy_private.is_starter_dormant('${quietYY}', ${AS_OF}) -> 'paused');
        ROLLBACK;`);
      expect(JSON.parse(last(out))).toEqual({
        zz: { enabled: true, months: 3 },
        yy: { enabled: false, months: 2 },
        quietZZ: true,   // quiet for ~6 months in a 3-month country
        freshZZ: false,  // signed up a month ago
        quietYY: false,  // country not switched on
      });
    });

    it('switching a country back off un-pauses its shops', () => {
      const quiet = randomUUID();
      const out = sql(`BEGIN; ${ADMIN_SETUP} ${shopStmt(quiet, 'ZZ', 200)}
        ${saveStmt('starter_dormancy', '{"by_country":{"ZZ":{"enabled":true,"months":3}}}')}
        ${saveStmt('starter_dormancy', '{"by_country":{"ZZ":{"enabled":false,"months":3}}}')}
        SELECT starter_dormancy_private.is_starter_dormant('${quiet}', ${AS_OF}) ->> 'paused';
        ROLLBACK;`);
      expect(last(out)).toBe('false');
    });

    it('a later save of another commercial key keeps starter_dormancy in the snapshot', () => {
      const out = sql(`BEGIN; ${ADMIN_SETUP}
        ${saveStmt('starter_dormancy', '{"by_country":{"ZZ":{"enabled":true,"months":4}}}')}
        ${saveStmt('trial_days', '14')}
        SELECT config_snapshot -> 'starter_dormancy' FROM public.platform_config_versions ORDER BY effective_from DESC LIMIT 1;
        ROLLBACK;`);
      expect(JSON.parse(last(out))).toEqual({ by_country: { ZZ: { enabled: true, months: 4 } } });
    });

    it('a direct platform_settings write of the key is refused (only the versioned writer may set it)', () => {
      const err = sqlMayFail(`BEGIN;
        SET LOCAL ROLE service_role;
        INSERT INTO public.platform_settings(key, value) VALUES ('starter_dormancy', '{"by_country":{"ZZ":{"enabled":true}}}'::jsonb);
        ROLLBACK;`);
      expect(err).toContain('Direct mutation of commercial key "starter_dormancy" is blocked');
      expect(sql(`SELECT count(*) FROM public.platform_settings WHERE key = 'starter_dormancy'`)).toBe('0');
    });
  });

  describe('5. idempotency', () => {
    const snap = `SELECT json_object_agg(sig, body) FROM (SELECT oid::regprocedure::text AS sig,
      encode(sha256(convert_to(pg_get_functiondef(oid),'UTF8')),'hex') AS body
      FROM pg_proc WHERE oid = ANY (ARRAY[${WRITERS.map(s => `'${s}'::regprocedure`).join(',')}])) p;`;
    const bodyOnly = (m: string) => m.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
    it('re-running M718 changes no writer body', () => {
      const before = sql(snap);
      const after = last(sql(`BEGIN;\n${bodyOnly(m718)}\n${snap}\nROLLBACK;`));
      expect(after).toBe(before);
    });
  });

  describe('6. exact-body guard and rollback (run inside rolled-back transactions)', () => {
    const rollback = readFileSync('docs/ops/718-starter-dormancy-saveable-rollback.sql', 'utf8');
    const bodyOnly = (m: string) => m.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
    // md5(prosrc) of each writer on main before M718 (M705's final state). The migration requires
    // these before it rewrites; the rollback must restore them.
    const PRE_M718_MD5: Record<(typeof WRITERS)[number], string> = {
      'public.guard_commercial_settings()': '8a5bda4bb785dcf69a749092668e873b',
      'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)': '19ad9fce9f7de91058b18fcffeab89c3',
      'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)': 'faba0641fe4a283134d8b85ee011f64e',
      'public.switch_country_provider(text,text,uuid,uuid)': '3154689393f4c32d10b22091d9772cb9',
      'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)': 'c85790e074da1cab6749f15413afccfc',
    };
    const md5s = `SELECT json_object_agg(oid::regprocedure::text, md5(prosrc)) FROM pg_proc
      WHERE oid = ANY (ARRAY[${WRITERS.map(s => `'${s}'::regprocedure`).join(',')}]);`;
    const full = `SELECT json_object_agg(sig, body) FROM (SELECT oid::regprocedure::text AS sig,
      md5(pg_get_functiondef(oid)) || ':' || coalesce(proacl::text, '') || ':' || coalesce(proconfig::text, '') AS body
      FROM pg_proc WHERE oid = ANY (ARRAY[${WRITERS.map(s => `'${s}'::regprocedure`).join(',')}])) p;`;
    const short = (sig: string) => sig.replace(/^public\./, '');
    const expectedPre = Object.fromEntries(Object.entries(PRE_M718_MD5).map(([k, v]) => [short(k), v]));

    it('the rollback restores every writer to its exact pre-M718 body and drops the validators', () => {
      const out = sql(`BEGIN;\n${bodyOnly(rollback)}\n${md5s}
        SELECT count(*) FROM pg_proc WHERE proname IN ('starter_dormancy_problem', 'starter_dormancy_entry_problem');
        SELECT count(*) FROM pg_proc WHERE prosrc LIKE '%M718%' AND pronamespace::regnamespace::text NOT LIKE 'pg_temp%';
        ROLLBACK;`).split('\n').filter(Boolean);
      expect(JSON.parse(out.at(-3)!)).toEqual(expectedPre);
      expect(out.at(-2)).toBe('0');
      expect(out.at(-1)).toBe('0');
    });

    it('after the rollback the key can no longer be saved, and re-applying M718 reproduces the same catalog', () => {
      const before = sql(full);
      const refused = sqlMayFail(`BEGIN;\n${ADMIN_SETUP}\n${bodyOnly(rollback)}\n${saveStmt('starter_dormancy', '{"enabled":false}')}\nROLLBACK;`);
      expect(refused).toMatch(/is not a commercial config key/);
      const redo = last(sql(`BEGIN;\n${bodyOnly(rollback)}\n${bodyOnly(m718)}\n${full}\nROLLBACK;`));
      expect(redo).toBe(before);
    });

    it('M718 refuses to rewrite a writer whose body is not its expected pre-M718 body', () => {
      const out = sqlMayFail(`BEGIN;\n${bodyOnly(rollback)}
        DO $drift$ BEGIN
          EXECUTE replace(pg_get_functiondef('public.switch_country_provider(text,text,uuid,uuid)'::regprocedure),
                          'BEGIN', E'BEGIN\n  -- drifted');
        END $drift$;
        ${bodyOnly(m718)}
        ROLLBACK;`);
      expect(out).toMatch(/M718 drift: public\.switch_country_provider\(text,text,uuid,uuid\) is not its expected M705 body/);
    });
  });
});
