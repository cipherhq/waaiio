/**
 * Catalog after M570 to M573, M579 and M580 (real PostgreSQL, every migration replayed with
 * production default privileges: a clone of the catalog oracle's database).
 * Checks the attributes, pins and grants of what each migration adds or
 * changes, and that the functions it must not touch are unchanged (DB-001,
 * DB-002, DB-006).
 * Fails, never skips, without a database.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the refund fix catalog tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const pool = new pg.Pool({ connectionString: url, max: 2 });
afterAll(async () => { await pool.end(); });
const one = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows[0];
const all = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

const delta = JSON.parse(readFileSync('supabase/catalog-deltas/570_refund_settlement_line.json', 'utf8')) as {
  changes: { identity: string; operation: string; after?: { body_sha256?: string } }[];
};
const deltaBody = (identity: string) => delta.changes.find(c => c.identity === identity)?.after?.body_sha256;
const delta571 = JSON.parse(readFileSync('supabase/catalog-deltas/571_payout_figures_and_lock_order.json', 'utf8')) as typeof delta;
const delta571Body = (identity: string) => delta571.changes.find(c => c.identity === identity)?.after?.body_sha256;
const delta677 = JSON.parse(readFileSync('supabase/catalog-deltas/677_manual_payout_approval_atomic.json', 'utf8')) as typeof delta;
const delta678 = JSON.parse(readFileSync('supabase/catalog-deltas/678_payout_admission_and_destination.json', 'utf8')) as typeof delta;
const delta572 = JSON.parse(readFileSync('supabase/catalog-deltas/572_payout_create_and_outside_refunds.json', 'utf8')) as typeof delta;
const delta572Body = (identity: string) => delta572.changes.find(c => c.identity === identity)?.after?.body_sha256;
const delta573 = JSON.parse(readFileSync('supabase/catalog-deltas/573_refund_approval_withheld_write_offs.json', 'utf8')) as typeof delta;
const delta573Body = (identity: string) => delta573.changes.find(c => c.identity === identity)?.after?.body_sha256;
const delta579 = JSON.parse(readFileSync('supabase/catalog-deltas/579_payout_create_minimum.json', 'utf8')) as typeof delta;
const delta579Body = (identity: string) => delta579.changes.find(c => c.identity === identity)?.after?.body_sha256;
// Restated by M579 (checked below); its M573 body is the source pin.
const RESTATED_BY_579 = ['private.create_payout(jsonb)'];
const delta580 = JSON.parse(readFileSync('supabase/catalog-deltas/580_refund_emails_and_preview.json', 'utf8')) as typeof delta;
const delta580Body = (identity: string) => delta580.changes.find(c => c.identity === identity)?.after?.body_sha256;
// Restated by M580 (checked below): fee_only_allowance (same signature); the 4-argument mark claim and its
// wrapper are replaced by 5-argument ones (an optional payout).
const RESTATED_BY_580 = ['private.fee_only_allowance(uuid,text,uuid)'];
const REPLACED_BY_580 = ['private.claim_email_mark(text,uuid,uuid,text)', 'public.svc_claim_email_mark(text,uuid,uuid,text)'];
const delta581 = JSON.parse(readFileSync('supabase/catalog-deltas/581_refund_hourly_and_switch_on_hardening.json', 'utf8')) as typeof delta;
const delta581Body = (identity: string) => delta581.changes.find(c => c.identity === identity)?.after?.body_sha256;
// Restated by M581 (checked in its section); their M580 bodies are its source pins.
const RESTATED_BY_581 = ['private.claim_email_mark(text,uuid,uuid,text,uuid)', 'private.refund_debt_email(uuid)', 'private.switch_on_email(uuid,text)'];
// Restated by M573 (checked in AT-25d); their M572 bodies are its source pins.
const RESTATED_BY_573 = ['private.payout_figures(uuid,text,uuid)', 'private.create_payout(jsonb)'];
// Restated by M572 (checked in AT-25c); their M571 bodies are its source pins.
const RESTATED_BY_572 = ['private.payout_figures(uuid,text,uuid)', 'private.stop_payout(uuid,uuid,text,numeric)', 'private.stop_payouts_for_refund(uuid)'];

// M609 (Waaiio Delivery money) restates these refund bodies with the goods cap / its own refund kind. Each keeps
// its attributes (checked below as before); its body is the one in the M609 file (checked in the M609 section).
const RESTATED_BY_609 = ['accounting_private.finalize_refund_accounting_modern(uuid)', 'public.finalize_refund_execution(uuid)', 'private.record_outside_refund(uuid,uuid,text,uuid,text,text,numeric)',
  'private.claim_refund_dispatch_gated(uuid,uuid,boolean)', 'private.refund_owed_effect(uuid)', 'private.refund_done_effect(uuid)',
  'private.fee_only_sales(uuid,text,uuid)', 'private.refund_debt_email(uuid)', 'private.refund_preview(uuid,uuid,numeric)',
  'private.payment_has_active_refund(uuid)', 'private.report_outside_refund(text,text,uuid,numeric)',
  'private.rematch_outside_events(uuid)', 'private.admin_finance_money(timestamptz,timestamptz,text,uuid,text)'];
const M609 = readFileSync('supabase/migrations/609_waaiio_delivery_money.sql', 'utf8');
/** sha256 of the body M609 writes for a function (the text between its $function$ quotes). */
const m609Body = (sig: string) => {
  const name = sig.slice(0, sig.indexOf('('));
  const at = M609.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  if (at < 0) return undefined;
  const start = M609.indexOf('$function$', at) + '$function$'.length;
  return createHash('sha256').update(M609.slice(start, M609.indexOf('$function$', start)), 'utf8').digest('hex');
};

const FN = `SELECT n.nspname AS schema, p.prosecdef AS definer, p.proconfig AS config, pg_get_userbyid(p.proowner) AS owner,
  encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') AS body,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
  EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0) AS public
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = to_regprocedure($1)`;

describe('AT-25a catalog for M570', () => {
  it('settlement function: SECURITY DEFINER, search_path "", owner postgres, no role may call it, body as in the catalog delta', async () => {
    const f = await one(FN, ['accounting_private.finalize_refund_accounting_modern(uuid)']);
    expect(f).toMatchObject({ schema: 'accounting_private', definer: true, config: ['search_path=""'], owner: 'postgres',
      service: false, anon: false, authenticated: false, public: false });
    // M609 restates it (a refund of all the goods is full); otherwise the M570 body.
    expect(f.body).toBe(m609Body('accounting_private.finalize_refund_accounting_modern(uuid)'));
    expect(f.body).not.toBe(deltaBody('function:accounting_private.finalize_refund_accounting_modern(p_refund_id uuid)'));
    expect(f.body).not.toBe('a4c36cb180d2579d4552f05283188b52d0ca97820d3d3e9ae1e721eb3a56b46f'); // the M550 pin it replaced
  });

  it('refund line guard: private SECURITY DEFINER, search_path pg_catalog, no EXECUTE grant, a row trigger before insert, update and delete', async () => {
    const f = await one(FN, ['private.guard_refund_line()']);
    expect(f).toMatchObject({ schema: 'private', definer: true, config: ['search_path=pg_catalog'], owner: 'postgres',
      service: false, anon: false, authenticated: false, public: false });
    expect(f.body).toBe(deltaBody('function:private.guard_refund_line()'));
    const t = await one(`SELECT pg_get_triggerdef(oid) AS def, tgenabled FROM pg_trigger WHERE tgrelid = 'public.payout_adjustments'::regclass AND tgname = 'guard_refund_line_570'`);
    expect(t).toEqual({ def: 'CREATE TRIGGER guard_refund_line_570 BEFORE INSERT OR DELETE OR UPDATE ON public.payout_adjustments FOR EACH ROW EXECUTE FUNCTION private.guard_refund_line()', tgenabled: 'O' });
    // The earlier guards still apply.
    expect((await all(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.payout_adjustments'::regclass AND NOT tgisinternal ORDER BY tgname`)).map(r => r.tgname))
      .toEqual(['guard_accounting_adjustment_provenance', 'guard_refund_line_570', 'guard_write_off_line_573', 'tax_adjustment_identity_980']);
  });

  it('payout_adjustments: refund_id column, unique, references refunds; one source per line; refund lines never linked', async () => {
    expect(await one(`SELECT format_type(atttypid, atttypmod) AS type, attnotnull FROM pg_attribute WHERE attrelid = 'public.payout_adjustments'::regclass AND attname = 'refund_id'`))
      .toEqual({ type: 'uuid', attnotnull: false });
    const defs = Object.fromEntries((await all(`SELECT conname, pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass`))
      .map(r => [r.conname, `${r.def} ${r.convalidated}`]));
    expect(defs).toMatchObject({
      payout_adjustments_refund_id_key: 'UNIQUE (refund_id) true',
      payout_adjustments_refund_id_fkey: 'FOREIGN KEY (refund_id) REFERENCES refunds(id) true',
      refund_adjustment_unlinked_570: 'CHECK (((refund_id IS NULL) OR (applied_to_payout_id IS NULL))) true',
      tax_adjustment_unlinked_980: 'CHECK (((tax_refund_id IS NULL) OR (applied_to_payout_id IS NULL))) true',
    });
    expect(defs).not.toHaveProperty('tax_adjustment_source_980');
    // M570's one-source check (payout_id, tax_refund_id, refund_id) is replaced by M573's four-source check (AT-25d).
    expect(defs.payout_adjustment_one_source_573).toBe('CHECK ((num_nonnulls(payout_id, tax_refund_id, refund_id, write_off_id) = 1)) true');
  });

  it('grants: lines are written only by functions; payouts are not created by the app; browser roles gain nothing', async () => {
    const t = (role: string, table: string, p: string) => one(`SELECT has_table_privilege($1, $2, $3) AS v`, [role, table, p]).then(r => r.v);
    const c = (column: string) => one(`SELECT has_column_privilege('service_role', 'public.payout_adjustments', $1, 'UPDATE') AS v`, [column]).then(r => r.v);
    expect(await t('service_role', 'public.payout_adjustments', 'SELECT')).toBe(true);
    for (const p of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) expect(await t('service_role', 'public.payout_adjustments', p)).toBe(false);
    expect(await c('applied_to_payout_id')).toBe(true);
    for (const column of ['amount', 'payout_id', 'refund_id', 'tax_refund_id', 'business_id', 'payment_id', 'currency']) expect(await c(column)).toBe(false);
    expect(await t('service_role', 'public.business_payouts', 'INSERT')).toBe(false);
    // M571 turns this into UPDATE on the columns that existed before (the marks excluded): checked in AT-25b.
    expect((await one(`SELECT has_any_column_privilege('service_role', 'public.business_payouts', 'UPDATE') AS v`)).v).toBe(true);
    for (const role of ['anon', 'authenticated']) for (const table of ['public.payout_adjustments', 'public.business_payouts'])
      for (const p of ['INSERT', 'UPDATE', 'DELETE']) expect(await t(role, table, p)).toBe(false);
  });

  it('old force-settle (staging only) is left as it is: not in the catalog delta, grants unchanged', async () => {
    // Present in this replay (it exists on staging, not in production, so a delta
    // entry for it would block production releases). Its line is refused by the
    // one-source check: refund-migration-guard.pg.test.ts.
    expect(delta.changes.filter(c => c.identity.includes('force_settle'))).toEqual([]);
    const f = await one(FN, ['public.force_settle_executed_transfer(uuid,text,text,boolean,uuid)']);
    expect(f).toMatchObject({ definer: true, service: true, anon: false, authenticated: false });
  });

  it('functions M570 must not change keep their pinned bodies and attributes (DB-001, DB-002, DB-006)', async () => {
    // claim_refund_dispatch, claim_payout_for_transfer, confirm_manual_settlement and the
    // 2-argument reject were pinned here for M570; M571 restates them (AT-25b below).
    // M609 restates finalize_refund_execution (goods cap: the Waaiio Delivery part is never a merchant refund; its
    // source pin, 3981a0a7…786660, is checked inside M609 before the change). Attributes are unchanged.
    const pins: [string, string, string[], boolean][] = [
      ['public.finalize_refund_execution(uuid)', 'facf839e638cce33b4ad3d49851782f22a1d186d1a4ebe971b79f9fb33da5618', ['search_path=""'], true],
    ];
    for (const [sig, body, config, service] of pins) {
      const f = await one(FN, [sig]);
      expect({ sig, body: f.body, config: f.config, service: f.service, anon: f.anon, authenticated: f.authenticated })
        .toEqual({ sig, body, config, service, anon: false, authenticated: false });
    }
    const tax = await one(FN, ['public.create_tax_refund_payout_980(jsonb)']);
    expect(tax).toMatchObject({ definer: true, owner: 'postgres', service: true, anon: false, authenticated: false });
  });
});

describe('AT-25b catalog for M571', () => {
  const NEW_PRIVATE: [string, boolean][] = [
    ['private.payout_figures(uuid,text,uuid)', true],
    ['private.reject_payout(uuid,text)', true],
    ['private.approve_manual_payout(uuid,uuid,text,text)', true],
    ['private.release_held_payout(uuid)', true],
    ['private.apply_paystack_transfer_status(uuid,text,text)', true],
    ['private.apply_stripe_transfer_status(uuid,bigint,bigint,boolean)', true],
    ['private.stop_payout(uuid,uuid,text,numeric)', false],
    ['private.stop_payouts_for_refund(uuid)', false],
    ['private.check_payout_owed_now(uuid)', false],
  ];
  const WRAPPERS = ['public.svc_payout_figures(uuid,text,uuid)', 'public.svc_approve_manual_payout(uuid,uuid,text,text)',
    'public.svc_release_held_payout(uuid)', 'public.svc_apply_paystack_transfer_status(uuid,text,text)',
    'public.svc_apply_stripe_transfer_status(uuid,bigint,bigint,boolean)'];
  const identity = async (sig: string) => (await one(`SELECT 'function:' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS id
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = to_regprocedure($1)`, [sig])).id as string;

  it('new private bodies: SECURITY DEFINER, search_path "", owner postgres; EXECUTE for service_role only where a wrapper calls them, none for the internal helpers; bodies as in the delta', async () => {
    for (const [sig, service] of NEW_PRIVATE) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
        service, anon: false, authenticated: false, public: false, body: undefined });
      if (sig === 'private.approve_manual_payout(uuid,uuid,text,text)') {
        const id=await identity(sig);
        const change=delta677.changes.find(c=>c.identity===id);
        const rollback=readFileSync('docs/ops/677-manual-payout-approval-atomic-rollback.sql','utf8');
        const predecessor=rollback.match(/AS \$function\$([\s\S]*?)\$function\$;/)?.[1];
        expect(predecessor).toBeDefined();
        expect(createHash('sha256').update(predecessor!).digest('hex')).toBe(delta571Body(id));
        expect(f.body).toBe(change?.after?.body_sha256);
      } else if (!RESTATED_BY_572.includes(sig)) expect(f.body).toBe(delta571Body(await identity(sig)));
    }
  });

  it('svc_ wrappers (M518 pattern): SECURITY INVOKER, search_path public, pg_temp, EXECUTE for service_role only; service_role reaches private through M481 USAGE', async () => {
    for (const sig of WRAPPERS) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'public', definer: false, config: ['search_path=public, pg_temp'], owner: 'postgres',
        service: true, anon: false, authenticated: false, public: false, body: undefined });
      expect(f.body).toBe(delta571Body(await identity(sig)));
    }
    expect(await one(`SELECT has_schema_privilege('service_role', 'private', 'USAGE') AS service, has_schema_privilege('anon', 'private', 'USAGE') AS anon,
      has_schema_privilege('authenticated', 'private', 'USAGE') AS authenticated`)).toEqual({ service: true, anon: false, authenticated: false });
  });

  it('restated functions keep kind, security, search_path, owner and grants (DB-002, DB-001, DB-006); bodies as in the delta, not the M292/M355/M501 pins', async () => {
    const restated: [string, boolean, string[], string][] = [
      ['public.claim_refund_dispatch(uuid,uuid)', true, ['search_path=""'], 'a8e9515b536ae964af521c447bbfffed5419f49ac948efca2635deca799107df'],
      ['public.claim_payout_for_transfer(uuid,text,uuid)', true, ['search_path=public, extensions'], 'd2efb99ccc55749cf22e653fc1887fc10c559605a8728cfbdb5c1338c2d54cc9'],
      ['public.confirm_manual_settlement(uuid,text,boolean,uuid)', true, ['search_path=public, extensions'], '6c7f7a3031bdaf66516c414a964b108e3e938b95bd9709aea9509b3fff7b212b'],
      ['public.reject_payout_and_release_adjustments(uuid,text)', false, ['search_path=public, pg_temp'], '1f97fddb1a7f59656bc3f045c3d6a235bd4f596d589c407cfd30663e346baa77'],
      ['public.mark_payout_provider_submitted(uuid,uuid,text)', true, ['search_path=public'], '955c46d8655af71c4b3ae61652859f82746c787a269540b3a2e53b8005e5cefb'],
      ['public.mark_payout_transfer_failed(uuid,uuid)', true, ['search_path=public'], 'f804254a89143991b28a12263505385dc48776cdcedce4b7be35c8f73f171463'],
      ['public.mark_payout_review_required(uuid,uuid)', true, ['search_path=public'], 'd91dccc3dc1200a0a61b66f28e2f4e672de9a7ce75c8f0ac06a9b92cc49cf22b'],
    ];
    for (const [sig, definer, config, oldPin] of restated) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'public', definer, config, owner: 'postgres',
        service: true, anon: false, authenticated: false, public: false, body: undefined });
      const id=await identity(sig);
      if(sig==='public.claim_payout_for_transfer(uuid,text,uuid)') {
        const rollback=readFileSync('docs/ops/678-payout-admission-and-destination-rollback.sql','utf8');
        const predecessor=rollback.match(/CREATE OR REPLACE FUNCTION public\.claim_payout_for_transfer\([\s\S]*?AS \$function\$([\s\S]*?)\$function\$;/)?.[1];
        expect(predecessor).toBeDefined();
        expect(createHash('sha256').update(predecessor!).digest('hex')).toBe(delta571Body(id));
        expect(f.body).toBe(delta678.changes.find(c=>c.identity===id)?.after?.body_sha256);
      } else expect(f.body).toBe(delta571Body(id));
      expect(f.body).not.toBe(oldPin);
    }
    // DB-001: nothing M571 adds or restates calls digest(); DB-006: payment confirmation RPCs keep public, extensions.
    const sigs = [...NEW_PRIVATE.map(([sig]) => sig), ...WRAPPERS, ...restated.map(([sig]) => sig)];
    expect((await all(`SELECT oid::regprocedure::text AS sig FROM pg_proc WHERE oid = ANY($1::regprocedure[]) AND prosrc ~* 'digest\\s*\\('`, [sigs]))).toEqual([]);
    for (const name of ['initialize_terminal_effects', 'finalize_payment_confirmation']) {
      for (const f of await all(`SELECT proconfig FROM pg_proc WHERE proname = $1 AND pronamespace = 'public'::regnamespace`, [name])) {
        expect(f.proconfig).toContain('search_path=public, extensions');
      }
    }
    expect(delta571.changes.filter(c => c.identity.includes('finalize_refund_execution') || c.identity.includes('force_settle'))).toEqual([]);
  });

  it('payout marks: columns, constraints, and only the functions write them (service_role UPDATE on the earlier columns only)', async () => {
    expect(await all(`SELECT attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'public.business_payouts'::regclass
      AND attname IN ('stopped_by_refund_id', 'hold_reason') ORDER BY attname`)).toEqual([{ attname: 'hold_reason', type: 'text' }, { attname: 'stopped_by_refund_id', type: 'uuid' }]);
    const defs = Object.fromEntries((await all(`SELECT conname, pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass`))
      .map(r => [r.conname, `${r.def} ${r.convalidated}`]));
    expect(defs).toMatchObject({
      business_payouts_stopped_by_refund_id_fkey: 'FOREIGN KEY (stopped_by_refund_id) REFERENCES refunds(id) true',
      payout_stopped_is_rejected_571: "CHECK (((stopped_by_refund_id IS NULL) OR ((status)::text = 'rejected'::text))) true",
      payout_hold_reason_571: "CHECK (((hold_reason IS NULL) OR (hold_reason = ANY (ARRAY['first_payout_new_sum'::text, 'payout_did_not_go_through'::text])))) true",
    });
    const col = (role: string, c: string, p: string) => one(`SELECT has_column_privilege($1, 'public.business_payouts', $2, $3) AS v`, [role, c, p]).then(r => r.v);
    for (const role of ['service_role', 'authenticated', 'anon']) for (const c of ['stopped_by_refund_id', 'hold_reason']) for (const p of ['UPDATE', 'INSERT'])
      expect({ role, c, p, v: await col(role, c, p) }).toEqual({ role, c, p, v: false });
    for (const c of ['status', 'flags', 'net_amount', 'notes', 'payout_account_id']) expect(await col('service_role', c, 'UPDATE')).toBe(true);
    expect((await one(`SELECT has_table_privilege('service_role', 'public.business_payouts', 'UPDATE') AS v`)).v).toBe(false);
    expect((await one(`SELECT has_table_privilege('service_role', 'public.business_payouts', 'INSERT') AS v`)).v).toBe(false);
  });
});

describe('AT-25c catalog for M572', () => {
  const identity = async (sig: string) => (await one(`SELECT 'function:' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS id
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = to_regprocedure($1)`, [sig])).id as string;
  const NEW_PRIVATE: [string, boolean][] = [
    ['private.create_payout(jsonb)', true],
    ['private.record_payout_sent(uuid,uuid,text,uuid,text,boolean)', true],
    ['private.cancel_unsent_payout(uuid,uuid,text,uuid,text,boolean)', true],
    ['private.report_outside_refund(text,text,uuid,numeric)', true],
    ['private.rematch_outside_events(uuid)', true],
    ['private.record_outside_refund(uuid,uuid,text,uuid,text,text,numeric)', true],
    ['private.close_outside_refund(uuid,uuid,text,uuid,text)', true],
    ['private.stop_payout_any(uuid,uuid,uuid,text,numeric)', false],
    ['private.stop_pass(uuid,text,uuid,uuid)', false],
    ['private.stop_payouts_for_event(uuid)', false],
    ['private.consume_admin_step_up(uuid,uuid,text,text,text,text)', false],
    ['private.unconfirmable_shortfall(uuid)', false],
    ['private.payment_has_active_refund(uuid)', false],
    ['private.match_outside_refund_event()', false],
    ['private.resolve_taxed_outside_refund(uuid,jsonb,jsonb,uuid)', false],
  ];
  const WRAPPERS = ['public.svc_create_payout(jsonb)', 'public.svc_record_payout_sent(uuid,uuid,text,uuid,text,boolean)',
    'public.svc_cancel_unsent_payout(uuid,uuid,text,uuid,text,boolean)', 'public.svc_report_outside_refund(text,text,uuid,numeric)',
    'public.svc_rematch_outside_events(uuid)', 'public.svc_record_outside_refund(uuid,uuid,text,uuid,text,text,numeric)',
    'public.svc_close_outside_refund(uuid,uuid,text,uuid,text)'];

  it('new private bodies and svc_ wrappers: definer with search_path "" / invoker with public, pg_temp; EXECUTE as designed (the owner-run resolution: none); bodies as in the delta', async () => {
    for (const [sig, service] of NEW_PRIVATE) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
        service, anon: false, authenticated: false, public: false, body: undefined });
      if (!RESTATED_BY_573.includes(sig) && !RESTATED_BY_609.includes(sig)) expect(f.body).toBe(delta572Body(await identity(sig)));
    }
    for (const sig of WRAPPERS) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'public', definer: false, config: ['search_path=public, pg_temp'], owner: 'postgres',
        service: true, anon: false, authenticated: false, public: false, body: undefined });
      expect(f.body).toBe(delta572Body(await identity(sig)));
    }
  });

  it('restated: figures (S3b, from the M571 body), the stop pair, and the tax refund reservation keep their attributes (DB-002); bodies as in the delta', async () => {
    const restated: [string, string, string[], boolean, string][] = [
      ['private.payout_figures(uuid,text,uuid)', 'private', ['search_path=""'], true, '976268611b57e1dc4f375e1183ac3bc7d9115f51b3fe48b3c734966f86e6b73c'],
      ['private.stop_payout(uuid,uuid,text,numeric)', 'private', ['search_path=""'], false, 'c48799afe606a0b2a7dc6d6bd30cadd9f5f35133814afcd6cdd5dfebb654a3c0'],
      ['private.stop_payouts_for_refund(uuid)', 'private', ['search_path=""'], false, '096763688f23bb1694ed52e46fd624fcdba5063d9262511c7e4a8148f18bc986'],
      ['public.reserve_merchant_tax_refund_980(uuid,uuid,numeric,jsonb,uuid,text,uuid,text)', 'public', ['search_path=pg_catalog, extensions'], true, 'add8b54f5e680ebb22f6a195655ab0b4a6ffd10cb113d99ee85b5f0ffb94ad80'],
    ];
    for (const [sig, schema, config, service, oldPin] of restated) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema, definer: true, config, owner: 'postgres',
        service, anon: false, authenticated: false, public: false, body: undefined });
      if (!RESTATED_BY_573.includes(sig) && !RESTATED_BY_609.includes(sig)) expect(f.body).toBe(delta572Body(await identity(sig)));
      expect(f.body).not.toBe(oldPin);
    }
    // DB-001: nothing M572 adds or restates calls digest() (step-up hashes use pg_catalog.sha256).
    const sigs = [...NEW_PRIVATE.map(([sig]) => sig), ...WRAPPERS, ...restated.map(([sig]) => sig)];
    expect(await all(`SELECT oid::regprocedure::text AS sig FROM pg_proc WHERE oid = ANY($1::regprocedure[]) AND prosrc ~* 'digest\\s*\\('`, [sigs])).toEqual([]);
    for (const name of ['initialize_terminal_effects', 'finalize_payment_confirmation']) {
      for (const f of await all(`SELECT proconfig FROM pg_proc WHERE proname = $1 AND pronamespace = 'public'::regnamespace`, [name])) {
        expect(f.proconfig).toContain('search_path=public, extensions');
      }
    }
    expect(delta572.changes.filter(c => c.identity.includes('finalize_refund_execution') || c.identity.includes('force_settle'))).toEqual([]);
  });

  it('outside_refund_events: RLS on with no policy, SELECT only for service_role, nothing for browser roles; the match trigger; the payout status-change trigger', async () => {
    expect(await one(`SELECT relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'outside_refund_events') AS policies
      FROM pg_class WHERE oid = 'public.outside_refund_events'::regclass`)).toEqual({ rls: true, policies: 0 });
    const t = (role: string, p: string) => one(`SELECT has_table_privilege($1, 'public.outside_refund_events', $2) AS v`, [role, p]).then(r => r.v);
    expect(await t('service_role', 'SELECT')).toBe(true);
    for (const p of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) expect(await t('service_role', p)).toBe(false);
    for (const role of ['anon', 'authenticated']) for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) expect(await t(role, p)).toBe(false);
    expect(await one(`SELECT pg_get_triggerdef(oid) AS def, tgenabled FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND tgname = 'match_outside_refund_event_572'`))
      .toEqual({ def: 'CREATE TRIGGER match_outside_refund_event_572 AFTER INSERT OR UPDATE OF provider_refund_id ON public.refunds FOR EACH ROW EXECUTE FUNCTION private.match_outside_refund_event()', tgenabled: 'O' });
    // Every payout status change is dated (F26), by an invoker trigger function no app role may call.
    expect(await one(`SELECT pg_get_triggerdef(oid) AS def, tgenabled FROM pg_trigger WHERE tgrelid = 'public.business_payouts'::regclass AND tgname = 'touch_payout_status_change_572'`))
      .toEqual({ def: 'CREATE TRIGGER touch_payout_status_change_572 BEFORE UPDATE ON public.business_payouts FOR EACH ROW WHEN (((new.status)::text IS DISTINCT FROM (old.status)::text)) EXECUTE FUNCTION private.touch_payout_status_change()', tgenabled: 'O' });
    const touch = await one(FN, ['private.touch_payout_status_change()']);
    expect({ ...touch, body: undefined }).toEqual({ schema: 'private', definer: false, config: ['search_path=""'], owner: 'postgres',
      service: false, anon: false, authenticated: false, public: false, body: undefined });
    expect(touch.body).toBe(delta572Body('function:private.touch_payout_status_change()'));
  });

  it('payout columns written only by functions; refund statuses and indexes; the step-up action list', async () => {
    const col = (role: string, c: string, p: string) => one(`SELECT has_column_privilege($1, 'public.business_payouts', $2, $3) AS v`, [role, c, p]).then(r => r.v);
    for (const role of ['service_role', 'authenticated', 'anon']) for (const c of ['stopped_by_outside_event_id', 'one_sum', 'decision_step_up_id']) for (const p of ['UPDATE', 'INSERT'])
      expect({ role, c, p, v: await col(role, c, p) }).toEqual({ role, c, p, v: false });
    const defs = Object.fromEntries((await all(`SELECT conname, pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass`))
      .map(r => [r.conname, `${r.def} ${r.convalidated}`]));
    expect(defs).toMatchObject({
      business_payouts_stopped_by_outside_event_id_fkey: 'FOREIGN KEY (stopped_by_outside_event_id) REFERENCES outside_refund_events(id) true',
      business_payouts_decision_step_up_id_key: 'UNIQUE (decision_step_up_id) true',
    });
    expect(defs.payout_stop_mark_572).toMatch(/num_nonnulls\(stopped_by_refund_id, stopped_by_outside_event_id\) <= 1/);
    const status = (await one(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'refunds_status_check'`)).def as string;
    for (const s of ['pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'success', 'failed', 'merchant_obligation', 'merchant_settled', 'admin_resolved', 'awaiting_approval', 'declined'])
      expect(status).toContain(`'${s}'::text`);
    const idx = Object.fromEntries((await all(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'refunds'
      AND indexname IN ('idx_refunds_active_execution', 'refunds_provider_refund_id_572')`)).map(r => [r.indexname, r.indexdef]));
    expect(idx.idx_refunds_active_execution).toContain("'awaiting_approval'::text");
    expect(idx.refunds_provider_refund_id_572).toBe('CREATE UNIQUE INDEX refunds_provider_refund_id_572 ON public.refunds USING btree (gateway, provider_refund_id) WHERE (provider_refund_id IS NOT NULL)');
    const actions = (await one(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'admin_step_up_authorizations_action_type_check'`)).def as string;
    for (const a of ['payout_record_sent', 'payout_cancel_unsent', 'refund_record_outside', 'refund_outside_close', 'refund_debt_approve',
      'payout_release_withheld', 'debt_writeoff_prepare', 'debt_writeoff_approve', 'payout_approve', 'two_step_rollout'])
      expect(actions).toContain(`'${a}'::text`);
  });
});

describe('AT-25d catalog for M573', () => {
  const identity = async (sig: string) => (await one(`SELECT 'function:' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS id
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = to_regprocedure($1)`, [sig])).id as string;
  const NEW_PRIVATE: [string, boolean][] = [
    ['private.claim_refund_dispatch_gated(uuid,uuid,boolean)', true],
    ['private.decide_waiting_refund(uuid,uuid,text,uuid,text,text)', true],
    ['private.reject_payout_choice(uuid,text,boolean,uuid)', true],
    ['private.release_withheld_payout(uuid,uuid,text,uuid)', true],
    ['private.prepare_debt_write_off(uuid,text,numeric,text,uuid,text,uuid)', true],
    ['private.decide_debt_write_off(uuid,text,uuid,text,uuid,text)', true],
    ['private.claim_email_mark(text,uuid,uuid,text)', true],
    ['private.stamp_email_mark(uuid)', true],
    ['private.guard_write_off_line()', false],
    ['private.refund_owed_effect(uuid)', false],
    ['private.sale_paid_out(uuid)', false],
    ['private.refund_gate_debt(uuid,text)', false],
    ['private.fee_only_allowance(uuid,text,uuid)', false],
  ];
  const WRAPPERS = ['public.claim_refund_dispatch(uuid,uuid,boolean)', 'public.svc_decide_waiting_refund(uuid,uuid,text,uuid,text,text)',
    'public.svc_reject_payout_choice(uuid,text,boolean,uuid)', 'public.svc_release_withheld_payout(uuid,uuid,text,uuid)',
    'public.svc_prepare_debt_write_off(uuid,text,numeric,text,uuid,text,uuid)', 'public.svc_decide_debt_write_off(uuid,text,uuid,text,uuid,text)',
    'public.svc_claim_email_mark(text,uuid,uuid,text)', 'public.svc_stamp_email_mark(uuid)'];
  const TABLES = ['platform_owner_approvers', 'debt_write_offs', 'payout_email_marks'];

  it('new private bodies and wrappers: definer with search_path "" / invoker with public, pg_temp; EXECUTE as designed; bodies as in the delta', async () => {
    for (const [sig, service] of NEW_PRIVATE) {
      if (REPLACED_BY_580.includes(sig)) continue; // checked in the M580 section
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
        service, anon: false, authenticated: false, public: false, body: undefined });
      if (!RESTATED_BY_580.includes(sig) && !RESTATED_BY_609.includes(sig)) expect(f.body).toBe(delta573Body(await identity(sig)));
    }
    for (const sig of WRAPPERS) {
      if (REPLACED_BY_580.includes(sig)) continue;
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'public', definer: false, config: ['search_path=public, pg_temp'], owner: 'postgres',
        service: true, anon: false, authenticated: false, public: false, body: undefined });
      expect(f.body).toBe(delta573Body(await identity(sig)));
    }
  });

  it('the 3-argument claim has no default and the 2-argument claim is unchanged (its M571 body)', async () => {
    expect(await one(`SELECT pronargdefaults FROM pg_proc WHERE oid = 'public.claim_refund_dispatch(uuid,uuid,boolean)'::regprocedure`)).toEqual({ pronargdefaults: 0 });
    const two = await one(FN, ['public.claim_refund_dispatch(uuid,uuid)']);
    expect(two).toMatchObject({ definer: true, config: ['search_path=""'], service: true, anon: false, authenticated: false });
    expect(two.body).toBe(delta571Body('function:public.claim_refund_dispatch(p_refund_id uuid, p_recovery_token uuid)'));
    expect(delta573.changes.filter(c => /claim_refund_dispatch\(p_refund_id uuid, p_recovery_token uuid\)$/.test(c.identity))).toEqual([]);
  });

  it('restated: figures (S3c, from the M572 body) and create (from the M572 body) keep their attributes (DB-002); bodies as in the delta; no digest()', async () => {
    const restated: [string, string][] = [
      ['private.payout_figures(uuid,text,uuid)', '834283241dfab3f47390da9bd42a8e023a42f0a4f94057cd29eb90ea7d08ffea'],
      ['private.create_payout(jsonb)', 'e739970e4925acfc62d4266bc51518ca0138eecb29893c89739ac58d1983f096'],
    ];
    for (const [sig, oldPin] of restated) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
        service: true, anon: false, authenticated: false, public: false, body: undefined });
      if (!RESTATED_BY_579.includes(sig)) expect(f.body).toBe(delta573Body(await identity(sig)));
      expect(f.body).not.toBe(oldPin);
    }
    const sigs = [...NEW_PRIVATE.map(([sig]) => sig), ...WRAPPERS, ...restated.map(([sig]) => sig)].filter(sig => !REPLACED_BY_580.includes(sig));
    expect(await all(`SELECT oid::regprocedure::text AS sig FROM pg_proc WHERE oid = ANY($1::regprocedure[]) AND prosrc ~* 'digest\\s*\\('`, [sigs])).toEqual([]);
    expect(delta573.changes.filter(c => c.identity.includes('finalize_refund') || c.identity.includes('force_settle')
      || c.identity.includes('guard_refund_line') || c.identity.includes('reject_payout(p_payout_id uuid, p_reason text)'))).toEqual([]);
  });

  it('new tables: RLS on with no policy, SELECT only for service_role, nothing for browser roles', async () => {
    for (const table of TABLES) {
      expect({ table, ...(await one(`SELECT relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = $1) AS policies
        FROM pg_class WHERE oid = to_regclass('public.' || $1)`, [table])) }).toEqual({ table, rls: true, policies: 0 });
      const t = (role: string, p: string) => one(`SELECT has_table_privilege($1, 'public.' || $2, $3) AS v`, [role, table, p]).then(r => r.v);
      expect(await t('service_role', 'SELECT')).toBe(true);
      for (const p of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) expect({ table, p, v: await t('service_role', p) }).toEqual({ table, p, v: false });
      for (const role of ['anon', 'authenticated']) for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
        expect({ table, role, p, v: await t(role, p) }).toEqual({ table, role, p, v: false });
    }
  });

  it('with production-shaped grants (browser roles holding table-wide rights on refunds and payout_adjustments), their writes of the new columns are still refused', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('GRANT ALL ON public.refunds, public.payout_adjustments TO authenticated, anon');
      const attempt = async (role: string, sql: string) => {
        await c.query('SAVEPOINT s');
        try {
          await c.query(`SET LOCAL ROLE ${role}`);
          const r = await c.query(sql);
          return r.rowCount === 0 ? 'refused' : `wrote ${r.rowCount}`;
        } catch (e) {
          return /row-level security|permission denied|write_off_line_mismatch/.test((e as Error).message) ? 'refused' : (e as Error).message;
        } finally { await c.query('ROLLBACK TO SAVEPOINT s'); }
      };
      for (const role of ['authenticated', 'anon']) {
        expect({ role, r: await attempt(role, `UPDATE public.refunds SET approved_at = now(), approved_by = gen_random_uuid(), decision_step_up_id = gen_random_uuid()`) })
          .toEqual({ role, r: 'refused' });
        expect({ role, r: await attempt(role, `INSERT INTO public.payout_adjustments (business_id, amount, reason, currency, write_off_id)
          VALUES (gen_random_uuid(), 1, 'x', 'NGN', gen_random_uuid())`) }).toEqual({ role, r: 'refused' });
      }
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('new columns written only by functions; the app keeps its refund writes; constraints, indexes and the write-off line guard', async () => {
    const col = (role: string, table: string, c: string, p: string) => one(`SELECT has_column_privilege($1, $2, $3, $4) AS v`, [role, table, c, p]).then(r => r.v);
    const cols: [string, string[]][] = [['public.refunds', ['approved_at', 'approved_by', 'decision_step_up_id']],
      ['public.business_payouts', ['withheld_at', 'withheld_by', 'released_at', 'released_by']], ['public.payout_adjustments', ['write_off_id']]];
    for (const role of ['service_role', 'authenticated', 'anon']) for (const [table, cs] of cols) for (const c of cs) for (const p of ['UPDATE', 'INSERT'])
      expect({ role, table, c, p, v: await col(role, table, c, p) }).toEqual({ role, table, c, p, v: false });
    for (const c of ['status', 'dispatched_at', 'provider_refund_id', 'reason', 'amount']) for (const p of ['UPDATE', 'INSERT'])
      expect({ c, p, v: await col('service_role', 'public.refunds', c, p) }).toEqual({ c, p, v: true });
    const defs = Object.fromEntries((await all(`SELECT conname, pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint
      WHERE conrelid IN ('public.payout_adjustments'::regclass, 'public.business_payouts'::regclass, 'public.refunds'::regclass)`)).map(r => [r.conname, `${r.def} ${r.convalidated}`]));
    expect(defs).toMatchObject({
      payout_adjustment_one_source_573: 'CHECK ((num_nonnulls(payout_id, tax_refund_id, refund_id, write_off_id) = 1)) true',
      write_off_adjustment_unlinked_573: 'CHECK (((write_off_id IS NULL) OR (applied_to_payout_id IS NULL))) true',
      payout_adjustments_write_off_id_key: 'UNIQUE (write_off_id) true',
      payout_adjustments_write_off_id_fkey: 'FOREIGN KEY (write_off_id) REFERENCES debt_write_offs(id) true',
      refunds_decision_step_up_id_key: 'UNIQUE (decision_step_up_id) true',
    });
    expect(defs).not.toHaveProperty('payout_adjustment_one_source_570');
    expect(defs.payout_withheld_573).toMatch(/num_nonnulls\(withheld_at, withheld_by\).*'rejected'::text/);
    expect(defs.refund_approval_573).toMatch(/num_nonnulls\(approved_at, approved_by\)/);
    expect(await one(`SELECT pg_get_triggerdef(oid) AS def, tgenabled FROM pg_trigger WHERE tgrelid = 'public.payout_adjustments'::regclass AND tgname = 'guard_write_off_line_573'`))
      .toEqual({ def: 'CREATE TRIGGER guard_write_off_line_573 BEFORE INSERT OR DELETE OR UPDATE ON public.payout_adjustments FOR EACH ROW EXECUTE FUNCTION private.guard_write_off_line()', tgenabled: 'O' });
    expect(Object.fromEntries((await all(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'payout_email_marks' AND indexname LIKE '%573'`))
      .map(r => [r.indexname, r.indexdef]))).toEqual({
      payout_email_marks_debt_573: "CREATE UNIQUE INDEX payout_email_marks_debt_573 ON public.payout_email_marks USING btree (refund_id) WHERE (kind = ANY (ARRAY['W13'::text, 'N32'::text]))",
      payout_email_marks_waiting_573: "CREATE UNIQUE INDEX payout_email_marks_waiting_573 ON public.payout_email_marks USING btree (refund_id) WHERE (kind = 'N24'::text)",
      payout_email_marks_switch_on_573: "CREATE UNIQUE INDEX payout_email_marks_switch_on_573 ON public.payout_email_marks USING btree (business_id, currency) WHERE (kind = 'switch_on'::text)",
    });
  });
});

describe('Catalog for M579 (refund fix PR 4): create_payout with the caller\'s minimum', () => {
  it('create_payout keeps its signature and attributes (DB-002); body as in the delta, not the M573 body; the only change in the delta', async () => {
    const f = await one(FN, ['private.create_payout(jsonb)']);
    expect({ ...f, body: undefined }).toEqual({ schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
      service: true, anon: false, authenticated: false, public: false, body: undefined });
    expect(f.body).toBe(delta579Body('function:private.create_payout(p jsonb)'));
    expect(f.body).not.toBe(delta573Body('function:private.create_payout(p jsonb)'));
    expect(delta579.changes.map(c => `${c.operation} ${c.identity}`)).toEqual(['modify function:private.create_payout(p jsonb)']);
    const src = (await one(`SELECT prosrc FROM pg_proc WHERE oid = 'private.create_payout(jsonb)'::regprocedure`)).prosrc as string;
    expect(src).toContain("payout_create_refused: below_minimum");
    expect(src).not.toMatch(/digest\s*\(/);
    const w = await one(FN, ['public.svc_create_payout(jsonb)']);
    expect(w).toMatchObject({ definer: false, service: true, anon: false, authenticated: false });
  });
});

describe('Catalog for M580 (refund fix PR 6a): refund emails, the switch-on email and the refund preview', () => {
  const NEW_PRIVATE: [string, boolean][] = [
    ['private.refund_preview(uuid,uuid,numeric)', true],
    ['private.refund_debt_email(uuid)', true],
    ['private.switch_on_email(uuid,text)', true],
    ['private.claim_email_mark(text,uuid,uuid,text,uuid)', true],
    ['private.fee_only_sales(uuid,text,uuid)', false],
    ['private.refund_done_effect(uuid)', false],
  ];
  const WRAPPERS = ['public.svc_refund_preview(uuid,uuid,numeric)', 'public.svc_refund_debt_email(uuid)',
    'public.svc_switch_on_email(uuid,text)', 'public.svc_claim_email_mark(text,uuid,uuid,text,uuid)'];
  const identity = async (sig: string) => (await one(`SELECT 'function:' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS id
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = to_regprocedure($1)`, [sig])).id as string;

  it('new private bodies and wrappers: definer with search_path "" / invoker with public, pg_temp; EXECUTE for service_role only (none for the internal row function); bodies as in the delta', async () => {
    for (const [sig, service] of NEW_PRIVATE) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
        service, anon: false, authenticated: false, public: false, body: undefined });
      if (RESTATED_BY_581.includes(sig) || RESTATED_BY_609.includes(sig)) continue; // body checked in the M581 / M609 section
      expect(f.body).toBe(delta580Body(await identity(sig)));
    }
    for (const sig of WRAPPERS) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'public', definer: false, config: ['search_path=public, pg_temp'], owner: 'postgres',
        service: true, anon: false, authenticated: false, public: false, body: undefined });
      expect(f.body).toBe(delta580Body(await identity(sig)));
    }
  });

  it('fee_only_allowance keeps its signature and attributes (DB-002); body as in the M580 delta, not the M573 body; the 4-argument claim and wrapper are gone, the new ones have one default', async () => {
    const f = await one(FN, ['private.fee_only_allowance(uuid,text,uuid)']);
    expect({ ...f, body: undefined }).toEqual({ schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
      service: false, anon: false, authenticated: false, public: false, body: undefined });
    expect(f.body).toBe(delta580Body('function:private.fee_only_allowance(p_business_id uuid, p_currency text, p_refund_id uuid)'));
    expect(f.body).not.toBe(delta573Body('function:private.fee_only_allowance(p_business_id uuid, p_currency text, p_refund_id uuid)'));
    expect(await one(`SELECT provolatile, l.lanname FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = 'private.fee_only_allowance(uuid,text,uuid)'::regprocedure`))
      .toEqual({ provolatile: 's', lanname: 'plpgsql' });
    for (const sig of REPLACED_BY_580) expect(await one(`SELECT to_regprocedure($1) AS oid`, [sig])).toEqual({ oid: null });
    for (const sig of ['private.claim_email_mark(text,uuid,uuid,text,uuid)', 'public.svc_claim_email_mark(text,uuid,uuid,text,uuid)'])
      expect(await one(`SELECT pronargdefaults FROM pg_proc WHERE oid = $1::regprocedure`, [sig])).toEqual({ pronargdefaults: 1 });
    const src = (await all(`SELECT prosrc FROM pg_proc WHERE prosrc LIKE '%M580: %'`)).map(r => r.prosrc as string).join('\n');
    expect(src).not.toMatch(/digest\s*\(/);
  });

  it('email marks: W10 with its payout, debt_checked per refund, one platform switch_on_run; the three M573 unique keys kept; RLS on, no policy, nothing for browser roles', async () => {
    const defs = Object.fromEntries((await all(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.payout_email_marks'::regclass`))
      .map(r => [r.conname, r.def]));
    // The kinds as M581 left them (M580's seven, then N14, payouts_on and debt_held).
    expect(defs.payout_email_marks_kind_check).toBe("CHECK ((kind = ANY (ARRAY['W13'::text, 'N32'::text, 'N24'::text, 'switch_on'::text, 'W10'::text, 'debt_checked'::text, 'switch_on_run'::text, 'N14'::text, 'payouts_on'::text, 'debt_held'::text])))");
    // Only the platform run row has no shop and currency; every other mark keeps them.
    expect(defs.payout_email_mark_target).toMatch(/WHEN 'switch_on_run'::text THEN \(\(refund_id IS NULL\) AND \(payout_id IS NULL\) AND \(business_id IS NULL\) AND \(currency IS NULL\)\)/);
    expect(defs.payout_email_mark_target).toMatch(/WHEN 'switch_on'::text THEN \(\(refund_id IS NULL\) AND \(payout_id IS NULL\) AND \(business_id IS NOT NULL\) AND \(currency IS NOT NULL\)\)/);
    expect(defs.payout_email_mark_target).toMatch(/WHEN 'W10'::text THEN \(\(refund_id IS NULL\) AND \(payout_id IS NOT NULL\) AND \(business_id IS NOT NULL\) AND \(currency IS NOT NULL\)\)/);
    expect(defs.payout_email_mark_target).toMatch(/ELSE \(\(refund_id IS NOT NULL\) AND \(payout_id IS NULL\) AND \(business_id IS NOT NULL\) AND \(currency IS NOT NULL\)\)/);
    expect(await all(`SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payout_email_marks'
      AND column_name IN ('business_id', 'currency') ORDER BY column_name`)).toEqual([{ column_name: 'business_id', is_nullable: 'YES' }, { column_name: 'currency', is_nullable: 'YES' }]);
    expect(defs.payout_email_marks_payout_id_fkey).toBe('FOREIGN KEY (payout_id) REFERENCES business_payouts(id)');
    expect(Object.fromEntries((await all(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'payout_email_marks' AND indexname <> 'payout_email_marks_pkey'`))
      .map(r => [r.indexname, r.indexdef]))).toEqual({
      payout_email_marks_debt_573: "CREATE UNIQUE INDEX payout_email_marks_debt_573 ON public.payout_email_marks USING btree (refund_id) WHERE (kind = ANY (ARRAY['W13'::text, 'N32'::text]))",
      payout_email_marks_waiting_573: "CREATE UNIQUE INDEX payout_email_marks_waiting_573 ON public.payout_email_marks USING btree (refund_id) WHERE (kind = 'N24'::text)",
      payout_email_marks_switch_on_573: "CREATE UNIQUE INDEX payout_email_marks_switch_on_573 ON public.payout_email_marks USING btree (business_id, currency) WHERE (kind = 'switch_on'::text)",
      payout_email_marks_w10_580: "CREATE UNIQUE INDEX payout_email_marks_w10_580 ON public.payout_email_marks USING btree (payout_id) WHERE (kind = 'W10'::text)",
      payout_email_marks_checked_580: "CREATE UNIQUE INDEX payout_email_marks_checked_580 ON public.payout_email_marks USING btree (refund_id) WHERE (kind = 'debt_checked'::text)",
      payout_email_marks_switch_on_run_580: "CREATE UNIQUE INDEX payout_email_marks_switch_on_run_580 ON public.payout_email_marks USING btree ((true)) WHERE (kind = 'switch_on_run'::text)",
      payout_email_marks_n14_581: "CREATE UNIQUE INDEX payout_email_marks_n14_581 ON public.payout_email_marks USING btree (refund_id) WHERE (kind = 'N14'::text)",
      payout_email_marks_payouts_on_581: "CREATE UNIQUE INDEX payout_email_marks_payouts_on_581 ON public.payout_email_marks USING btree ((true)) WHERE (kind = 'payouts_on'::text)",
      payout_email_marks_debt_held_581: "CREATE UNIQUE INDEX payout_email_marks_debt_held_581 ON public.payout_email_marks USING btree (refund_id, payout_id) WHERE (kind = 'debt_held'::text)",
    });
    expect(await one(`SELECT relrowsecurity, (SELECT count(*)::int FROM pg_policy WHERE polrelid = 'public.payout_email_marks'::regclass) AS policies
      FROM pg_class WHERE oid = 'public.payout_email_marks'::regclass`)).toEqual({ relrowsecurity: true, policies: 0 });
    for (const role of ['anon', 'authenticated']) for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      expect({ role, p, v: (await one(`SELECT has_table_privilege($1, 'public.payout_email_marks', $2) AS v`, [role, p])).v }).toEqual({ role, p, v: false });
  });
});

describe('Catalog for M581 (refund fix PR 7a): the hourly job, saved emails and the switch-on time', () => {
  const identity = async (sig: string) => (await one(`SELECT 'function:' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS id
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = to_regprocedure($1)`, [sig])).id as string;

  it('new private bodies and wrappers: definer with search_path "" / invoker with public, pg_temp; EXECUTE for service_role only; bodies as in the delta', async () => {
    for (const sig of ['private.set_email_mark_payload(uuid,text,text)', 'private.reconcile_ambiguous_refund(uuid,text,text)', 'private.mark_hourly_checked(uuid[],uuid[])', 'private.mark_debt_rechecked(uuid[])', 'private.switch_on_candidates()']) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
        service: true, anon: false, authenticated: false, public: false, body: undefined });
      expect(f.body).toBe(delta581Body(await identity(sig)));
    }
    for (const sig of ['public.svc_set_email_mark_payload(uuid,text,text)', 'public.svc_reconcile_ambiguous_refund(uuid,text,text)', 'public.svc_mark_hourly_checked(uuid[],uuid[])', 'public.svc_mark_debt_rechecked(uuid[])', 'public.svc_switch_on_candidates()']) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'public', definer: false, config: ['search_path=public, pg_temp'], owner: 'postgres',
        service: true, anon: false, authenticated: false, public: false, body: undefined });
      expect(f.body).toBe(delta581Body(await identity(sig)));
    }
  });

  it('restated claim, debt email and switch-on email keep their attributes (DB-002); bodies as in the M581 delta, not the M580 bodies; no digest()', async () => {
    for (const sig of RESTATED_BY_581) {
      const f = await one(FN, [sig]);
      expect({ sig, ...f, body: undefined }).toEqual({ sig, schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
        service: true, anon: false, authenticated: false, public: false, body: undefined });
      const id = await identity(sig);
      expect(f.body).toBe(RESTATED_BY_609.includes(sig) ? m609Body(sig) : delta581Body(id));
      expect(f.body).not.toBe(delta580Body(id));
    }
    expect(await one(`SELECT pronargdefaults FROM pg_proc WHERE oid = 'private.claim_email_mark(text,uuid,uuid,text,uuid)'::regprocedure`)).toEqual({ pronargdefaults: 1 });
    const src = (await all(`SELECT prosrc FROM pg_proc WHERE prosrc LIKE '%M581: %'`)).map(r => r.prosrc as string).join('\n');
    expect(src).not.toMatch(/digest\s*\(/);
  });

  it('refunds.accepted_at is stamped once, when a refund first reaches an accepted status (trigger, no app-role EXECUTE); checked_at columns exist', async () => {
    const t = await one(`SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND tgname = 'refund_accepted_at_581'`);
    expect(t.def).toBe('CREATE TRIGGER refund_accepted_at_581 BEFORE INSERT OR UPDATE OF status ON public.refunds FOR EACH ROW EXECUTE FUNCTION private.refund_accepted_at_581()');
    const f = await one(FN, ['private.refund_accepted_at_581()']);
    expect({ ...f, body: undefined }).toEqual({ schema: 'private', definer: true, config: ['search_path=""'], owner: 'postgres',
      service: false, anon: false, authenticated: false, public: false, body: undefined });
    expect(f.body).toBe(delta581Body('function:private.refund_accepted_at_581()'));
    // Only the trigger and mark_hourly_checked write these: no app role may (as M573's approval columns).
    for (const [table, col] of [['refunds', 'accepted_at'], ['refunds', 'checked_at'], ['refunds', 'debt_rechecked_at'], ['outside_refund_events', 'checked_at']])
      for (const role of ['service_role', 'authenticated', 'anon']) for (const p of ['INSERT', 'UPDATE'])
        expect({ table, col, role, p, v: (await one(`SELECT has_column_privilege($1, $2, $3, $4) AS v`, [role, `public.${table}`, col, p])).v })
          .toEqual({ table, col, role, p, v: false });
    // BEFORE triggers on refunds, in firing order (name order): the late payment refund guard (M601) first,
    // then the tax guard, stamp, Waaiio Delivery goods cap (M609), and M647's managed-only guard.
    expect((await all(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND NOT tgisinternal
      AND (tgtype & 2) = 2 ORDER BY tgname`)).map(r => r.tgname)).toEqual(['guard_late_payment_refund_601', 'guard_merchant_tax_refund_980',
      'refund_accepted_at_581', 'refunds_waaiio_delivery_goods_cap', 'web_bank_direct_refund_guard_647']);
    expect(await all(`SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'
      AND column_name IN ('accepted_at', 'checked_at', 'debt_rechecked_at') AND table_name IN ('refunds', 'outside_refund_events') ORDER BY table_name, column_name`)).toEqual([
      { table_name: 'outside_refund_events', column_name: 'checked_at', data_type: 'timestamp with time zone' },
      { table_name: 'refunds', column_name: 'accepted_at', data_type: 'timestamp with time zone' },
      { table_name: 'refunds', column_name: 'checked_at', data_type: 'timestamp with time zone' },
      { table_name: 'refunds', column_name: 'debt_rechecked_at', data_type: 'timestamp with time zone' },
    ]);
  });

  it('marks: the saved email holds only a subject and a text (no address); payouts_on is one platform row; debt_held needs its refund and payout', async () => {
    const defs = Object.fromEntries((await all(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.payout_email_marks'::regclass`))
      .map(r => [r.conname, r.def]));
    expect(defs.payout_email_mark_target).toMatch(/WHEN 'payouts_on'::text THEN \(\(refund_id IS NULL\) AND \(payout_id IS NULL\) AND \(business_id IS NULL\) AND \(currency IS NULL\)\)/);
    expect(defs.payout_email_mark_target).toMatch(/WHEN 'debt_held'::text THEN \(\(refund_id IS NOT NULL\) AND \(payout_id IS NOT NULL\) AND \(business_id IS NOT NULL\) AND \(currency IS NOT NULL\)\)/);
    expect(await one(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payout_email_marks' AND column_name = 'payload'`))
      .toEqual({ data_type: 'jsonb', is_nullable: 'YES' });
    // Every one of these is refused, so nothing is written.
    const tryPayload = (payload: unknown) => pool.query(`INSERT INTO public.payout_email_marks (kind, claimed_at, sent_at, payload) VALUES ('payouts_on', now(), now(), $1::jsonb)`,
      [JSON.stringify(payload)]).then(() => '', (e: Error) => e.message);
    for (const bad of [{ subject: 'S', text: 'T', to: 'owner@shop.test' }, { subject: 'S' }, { subject: 1, text: 'T' }, ['S', 'T']])
      expect({ bad, error: await tryPayload(bad) }).toEqual({ bad, error: expect.stringContaining('payout_email_marks_payload_check') });
  });
});

describe('Catalog for M609 (Waaiio Delivery money): the restated refund bodies', () => {
  it('each restated body is exactly M609\'s, with its attributes unchanged (DB-001, DB-002, DB-006)', async () => {
    for (const sig of RESTATED_BY_609) {
      const f = await one(FN, [sig]);
      expect({ sig, definer: f.definer, config: f.config, owner: f.owner, anon: f.anon, authenticated: f.authenticated, public: f.public })
        .toEqual({ sig, definer: true, config: ['search_path=""'], owner: 'postgres', anon: false, authenticated: false, public: false });
      expect({ sig, body: f.body }).toEqual({ sig, body: m609Body(sig) });
    }
  });
});
