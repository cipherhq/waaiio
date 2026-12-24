/**
 * M570 refusal check, re-run and the old app on the new database (real PostgreSQL,
 * every migration replayed with production default privileges: a clone of the
 * catalog oracle's database).
 *
 *  - the refusal check stops the migration (counts only) on a fully refunded
 *    held payment with an older-style line and no refund line, on a succeeded
 *    held refund with no line, on a line without exactly one source, and on a
 *    changed settlement function; it lets other line kinds through;
 *  - a second run changes nothing;
 *  - the old app with payouts off: the refund path still settles, while the
 *    service role can no longer create payouts or write lines; from refund
 *    fix PR 4 the Generate route creates payouts only through the database
 *    function (svc_create_payout).
 *
 * SQL-level tests except the last test, which calls the real Generate route
 * handler on the same database with the hosted default grants (as production
 * has them) and checks it creates the payout through the database function.
 * Fails, never skips,
 * without a database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { createPgSupabase } from './helpers/pg-supabase';
import { hostedGrants } from './fixtures/refund-fix-world';
import { logger } from '@/lib/logger';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M570 migration guard tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const M570 = readFileSync('supabase/migrations/570_refund_settlement_line.sql', 'utf8');
// M573 replaces M570's one-source check with a four-source check (write-off lines).
const M573 = readFileSync('supabase/migrations/573_refund_approval_withheld_write_offs.sql', 'utf8');
// M579 restates M573's create_payout (minimum); M573's pin then refuses to run again over it (never a downgrade).
const M579 = readFileSync('supabase/migrations/579_payout_create_minimum.sql', 'utf8');
// M580 restates M573's fee_only_allowance and claim_email_mark (pinned); it runs last again here.
const M580 = readFileSync('supabase/migrations/580_refund_emails_and_preview.sql', 'utf8');
// M581 restates M580's claim_email_mark, refund_debt_email and switch_on_email (pinned); it runs last again here.
const M581 = readFileSync('supabase/migrations/581_refund_hourly_and_switch_on_hardening.sql', 'utf8');
// M585 sets the final table grants on the payout tables; re-running M570 re-grants service_role, so M585 runs last again here.
const M585 = readFileSync('supabase/migrations/585_money_table_grants_align.sql', 'utf8');
// M609 restates the settlement function (a refund of all the goods is full). Re-running M570 puts M570's body back
// (its guard only skips the checks), so the replay below ends with M609, the newest owner, as a real install would.
// Its own BEGIN/COMMIT are dropped so it runs inside the test's transaction and is rolled back with it.
const M609 = readFileSync('supabase/migrations/609_waaiio_delivery_money.sql', 'utf8').replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
// M617 restates the step-up list after M609, and M609's pin refuses to undo it. The replay below first takes the
// database back to M609's state with M617's reviewed rollback, and ends with M617 again, as a real install would.
const ROLLBACK_617 = readFileSync('docs/ops/617-waaiio-delivery-desk-rollback.sql', 'utf8').replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
const M617 = readFileSync('supabase/migrations/617_waaiio_delivery_desk.sql', 'utf8').replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
// M662 replaces create_payout and six other payout functions. Apply its exact reviewed rollback
// before the historical replay, then reapply M662 so the comparison uses the current authority.
const ROLLBACK_662 = readFileSync('docs/ops/662-titan-dva-payable-exclusion-rollback.sql', 'utf8').replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
const M662 = readFileSync('supabase/migrations/662_titan_dva_payable_exclusion.sql', 'utf8').replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
// M673 restates both the M571 dispatch and M609 gated dispatch; restore their predecessor
// bodies only inside the historical replay, then reapply M673 before comparing the current catalog.
const ROLLBACK_673 = readFileSync('docs/ops/673-refund-recovery-lease-fence-rollback.sql', 'utf8').replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
const M673 = readFileSync('supabase/migrations/673_refund_recovery_lease_fence.sql', 'utf8').replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
// M573's own create_payout definition, to put the database back to M573's state inside a rolled-back re-run.
const CREATE_PAYOUT_573 = (() => {
  const start = M573.indexOf('CREATE OR REPLACE FUNCTION private.create_payout(p jsonb)');
  const end = M573.indexOf('\n$function$;', start);
  if (start < 0 || end < 0) throw new Error('M573 create_payout definition not found');
  return M573.slice(start, end + '\n$function$;'.length);
})();
const h = vi.hoisted(() => ({ service: null as unknown }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.service }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: '00000000-0000-0000-0000-000000000570', userId: 'x', role: 'admin', aal: 'aal2' }) }));
vi.mock('@/lib/admin-step-up', () => ({ consumeStepUpOrPasskeyWaiver: async () => true, consumeStepUp: async () => true, StepUpError: class extends Error {} }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

function psql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 120_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function psqlError(statement: string): string {
  try { psql(statement); return ''; } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}

// Grants as a set, sorted like the release gate's catalog (catalog-v3.sql): the order of
// entries in relacl/attacl is not meaningful (a revoke and re-grant moves an entry to the end).
const SORTED_ACL = (column: string) => `COALESCE((SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
    || '=' || a.privilege_type || '/' || pg_get_userbyid(a.grantor) || CASE WHEN a.is_grantable THEN '*' ELSE '' END, ','
    ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END COLLATE "C", a.privilege_type COLLATE "C", pg_get_userbyid(a.grantor) COLLATE "C")
  FROM aclexplode(${column}) a), '')`;
// What M570 owns, read from the catalog.
const SNAPSHOT = `SELECT json_build_object(
  'functions', (SELECT json_object_agg(p.oid::regprocedure::text, json_build_object('body', md5(p.prosrc), 'secdef', p.prosecdef,
      'config', p.proconfig, 'owner', pg_get_userbyid(p.proowner), 'acl', p.proacl::text))
    FROM pg_proc p WHERE p.oid IN ('accounting_private.finalize_refund_accounting_modern(uuid)'::regprocedure, 'private.guard_refund_line()'::regprocedure)),
  'constraints', (SELECT json_agg(conname || ' ' || pg_get_constraintdef(oid) || ' ' || convalidated ORDER BY conname)
    FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass),
  'triggers', (SELECT json_agg(tgname || ' ' || pg_get_triggerdef(oid) ORDER BY tgname) FROM pg_trigger
    WHERE tgrelid = 'public.payout_adjustments'::regclass AND NOT tgisinternal),
  'columns', (SELECT json_agg(attname || ' ' || format_type(atttypid, atttypmod) ORDER BY attnum) FROM pg_attribute
    WHERE attrelid = 'public.payout_adjustments'::regclass AND attnum > 0 AND NOT attisdropped),
  'acl', (SELECT json_agg(relname || ' ' || ${SORTED_ACL('relacl')} ORDER BY relname) FROM pg_class
    WHERE oid IN ('public.payout_adjustments'::regclass, 'public.business_payouts'::regclass)),
  'column_acl', (SELECT json_agg(attname || ' ' || ${SORTED_ACL('attacl')} ORDER BY attname) FROM pg_attribute
    WHERE attrelid = 'public.payout_adjustments'::regclass AND attacl IS NOT NULL))::text;`;

const owner = randomUUID();
const SETUP = (shop: string) => `
  ALTER TABLE auth.users DISABLE TRIGGER ALL;
  INSERT INTO auth.users (id) VALUES ('${owner}') ON CONFLICT DO NOTHING;
  ALTER TABLE auth.users ENABLE TRIGGER ALL;
  INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}', 'M570', 'Owner', 'm570-${owner}@test.local') ON CONFLICT DO NOTHING;
  INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ('${shop}', '${owner}', 'M570 shop', 'm570-${shop}', '1 St', 'Lagos', '+2348000000570', 'active', 'free', 'NG', 'platform');`;
/** A held sale; returns SQL. */
const SALE = (shop: string, pay: string, o: { refunded?: number; status?: string; feeTotal?: number } = {}) => `
  INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, refund_amount)
    VALUES ('${pay}', '${shop}', 100000, 'NGN', 'paystack', 'm570-${pay}', '${o.status ?? 'success'}', now(), ${o.refunded ?? 0});
  INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, tier)
    VALUES ('${shop}', '${pay}', false, 100000, 3, 0, ${o.feeTotal ?? 3000}, 1600, 'free');`;
const PAID_PAYOUT = (shop: string, payout: string) => `
  INSERT INTO public.business_payouts (id, business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status, currency)
    VALUES ('${payout}', '${shop}', CURRENT_DATE - 1, CURRENT_DATE + 1, 100000, 3000, 95400, 'paid', 'NGN');`;
const SUCCEEDED_REFUND = (shop: string, pay: string, amount: number) => `
  INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at, finalized_at)
    VALUES ('${pay}', '${shop}', ${amount}, 'success', 'paystack', 'partial', '${owner}', now(), now());`;
const OLD_LINE = (shop: string, pay: string, payout: string, amount: number) => `
  INSERT INTO public.payout_adjustments (business_id, payout_id, amount, reason, payment_id, currency)
    VALUES ('${shop}', '${payout}', ${amount}, 'Refund for payment m570', '${pay}', 'NGN');`;

describe('AT-26 refusal check', () => {
  it('refuses a fully refunded held payment with an older-style line and no refund line (counts only)', () => {
    const shop = randomUUID(), pay = randomUUID(), payout = randomUUID();
    const err = psqlError(`BEGIN; ${SETUP(shop)} ${SALE(shop, pay, { refunded: 100000, status: 'refunded', feeTotal: 0 })}
      ${PAID_PAYOUT(shop, payout)} ${SUCCEEDED_REFUND(shop, pay, 100000)} ${OLD_LINE(shop, pay, payout, -100000)}
      ${M570}
      ROLLBACK;`);
    expect(err).toContain('M570 refused: 1 fully refunded held payment(s) with an older-style line, 0 succeeded held refund(s) with no line');
    expect(err).not.toContain(shop);
    expect(err).not.toContain(pay);
  });

  it('refuses a succeeded held refund with no line', () => {
    const shop = randomUUID(), pay = randomUUID();
    const err = psqlError(`BEGIN; ${SETUP(shop)} ${SALE(shop, pay, { refunded: 40000, feeTotal: 1800 })}
      ${SUCCEEDED_REFUND(shop, pay, 40000)}
      ${M570}
      ROLLBACK;`);
    expect(err).toContain('M570 refused: 0 fully refunded held payment(s) with an older-style line, 1 succeeded held refund(s) with no line');
  });

  it('lets other line kinds through and counts them: a part refund after payout with its period-matched line', () => {
    const shop = randomUUID(), pay = randomUUID(), payout = randomUUID();
    const out = execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
      input: `BEGIN; ${SETUP(shop)} ${SALE(shop, pay, { refunded: 40000, feeTotal: 1800 })} ${PAID_PAYOUT(shop, payout)}
        ${SUCCEEDED_REFUND(shop, pay, 40000)} ${OLD_LINE(shop, pay, payout, -40000)}
        ${M570}
        SELECT 'applied';
        ROLLBACK;`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(out.trim().split('\n').at(-1)).toBe('applied');
  });

  it('refuses a line with more than one source (it would break the one-source check)', () => {
    const shop = randomUUID(), pay = randomUUID(), payout = randomUUID();
    // Only possible with the check dropped, as on a database where a bad line predates M570.
    const err = psqlError(`BEGIN; ${SETUP(shop)} ${SALE(shop, pay)} ${PAID_PAYOUT(shop, payout)}
      ALTER TABLE public.payout_adjustments DROP CONSTRAINT IF EXISTS payout_adjustment_one_source_570;
      ALTER TABLE public.payout_adjustments DROP CONSTRAINT IF EXISTS payout_adjustment_one_source_573;
      ALTER TABLE public.payout_adjustments DISABLE TRIGGER guard_refund_line_570;
      ALTER TABLE public.payout_adjustments DISABLE TRIGGER tax_adjustment_identity_980;
      INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
        VALUES ('${pay}', '${pay}', '${shop}', 1, 'success', 'paystack', 'partial', '${owner}');
      INSERT INTO public.payout_adjustments (business_id, payout_id, amount, reason, payment_id, currency, tax_refund_id)
        VALUES ('${shop}', '${payout}', -1, 'two sources', '${pay}', 'NGN', '${pay}');
      ALTER TABLE public.payout_adjustments ENABLE TRIGGER guard_refund_line_570;
      ALTER TABLE public.payout_adjustments ENABLE TRIGGER tax_adjustment_identity_980;
      ${M570}
      ROLLBACK;`);
    expect(err).toContain('M570 refused: 1 line(s) without exactly one source');
  });

  it('refuses a settlement function that is neither the pinned M550 body nor M570', () => {
    const err = psqlError(`BEGIN;
      DO $d$ BEGIN EXECUTE replace(pg_get_functiondef('accounting_private.finalize_refund_accounting_modern(uuid)'::regprocedure),
        'M570: one refund line', 'changed elsewhere'); END $d$;
      ${M570}
      ROLLBACK;`);
    expect(err).toContain('M570: finalize_refund_accounting_modern source drift');
  });
});

describe('AT-26 a second run changes nothing', () => {
  it('re-running the whole file leaves the catalog as it was (followed by M573, which replaces its one-source check, M579, M580, M581, M585, M609, M617, M662 and M673)', () => {
    const before = psql(SNAPSHOT);
    const payoutBefore = psql(`SELECT md5(prosrc) FROM pg_proc WHERE oid = 'private.create_payout(jsonb)'::regprocedure;`);
    // From M573's state (its create_payout, as before M579): M570, M573, M579, M580, M581 and M585 again change nothing.
    // M573's state also means its own 4-argument mark claim (M580 replaces it with a 5-argument one).
    const CLAIM_573 = 'DROP FUNCTION public.svc_claim_email_mark(text,uuid,uuid,text,uuid); DROP FUNCTION private.claim_email_mark(text,uuid,uuid,text,uuid);';
    const out = psql(`BEGIN; ${ROLLBACK_673}\n${ROLLBACK_662}\n${ROLLBACK_617}\n${CREATE_PAYOUT_573}\n${CLAIM_573}\n${M570}\n${M573}\n${M579}\n${M580}\n${M581}\n${M585}\n${M609}\n${M617}\n${M662}\n${M673}\n${SNAPSHOT}
      SELECT md5(prosrc) FROM pg_proc WHERE oid = 'private.create_payout(jsonb)'::regprocedure; ROLLBACK;`).split('\n').filter(Boolean);
    expect(JSON.parse(out.at(-2)!)).toEqual(JSON.parse(before));
    expect(out.at(-1)).toBe(payoutBefore);
    const again = psql(`BEGIN; ${ROLLBACK_662}\n${M579}\n${M662}\n${SNAPSHOT}\n      SELECT md5(prosrc) FROM pg_proc WHERE oid = 'private.create_payout(jsonb)'::regprocedure; ROLLBACK;`).split('\n').filter(Boolean);
    expect(JSON.parse(again.at(-2)!)).toEqual(JSON.parse(before));
    expect(again.at(-1)).toBe(payoutBefore);
    // M579 cannot downgrade the final M662 payout authority.
    expect(psqlError(`BEGIN; ${M579}\n ROLLBACK;`)).toContain('M579: private.create_payout source drift');
    const again581 = psql(`BEGIN; ${M581}\n${SNAPSHOT} ROLLBACK;`).split('\n').filter(Boolean).at(-1);
    expect(JSON.parse(again581!)).toEqual(JSON.parse(before));
    // M580 alone over M581 refuses (its claim pin no longer matches), so it can never undo M581.
    expect(psqlError(`BEGIN; ${M580}\n ROLLBACK;`)).toMatch(/M580: private\.claim_email_mark/);
    // M573 alone over M579 refuses (its pin), so it can never undo the minimum.
    expect(psqlError(`BEGIN; ${M573}\n ROLLBACK;`)).toContain('M573: private.create_payout(jsonb) source drift');
  });
});

describe('M581 on an install whose M580 switch-on run already started', () => {
  it('payouts_on takes the run\'s start time; with payouts_on already there, nothing changes', () => {
    const out = psql(`BEGIN;
      DELETE FROM public.payout_email_marks WHERE kind IN ('payouts_on', 'switch_on_run');
      INSERT INTO public.payout_email_marks (kind, claimed_at, sent_at) VALUES ('switch_on_run', '2026-12-01T09:00:00Z', '2026-12-01T09:05:00Z');
      ${M581}
      SELECT count(*) || '|' || min(claimed_at AT TIME ZONE 'UTC') FROM public.payout_email_marks WHERE kind = 'payouts_on';
      ${M581}
      SELECT count(*) || '|' || min(claimed_at AT TIME ZONE 'UTC') FROM public.payout_email_marks WHERE kind = 'payouts_on';
      ROLLBACK;`).split('\n').filter(Boolean);
    expect(out.slice(-2)).toEqual(['1|2026-12-01 09:00:00', '1|2026-12-01 09:00:00']);
    const none = psql(`BEGIN; DELETE FROM public.payout_email_marks WHERE kind IN ('payouts_on', 'switch_on_run'); ${M581}
      SELECT count(*) FROM public.payout_email_marks WHERE kind = 'payouts_on'; ROLLBACK;`).split('\n').filter(Boolean).at(-1);
    expect(none).toBe('0');
  });
});

describe('AT-26 grants as production has them', () => {
  it('with the hosted default grants on both tables, the migration leaves service_role SELECT and UPDATE(applied_to_payout_id) on lines, and UPDATE but no INSERT on payouts', () => {
    const out = psql(`BEGIN;
      GRANT ALL ON public.payout_adjustments, public.business_payouts TO service_role;
      ${M570}
      SELECT string_agg(p || '=' || has_table_privilege('service_role', 'public.payout_adjustments', p), ',' ORDER BY p)
        FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p;
      SELECT string_agg(c || '=' || has_column_privilege('service_role', 'public.payout_adjustments', c, 'UPDATE'), ',' ORDER BY c)
        FROM unnest(ARRAY['amount','applied_to_payout_id','payout_id','refund_id']) c;
      SELECT string_agg(p || '=' || has_table_privilege('service_role', 'public.business_payouts', p), ',' ORDER BY p)
        FROM unnest(ARRAY['SELECT','INSERT','UPDATE']) p;
      ROLLBACK;`).split('\n').filter(Boolean).slice(-3);
    expect(out).toEqual([
      'DELETE=false,INSERT=false,REFERENCES=false,SELECT=true,TRIGGER=false,TRUNCATE=false,UPDATE=false',
      'amount=false,applied_to_payout_id=true,payout_id=false,refund_id=false',
      'INSERT=false,SELECT=true,UPDATE=true',
    ]);
  });
});

describe('AT-26 the old app on the new database, payouts off', () => {
  const asService = (sql: string) => psqlError(`BEGIN; SET LOCAL ROLE service_role; ${sql}; ROLLBACK;`);
  const shop = randomUUID(), pay = randomUUID(), payout = randomUUID(), refund = randomUUID();
  beforeAll(() => {
    psql(`${SETUP(shop)} ${SALE(shop, pay)} ${PAID_PAYOUT(shop, payout)}
      INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at)
        VALUES ('${refund}', '${pay}', '${shop}', 40000, 'provider_success_unfinalized', 'paystack', 'partial', '${owner}', now());`);
  });

  it('the refund path still settles as service_role and writes its line', () => {
    expect(psql(`BEGIN; SET LOCAL ROLE service_role; SELECT public.finalize_refund_execution('${refund}')::text; COMMIT;`)).toContain('"finalized": true');
    expect(psql(`SELECT amount || ' ' || (refund_id = '${refund}') FROM public.payout_adjustments WHERE payment_id = '${pay}'`)).toBe('-40000.00 true');
  });

  it('service_role cannot create a payout', () => {
    expect(asService(`INSERT INTO public.business_payouts (business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status, currency)
      VALUES ('${shop}', CURRENT_DATE, CURRENT_DATE, 1, 0, 1, 'pending', 'NGN')`)).toContain('permission denied for table business_payouts');
  });

  it('service_role cannot insert, delete or change the amount of a line', () => {
    expect(asService(`INSERT INTO public.payout_adjustments (business_id, payout_id, amount, reason, payment_id, currency)
      VALUES ('${shop}', '${payout}', -1, 'x', '${pay}', 'NGN')`)).toContain('permission denied for table payout_adjustments');
    expect(asService(`DELETE FROM public.payout_adjustments WHERE payment_id = '${pay}'`)).toContain('permission denied for table payout_adjustments');
    expect(asService(`UPDATE public.payout_adjustments SET amount = 0 WHERE payment_id = '${pay}'`)).toContain('permission denied for table payout_adjustments');
  });

  it('service_role may still link an older-style line to a payout, but a refund line is never linked', () => {
    const line = psql(`INSERT INTO public.payout_adjustments (business_id, payout_id, amount, reason, payment_id, currency)
      VALUES ('${shop}', '${payout}', -5, 'older style', '${pay}', 'NGN') RETURNING id`);
    expect(asService(`UPDATE public.payout_adjustments SET applied_to_payout_id = '${payout}' WHERE id = '${line}'`)).toBe('');
    expect(asService(`UPDATE public.payout_adjustments SET applied_to_payout_id = '${payout}' WHERE refund_id = '${refund}'`))
      .toContain('refund_adjustment_unlinked_570');
  });

  it('the database owner cannot delete or change a refund line, nor write one for another refund', () => {
    expect(psqlError(`BEGIN; DELETE FROM public.payout_adjustments WHERE refund_id = '${refund}'; ROLLBACK;`)).toMatch(/accounting_adjustment_removal_requires_reconciliation|refund_line_append_only/);
    expect(psqlError(`BEGIN; UPDATE public.payout_adjustments SET reason = 'x', refund_id = NULL, payout_id = '${payout}' WHERE refund_id = '${refund}'; ROLLBACK;`))
      .toMatch(/refund_line_identity_immutable|accounting_adjustment_identity_requires_reconciliation/);
    const other = randomUUID();
    expect(psqlError(`BEGIN;
      INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
        VALUES ('${other}', '${pay}', '${shop}', 1, 'pending', 'paystack', 'partial', '${owner}');
      INSERT INTO public.payout_adjustments (business_id, amount, reason, payment_id, currency, refund_id)
        VALUES ('${shop}', -1, 'x', '${pay}', 'NGN', '${other}'); ROLLBACK;`)).toContain('refund_line_refund_mismatch');
  });

  it('old force-settle (staging only) cannot write its shortfall line: the one-source check refuses it and the payout stays approved', () => {
    const fs = randomUUID(), payout = randomUUID();
    psql(`${SETUP(fs).replace(/INSERT INTO auth\.users[^;]*;|INSERT INTO public\.profiles[^;]*;/g, '')}
      INSERT INTO public.business_payouts (id, business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status, currency, transfer_method)
        VALUES ('${payout}', '${fs}', CURRENT_DATE - 7, CURRENT_DATE - 1, 1000, 0, 1000, 'approved', 'NGN', 'manual_bank');`);
    const err = psqlError(`SELECT * FROM public.force_settle_executed_transfer('${payout}', 'bank-ref', 'already sent', true, '${owner}');`);
    expect(err).toContain('payout_adjustment_one_source_573'); // M570's check, as replaced by M573
    expect(psql(`SELECT status || ' ' || (SELECT count(*) FROM public.payout_adjustments WHERE business_id = '${fs}') FROM public.business_payouts WHERE id = '${payout}'`)).toBe('approved 0');
  });

  it('Generate (refund fix PR 4) creates payouts only through the database function: with production grants the payout exists, held as the first under the sum', async () => {
    const gen = randomUUID(), sold = randomUUID();
    psql(`${SETUP(gen).replace(/INSERT INTO auth\.users[^;]*;|INSERT INTO public\.profiles[^;]*;/g, '')}
      INSERT INTO public.payout_accounts (business_id, gateway, is_active, verified_at, bank_code, account_number, account_name)
        VALUES ('${gen}', 'paystack', true, now(), '058', '0000000000', 'Test');
      INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at)
        VALUES ('${sold}', '${gen}', 100000, 'NGN', 'paystack', 'm570-gen-${sold}', 'success', now() - interval '8 days', now() - interval '8 days');
      INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, tier, created_at)
        VALUES ('${gen}', '${sold}', false, 100000, 3, 0, 3000, 1600, 'free', now() - interval '8 days');
      UPDATE public.businesses SET payout_mode = 'platform_managed', timezone = 'Africa/Lagos', verification_level = 'full',
        payout_limit_monthly = 999999999 WHERE id = '${gen}';
      UPDATE public.businesses SET status = 'suspended' WHERE status = 'active' AND id <> '${gen}';`);
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    // Production's hosted grants (service_role reads every public table), then M570's revokes again,
    // so the route gets as far as production would: the payout insert.
    await hostedGrants(pool);
    const errors = vi.spyOn(logger, 'error');
    try {
      h.service = createPgSupabase(pool);
      const { POST } = await import('@/app/api/admin/payouts/generate/route');
      const res = await POST(new NextRequest('http://localhost/api/admin/payouts/generate', { method: 'POST', body: JSON.stringify({ stepUpId: 'su' }) }));
      const body = await res.json();
      // service_role still has no INSERT on business_payouts (M570); the route never inserts, the database function does.
      expect(asService(`INSERT INTO public.business_payouts (business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status, currency)
        VALUES ('${gen}', CURRENT_DATE, CURRENT_DATE, 1, 0, 1, 'pending', 'NGN')`)).toContain('permission denied for table business_payouts');
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ held: 1, failed: 0 });
      expect(psql(`SELECT status || ' ' || net_amount || ' ' || hold_reason FROM public.business_payouts WHERE business_id = '${gen}'`))
        .toBe('held 95400.00 first_payout_new_sum');
      expect(errors.mock.calls.filter(c => String(c[0]).startsWith('[PAYOUT]'))).toEqual([]);
    } finally { errors.mockRestore(); await pool.end(); }
  });
});

afterAll(() => { /* rows stay in the disposable clone */ });
