/**
 * M605: Waaiio Delivery PR-4 — pool riders, applications, private documents, payout accounts and bank changes,
 * rider terms, rider earnings ledger (requirements r3.1 §10b PR-4).
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database). The migration is applied
 * again in beforeAll: a re-run changes nothing. Called as the app calls it: service_role through the public.svc_
 * wrappers. Nothing is mocked.
 *
 *   catalog    RLS deny-all, grants, definer/helper ACL, private bucket, step-up actions, ships switched off
 *   terms      rider terms need an Owner OK and a step-up bound to the text; append-only
 *   sign-up    AT-23 WhatsApp and desk paths, every template document, orientation, terms, rider-only steps
 *   approval   OL-T4 / OL6: NIN photo check, licence and vehicle papers, orientation, 18+, name match or override,
 *              duplicates by keyed HMAC (AT-27f), reject / ask for more; AT-23 no offer before approval
 *   documents  AT-24 view audited, nothing for anon/authenticated; retention (WD-F48)
 *   bank       AT-27 YES + name match + admin step-up + 48 h hold + 7-day phone lock
 *   earnings   AT-27e job + cancel_trip + adjustment per job; replay refused; append-only; pool jobs only
 *   review     PR #1318 fixes: the desk never sets a WhatsApp sign-up's payout name or account; a desk-entered
 *              account waits for the rider's YES; approval needs a step-up; desk writes audited; a recorded photo
 *              path is a replay, never a second row; a sign-up step lives 30 minutes; same-key adjustments racing
 *              in two sessions return the replay
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { settingStepUpParams } from '@/lib/waaiio-delivery/step-up-params';
import { adjustStepUpParams, approveStepUpParams, bankDecisionStepUpParams, riderTermsStepUpParams } from '@/lib/waaiio-delivery/riders/step-up-params';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M605 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/605_waaiio_delivery_riders.sql'), 'utf8');
pg.types.setTypeParser(20, Number);
let pool: pg.Pool;
type Row = Record<string, any>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async (sql: string, args: unknown[] = []) => (await q(sql, args))[0];

async function asRole<T = Row>(role: 'service_role' | 'authenticated' | 'anon', sql: string, args: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const svc = async (fn: string, args: unknown[]) =>
  (await asRole<{ r: any }>('service_role', `SELECT public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, args))[0].r;

const ADMIN = randomUUID(), ADMIN2 = randomUUID();
const SESSION = 'sess-605';
const OWNER_OK = 'Owner chat 2026-12-09: "yes, turn it on"';
let LAGOS = '';

async function stepUp(action: string, target: string, params: Record<string, unknown>, admin = ADMIN): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
    VALUES ($1, $2, $3, $4, $5, $6, now())`,
  [id, admin, SESSION, action, target, createHash('sha256').update(stableStringify(params), 'utf8').digest('hex')]);
  return id;
}
async function setSetting(key: string, value: number | boolean, reason: string, ownerOk: string | null = null) {
  const step = await stepUp('delivery_setting_change', key, settingStepUpParams(value, reason, ownerOk));
  return svc('svc_wd_set_setting', [ADMIN, SESSION, key, JSON.stringify(value), reason, ownerOk, step]);
}

const TERMS = 'Waaiio rider terms (test). You deliver as an independent contractor. You never take cash for an order. You refuse prohibited items.';
async function publishTerms(body = TERMS, ok = OWNER_OK) {
  const step = await stepUp('delivery_setting_change', 'rider_terms', riderTermsStepUpParams(body, ok));
  return svc('svc_wdr_publish_terms', [ADMIN, SESSION, body, ok, step]);
}

let phoneSerial = 0;
const newPhone = () => `23480${String(Date.now() % 1e6).padStart(6, '0')}${String(phoneSerial++).padStart(2, '0')}`.slice(0, 13);
const hex = (s: string) => createHash('sha256').update(s).digest('hex');
const masked = (label: string, n: string) => ({ last4: n.slice(-4), hmac: hex(`${label}:${n}`) });

const ans = (appId: string, phone: string | null, field: string | null, value: unknown, admin: string | null = null, step: string | null = 'x_step') =>
  svc('svc_wdr_answer', [appId, phone, admin, field, value === null ? null : JSON.stringify(value), step, '{}']);
const doc = (appId: string, riderId: string, phone: string | null, kind: string, admin: string | null = null) =>
  svc('svc_wdr_add_document', [appId, phone, admin, kind, `${riderId}/${randomUUID()}.jpg`, 'image/jpeg', 1000, hex(randomUUID())]);
const bank = (appId: string, phone: string | null, n: string, match: 'pass' | 'mismatch' = 'pass', admin: string | null = null) =>
  svc('svc_wdr_signup_bank', [appId, phone, admin, '058', 'GTBank', n.slice(-4), hex(`bank:${n}`), 'ADA OBI', match, `RCP_${n}`]);

const ALL_DOCS = ['nin_photo', 'selfie', 'licence', 'vehicle_licence', 'proof_of_ownership', 'roadworthiness', 'insurance'];

/** A full WhatsApp sign-up, submitted. */
async function signUp(o: { phone?: string; nin?: string; acct?: string; match?: 'pass' | 'mismatch'; dob?: string; submit?: boolean;
  idType?: string; idNumber?: string; lasrra?: boolean } = {}) {
  const phone = o.phone ?? newPhone();
  const start = await svc('svc_wdr_start', [phone, 'whatsapp', null]);
  const app = start.application;
  const rider = app.rider_id as string;
  const nin = o.nin ?? String(10000000000 + Math.floor(Math.random() * 8e10));
  await ans(app.id, phone, 'full_name', 'Ada Obi');
  await ans(app.id, phone, 'date_of_birth', o.dob ?? '1995-12-25');
  await ans(app.id, phone, 'city', LAGOS);
  await ans(app.id, phone, 'vehicle_type', 'bike');
  await ans(app.id, phone, 'plate_number', 'lsr 123 ab');
  await ans(app.id, phone, 'id_type', o.idType ?? 'nin');
  if ((o.idType ?? 'nin') === 'nin') await ans(app.id, phone, 'id_number', masked('nin', nin));
  else {
    await ans(app.id, phone, 'id_number', masked(o.idType!, o.idNumber!));
    await ans(app.id, phone, 'nin_number', masked('nin', nin));
    await doc(app.id, rider, phone, 'id_photo');
  }
  for (const k of ALL_DOCS) await doc(app.id, rider, phone, k);
  await ans(app.id, phone, 'lasrra_held', !!o.lasrra);
  if (o.lasrra) await doc(app.id, rider, phone, 'lasrra');
  await ans(app.id, phone, 'lasdri_held', false);
  await bank(app.id, phone, o.acct ?? String(1000000000 + Math.floor(Math.random() * 8e9)), o.match ?? 'pass');
  await ans(app.id, phone, 'emergency_name', 'Chidi Obi');
  await ans(app.id, phone, 'emergency_phone', '2348099999999');
  await ans(app.id, phone, 'orientation', 5);
  const latest = (await one('SELECT max(version) AS v FROM rider_terms')).v;
  await ans(app.id, phone, 'terms', latest);
  if (o.submit !== false) expect(await svc('svc_wdr_submit', [app.id, phone])).toEqual({ status: 'submitted' });
  return { phone, app: app.id as string, rider, nin };
}
/** Approval consumes a step-up bound to {decision, name_override_reason}; reject and ask for more do not. */
const decide = async (app: string, decision: string, reason: string | null = null, override: string | null = null, redo: string[] | null = null,
  admin = ADMIN, stepUpId?: string | null) => {
  const step = stepUpId !== undefined ? stepUpId
    : decision === 'approve' ? await stepUp('delivery_rider_approve', app, approveStepUpParams(override), admin) : null;
  return svc('svc_wdr_decide', [admin, SESSION, app, decision, reason, override, redo, step]);
};
const ninOk = (app: string) => svc('svc_wdr_nin_check', [ADMIN, app, 'match', null]);
async function approved(o: Parameters<typeof signUp>[0] = {}) {
  const s = await signUp(o);
  await ninOk(s.app);
  await decide(s.app, 'approve');
  return s;
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 10 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a605@test.example', '{"role":"admin"}'),
      ($2, 'b605@test.example', '{"role":"operations"}') ON CONFLICT (id) DO NOTHING`, [ADMIN, ADMIN2]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a605@test.example'), ($2, 'b605@test.example') ON CONFLICT (id) DO NOTHING`, [ADMIN, ADMIN2]);
  LAGOS = (await one(`SELECT id FROM delivery_cities WHERE slug = 'lagos'`)).id;
});
afterAll(async () => { await pool?.end(); });

const TABLES = ['rider_pool_members', 'rider_terms', 'rider_applications', 'rider_documents', 'rider_payout_accounts', 'rider_earnings'];

describe('catalog and ships switched off', () => {
  it('every new table has RLS and no policy; anon and authenticated have nothing; service_role may only read', async () => {
    for (const t of TABLES) {
      const r = await one(`SELECT c.relrowsecurity AS rls,
          has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS anon_any,
          has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS auth_any,
          has_any_column_privilege('authenticated', c.oid, 'SELECT') AS auth_col,
          has_table_privilege('service_role', c.oid, 'SELECT') AS svc_select,
          has_table_privilege('service_role', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS svc_write,
          (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname)::int AS policies
        FROM pg_class c WHERE c.oid = ('public.' || $1)::regclass`, [t]);
      expect(r, t).toEqual({ rls: true, anon_any: false, auth_any: false, auth_col: false, svc_select: true, svc_write: false, policies: 0 });
    }
    await expect(asRole('authenticated', 'SELECT * FROM rider_documents')).rejects.toThrow(/permission denied/);
    await expect(asRole('anon', 'SELECT * FROM rider_applications')).rejects.toThrow(/permission denied/);
    await expect(asRole('service_role', `INSERT INTO rider_terms (version, body, owner_ok_ref, published_by, step_up_id)
      VALUES (1, repeat('x', 60), 'Owner OK ref text', gen_random_uuid(), gen_random_uuid())`)).rejects.toThrow(/permission denied/);
  });

  it('decision functions are SECURITY DEFINER with an empty search_path; helpers have no app-role EXECUTE; wrappers are service_role only', async () => {
    const fns = await q(`SELECT p.proname, p.prosecdef, p.proconfig,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc
      FROM pg_proc p WHERE p.pronamespace = 'private'::regnamespace AND p.proname LIKE 'wdr\\_%' ORDER BY 1`);
    const definers = fns.filter(f => f.prosecdef).map(f => f.proname);
    expect(definers).toEqual(['wdr_add_document', 'wdr_adjust_earning', 'wdr_answer', 'wdr_bank_change_decide', 'wdr_bank_change_reply',
      'wdr_bank_change_start', 'wdr_decide', 'wdr_document_deleted', 'wdr_document_for_view', 'wdr_documents_due', 'wdr_duplicates', 'wdr_member_step',
      'wdr_nin_check', 'wdr_payout_account', 'wdr_publish_terms', 'wdr_record_earning', 'wdr_set_status', 'wdr_signup_bank', 'wdr_start',
      'wdr_submit', 'wdr_whatsapp_state', 'wdr_withdraw']);
    for (const f of fns) {
      expect(f.proconfig, f.proname).toEqual(['search_path=""']);
      expect([f.anon, f.auth], f.proname).toEqual([false, false]);
      expect(f.svc, f.proname).toBe(f.prosecdef);
    }
    expect(fns).toHaveLength(34);
    const wrappers = await q(`SELECT p.proname, p.prosecdef, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth, has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'svc\\_wdr\\_%'`);
    expect(wrappers).toHaveLength(22);
    for (const w of wrappers) expect([w.prosecdef, w.anon, w.auth, w.svc], w.proname).toEqual([false, false, false, true]);
    await expect(asRole('authenticated', `SELECT public.svc_wdr_start('2348000000001', 'whatsapp', NULL)`)).rejects.toThrow(/permission denied/);
  });

  it('the rider-documents bucket is private, JPEG/PNG up to 5 MB, and only the service role has a storage policy for it', async () => {
    const b = (await one(`SELECT to_jsonb(b) AS b FROM storage.buckets b WHERE id = 'rider-documents'`)).b;
    expect(b.public).toBe(false);
    // Older storage schemas have no limit columns; where they exist the migration sets them.
    if ('file_size_limit' in b) expect(b.file_size_limit).toBe(5242880);
    if ('allowed_mime_types' in b) expect(b.allowed_mime_types).toEqual(['image/jpeg', 'image/png']);
    const pols = await q(`SELECT policyname, roles::text[] AS roles FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (coalesce(qual, '') LIKE '%rider-documents%' OR coalesce(with_check, '') LIKE '%rider-documents%')`);
    expect(pols).toEqual([{ policyname: 'Service manages rider documents', roles: ['service_role'] }]);
  });

  it('step-up action types include the three rider actions; trigger names stay clear of step 1 names', async () => {
    const def = (await one(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'admin_step_up_authorizations_action_type_check'`)).d;
    expect(def).toContain("'delivery_rider_bank_approve'");
    expect(def).toContain("'delivery_rider_approve'");
    expect(def).toContain("'delivery_rider_adjust'");
    expect(def).toContain("'delivery_setting_change'");
    const trig = await q(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'pool\\_%' ORDER BY 1`);
    expect(trig.map(t => t.tgname)).toEqual(['pool_accounts_guard', 'pool_documents_guard', 'pool_earnings_frozen', 'pool_phone_change_mark', 'pool_terms_frozen']);
  });

  it('ships off: no terms, the switch is off, so RIDER JOIN and the desk get not_open', async () => {
    expect((await one('SELECT count(*)::int AS n FROM rider_terms')).n).toBe(0);
    expect(await svc('svc_wdr_start', ['2348000000002', 'whatsapp', null])).toEqual({ refused: 'not_open' });
    expect(await svc('svc_wdr_start', ['2348000000002', 'desk', ADMIN])).toEqual({ refused: 'not_open' });
    expect(await svc('svc_wdr_whatsapp_state', ['2348000000002'])).toEqual({ open: false });
    expect((await one(`SELECT count(*)::int AS n FROM riders WHERE phone = '2348000000002'`)).n).toBe(0);
  });
});

describe('rider terms', () => {
  it('need a recorded Owner OK and a step-up bound to the exact text; are append-only', async () => {
    const wrong = await stepUp('delivery_setting_change', 'rider_terms', riderTermsStepUpParams(TERMS + ' changed', OWNER_OK));
    await expect(svc('svc_wdr_publish_terms', [ADMIN, SESSION, TERMS, OWNER_OK, wrong])).rejects.toThrow(/step_up/);
    await expect(publishTerms(TERMS, 'short')).rejects.toThrow(/owner_ok_required/);
    expect(await publishTerms()).toEqual({ version: 1 });
    await expect(q(`UPDATE rider_terms SET body = body || ' x'`)).rejects.toThrow(/never changed or deleted/);
    await expect(q(`DELETE FROM rider_terms`)).rejects.toThrow(/never changed or deleted/);
    // Still closed while the platform switch is off.
    expect(await svc('svc_wdr_start', ['2348000000003', 'whatsapp', null])).toEqual({ refused: 'not_open' });
    await setSetting('waaiio_delivery_enabled', true, 'G-PILOT test run', OWNER_OK);
    expect((await svc('svc_wdr_whatsapp_state', ['2348000000003'])).open).toBe(true);
  });
});

describe('sign-up (AT-23, WD-F46)', () => {
  it('RIDER JOIN makes the rider and one application; a second RIDER JOIN resumes it', async () => {
    const phone = newPhone();
    const a = await svc('svc_wdr_start', [phone, 'whatsapp', null]);
    expect(a.resumed).toBe(false);
    expect(a.application).toMatchObject({ status: 'in_progress', channel: 'whatsapp', step: null });
    expect(a.application.missing.slice(0, 3)).toEqual(['full_name', 'date_of_birth', 'city']);
    expect(a.application).not.toHaveProperty('id_number_hmac');
    const b = await svc('svc_wdr_start', [phone, 'whatsapp', null]);
    expect(b).toMatchObject({ resumed: true, application: { id: a.application.id } });
    expect((await one('SELECT count(*)::int AS n FROM rider_applications WHERE rider_id = $1', [a.application.rider_id])).n).toBe(1);
    await expect(q(`INSERT INTO rider_applications (rider_id, channel) VALUES ($1, 'whatsapp')`, [a.application.rider_id])).rejects.toThrow(/rider_applications_one_open/);
    expect(await svc('svc_wdr_start', [phone, 'desk', null])).toEqual({ refused: 'invalid_request' });
    expect(await svc('svc_wdr_start', ['+234', 'whatsapp', null])).toEqual({ refused: 'invalid_request' });
  });

  it('checks each answer: name, 18+ (min_rider_age), city, vehicle, plate, ID numbers as last 4 + HMAC, emergency phone', async () => {
    const phone = newPhone();
    const app = (await svc('svc_wdr_start', [phone, 'whatsapp', null])).application.id;
    expect(await ans(app, phone, 'full_name', 'Ada')).toEqual({ refused: 'invalid_value' });
    expect((await ans(app, phone, 'full_name', '  Ada   Obi ')).application.full_name).toBe('Ada Obi');
    expect(await ans(app, phone, 'date_of_birth', 'not a date')).toEqual({ refused: 'invalid_value' });
    const young = new Date(); young.setFullYear(young.getFullYear() - 17);
    expect(await ans(app, phone, 'date_of_birth', young.toISOString().slice(0, 10))).toEqual({ refused: 'too_young', min_age: 18 });
    expect(await ans(app, phone, 'city', randomUUID())).toEqual({ refused: 'invalid_value' });
    expect(await ans(app, phone, 'vehicle_type', 'lorry')).toEqual({ refused: 'invalid_value' });
    expect((await ans(app, phone, 'plate_number', ' lsr  123 ab ')).application.plate_number).toBe('LSR 123 AB');
    expect(await ans(app, phone, 'plate_number', 'LSR_123')).toEqual({ refused: 'invalid_value' });
    expect(await ans(app, phone, 'id_number', masked('nin', '12345678901'))).toEqual({ refused: 'invalid_value' }); // no ID type yet
    await ans(app, phone, 'id_type', 'nin');
    expect(await ans(app, phone, 'id_number', { last4: '8901', hmac: '12345678901' })).toEqual({ refused: 'invalid_value' });
    const saved = (await ans(app, phone, 'id_number', masked('nin', '12345678901'))).application;
    expect(saved).toMatchObject({ id_type: 'nin', id_number_last4: '8901', nin_last4: '8901' });
    const row = await one('SELECT id_number_hmac, nin_hmac FROM rider_applications WHERE id = $1', [app]);
    expect(row.id_number_hmac).toBe(row.nin_hmac);
    expect(JSON.stringify(row)).not.toContain('12345678901');
    expect(await ans(app, phone, 'emergency_phone', phone)).toEqual({ refused: 'invalid_value' });
    expect(await ans(app, phone, 'nonsense', 'x')).toEqual({ refused: 'unknown_field' });
    expect(await ans(app, newPhone(), 'full_name', 'Someone Else').catch(e => String(e))).toMatch(/not_found/);
  });

  it('orientation and terms are the rider\'s own (WhatsApp only); 4 of 5 is not a pass; old terms are refused', async () => {
    const phone = newPhone();
    const app = (await svc('svc_wdr_start', [phone, 'desk', ADMIN])).application.id;
    expect(await ans(app, null, 'orientation', 5, ADMIN)).toEqual({ refused: 'rider_only' });
    expect(await ans(app, null, 'terms', 1, ADMIN)).toEqual({ refused: 'rider_only' });
    expect((await ans(app, phone, 'orientation', 4)).application).toMatchObject({ orientation_score: 4, orientation_passed: false });
    expect((await ans(app, phone, 'orientation', 5)).application).toMatchObject({ orientation_score: 5, orientation_passed: true });
    expect(await ans(app, phone, 'terms', 0)).toEqual({ refused: 'terms_outdated' });
    expect((await ans(app, phone, 'terms', 1)).application.terms_version).toBe(1);
  });

  it('documents: path under the rider, JPEG/PNG ≤ 5 MB, a newer photo replaces the older; rows only move forward', async () => {
    const phone = newPhone();
    const a = (await svc('svc_wdr_start', [phone, 'whatsapp', null])).application;
    expect(await svc('svc_wdr_add_document', [a.id, phone, null, 'selfie', `${randomUUID()}/${randomUUID()}.jpg`, 'image/jpeg', 10, hex('a')]))
      .toEqual({ refused: 'invalid_path' });
    expect(await svc('svc_wdr_add_document', [a.id, phone, null, 'passport', `${a.rider_id}/${randomUUID()}.jpg`, 'image/jpeg', 10, hex('a')]))
      .toEqual({ refused: 'invalid_kind' });
    await expect(svc('svc_wdr_add_document', [a.id, phone, null, 'selfie', `${a.rider_id}/${randomUUID()}.gif`, 'image/gif', 10, hex('a')]))
      .rejects.toThrow(/check constraint/);
    await expect(svc('svc_wdr_add_document', [a.id, phone, null, 'selfie', `${a.rider_id}/${randomUUID()}.jpg`, 'image/jpeg', 5242881, hex('a')]))
      .rejects.toThrow(/check constraint/);
    const first = await doc(a.id, a.rider_id, phone, 'selfie');
    const second = await doc(a.id, a.rider_id, phone, 'selfie');
    const rows = await q('SELECT id, superseded_at IS NOT NULL AS old FROM rider_documents WHERE application_id = $1 ORDER BY uploaded_at, old DESC', [a.id]);
    expect(rows.find(r => r.id === first.id)?.old).toBe(true);
    expect(rows.find(r => r.id === second.id)?.old).toBe(false);
    await expect(q(`UPDATE rider_documents SET storage_path = storage_path WHERE id = $1`, [second.id])).resolves.toBeDefined();
    await expect(q(`UPDATE rider_documents SET kind = 'licence' WHERE id = $1`, [second.id])).rejects.toThrow(/cannot be edited/);
    await expect(q(`UPDATE rider_documents SET superseded_at = now() WHERE id = $1`, [first.id])).rejects.toThrow(/cannot be edited/);
    await expect(q(`DELETE FROM rider_documents WHERE id = $1`, [second.id])).rejects.toThrow(/never deleted/);
    // Another rider's number can't add to this application.
    await expect(svc('svc_wdr_add_document', [a.id, newPhone(), null, 'selfie', `${a.rider_id}/${randomUUID()}.jpg`, 'image/jpeg', 10, hex('b')]))
      .rejects.toThrow(/not_found/);
  });

  it('submit is refused while anything is missing, and lists it; the full WhatsApp sign-up submits and marks the rider applied', async () => {
    const s = await signUp({ submit: false, idType: 'voters_card', idNumber: '90F5B1234567890123A', lasrra: true });
    await q(`UPDATE rider_documents SET superseded_at = now() WHERE application_id = $1 AND kind = 'lasrra'`, [s.app]);
    expect(await svc('svc_wdr_submit', [s.app, s.phone])).toEqual({ refused: 'incomplete', missing: ['lasrra'] });
    await doc(s.app, s.rider, s.phone, 'lasrra');
    expect(await svc('svc_wdr_submit', [s.app, null])).toEqual({ refused: 'rider_only' });
    expect(await svc('svc_wdr_submit', [s.app, s.phone])).toEqual({ status: 'submitted' });
    expect((await one('SELECT status, city_id FROM rider_pool_members WHERE rider_id = $1', [s.rider]))).toEqual({ status: 'applied', city_id: LAGOS });
    // Nothing can be changed once submitted.
    await expect(ans(s.app, s.phone, 'full_name', 'Other Name')).rejects.toThrow(/not_open/);
    expect((await svc('svc_wdr_whatsapp_state', [s.phone])).application.status).toBe('submitted');
  });

  it('desk sign-up: an admin fills the details and documents; the rider finishes orientation and terms on WhatsApp', async () => {
    const phone = newPhone();
    const a = (await svc('svc_wdr_start', [phone, 'desk', ADMIN])).application;
    for (const [f, v] of [['full_name', 'Ada Obi'], ['date_of_birth', '1990-01-01'], ['city', LAGOS], ['vehicle_type', 'car'],
      ['plate_number', 'KJA 1 AB'], ['id_type', 'nin'], ['id_number', masked('nin', '22345678901')], ['lasrra_held', false],
      ['lasdri_held', false], ['emergency_name', 'Chidi'], ['emergency_phone', '2348099999998']] as const) {
      expect((await ans(a.id, null, f, v, ADMIN)).refused).toBeUndefined();
    }
    for (const k of ALL_DOCS) await doc(a.id, a.rider_id, null, k, ADMIN);
    await bank(a.id, null, '2234567890', 'pass', ADMIN);
    // The account the desk entered waits for the rider's own YES on WhatsApp.
    expect((await svc('svc_wdr_whatsapp_state', [phone])).application.missing).toEqual(['bank_confirm', 'orientation', 'terms']);
    expect((await one(`SELECT uploaded_via, uploaded_by_admin FROM rider_documents WHERE application_id = $1 LIMIT 1`, [a.id])))
      .toEqual({ uploaded_via: 'desk', uploaded_by_admin: ADMIN });
    expect((await one(`SELECT count(*)::int AS n FROM admin_audit_logs WHERE action = 'waaiio_delivery_rider_desk_signup' AND entity_id = $1`, [a.id])).n).toBe(1);
    // RIDER JOIN resumes the desk application.
    const resumed = await svc('svc_wdr_start', [phone, 'whatsapp', null]);
    expect(resumed.resumed).toBe(true);
    expect(resumed.application.pending_account).toEqual({ bank_name: 'GTBank', account_last4: '7890' });
    await ans(a.id, phone, 'bank_confirm', true);
    await ans(a.id, phone, 'orientation', 5);
    await ans(a.id, phone, 'terms', 1);
    expect(await svc('svc_wdr_submit', [a.id, phone])).toEqual({ status: 'submitted' });
  });

  it('CANCEL withdraws an open sign-up; its pending bank account is cancelled', async () => {
    const s = await signUp({ submit: false });
    expect(await svc('svc_wdr_withdraw', [s.app, s.phone])).toEqual({ status: 'withdrawn' });
    expect((await one('SELECT status FROM rider_payout_accounts WHERE application_id = $1', [s.app])).status).toBe('cancelled');
    expect(await svc('svc_wdr_withdraw', [s.app, s.phone])).toEqual({ refused: 'not_open' });
    expect((await svc('svc_wdr_start', [s.phone, 'whatsapp', null])).resumed).toBe(false);
  });
});

describe('approval (OL-T4, OL6, AT-23)', () => {
  it('no approval without the admin NIN photo check; a no-match needs a reason; the check needs the NIN photo', async () => {
    const s = await signUp();
    await expect(decide(s.app, 'approve')).rejects.toThrow(/nin_not_checked/);
    await expect(svc('svc_wdr_nin_check', [ADMIN, s.app, 'no_match', 'bad'])).rejects.toThrow(/reason_required/);
    expect(await svc('svc_wdr_nin_check', [ADMIN, s.app, 'no_match', 'Photo on NIN slip is not the selfie'])).toEqual({ nin_check: 'no_match' });
    await expect(decide(s.app, 'approve')).rejects.toThrow(/nin_not_checked/);
    await q(`UPDATE rider_documents SET superseded_at = now() WHERE application_id = $1 AND kind = 'nin_photo'`, [s.app]);
    await expect(ninOk(s.app)).rejects.toThrow(/nin_photo_missing/);
    await expect(decide(s.app, 'approve')).rejects.toThrow(/incomplete \(nin_photo\)/);
  });

  it('no approval without the licence, each vehicle paper, the orientation pass or the current terms', async () => {
    for (const k of ['licence', 'vehicle_licence', 'proof_of_ownership', 'roadworthiness', 'insurance', 'selfie']) {
      const s = await signUp();
      await ninOk(s.app);
      await q(`UPDATE rider_documents SET superseded_at = now() WHERE application_id = $1 AND kind = $2`, [s.app, k]);
      await expect(decide(s.app, 'approve'), k).rejects.toThrow(new RegExp(`incomplete \\(${k}\\)`));
    }
    const s = await signUp();
    await ninOk(s.app);
    await q(`UPDATE rider_applications SET orientation_passed_at = NULL, orientation_score = 4 WHERE id = $1`, [s.app]);
    await expect(decide(s.app, 'approve')).rejects.toThrow(/incomplete \(orientation\)/);
    const t = await signUp();
    await ninOk(t.app);
    await publishTerms(TERMS + ' Version two.');
    await expect(decide(t.app, 'approve')).rejects.toThrow(/incomplete \(terms\)/);
    // Riders now agree to version 2.
  });

  it('18+ is checked again at approval against min_rider_age', async () => {
    const dob = new Date(); dob.setFullYear(dob.getFullYear() - 19);
    const s = await signUp({ dob: dob.toISOString().slice(0, 10) });
    await ninOk(s.app);
    await setSetting('min_rider_age', 21, 'tighten for the test');
    await expect(decide(s.app, 'approve')).rejects.toThrow(/too_young/);
    await setSetting('min_rider_age', 18, 'back to the Owner age', OWNER_OK);
    expect(await decide(s.app, 'approve')).toEqual({ status: 'approved', rider_id: s.rider });
  });

  it('a bank name mismatch goes to admin review: approval needs an override reason, which is kept and audited', async () => {
    const s = await signUp({ match: 'mismatch' });
    await ninOk(s.app);
    await expect(decide(s.app, 'approve')).rejects.toThrow(/name_override_required/);
    await expect(decide(s.app, 'approve', null, 'short')).rejects.toThrow(/name_override_required/);
    expect(await decide(s.app, 'approve', null, 'Bank lists maiden name; checked marriage certificate')).toMatchObject({ status: 'approved' });
    expect(await one('SELECT name_override_reason FROM rider_applications WHERE id = $1', [s.app]))
      .toEqual({ name_override_reason: 'Bank lists maiden name; checked marriage certificate' });
    expect((await svc('svc_wdr_payout_account', [s.rider]))).toMatchObject({ status: 'active', payable: true, account_last4: expect.any(String) });
    const audit = await one(`SELECT details FROM admin_audit_logs WHERE action = 'waaiio_delivery_rider_approve' AND entity_id = $1`, [s.app]);
    expect(audit.details).toMatchObject({ admin_id: ADMIN, name_override_reason: 'Bank lists maiden name; checked marriage certificate' });
  });

  it('AT-27f/AT-23: the same NIN or bank account on another rider is found by the keyed HMAC; an approved one blocks approval', async () => {
    const first = await approved();
    const dup = await signUp({ nin: first.nin });
    const flags = await q(`SELECT public.svc_wdr_duplicates($1) AS d`, [dup.app]);
    expect(flags[0].d).toEqual(expect.arrayContaining([
      { rider_id: first.rider, what: 'id_number', member_status: 'approved' },
      { rider_id: first.rider, what: 'nin', member_status: 'approved' }]));
    await ninOk(dup.app);
    await expect(decide(dup.app, 'approve')).rejects.toThrow(/duplicate_identity/);
    const acct = String(3000000000 + phoneSerial);
    const a = await signUp({ acct });
    const b = await signUp({ acct });
    expect((await q(`SELECT public.svc_wdr_duplicates($1) AS d`, [b.app]))[0].d).toEqual([{ rider_id: a.rider, what: 'bank_account', member_status: 'applied' }]);
    // Only flagged while the other is merely applied; the desk decides.
    await ninOk(b.app);
    expect(await decide(b.app, 'approve')).toMatchObject({ status: 'approved' });
    await ninOk(a.app);
    await expect(decide(a.app, 'approve')).rejects.toThrow(/duplicate_identity/);
    // A rider whose number is a shop's number is flagged (self-dealing, FR3).
    const shopPhone = newPhone();
    const owner = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m605.test`]);
    await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m605.test`]);
    await asRole('service_role', `INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier)
      VALUES (gen_random_uuid(), 'm605 shop', $3, $1, 'NG', '1 Road', 'Lagos', $2, 'active', 'growth')`, [owner, `+${shopPhone}`, `m605-${owner}`]);
    const self = await signUp({ phone: shopPhone });
    expect((await q(`SELECT public.svc_wdr_duplicates($1) AS d`, [self.app]))[0].d).toEqual([{ rider_id: null, what: 'shop_phone', member_status: null }]);
  });

  it('reject (reason) and ask for more (reason + items to redo); the rider sends just those again', async () => {
    const r = await signUp();
    await expect(decide(r.app, 'reject', 'no')).rejects.toThrow(/reason_required/);
    expect(await decide(r.app, 'reject', 'Licence photo shows a different person')).toMatchObject({ status: 'rejected' });
    expect(await one('SELECT status FROM rider_pool_members WHERE rider_id = $1', [r.rider])).toEqual({ status: 'none' });
    expect((await one('SELECT status FROM rider_payout_accounts WHERE application_id = $1', [r.app])).status).toBe('rejected');
    expect(await svc('svc_wdr_start', [r.phone, 'whatsapp', null])).toMatchObject({ resumed: false });

    const m = await signUp();
    await ninOk(m.app);
    await expect(decide(m.app, 'more_info', 'Please send a clearer selfie')).rejects.toThrow(/redo_required/);
    await expect(decide(m.app, 'more_info', 'Please send a clearer selfie', null, ['passport'])).rejects.toThrow(/redo_required/);
    expect(await decide(m.app, 'more_info', 'Please send a clearer selfie and your plate', null, ['selfie', 'plate_number']))
      .toMatchObject({ status: 'more_info' });
    const state = await svc('svc_wdr_whatsapp_state', [m.phone]);
    expect(state.application).toMatchObject({ status: 'more_info', decision_reason: 'Please send a clearer selfie and your plate',
      missing: ['plate_number', 'selfie'] });
    expect(await one('SELECT nin_check FROM rider_applications WHERE id = $1', [m.app])).toEqual({ nin_check: null });
    await ans(m.app, m.phone, 'plate_number', 'LSR 999 ZZ');
    await doc(m.app, m.rider, m.phone, 'selfie');
    expect(await svc('svc_wdr_submit', [m.app, m.phone])).toEqual({ status: 'submitted' });
    await ninOk(m.app);
    expect(await decide(m.app, 'approve')).toMatchObject({ status: 'approved' });
  });

  it('AT-23: only an approved pool member is offerable; pause, suspend and remove need a reason; removed is final', async () => {
    const s = await signUp();
    const offerable = async () => (await one('SELECT private.wdr_pool_rider_offerable($1) AS o', [s.rider])).o;
    expect(await offerable()).toBe(false);
    await ninOk(s.app);
    await decide(s.app, 'approve');
    expect(await offerable()).toBe(true);
    expect(await svc('svc_wdr_whatsapp_state', [s.phone])).toMatchObject({ member_status: 'approved', member_name: 'Ada Obi' });
    expect(await svc('svc_wdr_start', [s.phone, 'whatsapp', null])).toEqual({ refused: 'already_member', status: 'approved' });
    await expect(svc('svc_wdr_set_status', [ADMIN, s.rider, 'paused', 'x'])).rejects.toThrow(/reason_required/);
    for (const [to, can] of [['paused', false], ['approved', true], ['suspended', false]] as const) {
      expect(await svc('svc_wdr_set_status', [ADMIN, s.rider, to, 'Desk review of a complaint'])).toMatchObject({ status: to });
      expect(await offerable(), to).toBe(can);
    }
    expect(await svc('svc_wdr_set_status', [ADMIN, s.rider, 'removed', 'Kept goods after a refused delivery'])).toMatchObject({ status: 'removed' });
    await expect(svc('svc_wdr_set_status', [ADMIN, s.rider, 'approved', 'Desk review of a complaint'])).rejects.toThrow(/not_allowed/);
    expect(await svc('svc_wdr_start', [s.phone, 'whatsapp', null])).toEqual({ refused: 'removed' });
    expect((await one(`SELECT count(*)::int AS n FROM admin_audit_logs WHERE action = 'waaiio_delivery_rider_status' AND entity_id = $1`, [s.rider])).n).toBe(4);
  });
});

describe('documents (AT-24, WD-F48)', () => {
  it('an admin view is audited every time and returns only the private path; a deleted document cannot be viewed', async () => {
    const s = await signUp();
    const d = await one(`SELECT id, storage_path FROM rider_documents WHERE application_id = $1 AND kind = 'selfie'`, [s.app]);
    expect(await svc('svc_wdr_document_for_view', [ADMIN, d.id])).toEqual({ storage_path: d.storage_path, content_type: 'image/jpeg', kind: 'selfie' });
    await svc('svc_wdr_document_for_view', [ADMIN2, d.id]);
    const views = await q(`SELECT actor_id, details->>'kind' AS kind FROM admin_audit_logs WHERE action = 'waaiio_delivery_rider_document_view' AND entity_id = $1 ORDER BY created_at`, [d.id]);
    expect(views).toEqual([{ actor_id: ADMIN, kind: 'selfie' }, { actor_id: ADMIN2, kind: 'selfie' }]);
    await svc('svc_wdr_document_deleted', [d.id]);
    await expect(svc('svc_wdr_document_for_view', [ADMIN, d.id])).rejects.toThrow(/not_found/);
    // A signed-in user sees no rider file (no policy reaches the bucket; some storage versions deny the table outright).
    expect(await asRole('authenticated', `SELECT * FROM storage.objects WHERE bucket_id = 'rider-documents'`).catch(e => String(e)))
      .toSatisfy((r: unknown) => (Array.isArray(r) && r.length === 0) || /permission denied/.test(String(r)));
  });

  it('retention: 30 days after a rejection or abandoned sign-up, 12 months after removal; superseded photos after 30 days', async () => {
    const rej = await signUp();
    await decide(rej.app, 'reject', 'Documents do not match the rider');
    const removed = await approved();
    await svc('svc_wdr_set_status', [ADMIN, removed.rider, 'removed', 'Left Waaiio Delivery by request']);
    const live = await approved();
    const abandoned = await signUp({ submit: false });
    const due = async () => (await svc('svc_wdr_documents_due', [500])).map((x: any) => x.id) as string[];
    const idsOf = async (app: string) => (await q('SELECT id FROM rider_documents WHERE application_id = $1 AND deleted_at IS NULL', [app])).map(r => r.id);
    const before = await due();
    for (const app of [rej.app, removed.app, live.app, abandoned.app]) for (const id of await idsOf(app)) expect(before).not.toContain(id);
    await q(`UPDATE rider_applications SET decided_at = now() - interval '31 days' WHERE id = $1`, [rej.app]);
    await q(`UPDATE rider_applications SET updated_at = now() - interval '31 days' WHERE id = $1`, [abandoned.app]);
    await q(`UPDATE rider_pool_members SET status_at = now() - interval '11 months' WHERE rider_id = $1`, [removed.rider]);
    let now = await due();
    for (const id of await idsOf(rej.app)) expect(now).toContain(id);
    for (const id of await idsOf(abandoned.app)) expect(now).toContain(id);
    for (const id of [...await idsOf(removed.app), ...await idsOf(live.app)]) expect(now).not.toContain(id);
    await q(`UPDATE rider_pool_members SET status_at = now() - interval '13 months' WHERE rider_id = $1`, [removed.rider]);
    now = await due();
    for (const id of await idsOf(removed.app)) expect(now).toContain(id);
    for (const id of await idsOf(abandoned.app)) await svc('svc_wdr_document_deleted', [id]);
    expect(await one('SELECT status FROM rider_applications WHERE id = $1', [abandoned.app])).toEqual({ status: 'withdrawn' });
    expect(await svc('svc_wdr_documents_due', [0])).toHaveLength(Math.min(1, now.length));
  });
});

describe('bank account changes (AT-27, WD-F56)', () => {
  const change = (phone: string, n: string, match: 'pass' | 'mismatch' = 'pass') =>
    svc('svc_wdr_bank_change_start', [phone, '044', 'Access Bank', n.slice(-4), hex(`bank:${n}`), 'ADA OBI', match, `RCP_${n}`]);
  async function decideChange(id: string, decision: 'approve' | 'reject', reason = 'Rider confirmed by phone call', admin = ADMIN, params?: Record<string, unknown>) {
    const step = await stepUp('delivery_rider_bank_approve', id, params ?? bankDecisionStepUpParams(decision, reason), admin);
    return svc('svc_wdr_bank_change_decide', [admin, SESSION, id, decision, reason, step]);
  }

  it('only members; the new name must match the ID; the same account is refused; the rider must reply YES within 24 hours', async () => {
    const applicant = await signUp();
    expect(await change(applicant.phone, '4000000001')).toEqual({ refused: 'not_member' });
    const s = await approved({ acct: '4000000002' });
    expect(await change(s.phone, '4000000003', 'mismatch')).toEqual({ refused: 'name_mismatch' });
    expect(await svc('svc_wdr_bank_change_start', [s.phone, '058', 'GTBank', '0002', hex('bank:4000000002'), 'ADA OBI', 'pass', 'RCP_x1234'])).toEqual({ refused: 'same_account' });
    const c = await change(s.phone, '4000000004');
    expect(c).toMatchObject({ status: 'awaiting_rider' });
    expect((await svc('svc_wdr_whatsapp_state', [s.phone])).bank_change).toEqual({ id: c.id, bank_name: 'Access Bank', account_last4: '0004' });
    // An admin can't approve before the rider's YES.
    await expect(decideChange(c.id, 'approve')).rejects.toThrow(/not_waiting/);
    expect(await svc('svc_wdr_bank_change_reply', [s.phone, false])).toEqual({ status: 'cancelled', id: c.id });
    expect(await svc('svc_wdr_bank_change_reply', [s.phone, true])).toEqual({ refused: 'nothing_waiting' });
    const late = await change(s.phone, '4000000005');
    await q(`ALTER TABLE rider_payout_accounts DISABLE TRIGGER pool_accounts_guard`);
    await q(`UPDATE rider_payout_accounts SET created_at = now() - interval '25 hours' WHERE id = $1`, [late.id]);
    await q(`ALTER TABLE rider_payout_accounts ENABLE TRIGGER pool_accounts_guard`);
    expect(await svc('svc_wdr_bank_change_reply', [s.phone, true])).toEqual({ refused: 'expired' });
  });

  it('YES → admin approval with a step-up bound to the decision → 48 h hold; pay waits, then goes to the new account', async () => {
    const s = await approved({ acct: '5000000001' });
    const oldAcct = await svc('svc_wdr_payout_account', [s.rider]);
    const c = await change(s.phone, '5000000002');
    expect(await svc('svc_wdr_bank_change_reply', [s.phone, true])).toEqual({ status: 'awaiting_admin', id: c.id });
    await expect(decideChange(c.id, 'approve', 'Rider confirmed by phone call', ADMIN, bankDecisionStepUpParams('reject', 'Rider confirmed by phone call')))
      .rejects.toThrow(/step_up/);
    await expect(decideChange(c.id, 'approve', 'short')).rejects.toThrow(/reason_required/);
    const before = Date.now();
    const r = await decideChange(c.id, 'approve');
    expect(r.status).toBe('on_hold');
    const holdMs = new Date(r.hold_until).getTime() - before;
    expect(holdMs).toBeGreaterThan(47.9 * 3600e3);
    expect(holdMs).toBeLessThan(48.1 * 3600e3);
    expect(await one('SELECT status FROM rider_payout_accounts WHERE id = $1', [oldAcct.id])).toEqual({ status: 'replaced' });
    expect(await svc('svc_wdr_payout_account', [s.rider])).toMatchObject({ id: c.id, status: 'on_hold', payable: false, account_last4: '0002' });
    await q(`UPDATE rider_payout_accounts SET hold_until = now() - interval '1 second' WHERE id = $1`, [c.id]);
    expect(await svc('svc_wdr_payout_account', [s.rider])).toMatchObject({ id: c.id, status: 'active', payable: true });
    const audit = await one(`SELECT details FROM admin_audit_logs WHERE action = 'waaiio_delivery_rider_bank_approve' AND entity_id = $1`, [c.id]);
    expect(audit.details).toMatchObject({ rider_id: s.rider, reason: 'Rider confirmed by phone call', admin_id: ADMIN });
    await expect(q(`UPDATE rider_payout_accounts SET recipient_code = 'RCP_other1' WHERE id = $1`, [c.id])).rejects.toThrow(/cannot be edited/);
    await expect(q(`DELETE FROM rider_payout_accounts WHERE id = $1`, [c.id])).rejects.toThrow(/never deleted/);
  });

  it('reject keeps the old account; a phone number change locks bank changes for 7 days', async () => {
    const s = await approved({ acct: '6000000001' });
    const c = await change(s.phone, '6000000002');
    await svc('svc_wdr_bank_change_reply', [s.phone, true]);
    expect(await decideChange(c.id, 'reject', 'Rider did not answer the phone check')).toMatchObject({ status: 'rejected' });
    expect(await svc('svc_wdr_payout_account', [s.rider])).toMatchObject({ status: 'active', account_last4: '0001' });
    const pending = await change(s.phone, '6000000003');
    await svc('svc_wdr_bank_change_reply', [s.phone, true]);
    const newPhoneNo = newPhone();
    await q('UPDATE riders SET phone = $1 WHERE id = $2', [newPhoneNo, s.rider]);
    await expect(decideChange(pending.id, 'approve')).rejects.toThrow(/phone_change_lock/);
    expect(await change(newPhoneNo, '6000000004')).toEqual({ refused: 'phone_change_lock' });
    await q(`UPDATE rider_pool_members SET phone_changed_at = now() - interval '8 days' WHERE rider_id = $1`, [s.rider]);
    expect(await change(newPhoneNo, '6000000005')).toMatchObject({ status: 'awaiting_rider' });
  });

  it('the member BANK step lives 30 minutes and only for approved or paused members', async () => {
    const s = await approved();
    expect(await svc('svc_wdr_member_step', [s.phone, 'bank_name', '{}'])).toEqual({ step: 'bank_name' });
    expect((await svc('svc_wdr_whatsapp_state', [s.phone])).member_step).toEqual({ step: 'bank_name', data: {} });
    await q(`UPDATE rider_pool_members SET step_at = now() - interval '31 minutes' WHERE rider_id = $1`, [s.rider]);
    expect((await svc('svc_wdr_whatsapp_state', [s.phone])).member_step).toBeNull();
    const applicant = await signUp();
    expect(await svc('svc_wdr_member_step', [applicant.phone, 'bank_name', '{}'])).toEqual({ refused: 'not_member' });
  });
});

describe('earnings ledger (AT-27e, WD-M11)', () => {
  /** PR-5 adds 'pool_order' to delivery_jobs.source; here it is simulated inside a transaction that is rolled back. */
  async function inPoolJobTx(fn: (c: pg.PoolClient, job: string, rider: string, other: string) => Promise<void>) {
    const s = await approved();
    const other = await approved();
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`ALTER TABLE delivery_jobs DROP CONSTRAINT delivery_jobs_source_check`);
      await c.query(`ALTER TABLE delivery_jobs ADD CONSTRAINT delivery_jobs_source_check CHECK (source IN ('shop_order', 'pool_order'))`);
      const owner = randomUUID(), biz = randomUUID(), order = randomUUID();
      await c.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m605.test`]);
      await c.query(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m605.test`]);
      await c.query('SET LOCAL ROLE service_role'); // businesses are created by the server (M508)
      await c.query(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier)
        VALUES ($1, 'm605 shop', $3, $2, 'NG', '1 Road', 'Lagos', '+2348011111111', 'active', 'growth')`, [biz, owner, `m605-${biz}`]);
      await c.query('RESET ROLE');
      await c.query(`INSERT INTO orders (id, business_id, user_id, reference_code, status, total_amount) VALUES ($1, $2, $3, $4, 'pending', 1000)`, [order, biz, owner, `OR-${order.slice(0, 8)}`]);
      const job = (await c.query(`INSERT INTO delivery_jobs (business_id, order_id, source, status, rider_id) VALUES ($1, $2, 'pool_order', 'delivered', $3) RETURNING id`,
        [biz, order, s.rider])).rows[0].id;
      await fn(c, job, s.rider, other.rider);
    } finally { await c.query('ROLLBACK'); c.release(); }
  }
  const call = async (c: pg.PoolClient, fn: string, args: unknown[]) => {
    await c.query('SAVEPOINT sp');
    try {
      await c.query('SET LOCAL ROLE service_role');
      const r = (await c.query(`SELECT public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, args)).rows[0].r;
      await c.query('RESET ROLE');
      await c.query('RELEASE SAVEPOINT sp');
      return r;
    } catch (e) { await c.query('ROLLBACK TO SAVEPOINT sp'); await c.query('RESET ROLE'); throw e; }
  };

  it('a job and a cancel_trip row per job, a replay returns the same row, a different replay is refused; only the job\'s pool rider', async () => {
    await inPoolJobTx(async (c, job, rider, other) => {
      await expect(call(c, 'svc_wdr_record_earning', [other, job, 'job', 280000])).rejects.toThrow(/not_jobs_rider/);
      const first = await call(c, 'svc_wdr_record_earning', [rider, job, 'job', 280000]);
      expect(first.replayed).toBe(false);
      expect(await call(c, 'svc_wdr_record_earning', [rider, job, 'job', 280000])).toEqual({ id: first.id, replayed: true });
      await expect(call(c, 'svc_wdr_record_earning', [rider, job, 'job', 290000])).rejects.toThrow(/conflicting_replay/);
      expect((await call(c, 'svc_wdr_record_earning', [rider, job, 'cancel_trip', 30000])).replayed).toBe(false);
      await expect(call(c, 'svc_wdr_record_earning', [rider, job, 'adjustment', 100])).rejects.toThrow(/invalid_request/);
      const rows = (await c.query(`SELECT kind, amount_minor, currency FROM rider_earnings WHERE job_id = $1 ORDER BY kind`, [job])).rows;
      expect(rows).toEqual([{ kind: 'cancel_trip', amount_minor: 30000, currency: 'NGN' }, { kind: 'job', amount_minor: 280000, currency: 'NGN' }]);
      await c.query('SAVEPOINT raw');
      await expect(c.query(`INSERT INTO rider_earnings (rider_id, job_id, amount_minor, currency, kind) VALUES ($1, $2, 1, 'NGN', 'job')`, [rider, job]))
        .rejects.toThrow(/rider_earnings_one_per_job_kind/);
      await c.query('ROLLBACK TO SAVEPOINT raw');
      await expect(c.query(`UPDATE rider_earnings SET amount_minor = 1 WHERE job_id = $1`, [job])).rejects.toThrow(/never changed or deleted/);
      await c.query('ROLLBACK TO SAVEPOINT raw');
      await expect(c.query(`DELETE FROM rider_earnings WHERE job_id = $1`, [job])).rejects.toThrow(/never changed or deleted/);
      await c.query('ROLLBACK TO SAVEPOINT raw');
    });
  });

  it('adjustments: reason, own idempotency key, step-up bound to the amount; never below zero; any number per job', async () => {
    await inPoolJobTx(async (c, job, rider) => {
      const e = await call(c, 'svc_wdr_record_earning', [rider, job, 'job', 280000]);
      const adjust = async (amount: number, key: string, reason = 'Extra wait at pickup agreed by desk', params?: Record<string, unknown>) => {
        const id = randomUUID();
        await c.query(`INSERT INTO admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
          VALUES ($1, $2, $3, 'delivery_rider_adjust', $4, $5, now())`,
        [id, ADMIN, SESSION, e.id, createHash('sha256').update(stableStringify(params ?? adjustStepUpParams(amount, key, reason)), 'utf8').digest('hex')]);
        return call(c, 'svc_wdr_adjust_earning', [ADMIN, SESSION, e.id, amount, reason, key, id]);
      };
      await expect(adjust(50000, 'adj-key-0001', 'Extra wait at pickup agreed by desk', adjustStepUpParams(60000, 'adj-key-0001', 'Extra wait at pickup agreed by desk')))
        .rejects.toThrow(/step_up/);
      await expect(adjust(50000, 'adj-key-0001', 'short')).rejects.toThrow(/reason_required/);
      const a1 = await adjust(50000, 'adj-key-0001');
      expect(a1.replayed).toBe(false);
      expect(await adjust(50000, 'adj-key-0001')).toEqual({ id: a1.id, replayed: true });
      await expect(adjust(40000, 'adj-key-0001')).rejects.toThrow(/conflicting_replay/);
      expect((await adjust(-100000, 'adj-key-0002')).replayed).toBe(false);
      await expect(adjust(-230001, 'adj-key-0003')).rejects.toThrow(/below_zero/);
      const rows = (await c.query(`SELECT kind, amount_minor, corrects_earning_id FROM rider_earnings WHERE job_id = $1 AND kind = 'adjustment' ORDER BY created_at, amount_minor DESC`, [job])).rows;
      expect(rows).toEqual([{ kind: 'adjustment', amount_minor: 50000, corrects_earning_id: e.id }, { kind: 'adjustment', amount_minor: -100000, corrects_earning_id: e.id }]);
      const audit = (await c.query(`SELECT count(*)::int AS n FROM admin_audit_logs WHERE action = 'waaiio_delivery_rider_earning_adjust' AND details->>'corrects' = $1`, [e.id])).rows[0];
      expect(audit.n).toBe(2);
    });
  });

  it('a shop\'s own job (source shop_order) never earns Waaiio pay', async () => {
    const s = await approved();
    const owner = randomUUID(), biz = randomUUID(), order = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m605.test`]);
    await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m605.test`]);
    await asRole('service_role', `INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier)
      VALUES ($1, 'm605 shop', $3, $2, 'NG', '1 Road', 'Lagos', '+2348011111112', 'active', 'growth')`, [biz, owner, `m605-${biz}`]);
    await q(`INSERT INTO orders (id, business_id, user_id, reference_code, status, total_amount) VALUES ($1, $2, $3, $4, 'pending', 1000)`, [order, biz, owner, `OR-${order.slice(0, 8)}`]);
    const job = (await one(`INSERT INTO delivery_jobs (business_id, order_id, status, rider_id) VALUES ($1, $2, 'delivered', $3) RETURNING id`, [biz, order, s.rider])).id;
    await expect(svc('svc_wdr_record_earning', [s.rider, job, 'job', 280000])).rejects.toThrow(/not_pool_job/);
    await expect(svc('svc_wdr_record_earning', [s.rider, randomUUID(), 'job', 280000])).rejects.toThrow(/job_not_found/);
  });
});

describe('review fixes (PR #1318)', () => {
  const audits = async (action: string, app: string) =>
    q(`SELECT details FROM admin_audit_logs WHERE action = $1 AND entity_id = $2 ORDER BY created_at`, [action, app]);

  it('the desk never sets a WhatsApp sign-up\'s payout name or bank account; its other answers never move the rider\'s step and are audited', async () => {
    const s = await signUp({ submit: false });
    await ans(s.app, s.phone, 'emergency_name', 'Chidi Obi', null, 'emergency_phone');
    expect(await ans(s.app, null, 'full_name', 'Someone Else', ADMIN)).toEqual({ refused: 'rider_only' });
    expect(await bank(s.app, null, '7000000001', 'pass', ADMIN)).toEqual({ refused: 'rider_only' });
    expect(await ans(s.app, null, 'bank_confirm', true, ADMIN)).toEqual({ refused: 'rider_only' });
    expect(await one('SELECT full_name FROM rider_applications WHERE id = $1', [s.app])).toEqual({ full_name: 'Ada Obi' });
    expect((await one(`SELECT count(*)::int AS n FROM rider_payout_accounts WHERE application_id = $1 AND account_last4 = '0001'`, [s.app])).n).toBe(0);
    // A desk answer: saved, audited with the field only, the rider's step untouched.
    expect((await ans(s.app, null, 'plate_number', 'KJA 2 CD', ADMIN, null)).refused).toBeUndefined();
    expect(await one('SELECT step, plate_number FROM rider_applications WHERE id = $1', [s.app]))
      .toMatchObject({ step: 'emergency_phone' });
    expect((await audits('waaiio_delivery_rider_desk_answer', s.app)).map(r => r.details)).toEqual([expect.objectContaining({ field: 'plate_number' })]);
    expect(JSON.stringify(await audits('waaiio_delivery_rider_desk_answer', s.app))).not.toContain('KJA');
  });

  it('a desk-entered account waits for the rider\'s YES; NO cancels it; desk bank and documents are audited', async () => {
    const phone = newPhone();
    const a = (await svc('svc_wdr_start', [phone, 'desk', ADMIN])).application;
    expect((await ans(a.id, null, 'full_name', 'Ada Obi', ADMIN)).refused).toBeUndefined();
    await bank(a.id, null, '7100000001', 'pass', ADMIN);
    await doc(a.id, a.rider_id, null, 'selfie', ADMIN);
    expect((await audits('waaiio_delivery_rider_desk_bank', a.id)).map(r => r.details))
      .toEqual([expect.objectContaining({ bank_name: 'GTBank', account_last4: '0001', name_match: 'pass' })]);
    expect((await audits('waaiio_delivery_rider_desk_document', a.id)).map(r => r.details)).toEqual([expect.objectContaining({ kind: 'selfie' })]);
    let state = await svc('svc_wdr_whatsapp_state', [phone]);
    expect(state.application.missing).toContain('bank_confirm');
    expect(state.application.pending_account).toEqual({ bank_name: 'GTBank', account_last4: '0001' });
    // The rider says NO: the account is cancelled, the rider enters their own.
    await ans(a.id, phone, 'bank_confirm', false);
    expect(await one('SELECT status, reason FROM rider_payout_accounts WHERE application_id = $1', [a.id]))
      .toEqual({ status: 'cancelled', reason: 'the rider said it is not their account' });
    state = await svc('svc_wdr_whatsapp_state', [phone]);
    expect(state.application.missing).toContain('bank');
    expect(state.application.missing).not.toContain('bank_confirm');
    expect(await ans(a.id, phone, 'bank_confirm', true)).toEqual({ refused: 'invalid_value' });
    // The rider's own account needs no YES.
    await bank(a.id, phone, '7100000002');
    expect((await svc('svc_wdr_whatsapp_state', [phone])).application.missing).not.toContain('bank');
    expect((await one(`SELECT rider_confirmed_at IS NOT NULL AS ok FROM rider_payout_accounts WHERE application_id = $1 AND status = 'pending'`, [a.id])).ok).toBe(true);
  });

  it('approval needs a step-up bound to the decision and the override reason; reject and ask for more do not', async () => {
    const s = await signUp();
    await ninOk(s.app);
    await expect(decide(s.app, 'approve', null, null, null, ADMIN, null)).rejects.toThrow(/step_up/);
    const wrong = await stepUp('delivery_rider_approve', s.app, approveStepUpParams('A different override reason here'));
    await expect(decide(s.app, 'approve', null, null, null, ADMIN, wrong)).rejects.toThrow(/step_up/);
    const other = await stepUp('delivery_rider_approve', randomUUID(), approveStepUpParams(null));
    await expect(decide(s.app, 'approve', null, null, null, ADMIN, other)).rejects.toThrow(/step_up/);
    const ok = await stepUp('delivery_rider_approve', s.app, approveStepUpParams(null));
    expect(await decide(s.app, 'approve', null, null, null, ADMIN, ok)).toMatchObject({ status: 'approved' });
    const audit = await one(`SELECT details FROM admin_audit_logs WHERE action = 'waaiio_delivery_rider_approve' AND entity_id = $1`, [s.app]);
    expect(audit.details).toMatchObject({ step_up_id: ok });
    const r = await signUp();
    expect(await decide(r.app, 'reject', 'Licence photo shows a different person', null, null, ADMIN, null)).toMatchObject({ status: 'rejected' });
  });

  it('a recorded photo path is a replay for the same sign-up and kind, refused otherwise, never a second row', async () => {
    const s = await signUp({ submit: false });
    const path = `${s.rider}/${randomUUID()}.jpg`;
    const add = (kind: string) => svc('svc_wdr_add_document', [s.app, null, ADMIN, kind, path, 'image/jpeg', 1000, hex(path)]);
    const first = await add('selfie');
    expect(first.replayed).toBeUndefined();
    const again = await add('selfie');
    expect(again).toMatchObject({ id: first.id, replayed: true });
    expect(await add('licence')).toEqual({ refused: 'path_taken' });
    expect((await one('SELECT count(*)::int AS n FROM rider_documents WHERE storage_path = $1', [path])).n).toBe(1);
    expect((await one(`SELECT count(*)::int AS n FROM rider_documents WHERE application_id = $1 AND kind = 'selfie' AND superseded_at IS NULL`, [s.app])).n).toBe(1);
    // A path under another rider is not this sign-up's.
    const t = await signUp({ submit: false });
    expect(await svc('svc_wdr_add_document', [t.app, null, ADMIN, 'selfie', path, 'image/jpeg', 1000, hex(path)])).toEqual({ refused: 'invalid_path' });
  });

  it('a sign-up step lives 30 minutes: then the state shows no step (messages go to the bot) and RIDER JOIN resumes', async () => {
    const s = await signUp({ submit: false });
    await ans(s.app, s.phone, 'emergency_name', 'Chidi Obi', null, 'emergency_phone');
    expect((await svc('svc_wdr_whatsapp_state', [s.phone])).application.step).toBe('emergency_phone');
    await q(`UPDATE rider_applications SET step_at = now() - interval '31 minutes' WHERE id = $1`, [s.app]);
    expect((await svc('svc_wdr_whatsapp_state', [s.phone])).application.step).toBeNull();
    const resumed = await svc('svc_wdr_start', [s.phone, 'whatsapp', null]);
    expect(resumed).toMatchObject({ resumed: true, application: { id: s.app } });
  });

  it('two sessions adjusting the same earning with the same key at once: one row, the second call returns the replay', async () => {
    const s = await approved();
    const owner = randomUUID(), biz = randomUUID(), order = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m605.test`]);
    await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m605.test`]);
    await asRole('service_role', `INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier)
      VALUES ($1, 'm605 shop', $3, $2, 'NG', '1 Road', 'Lagos', '+2348011111113', 'active', 'growth')`, [biz, owner, `m605-${biz}`]);
    await q(`INSERT INTO orders (id, business_id, user_id, reference_code, status, total_amount) VALUES ($1, $2, $3, $4, 'pending', 1000)`, [order, biz, owner, `OR-${order.slice(0, 8)}`]);
    const job = (await one(`INSERT INTO delivery_jobs (business_id, order_id, status, rider_id) VALUES ($1, $2, 'delivered', $3) RETURNING id`, [biz, order, s.rider])).id;
    // The earning row is written directly: the race is in the adjustment, not in how the job earned.
    const earning = (await one(`INSERT INTO rider_earnings (rider_id, job_id, amount_minor, currency, kind) VALUES ($1, $2, 280000, 'NGN', 'job') RETURNING id`, [s.rider, job])).id;
    const reason = 'Extra wait at pickup agreed by desk', key = `race-${randomUUID()}`;
    const params = adjustStepUpParams(50000, key, reason);
    const [stepA, stepB] = [await stepUp('delivery_rider_adjust', earning, params), await stepUp('delivery_rider_adjust', earning, params)];
    const a = await pool.connect(), b = await pool.connect();
    try {
      await a.query('BEGIN');
      await a.query('SET LOCAL ROLE service_role');
      const ra = (await a.query('SELECT public.svc_wdr_adjust_earning($1, $2, $3, $4, $5, $6, $7) AS r', [ADMIN, SESSION, earning, 50000, reason, key, stepA])).rows[0].r;
      expect(ra.replayed).toBe(false);
      // B starts while A holds the earning's row lock, so it waits; A commits; B sees A's row and replays it.
      const pb = (async () => {
        await b.query('BEGIN');
        await b.query('SET LOCAL ROLE service_role');
        const r = (await b.query('SELECT public.svc_wdr_adjust_earning($1, $2, $3, $4, $5, $6, $7) AS r', [ADMIN, SESSION, earning, 50000, reason, key, stepB])).rows[0].r;
        await b.query('COMMIT');
        return r;
      })();
      for (let i = 0; i < 50; i++) {
        const waiting = await one(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%svc_wdr_adjust_earning%'`);
        if (waiting.n > 0) break;
        await new Promise(r => setTimeout(r, 20));
      }
      await a.query('COMMIT');
      expect(await pb).toEqual({ id: ra.id, replayed: true });
    } finally { a.release(); b.release(); }
    expect((await one('SELECT count(*)::int AS n FROM rider_earnings WHERE idempotency_key = $1', [key])).n).toBe(1);
  });
});
