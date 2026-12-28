/**
 * M703 — per-country pass-on payment fee settings and the signed country reading (F6, F54, S11,
 * S13, S23, S27), real PostgreSQL 17 on the full migration replay (catalog-oracle clone, applied by
 * scripts/ci-bootstrap-test-db.sh). FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Mirrors the M689/M691/M692 proof shape for a versioned-config key, and adds the gate this feature
 * turns on:
 *  - catalog: the validators, resolvers and the date helper exist with the right namespace,
 *    security, search_path and grants; every config-snapshot writer carries the new `customer_fee`
 *    key; attributes are preserved.
 *  - validator semantics: a well-formed value passes; each malformed shape is refused with a reason.
 *  - THE GATE (S27): a country cannot be stored open unless its reading's verdict is exactly
 *    `allowed` and every reading field is filled in — proven on the real admin save path, not only
 *    on the validator, so no writer can skip it.
 *  - resolver semantics: absent key, absent country, a non-allowed verdict, a closed route and the
 *    emergency stop all read as closed; only a complete allowed reading on an open route reads open.
 *  - a passed review date NEVER closes an open country (F54) — it is a reminder for staff.
 *  - the feature opens nowhere on merge: the migration writes no `customer_fee` value at all.
 *  - re-running M703 is a no-op (idempotent).
 *
 * Synthetic figures only. The gateway price, the country codes and the reading are invented for this
 * test; no real country, currency, provider or rate appears here.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { MAX_GATEWAY_PERCENTAGE, gatewayPriceProblem } from '@/lib/payments/customerFee';
import { customerFeeConfigProblem } from '@/shared/customer-fee-config';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M703 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m703 = readFileSync('supabase/migrations/703_customer_fee_country_settings.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlMayFail(statement: string): string {
  try { return sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const HELPERS = [
  'private.customer_fee_date(text)',
  'private.customer_fee_price_problem(jsonb)',
  'private.customer_fee_reading_problem(jsonb)',
  'private.customer_fee_country_problem(jsonb)',
  'private.customer_fee_problem(jsonb)',
  'private.customer_fee_country(jsonb, text)',
  'private.customer_fee_open(jsonb, text, text)',
  'private.customer_fee_review_due(jsonb, text, date)',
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
    'volatile', provolatile, 'owner', pg_get_userbyid(proowner), 'acl', COALESCE(proacl::text,''))
    FROM pg_proc WHERE oid = '${sig}'::regprocedure`);
  return JSON.parse(row) as { schema: string; secdef: boolean; config: string[] | null; volatile: string; owner: string; acl: string };
}
const canExec = (role: string, sig: string) => sql(`SELECT has_function_privilege('${role}', '${sig}'::regprocedure, 'EXECUTE')`);

/** A complete reading that says the fee line is allowed. Synthetic. */
const READING_ALLOWED = `{"verdict":"allowed","date_read":"2026-01-01","sources":["https://example.invalid/rules"],`
  + `"reason":"Synthetic reading for tests.","written_by":"Test Writer","owner_signed_by":"Test Owner",`
  + `"owner_signed_at":"2026-01-02","review_by":"2026-12-01","document":"test-reading.md",`
  + `"bank_transfer_sentence_allowed":false}`;
const reading = (patch: string) => `{"verdict":"allowed","date_read":"2026-01-01","sources":["https://example.invalid/rules"],`
  + `"reason":"Synthetic reading for tests.","written_by":"Test Writer","owner_signed_by":"Test Owner",`
  + `"owner_signed_at":"2026-01-02","review_by":"2026-12-01","document":"test-reading.md",`
  + `"bank_transfer_sentence_allowed":false,${patch}}`;

/** A synthetic gateway price and one open money route. */
const PRICE = `{"percentage":2,"flat_minor":5000,"flat_waived_below_minor":100000,"cap_minor":80000}`;
const country = (open: boolean, readingJson: string, routes = `{"platform":true}`) =>
  `{"open":${open},"price":${PRICE},"rounding_unit_minor":100,"example_sale_minor":100000,`
  + `"routes":${routes},"reading":${readingJson}}`;
const config = (countryJson: string, stop?: boolean) =>
  `{${stop === undefined ? '' : `"stop":${stop},`}"by_country":{"ZZ":${countryJson}}}`;

describe('M703 per-country pass-on payment fee settings (real PostgreSQL, full migration history)', () => {
  describe('1. catalog final state', () => {
    it('every helper is private, SECURITY INVOKER, IMMUTABLE, search_path pinned, no browser/service grant', () => {
      for (const sig of HELPERS) {
        const a = attrs(sig);
        expect(a.schema).toBe('private');
        expect(a.secdef).toBe(false); // SECURITY INVOKER — they only read their arguments
        expect(a.volatile).toBe('i');
        expect(a.config).toEqual(['search_path=""']);
        expect(canExec('anon', sig)).toBe('f');
        expect(canExec('authenticated', sig)).toBe('f');
        expect(canExec('service_role', sig)).toBe('f');
        expect(canExec('public', sig)).toBe('f');
      }
    });

    it('every config-snapshot writer carries the customer_fee key', () => {
      for (const sig of WRITERS) {
        expect(sql(`SELECT prosrc LIKE '%customer_fee%' FROM pg_proc WHERE oid = '${sig}'::regprocedure`)).toBe('t');
      }
      // Guard: every function that writes a config snapshot must carry the key, or a save drops it.
      expect(sql(`SELECT count(*) FROM pg_proc WHERE prosrc ~ 'INSERT\\s+INTO\\s+(public\\.)?platform_config_versions'
        AND prosrc NOT LIKE '%customer_fee%'`)).toBe('0');
    });

    it('the in-place rewrite changes no writer attribute', () => {
      // DB-001/DB-002/DB-006: the rewrite must not change what these functions are. The four callable
      // writers stay SECURITY DEFINER with a pinned search_path; guard_commercial_settings is the
      // settings trigger and stays SECURITY INVOKER, as it was before M703.
      for (const sig of WRITERS.filter(s => s !== 'public.guard_commercial_settings()')) {
        const a = attrs(sig);
        expect(a.schema).toBe('public');
        expect(a.secdef).toBe(true);
        expect(a.config?.[0]).toMatch(/^search_path=/);
      }
      const guard = attrs('public.guard_commercial_settings()');
      expect(guard.schema).toBe('public');
      expect(guard.secdef).toBe(false);
    });

    it('M703 touches no fee calculator, no tax binder and no validate_fee_basis', () => {
      // The tax binder must still know nothing about the pass-on fee at all.
      expect(sql(`SELECT coalesce(bool_or(prosrc LIKE '%customer_fee%'), false)
        FROM pg_proc WHERE proname = 'bind_merchant_tax_fee_980'`)).toBe('f');
      // validate_fee_basis learns the key from M709 (requirements S2), never from M703, so a bare
      // "contains no customer_fee" check stopped describing the chain the day M709 landed. The rule
      // it stands for is unchanged and is asserted here instead: every mention the function carries
      // must come from M709's two additions — its allowlist entry and its positive-number check.
      // Strip exactly those, and nothing about the pass-on fee may be left. This still fails if any
      // slice teaches the calculator the fee anywhere else, which is what the original line was for.
      expect(sql(`SELECT coalesce(bool_or(
        regexp_replace(
          regexp_replace(prosrc, '\\n[^\\n]*M709 S2: optional[^\\n]*', '', 'g'),
          '\\n\\s*-- M709 S2: customer_fee_amount.*?END IF;', '', 'g'
        ) LIKE '%customer_fee%'), false)
        FROM pg_proc WHERE proname = 'validate_fee_basis'`)).toBe('f');
    });

    it('the feature opens nowhere: the migration writes no customer_fee value at all', () => {
      // No snapshot row and no platform setting carries the key, so every country reads closed.
      expect(sql(`SELECT count(*) FROM public.platform_config_versions WHERE config_snapshot ? 'customer_fee'`)).toBe('0');
      expect(sql(`SELECT count(*) FROM public.platform_settings WHERE key = 'customer_fee'`)).toBe('0');
      // And the migration file itself contains no stored value, only the plumbing.
      expect(m703).not.toMatch(/INSERT\s+INTO\s+public\.platform_settings/i);
      expect(m703).not.toMatch(/by_country"\s*:\s*\{\s*"[A-Z]{2}"/);
    });
  });

  describe('2. validator semantics', () => {
    const problem = (v: string) => sql(`SELECT COALESCE(private.customer_fee_problem('${v}'::jsonb), 'NULL')`);

    it('accepts a well-formed value, the empty object and the emergency stop', () => {
      expect(problem(config(country(true, READING_ALLOWED)))).toBe('NULL');
      expect(problem(`{}`)).toBe('NULL');
      expect(problem(config(country(false, reading(`"verdict":"not_allowed"`)), true))).toBe('NULL');
    });

    it('rejects an unknown top-level key, a bad stop and an unknown country code', () => {
      expect(problem(`{"nope":1}`)).toContain('unknown key');
      expect(problem(`{"stop":"yes"}`)).toContain('stop must be true or false');
      expect(problem(`{"by_country":{"Zedland":${country(false, READING_ALLOWED)}}}`)).toContain('invalid country');
    });

    it('accepts a gateway percentage up to the ceiling and refuses above it, at save time', () => {
      // Both independent reviewers of the calculator measured that a percentage from about 88%
      // upwards never reaches the fee line's fixed point, so it would fail on EVERY payment. The
      // ceiling is refused here, once, at the save — which is the whole point of validating it.
      const withPct = (pct: string) =>
        config(country(false, READING_ALLOWED).replace(`"percentage":2`, `"percentage":${pct}`));
      expect(problem(withPct(String(MAX_GATEWAY_PERCENTAGE)))).toBe('NULL');
      for (const pct of ['20.001', '50', '88', '99.999', '100', '150']) {
        expect(problem(withPct(pct))).toContain('between 0 and 20');
      }
      expect(problem(withPct('1.9999'))).toContain('three decimal places');
    });

    it('the SQL ceiling equals the calculator\'s, so a save and a payment cannot disagree', () => {
      // If these ever drifted apart, a country could be saved with a percentage the calculator
      // then refuses on every payment — exactly the failure the ceiling exists to prevent.
      const withPct = (pct: number) =>
        config(country(false, READING_ALLOWED).replace(`"percentage":2`, `"percentage":${pct}`));
      for (const pct of [0, 1.5, 7, MAX_GATEWAY_PERCENTAGE]) {
        expect(problem(withPct(pct))).toBe('NULL');
        expect(gatewayPriceProblem({ percentage: pct, flatMinor: 0, flatWaivedBelowMinor: 0, capMinor: null }))
          .toBeNull();
      }
      for (const pct of [MAX_GATEWAY_PERCENTAGE + 0.001, 88, 100]) {
        expect(problem(withPct(pct))).toContain('between 0 and 20');
        expect(gatewayPriceProblem({ percentage: pct, flatMinor: 0, flatWaivedBelowMinor: 0, capMinor: null }))
          .toContain('between 0 and 20');
      }
    });

    it('rejects a fractional or negative minor-unit amount and a missing cap_minor', () => {
      expect(problem(config(country(false, READING_ALLOWED).replace(`"flat_minor":5000`, `"flat_minor":50.5`))))
        .toContain('whole number of minor units');
      expect(problem(config(country(false, READING_ALLOWED).replace(`"rounding_unit_minor":100`, `"rounding_unit_minor":0`))))
        .toContain('1 or more');
      expect(problem(config(country(false, READING_ALLOWED).replace(`,"cap_minor":80000`, ``))))
        .toContain('cap_minor must be present');
    });

    it('rejects an unknown money route and a non-boolean route', () => {
      expect(problem(config(country(false, READING_ALLOWED, `{"cheque":true}`)))).toContain('unknown money route');
      expect(problem(config(country(false, READING_ALLOWED, `{"platform":"yes"}`)))).toContain('must be true or false');
    });

    it('rejects a reading with any field missing or blank', () => {
      for (const key of ['reason', 'written_by', 'owner_signed_by', 'document']) {
        expect(problem(config(country(false, reading(`"${key}":"  "`))))).toContain(`${key} must be filled in`);
      }
      expect(problem(config(country(false, reading(`"sources":[]`))))).toContain('at least one rule');
      expect(problem(config(country(false, reading(`"sources":["  "]`))))).toContain('each source must be filled in');
      expect(problem(config(country(false, reading(`"bank_transfer_sentence_allowed":"no"`)))))
        .toContain('bank_transfer_sentence_allowed must be true or false');
    });

    it('rejects a bad verdict and a bad or stale review date', () => {
      expect(problem(config(country(false, reading(`"verdict":"probably"`))))).toContain('verdict must be');
      expect(problem(config(country(false, reading(`"owner_signed_at":"01-02-2026"`))))).toContain('owner_signed_at must be a YYYY-MM-DD date');
      expect(problem(config(country(false, reading(`"review_by":"2026-13-45"`))))).toContain('review_by must be a YYYY-MM-DD date');
      expect(problem(config(country(false, reading(`"review_by":"2025-12-01"`))))).toContain('review_by must be after date_read');
      expect(problem(config(country(false, reading(`"review_by":"2027-06-01"`))))).toContain('at most 12 months');
    });

    it('THE GATE: open is refused unless the verdict is exactly allowed', () => {
      for (const verdict of ['not_allowed', 'unclear']) {
        expect(problem(config(country(true, reading(`"verdict":"${verdict}"`)))))
          .toContain('cannot be open unless its reading says allowed');
      }
      // Closed with the same reading is fine: recording a non-allowed verdict closes the country.
      expect(problem(config(country(false, reading(`"verdict":"unclear"`))))).toBe('NULL');
    });

    it('the shared check the admin screen and route run is never looser than the SQL, value for value', () => {
      // The admin reading screen refuses with customerFeeConfigProblem before it asks for a code. If
      // it accepted something the SQL refuses, the admin would type a code for a save that then
      // fails. Every value the SQL refuses here, the shared check must refuse too; every value the
      // SQL accepts here, it must accept.
      const base = country(false, READING_ALLOWED);
      const values: string[] = [
        `{}`, `{"stop":true}`, config(base), config(country(true, READING_ALLOWED)),
        config(country(false, reading(`"verdict":"unclear"`))),
        `{"nope":1}`, `{"stop":"yes"}`, `{"by_country":[]}`, `[]`,
        config(base.replace(`"open":false`, `"open":false,"note":"x"`)),
        config(base.replace(`"cap_minor":80000`, `"cap_minor":80000,"vat":1`)),
        config(base.replace(`"percentage":2`, `"percentage":1.2345`)),
        config(base.replace(`"percentage":2`, `"percentage":20.001`)),
        config(base.replace(`,"cap_minor":80000`, ``)),
        config(base.replace(`"flat_minor":5000`, `"flat_minor":50.5`)),
        config(country(false, READING_ALLOWED, `[]`)),
        config(country(false, READING_ALLOWED, `{"cheque":true}`)),
        config(country(false, reading(`"signed_by_uid":"x"`))),
        config(country(false, reading(`"date_read":"2026-02-30"`))),
        config(country(false, reading(`"owner_signed_at":"2026-13-01"`))),
        config(country(false, reading(`"review_by":"2027-06-01"`))),
        config(country(false, reading(`"sources":["  "]`))),
        config(country(true, reading(`"verdict":"not_allowed"`))),
      ];
      for (const v of values) {
        const sqlRefuses = problem(v) !== 'NULL';
        const tsRefuses = customerFeeConfigProblem(JSON.parse(v)) !== null;
        expect({ v, tsRefuses }).toEqual({ v, tsRefuses: sqlRefuses });
      }
    });
  });

  describe('3. resolver semantics', () => {
    const open = (snapshot: string, c = 'ZZ', route = 'platform') =>
      sql(`SELECT private.customer_fee_open('${snapshot}'::jsonb, '${c}', '${route}')`);

    it('closed when the key, the country or the route is absent', () => {
      expect(open(`{}`)).toBe('f');
      expect(open(`{"customer_fee":{}}`)).toBe('f');
      expect(open(`{"customer_fee":${config(country(true, READING_ALLOWED))}}`, 'YY')).toBe('f');
      expect(open(`{"customer_fee":${config(country(true, READING_ALLOWED))}}`, 'ZZ', 'byo')).toBe('f');
      expect(open(`{"customer_fee":${config(country(true, READING_ALLOWED))}}`, 'ZZ', 'cheque')).toBe('f');
    });

    it('open only for an open country, an allowed reading and an open route', () => {
      expect(open(`{"customer_fee":${config(country(true, READING_ALLOWED))}}`)).toBe('t');
      expect(open(`{"customer_fee":${config(country(false, READING_ALLOWED))}}`)).toBe('f');
    });

    it('closed when the verdict is not allowed, even if the row says open', () => {
      // Belt and braces: the validator refuses this shape, so this can only be reached by a row that
      // predates the gate. The resolver still treats it as closed.
      expect(open(`{"customer_fee":${config(country(true, reading(`"verdict":"unclear"`)))}}`)).toBe('f');
    });

    it('the emergency stop closes every country at once', () => {
      expect(open(`{"customer_fee":${config(country(true, READING_ALLOWED), true)}}`)).toBe('f');
      expect(open(`{"customer_fee":${config(country(true, READING_ALLOWED), false)}}`)).toBe('t');
    });

    it('a passed review date NEVER closes an open country; it only reports that a review is due', () => {
      const snap = `{"customer_fee":${config(country(true, READING_ALLOWED))}}`;
      // review_by is 2026-12-01; a year later it is long past.
      expect(open(snap)).toBe('t');
      expect(sql(`SELECT private.customer_fee_open('${snap}'::jsonb, 'ZZ', 'platform')`)).toBe('t');
      expect(sql(`SELECT private.customer_fee_review_due('${snap}'::jsonb, 'ZZ', DATE '2027-12-01')`)).toBe('t');
      expect(sql(`SELECT private.customer_fee_review_due('${snap}'::jsonb, 'ZZ', DATE '2026-06-01')`)).toBe('f');
      expect(sql(`SELECT private.customer_fee_review_due('{}'::jsonb, 'ZZ', DATE '2027-12-01')`)).toBe('f');
    });
  });

  describe('4. the real admin config-writer path', () => {
    const admin = randomUUID();
    const seed = `INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${admin}', '${admin}@test.local', '{"role":"admin"}'::jsonb)
        ON CONFLICT (id) DO UPDATE SET raw_app_meta_data = EXCLUDED.raw_app_meta_data;
      INSERT INTO public.profiles (id, email) VALUES ('${admin}', '${admin}@test.local') ON CONFLICT DO NOTHING;`;

    function saveAndReadBack(value: string): string {
      return sql(`BEGIN;
        ${seed}
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, 'customer_fee', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        RESET ROLE;
        SELECT config_snapshot -> 'customer_fee' FROM public.platform_config_versions ORDER BY created_at DESC LIMIT 1;
        ROLLBACK;`).split('\n').filter(Boolean).at(-1) ?? '';
    }
    function saveExpectFail(value: string): string {
      return sqlMayFail(`BEGIN;
        ${seed}
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, 'customer_fee', '${value}'::jsonb, 'test', public.get_effective_config_version_id());
        ROLLBACK;`);
    }

    it('a well-formed value survives a real save with the exact saved structure', () => {
      const back = saveAndReadBack(config(country(true, READING_ALLOWED)));
      expect(JSON.parse(back)).toEqual(JSON.parse(config(country(true, READING_ALLOWED))));
    });

    it('THE GATE holds on the real save path: open without an allowed reading is refused', () => {
      expect(saveExpectFail(config(country(true, reading(`"verdict":"not_allowed"`)))))
        .toContain('cannot be open unless its reading says allowed');
    });

    it('the real save path refuses an incomplete reading and a malformed price', () => {
      expect(saveExpectFail(config(country(true, reading(`"sources":[]`))))).toContain('customer_fee');
      expect(saveExpectFail(config(country(false, READING_ALLOWED).replace(`"percentage":2`, `"percentage":100`))))
        .toContain('customer_fee');
    });

    it('saving an unrelated commercial key still works exactly as before', () => {
      expect(() => sql(`BEGIN;
        ${seed}
        SET LOCAL ROLE service_role;
        SELECT svc_save_commercial_config('${admin}'::uuid, 'annual_discount_percentage', '25'::jsonb, 'test', public.get_effective_config_version_id());
        RESET ROLE;
        ROLLBACK;`)).not.toThrow();
    });
  });

  describe('5. idempotency', () => {
    it('re-running M703 changes no function definition', () => {
      const snapshot = () => sql(`SELECT p.oid::regprocedure::text || ' ' || md5(pg_get_functiondef(p.oid)) || ' ' || coalesce(p.proacl::text,'')
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public','private') AND p.prokind = 'f' ORDER BY 1`);
      const before = snapshot();
      sql(m703);
      expect(snapshot()).toBe(before);
    });
  });
});
