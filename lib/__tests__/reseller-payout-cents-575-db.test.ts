/**
 * M575 on real PostgreSQL (all migrations applied): reseller payout amounts keep
 * cents, so a payout whose commission total has cents can be created and paid,
 * and the mark-paid balance check is exact to the cent. Every case runs in a
 * rolled-back transaction. Fails, never skips, without a database.
 */
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M575 tests');
function psql(sql: string): string {
  return execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 60000, stdio: 'pipe' }).trim();
}
function psqlError(sql: string): string {
  try { psql(sql); return ''; } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

const M575 = readFileSync('supabase/migrations/575_reseller_payout_cents.sql', 'utf8');
const COLUMNS = ['deductions', 'gross_commission', 'holdback', 'net_amount'];

/** One reseller with one NGN fee whose commission is `commission`, then `sql`, all rolled back. */
function withReseller(commission: string, sql: (ids: { reseller: string; admin: string }) => string): string {
  const owner = randomUUID(), user = randomUUID(), admin = randomUUID();
  const biz = randomUUID(), reseller = randomUUID(), payment = randomUUID();
  return psql(`BEGIN;
    ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${user}', '{}'::jsonb), ('${admin}', '{"role":"admin"}'::jsonb), ('${owner}', '{}'::jsonb);
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO profiles (id, first_name, last_name, email) VALUES ('${owner}', 'M575', 'Test', 'm575-${owner}@test.local');
    INSERT INTO businesses (id, name, slug, owner_id, address, city, neighborhood, phone, status, country_code)
      VALUES ('${biz}', 'M575 Biz', 'm575-${biz}', '${owner}', '1 Test', 'Lagos', 'VI', '+0000', 'active', 'NG');
    INSERT INTO resellers (id, user_id, company_name, commission_percentage) VALUES ('${reseller}', '${user}', 'M575', 10);
    INSERT INTO payments (id, business_id, amount, currency, gateway, gateway_reference, status)
      VALUES ('${payment}', '${biz}', 673.33, 'NGN', 'paystack', 'm575-${payment}', 'success');
    INSERT INTO platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_total, reseller_id, reseller_commission)
      VALUES ('${biz}', '${payment}', false, 673.33, 20.20, '${reseller}', ${commission});
    ${sql({ reseller, admin })}
    ROLLBACK;`);
}
const payout = (reseller: string, net: string, status = 'approved') => `INSERT INTO reseller_payouts
  (reseller_id, period_start, period_end, gross_commission, holdback, deductions, net_amount, currency, status)
  VALUES ('${reseller}', '2026-11-01', '2026-12-01', ${net}, 0, 0, ${net}, 'NGN', '${status}');`;
const payoutId = (reseller: string) => `(SELECT id FROM reseller_payouts WHERE reseller_id = '${reseller}')`;

describe('M575 reseller payout cents', () => {
  it('the four money columns are numeric(20,2) NOT NULL DEFAULT 0', () => {
    const rows = psql(`SELECT a.attname || '|' || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull || '|' || pg_get_expr(d.adbin, d.adrelid)
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'public.reseller_payouts'::regclass AND a.attname = ANY (ARRAY['${COLUMNS.join("','")}']) ORDER BY 1`);
    expect(rows.split("\n")).toEqual(COLUMNS.map(c => `${c}|numeric(20,2)|true|0`));
  });

  it('a payout with cents is stored exactly (INTEGER rejected 2.02 before)', () => {
    const out = withReseller('2.02', ({ reseller }) => `${payout(reseller, '2.02', 'pending')}
      SELECT gross_commission::text || '|' || net_amount::text FROM reseller_payouts WHERE id = ${payoutId(reseller)};`);
    expect(out).toBe('2.02|2.02');
  });

  it('mark-paid succeeds when earned commission covers the payout to the cent', () => {
    const out = withReseller('2.02', ({ reseller, admin }) => `${payout(reseller, '2.02')}
      SELECT (mark_reseller_payout_paid(${payoutId(reseller)}, '${admin}'))->>'success';`);
    expect(out).toBe('true');
  });

  it('mark-paid refuses a payout one cent above the earned commission', () => {
    const out = withReseller('2.01', ({ reseller, admin }) => `${payout(reseller, '2.02')}
      SELECT (mark_reseller_payout_paid(${payoutId(reseller)}, '${admin}'))->>'reason';`);
    expect(out).toBe('insufficient_balance');
  });

  it('re-running the migration is a no-op and its self-check passes', () => {
    expect(psqlError(`BEGIN;\n${M575}\nROLLBACK;`)).toBe('');
  });

  it('the self-check fails closed if a column is not numeric(20,2)', () => {
    const err = psqlError(`BEGIN;
      ALTER TABLE public.reseller_payouts ALTER COLUMN holdback TYPE integer USING round(holdback)::integer;
      ${M575.replace(/ALTER TABLE public\.reseller_payouts[\s\S]*?;\n/, '')}
      ROLLBACK;`);
    expect(err).toContain('M575 self-check: reseller_payouts.holdback');
  });
});
