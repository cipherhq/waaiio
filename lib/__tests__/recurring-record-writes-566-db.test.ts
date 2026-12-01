/**
 * M566 on the full migration replay (real PostgreSQL 17, catalog-oracle clone):
 * the SQL functions that touch customer_subscriptions are server-only, and the
 * server still writes the table. Fails, never skips, without a database.
 */
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M566 replay tests');
function psql(sql: string): string {
  return execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 60000, stdio: 'pipe' }).trim();
}
function psqlError(sql: string): string {
  try { psql(sql); return ''; } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const M566 = readFileSync('supabase/migrations/566_recurring_record_service_role_writes.sql', 'utf8');
const PROFILE = randomUUID(), BIZ = randomUUID();
/** One plan inside a rolled-back transaction; `sql` runs with :sub bound as a literal. */
function withPlan(columns: string, sql: (sub: string) => string): string {
  const sub = randomUUID();
  return psql(`BEGIN;
    INSERT INTO auth.users (id, email) VALUES ('${PROFILE}', '${PROFILE}@example.com') ON CONFLICT DO NOTHING;
    INSERT INTO public.profiles (id, email) VALUES ('${PROFILE}', '${PROFILE}@example.com') ON CONFLICT DO NOTHING;
    INSERT INTO public.businesses (id, owner_id, name, slug, country_code, address, city, neighborhood, phone, category) VALUES ('${BIZ}', '${PROFILE}', 'M566', 'm566-${BIZ}', 'NG', 'x', 'x', 'x', '+2348000000002', 'other');
    INSERT INTO public.customer_subscriptions (id, business_id, user_id, amount, currency, frequency, customer_phone, next_charge_at, ${columns.split('=')[0]})
      VALUES ('${sub}', '${BIZ}', '${PROFILE}', 50, 'NGN', 'monthly', '+2348000000001', now() - interval '1 hour', ${columns.split('=')[1]});
    SET LOCAL ROLE service_role;
    ${sql(sub)}
    ROLLBACK;`);
}

// Every public function whose body names the table, except trigger functions (not callable).
const FUNCTIONS = `SELECT p.oid, p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.prorettype <> 'trigger'::regtype
    AND p.prosrc ~ '\\mcustomer_subscriptions\\M'`;

describe('M566 on the migration replay', () => {
  it('finds the recurring writer functions', () => {
    const names = psql(`SELECT DISTINCT proname FROM (${FUNCTIONS}) f ORDER BY 1`).split('\n');
    for (const name of ['activate_recurring_subscription', 'cancel_flutterwave_after_failures', 'claim_paystack_billing_cycle',
      'claim_recurring_billing_cycle', 'dispatch_paystack_attempt', 'finalize_paystack_recurring_charge',
      'finalize_stripe_recurring_charge', 'finalize_token_recurring_charge', 'record_flutterwave_definitive_failure']) {
      expect(names).toContain(name);
    }
  });

  it('no function that touches the table can be run by anon or authenticated', () => {
    expect(psql(`SELECT proname FROM (${FUNCTIONS}) f
      WHERE has_function_privilege('anon', oid, 'EXECUTE') OR has_function_privilege('authenticated', oid, 'EXECUTE')`)).toBe('');
  });

  it('browser roles hold no write privilege and service_role holds its four', () => {
    expect(psql(`SELECT r || ' ' || p FROM unnest(ARRAY['anon','authenticated']) r,
      unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
      WHERE has_table_privilege(r, 'public.customer_subscriptions', p)`)).toBe('');
    expect(psql(`SELECT count(*) FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p
      WHERE has_table_privilege('service_role', 'public.customer_subscriptions', p)`)).toBe('4');
  });

  it('a browser role is refused on the real table; the service role is not', () => {
    expect(psqlError(`SET ROLE authenticated; UPDATE public.customer_subscriptions SET amount = 1;`)).toContain('permission denied');
    expect(psqlError(`SET ROLE anon; DELETE FROM public.customer_subscriptions;`)).toContain('permission denied');
    expect(psqlError(`BEGIN; SET LOCAL ROLE service_role; UPDATE public.customer_subscriptions SET updated_at = now(); ROLLBACK;`)).toBe('');
  });

  it('as service_role, a claim and dispatch still record an attempt', () => {
    expect(withPlan(`gateway, status, authorization_code='paystack', 'active', 'AUTH_test'`, sub => `
      SELECT 'claimed ' || (public.claim_paystack_billing_cycle('${sub}') ->> 'claimed');
      RESET ROLE;
      CREATE TEMP TABLE m566_attempt ON COMMIT DROP AS SELECT id, claim_token FROM public.paystack_billing_attempts WHERE customer_subscription_id = '${sub}';
      GRANT SELECT ON m566_attempt TO service_role;
      SET LOCAL ROLE service_role;
      SELECT 'dispatched ' || (public.dispatch_paystack_attempt(id, claim_token) ->> 'dispatched') FROM m566_attempt;`))
      .toContain('claimed true\ndispatched true');
  });

  it('as service_role, a finalized renewal still updates the plan', () => {
    const out = withPlan(`gateway, status, gateway_subscription_code='stripe', 'active', 'sub_m566'`, sub => `
      SELECT 'finalized ' || (public.finalize_stripe_recurring_charge('${sub}', 'in_m566', 'sub_m566', 5000, 'NGN', 'pi_m566') ->> 'success');
      SELECT 'charges ' || charge_count FROM public.customer_subscriptions WHERE id = '${sub}';`);
    expect(out).toContain('finalized true\ncharges 1');
  });

  it('as service_role, rows are inserted, changed and deleted directly', () => {
    expect(withPlan(`gateway, status='paystack', 'active'`, sub => `
      UPDATE public.customer_subscriptions SET status = 'paused' WHERE id = '${sub}' RETURNING status;
      DELETE FROM public.customer_subscriptions WHERE id = '${sub}' RETURNING 'deleted';`)).toContain('paused\ndeleted');
  });

  it('browser roles cannot run a writer function', () => {
    for (const role of ['anon', 'authenticated']) {
      expect(psqlError(`SET ROLE ${role}; SELECT public.claim_paystack_billing_cycle('${randomUUID()}');`)).toContain('permission denied');
    }
  });

  it('ends with the two read policies and one service-role write policy', () => {
    expect(psql(`SELECT policyname || '|' || cmd || '|' || array_to_string(roles, ',') FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'customer_subscriptions' ORDER BY 1`).split('\n')).toEqual([
      'Business owners can view subscriptions|SELECT|public',
      'Customers can view own subscriptions|SELECT|public',
      'Service role full access on customer_subscriptions|ALL|service_role',
    ]);
  });

  it('from broad grants, re-applying the file clears every browser write and keeps reads', () => {
    expect(psql(`BEGIN;
      GRANT ALL ON public.customer_subscriptions TO PUBLIC, anon, authenticated;
      GRANT UPDATE (amount) ON public.customer_subscriptions TO authenticated;
      ${M566}
      SELECT count(*) FROM unnest(ARRAY['anon','authenticated']) r, unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
        WHERE has_table_privilege(r, 'public.customer_subscriptions', p);
      SELECT has_any_column_privilege('authenticated', 'public.customer_subscriptions', 'UPDATE');
      SELECT has_table_privilege('authenticated', 'public.customer_subscriptions', 'SELECT');
      ROLLBACK;`)).toBe('0\nf\nt');
  });

  it('no view reads the table', () => {
    expect(psql(`SELECT viewname FROM pg_views WHERE definition ~ '\\mcustomer_subscriptions\\M'`)).toBe('');
  });
});
