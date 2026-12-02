/**
 * Catalog after M570, M571 and M572 (real PostgreSQL, every migration replayed with
 * production default privileges: a clone of the catalog oracle's database).
 * Checks the attributes, pins and grants of what each migration adds or
 * changes, and that the functions it must not touch are unchanged (DB-001,
 * DB-002, DB-006).
 * Fails, never skips, without a database.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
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
const delta572 = JSON.parse(readFileSync('supabase/catalog-deltas/572_payout_create_and_outside_refunds.json', 'utf8')) as typeof delta;
const delta572Body = (identity: string) => delta572.changes.find(c => c.identity === identity)?.after?.body_sha256;
// Restated by M572 (checked in AT-25c); their M571 bodies are its source pins.
const RESTATED_BY_572 = ['private.payout_figures(uuid,text,uuid)', 'private.stop_payout(uuid,uuid,text,numeric)', 'private.stop_payouts_for_refund(uuid)'];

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
    expect(f.body).toBe(deltaBody('function:accounting_private.finalize_refund_accounting_modern(p_refund_id uuid)'));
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
      .toEqual(['guard_accounting_adjustment_provenance', 'guard_refund_line_570', 'tax_adjustment_identity_980']);
  });

  it('payout_adjustments: refund_id column, unique, references refunds; one source per line; refund lines never linked', async () => {
    expect(await one(`SELECT format_type(atttypid, atttypmod) AS type, attnotnull FROM pg_attribute WHERE attrelid = 'public.payout_adjustments'::regclass AND attname = 'refund_id'`))
      .toEqual({ type: 'uuid', attnotnull: false });
    const defs = Object.fromEntries((await all(`SELECT conname, pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass`))
      .map(r => [r.conname, `${r.def} ${r.convalidated}`]));
    expect(defs).toMatchObject({
      payout_adjustments_refund_id_key: 'UNIQUE (refund_id) true',
      payout_adjustments_refund_id_fkey: 'FOREIGN KEY (refund_id) REFERENCES refunds(id) true',
      payout_adjustment_one_source_570: 'CHECK ((num_nonnulls(payout_id, tax_refund_id, refund_id) = 1)) true',
      refund_adjustment_unlinked_570: 'CHECK (((refund_id IS NULL) OR (applied_to_payout_id IS NULL))) true',
      tax_adjustment_unlinked_980: 'CHECK (((tax_refund_id IS NULL) OR (applied_to_payout_id IS NULL))) true',
    });
    expect(defs).not.toHaveProperty('tax_adjustment_source_980');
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
    const pins: [string, string, string[], boolean][] = [
      ['public.finalize_refund_execution(uuid)', '3981a0a7fea422f9498218bcd1e7a569bcfc38d01c8512820e0d021e18786660', ['search_path=""'], true],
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
      if (!RESTATED_BY_572.includes(sig)) expect(f.body).toBe(delta571Body(await identity(sig)));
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
      expect(f.body).toBe(delta571Body(await identity(sig)));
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
      expect(f.body).toBe(delta572Body(await identity(sig)));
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
      expect(f.body).toBe(delta572Body(await identity(sig)));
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
