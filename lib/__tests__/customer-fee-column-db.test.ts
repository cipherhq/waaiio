/**
 * M709 — where a passed-on payment fee is stored on the payment (requirements S1, S2), real
 * PostgreSQL 17 on the full migration replay (catalog-oracle clone, applied by
 * scripts/ci-bootstrap-test-db.sh). FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * What this proves:
 *  - the column exists with the limits S1 states: two decimals, empty or above 0 and below the
 *    amount charged, and `payments.amount` itself is untouched, so every provider check that
 *    compares against the full amount still matches.
 *  - the figure is set once and never edited (S1): neither the column nor its fee-basis copy can be
 *    written, cleared or changed by any later update, while an unrelated update still works.
 *  - at creation the column and the fee-basis copy must agree, or neither may be there: a payment
 *    cannot claim one fee in the column and another in the basis.
 *  - `fee_basis` accepts the figure as one more optional, checked key (S2), still refuses every
 *    unknown key, and still refuses a value that is not a positive number.
 *  - the in-place rewrite of `public.validate_fee_basis()` kept what the two earlier migrations put
 *    there: M689's `country` key and M609's `waaiio_delivery_amount` key both still pass the
 *    allowlist. This is the test that a whole-function replacement would have failed.
 *  - re-running the migration is a no-op, and the function keeps every attribute it had.
 *  - THE ACCEPTANCE TEST FOR THIS SLICE: nothing can be stored in the column today. No country
 *    carries an allowed reading (B5) and no shop can be switched on (M706), so no payment in the
 *    replayed database carries a figure, and every check above is a no-op until a later slice
 *    writes one.
 *
 * Synthetic figures only. The amounts here are invented round numbers in an invented shop; no real
 * or planned price, rate or country reading appears.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M709 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

const migration = readFileSync('supabase/migrations/709_customer_fee_payment_column.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlMayFail(statement: string): string {
  try { return sql(statement); } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const FN = 'public.validate_fee_basis()';
const GUARD = 'private.customer_fee_payment_guard()';
const owner = randomUUID();
const biz = randomUUID();

/** The five keys every fee-policy v1 payment must carry, before any optional one. */
const BASE_KEYS = '"payment_routing":"platform","tier":"free","is_in_trial":false,'
  + '"custom_fee_percentage":null,"custom_fee_flat":null';

/**
 * One fee-policy v1 payment, inside a transaction that is always rolled back, so no test leaves a
 * row behind. `basis` is the extra fee-basis text (with its leading comma) and `column` is the
 * value for customer_fee_amount, or the word NULL.
 */
function insertV1(basis: string, column: string): string {
  return sqlMayFail(`BEGIN;
    INSERT INTO public.payments (business_id, amount, gateway_reference, fee_policy_version,
      provider_init_state, payment_authority_version, transaction_category, config_version_id,
      fee_basis, customer_fee_amount)
    SELECT '${biz}', 5409, 'm709-${randomUUID()}', 1, 'pre_dispatch', 1, 'ordering',
      (SELECT id FROM public.platform_config_versions ORDER BY effective_from DESC LIMIT 1),
      '{${BASE_KEYS}${basis}}'::jsonb, ${column};
    SELECT 'accepted';
  ROLLBACK;`);
}

/** The same, on a fee-policy v0 payment, which carries no fee_basis at all. */
function insertV0(column: string): string {
  return sqlMayFail(`BEGIN;
    INSERT INTO public.payments (business_id, amount, gateway_reference, customer_fee_amount)
    VALUES ('${biz}', 100, 'm709-${randomUUID()}', ${column});
    SELECT 'accepted';
  ROLLBACK;`);
}

beforeAll(() => {
  // The migration must already be in the replayed chain; this is a check, not an application.
  expect(sql(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='payments' AND column_name='customer_fee_amount')`)).toBe('t');
  // The slug and the phone are unique columns, so both are derived from this run's own id. With a
  // fixed slug, a second run against the same database silently inserts nothing (ON CONFLICT DO
  // NOTHING covers every unique constraint, not just the id), and every payment below then fails
  // its business foreign key instead of testing anything.
  sql(`INSERT INTO auth.users (id, email) VALUES ('${owner}', '${owner}@m709.test') ON CONFLICT DO NOTHING;
    INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone,
      status, subscription_tier, timezone)
    VALUES ('${biz}', 'Sample Mart', 'm709-${biz.slice(0, 8)}', '${owner}', 'NG', '1 Test Road', 'Yaba',
      '+234${BigInt('0x' + biz.replace(/-/g, '').slice(0, 10)).toString().slice(0, 10)}', 'active', 'growth', 'Africa/Lagos')
    ON CONFLICT DO NOTHING;`);
  expect(sql(`SELECT count(*) FROM public.businesses WHERE id = '${biz}'`)).toBe('1');
});

describe('M709 \u2014 the passed-on fee on the payment', () => {
  describe('1. the column and its limits (S1)', () => {
    it('is a two-decimal amount', () => {
      expect(sql(`SELECT data_type||' '||numeric_precision||','||numeric_scale
        FROM information_schema.columns WHERE table_schema='public' AND table_name='payments'
          AND column_name='customer_fee_amount'`)).toBe('numeric 12,2');
    });

    it('is empty, or above 0 and below the amount charged', () => {
      expect(sql(`SELECT pg_get_constraintdef(oid) FROM pg_constraint
        WHERE conrelid='public.payments'::regclass AND conname='payments_customer_fee_amount_check'`))
        .toBe('CHECK (((customer_fee_amount IS NULL) OR ((customer_fee_amount > (0)::numeric) AND (customer_fee_amount < amount))))');
    });

    it('refuses zero, a negative figure, and one that is the whole amount or more', () => {
      expect(insertV0('0')).toContain('payments_customer_fee_amount_check');
      expect(insertV0('-1')).toContain('payments_customer_fee_amount_check');
      expect(insertV0('100')).toContain('payments_customer_fee_amount_check');
      expect(insertV0('101')).toContain('payments_customer_fee_amount_check');
    });

    it('accepts a figure below the amount, and accepts none at all', () => {
      expect(insertV0('10')).toBe('accepted');
      expect(insertV0('NULL')).toBe('accepted');
    });
  });

  describe('2. set once when the payment is made, never edited (S1)', () => {
    const made = randomUUID();
    const makeIt = `INSERT INTO public.payments (id, business_id, amount, gateway_reference,
        fee_policy_version, provider_init_state, payment_authority_version, transaction_category,
        config_version_id, fee_basis, customer_fee_amount)
      SELECT '${made}', '${biz}', 5409, 'm709-pinned', 1, 'pre_dispatch', 1, 'ordering',
        (SELECT id FROM public.platform_config_versions ORDER BY effective_from DESC LIMIT 1),
        '{${BASE_KEYS},"customer_fee_amount":409}'::jsonb, 409;`;

    const afterUpdate = (statement: string) =>
      sqlMayFail(`BEGIN; ${makeIt} ${statement} SELECT 'accepted'; ROLLBACK;`);

    it('refuses a later change to the figure', () => {
      expect(afterUpdate(`UPDATE public.payments SET customer_fee_amount = 500 WHERE id = '${made}';`))
        .toContain('customer_fee_refused: amount_pinned');
    });

    it('refuses a later change to its fee-basis copy', () => {
      expect(afterUpdate(`UPDATE public.payments SET fee_basis = fee_basis || '{"customer_fee_amount":500}'::jsonb WHERE id = '${made}';`))
        .toContain('customer_fee_refused: amount_pinned');
    });

    it('refuses clearing the figure as well as changing it', () => {
      expect(afterUpdate(`UPDATE public.payments SET customer_fee_amount = NULL WHERE id = '${made}';`))
        .toContain('customer_fee_refused: amount_pinned');
    });

    it('refuses adding a figure to a payment that was made without one', () => {
      expect(sqlMayFail(`BEGIN;
        INSERT INTO public.payments (id, business_id, amount, gateway_reference)
        VALUES ('${made}', '${biz}', 5409, 'm709-none');
        UPDATE public.payments SET customer_fee_amount = 409 WHERE id = '${made}';
        SELECT 'accepted';
      ROLLBACK;`)).toContain('customer_fee_refused: amount_pinned');
    });

    it('still lets everything else about the payment be updated', () => {
      expect(afterUpdate(`UPDATE public.payments SET gateway_status = 'processing' WHERE id = '${made}';`))
        .toBe('accepted');
    });
  });

  describe('3. the column and the fee-basis copy must agree at creation (S1, S2)', () => {
    it('accepts a payment whose column and basis say the same figure', () => {
      expect(insertV1(',"customer_fee_amount":409', '409')).toBe('accepted');
    });

    it('refuses one where they disagree', () => {
      expect(insertV1(',"customer_fee_amount":409', '500'))
        .toContain('customer_fee_refused: fee_basis_amount_mismatch');
    });

    it('refuses a basis key with no figure in the column', () => {
      expect(insertV1(',"customer_fee_amount":409', 'NULL'))
        .toContain('customer_fee_refused: fee_basis_without_amount');
    });

    it('refuses a figure in the column with no basis key beside it', () => {
      expect(insertV1('', '409')).toContain('customer_fee_refused: fee_basis_amount_mismatch');
    });

    it('accepts a payment that passes no fee on at all', () => {
      expect(insertV1('', 'NULL')).toBe('accepted');
    });
  });

  describe('4. the fee-basis key, and what the rewrite had to keep (S2)', () => {
    it('refuses a value that is not a positive number, in its own words', () => {
      // Reachable only when the column agrees in value: the guard in section 3 runs first, so this
      // is the case where the basis says the right number in the wrong type.
      expect(insertV1(',"customer_fee_amount":"409"', '409'))
        .toContain('fee_basis.customer_fee_amount must be a positive number');
    });

    it('still refuses every unknown key', () => {
      expect(insertV1(',"made_up_key":1', 'NULL')).toContain('fee_basis contains unknown key: made_up_key');
    });

    it('kept M689\u2019s country key', () => {
      expect(insertV1(',"country":"NG"', 'NULL')).toBe('accepted');
      expect(insertV1(',"country":"a whole country name"', 'NULL'))
        .toContain('fee_basis.country must be a 2-letter country code');
    });

    it('kept M609\u2019s delivery key', () => {
      // Refused by M609's own guard rather than the allowlist: the message proves the key is still
      // known. A whole-function replacement from M609's text would have dropped `country` above;
      // one from M376's text would have dropped this.
      const refusal = insertV1(',"waaiio_delivery_amount":5', 'NULL');
      expect(refusal).toContain('wdm_payment_refused: no_delivery_record');
      expect(refusal).not.toContain('unknown key');
    });
  });

  describe('5. the shape of what the migration added', () => {
    it('leaves the fee-basis check a plain invoker function, as it found it', () => {
      expect(sql(`SELECT prosecdef::text||' '||coalesce(proconfig::text,'-')
        FROM pg_proc WHERE oid = '${FN}'::regprocedure`)).toBe('false -');
    });

    it('puts the guard in private, as a definer function with an empty search path', () => {
      // proconfig is an array; its one element is read directly so the assertion is about the
      // setting rather than about how PostgreSQL renders an array of one string.
      expect(sql(`SELECT prosecdef::text||' '||proconfig[1]
        FROM pg_proc WHERE oid = '${GUARD}'::regprocedure`)).toBe('true search_path=""');
    });

    it('grants no application role execute on the guard', () => {
      expect(sql(`SELECT coalesce(proacl::text, '')
        FROM pg_proc WHERE oid = '${GUARD}'::regprocedure`)).not.toContain('authenticated');
    });

    it('re-runs as a no-op', () => {
      const before = sql(`SELECT md5(pg_get_functiondef('${FN}'::regprocedure))`);
      expect(migration).toContain('customer_fee_amount');
      sql(migration);
      expect(sql(`SELECT md5(pg_get_functiondef('${FN}'::regprocedure))`)).toBe(before);
      expect(sql(`SELECT count(*) FROM regexp_matches(
        (SELECT prosrc FROM pg_proc WHERE oid = '${FN}'::regprocedure), 'customer_fee_amount', 'g')`)).toBe('6');
    });
  });

  describe('6. the acceptance test for this slice', () => {
    it('has no payment carrying a passed-on fee, because nothing can write one yet', () => {
      expect(sql('SELECT count(*) FROM public.payments WHERE customer_fee_amount IS NOT NULL')).toBe('0');
    });

    it('has no country open, so no shop can be switched on to write one (B5)', () => {
      expect(sql(`SELECT count(*) FROM public.platform_config_versions v,
        jsonb_each(coalesce(v.config_snapshot -> 'customer_fee' -> 'by_country', '{}'::jsonb)) AS e(code, entry)
        WHERE entry ->> 'open' = 'true' AND entry -> 'reading' ->> 'verdict' = 'allowed'`)).toBe('0');
    });
  });
});
