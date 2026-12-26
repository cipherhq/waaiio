/**
 * M706 — the shop's own payment-fee switch and its append-only change history (F1, F3, F7, S10,
 * S13, S24), real PostgreSQL 17 on the full migration replay (catalog-oracle clone, applied by
 * scripts/ci-bootstrap-test-db.sh). FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * What this proves:
 *  - the two tables exist with row security on, and the grants of the access matrix: the owner may
 *    read its own row and nothing else, no role anywhere may update or delete a history row, and
 *    the owner's browser has no write on the switch at all. That last one is the whole reason the
 *    API's country, route and tax checks mean anything.
 *  - a shop can never be stored "on" without a recorded tick: who, when, and which statement (F3).
 *  - the one writer saves the switch and its history row in the same step, records the state it
 *    changed from, and refuses to turn the fee on with no statement version (S24).
 *  - switching to the state a shop is already in writes no history row.
 *  - THE ACCEPTANCE TEST FOR THIS SLICE: on merge, the feature can only ever answer "locked".
 *    No migration in the tree opens a country, so no shop can be switched on by any path.
 *  - re-running M706 is a no-op (idempotent).
 *
 * Synthetic figures only: an invented country code and an invented statement version where a
 * version other than 1 is needed. No real rate, price or country reading appears here.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { CUSTOMER_FEE_STATEMENT_VERSION } from '@/lib/payments/customerFeeShop';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M706 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

const m706 = readFileSync('supabase/migrations/706_customer_fee_shop_switch.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlMayFail(statement: string): string {
  try { return sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const SETTINGS = 'customer_fee_shop_settings';
const CHANGES = 'customer_fee_shop_changes';
const WRITER = 'private.customer_fee_set_shop_switch(uuid,uuid,boolean,integer)';
const WRAPPER = 'public.svc_customer_fee_set_shop_switch(uuid,uuid,boolean,integer)';

const owner = randomUUID();
const otherOwner = randomUUID();
const biz = randomUUID();
const otherBiz = randomUUID();

/** Seeds two shops with different owners, inside whatever transaction it is pasted into. */
const seed = `
  INSERT INTO auth.users (id, email) VALUES
    ('${owner}', '${owner}@m706.test'), ('${otherOwner}', '${otherOwner}@m706.test')
    ON CONFLICT DO NOTHING;
  INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone,
    status, subscription_tier, timezone) VALUES
    ('${biz}', 'Sample Mart', 'm706-a', '${owner}', 'NG', '1 Test Road', 'Yaba',
      '+2348011111111', 'active', 'growth', 'Africa/Lagos'),
    ('${otherBiz}', 'Other Mart', 'm706-b', '${otherOwner}', 'NG', '2 Test Road', 'Yaba',
      '+2348011111112', 'active', 'growth', 'Africa/Lagos')
    ON CONFLICT DO NOTHING;`;

/**
 * Every grant on a table except the table owner's own.
 *
 * The owner is left out deliberately: a table's owner implicitly holds every privilege and cannot
 * be revoked from itself, so "no role may update a history row" is not a claim PostgreSQL lets
 * anyone make. The claim S24 needs, and the one these tests check, is that no role Waaiio's
 * servers, browsers or API keys connect as can rewrite history. `service_role` is the most
 * privileged of those, and it holds INSERT and SELECT only.
 */
const grants = (table: string) => sql(`SELECT coalesce(string_agg(g.grantee || ':' || g.privilege_type, ', ' ORDER BY g.grantee, g.privilege_type), '')
  FROM information_schema.role_table_grants g
  WHERE g.table_schema = 'public' AND g.table_name = '${table}'
    AND g.grantee <> (SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = '${table}')`);

beforeAll(() => {
  // The migration must already be in the replayed chain; this is a check, not an application.
  expect(sql(`SELECT to_regclass('public.${SETTINGS}') IS NOT NULL`)).toBe('t');
});

describe('M706 — the shop\u2019s payment-fee switch', () => {
  describe('1. the tables, their row security and their grants', () => {
    it('has row security on for both tables', () => {
      expect(sql(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.${SETTINGS}'::regclass`)).toBe('t');
      expect(sql(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.${CHANGES}'::regclass`)).toBe('t');
    });

    it('lets the shop owner read its own row and nothing more', () => {
      const g = grants(SETTINGS);
      // The deliberate difference from merchant_tax_settings: no INSERT, no UPDATE for the browser.
      expect(g).toContain('authenticated:SELECT');
      expect(g).not.toContain('authenticated:INSERT');
      expect(g).not.toContain('authenticated:UPDATE');
      expect(g).not.toContain('authenticated:DELETE');
      expect(g).not.toContain('anon:');
      // The server writes it, and never deletes it: a row goes only with the shop, by cascade.
      expect(g).toContain('service_role:INSERT');
      expect(g).toContain('service_role:UPDATE');
      expect(g).not.toContain('service_role:DELETE');
    });

    it('keeps the history append-only for every role Waaiio connects as', () => {
      const g = grants(CHANGES);
      expect(g).toContain('service_role:SELECT');
      expect(g).toContain('service_role:INSERT');
      expect(g).not.toContain('UPDATE');
      expect(g).not.toContain('DELETE');
      expect(g).not.toContain('authenticated:');
      expect(g).not.toContain('anon:');
    });

    it('gives the switch exactly one policy, a read for the owner, and the history none', () => {
      expect(sql(`SELECT coalesce(string_agg(policyname || ':' || cmd, ', ' ORDER BY policyname), '')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = '${SETTINGS}'`))
        .toBe('customer_fee_shop_owner_select:SELECT');
      // No policy at all: `authenticated` is denied twice over, by grant and by row security.
      expect(sql(`SELECT count(*) FROM pg_policies
        WHERE schemaname = 'public' AND tablename = '${CHANGES}'`)).toBe('0');
    });

    it('shows an owner its own row and hides another shop\u2019s', () => {
      const out = sql(`BEGIN;
        ${seed}
        INSERT INTO public.${SETTINGS} (business_id, enabled) VALUES ('${biz}', false), ('${otherBiz}', false);
        SET LOCAL ROLE authenticated;
        SET LOCAL request.jwt.claims TO '{"sub":"${owner}","role":"authenticated"}';
        SELECT count(*) FROM public.${SETTINGS};
        RESET ROLE;
        ROLLBACK;`);
      expect(out).toBe('1');
    });

    it('refuses an owner\u2019s own browser any write to the switch', () => {
      const out = sqlMayFail(`BEGIN;
        ${seed}
        SET LOCAL ROLE authenticated;
        SET LOCAL request.jwt.claims TO '{"sub":"${owner}","role":"authenticated"}';
        INSERT INTO public.${SETTINGS} (business_id, enabled, statement_version, accepted_by, accepted_at)
          VALUES ('${biz}', true, 1, '${owner}', now());
        ROLLBACK;`);
      expect(out).toMatch(/permission denied/i);
    });
  });

  describe('2. the writer and its wrapper', () => {
    it('is a private SECURITY DEFINER with an empty search_path, granted to the server only', () => {
      const row = sql(`SELECT json_build_object('schema', pronamespace::regnamespace::text,
        'secdef', prosecdef, 'config', proconfig) FROM pg_proc WHERE oid = '${WRITER}'::regprocedure`);
      expect(JSON.parse(row)).toMatchObject({
        // The same empty-search_path form every private SECURITY DEFINER in the tree carries
        // (DB-001), checked against the catalog rather than against the words in the file.
        schema: 'private', secdef: true, config: ['search_path=""'],
      });
      for (const role of ['anon', 'authenticated']) {
        expect(sql(`SELECT has_function_privilege('${role}', '${WRITER}'::regprocedure, 'EXECUTE')`), role).toBe('f');
        expect(sql(`SELECT has_function_privilege('${role}', '${WRAPPER}'::regprocedure, 'EXECUTE')`), role).toBe('f');
      }
      expect(sql(`SELECT has_function_privilege('service_role', '${WRAPPER}'::regprocedure, 'EXECUTE')`)).toBe('t');
    });

    it('is reached through a SECURITY INVOKER wrapper, as every other svc_ function is', () => {
      expect(sql(`SELECT prosecdef FROM pg_proc WHERE oid = '${WRAPPER}'::regprocedure`)).toBe('f');
    });
  });

  describe('3. a shop can never be on without a recorded tick (F3)', () => {
    it('refuses a row that claims to be on with nothing accepted', () => {
      const out = sqlMayFail(`BEGIN;
        ${seed}
        INSERT INTO public.${SETTINGS} (business_id, enabled) VALUES ('${biz}', true);
        ROLLBACK;`);
      expect(out).toContain('customer_fee_shop_settings_acceptance');
    });

    it('refuses a history row that turned it on with no statement version', () => {
      const out = sqlMayFail(`BEGIN;
        ${seed}
        INSERT INTO public.${CHANGES} (business_id, changed_by, was_enabled, now_enabled)
          VALUES ('${biz}', '${owner}', false, true);
        ROLLBACK;`);
      expect(out).toContain('customer_fee_shop_changes_acceptance');
    });

    it('refuses the writer\u2019s own attempt to turn it on with no statement version', () => {
      const out = sqlMayFail(`BEGIN;
        ${seed}
        SELECT private.customer_fee_set_shop_switch('${biz}', '${owner}', true, NULL);
        ROLLBACK;`);
      expect(out).toContain('a statement version is required to turn it on');
    });

    it('refuses an unknown business', () => {
      expect(sqlMayFail(`SELECT private.customer_fee_set_shop_switch('${randomUUID()}', '${owner}', false, NULL)`))
        .toContain('unknown business');
    });
  });

  describe('4. the switch and its history are saved together (S24)', () => {
    it('writes both rows in one step and records what it changed from', () => {
      const out = sql(`BEGIN;
        ${seed}
        SELECT private.customer_fee_set_shop_switch('${biz}', '${owner}', true, ${CUSTOMER_FEE_STATEMENT_VERSION});
        SELECT json_build_object(
          'enabled', (SELECT enabled FROM public.${SETTINGS} WHERE business_id = '${biz}'),
          'version', (SELECT statement_version FROM public.${SETTINGS} WHERE business_id = '${biz}'),
          'accepted_by', (SELECT accepted_by::text FROM public.${SETTINGS} WHERE business_id = '${biz}'),
          'accepted', (SELECT accepted_at IS NOT NULL FROM public.${SETTINGS} WHERE business_id = '${biz}'),
          'history', (SELECT count(*) FROM public.${CHANGES} WHERE business_id = '${biz}'),
          'was', (SELECT was_enabled FROM public.${CHANGES} WHERE business_id = '${biz}'),
          'now', (SELECT now_enabled FROM public.${CHANGES} WHERE business_id = '${biz}'));
        ROLLBACK;`);
      expect(JSON.parse(out.split('\n').pop()!)).toEqual({
        enabled: true, version: CUSTOMER_FEE_STATEMENT_VERSION, accepted_by: owner,
        accepted: true, history: 1, was: false, now: true,
      });
    });

    it('records turning it off, and clears the acceptance with it', () => {
      const out = sql(`BEGIN;
        ${seed}
        SELECT private.customer_fee_set_shop_switch('${biz}', '${owner}', true, ${CUSTOMER_FEE_STATEMENT_VERSION});
        SELECT private.customer_fee_set_shop_switch('${biz}', '${owner}', false, NULL);
        SELECT json_build_object(
          'enabled', (SELECT enabled FROM public.${SETTINGS} WHERE business_id = '${biz}'),
          'version', (SELECT statement_version FROM public.${SETTINGS} WHERE business_id = '${biz}'),
          'history', (SELECT count(*) FROM public.${CHANGES} WHERE business_id = '${biz}'),
          'offs', (SELECT count(*) FROM public.${CHANGES} WHERE business_id = '${biz}' AND now_enabled = false));
        ROLLBACK;`);
      expect(JSON.parse(out.split('\n').pop()!)).toEqual({
        enabled: false, version: null, history: 2, offs: 1,
      });
    });

    it('writes no history row when nothing changed', () => {
      // A double-clicked button must not fill the history with rows that say nothing.
      const out = sql(`BEGIN;
        ${seed}
        SELECT private.customer_fee_set_shop_switch('${biz}', '${owner}', false, NULL);
        SELECT count(*) FROM public.${CHANGES} WHERE business_id = '${biz}';
        ROLLBACK;`);
      expect(out.split('\n').pop()).toBe('0');
    });

    it('keeps one shop\u2019s switch out of another\u2019s', () => {
      const out = sql(`BEGIN;
        ${seed}
        SELECT private.customer_fee_set_shop_switch('${biz}', '${owner}', true, ${CUSTOMER_FEE_STATEMENT_VERSION});
        SELECT coalesce((SELECT enabled FROM public.${SETTINGS} WHERE business_id = '${otherBiz}')::text, 'none');
        ROLLBACK;`);
      expect(out.split('\n').pop()).toBe('none');
    });
  });

  describe('5. on merge the answer can only ever be "locked"', () => {
    it('opens no country anywhere in the migration tree', () => {
      // The acceptance test for this slice. The switch is reachable only through the API, and the
      // API refuses to turn it on unless the shop's country carries an "allowed" reading on an
      // open money route. If no migration writes such a value, no shop can be switched on by any
      // path, whatever a later reader assumes about the default.
      const open = sql(`SELECT count(*) FROM public.platform_config_versions v,
        LATERAL jsonb_each(coalesce(v.config_snapshot -> 'customer_fee' -> 'by_country', '{}'::jsonb)) AS c(code, entry)
        WHERE (c.entry ->> 'open')::boolean IS TRUE`);
      expect(open).toBe('0');
    });

    it('switches no shop on', () => {
      expect(sql(`SELECT count(*) FROM public.${SETTINGS} WHERE enabled`)).toBe('0');
      expect(sql(`SELECT count(*) FROM public.${CHANGES}`)).toBe('0');
    });
  });

  describe('6. idempotency', () => {
    it('re-running M706 changes no function definition and no grant', () => {
      const functions = () => sql(`SELECT coalesce(string_agg(
          p.oid::regprocedure::text || ' ' || md5(pg_get_functiondef(p.oid)) || ' ' || coalesce(p.proacl::text, ''),
          '|' ORDER BY p.oid::regprocedure::text), '')
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f'`);
      const tableGrants = () => sql(`SELECT coalesce(string_agg(
          grantee || ':' || privilege_type, ',' ORDER BY grantee, privilege_type), '')
        FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name IN ('${SETTINGS}', '${CHANGES}')`);
      const snapshot = () => `${functions()} ## ${tableGrants()}`;
      const before = snapshot();
      sql(m706);
      expect(snapshot()).toBe(before);
    });
  });
});
