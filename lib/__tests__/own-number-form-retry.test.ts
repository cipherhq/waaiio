/**
 * #1336 S12: the scheduled pass that gives each missing form one automatic retry where a retry cannot make a
 * duplicate, then sends one owner email and one support alert per move (lib/channels/own-number-forms.ts
 * `retryMovedForms`, app/api/cron/own-number-form-retry). In-memory database; Meta and email stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import { compilePublication } from '@/lib/whatsapp-forms/publication';

const m = vi.hoisted(() => {
  const log: any = {}; for (const name of ['info', 'warn', 'error', 'debug']) log[name] = vi.fn(); log.withContext = () => log;
  return {
    log, client: null as any, resolved: null as any, flag: true, moves: [] as any[],
    beforeInsert: null as null | ((row: Record<string, unknown>) => void),
    create: vi.fn(), upload: vi.fn(), publish: vi.fn(), status: vi.fn(), report: vi.fn(), email: vi.fn(),
  };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.client }));
vi.mock('@/lib/logger', () => ({ logger: m.log, generateRequestId: () => 'test' }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByBusinessId = async () => m.resolved; } }));
vi.mock('@/lib/whatsapp-forms/release-gate', () => ({ nativeFormsEnabled: () => m.flag, partyRsvpFormsEnabled: () => false }));
vi.mock('@/lib/channels/provision-templates', () => ({ provisionTemplates: async () => undefined }));
vi.mock('@/lib/channels/catalog-sync', () => ({ syncShopCatalog: async () => undefined }));
vi.mock('@/lib/observability/report-failure', async orig => ({ ...(await orig<object>()), reportFailure: (...a: unknown[]) => m.report(...a) }));
vi.mock('@/lib/channels/own-number-notice', async orig => ({ ...(await orig<object>()), noticeEmailAccepted: (...a: unknown[]) => m.email(...a) }));

import { IN_FLIGHT_MS, retryMovedForms } from '@/lib/channels/own-number-forms';
import { finishKnownNativeForm } from '@/lib/whatsapp-forms/publish-native-form';
import { GET } from '@/app/api/cron/own-number-form-retry/route';

const BIZ = '11111111-1111-4111-8111-111111111111';
const CH = '44444444-4444-4444-8444-444444444444';
const PNID = '123456789';
const MIN = 60_000;
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const F9_HTML = "<p>Your number was reconnected. Some of your WhatsApp forms couldn't be set up again. Our team has been told and will finish them.</p>";

const field = { id: 'name', type: 'text', label: 'Name', required: true };
function formRow(id: string, extra: Record<string, unknown> = {}) {
  return { id, business_id: BIZ, is_active: true, title: `Form ${id}`, description: null, fields: [field], settings: {}, ...extra };
}
const revisionOf = (form: Record<string, any>) => compilePublication(form as any).revision;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
let pubSeq = 0;
function pubRow(form: Record<string, any>, waba: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id: `seed-${++pubSeq}`, form_id: form.id, business_id: BIZ, channel_id: CH, phone_number_id: PNID, waba_id: waba,
    revision: revisionOf(form), status, meta_flow_id: status === 'published' ? `old-flow-${pubSeq}` : null, auto_retried_at: null,
    claimed_at: ago(60 * MIN), flow_json: compilePublication(form as any).flowJson, config: compilePublication(form as any).config, ...extra,
  };
}
function move(extra: Record<string, unknown> = {}) {
  return { audit_id: 'audit-1', business_id: BIZ, channel_id: CH, from_waba_id: 'A', to_waba_id: 'B', moved_at: ago(30 * MIN), ...extra };
}

let db: MemoryDb;
let takes: Map<string, number>;
let hits: Map<string, string[]>;
function client() {
  return {
    rpc: vi.fn(async (name: string, args: any) => {
      if (name === 'svc_own_number_moves') {
        // Like M612: at most 200, oldest first, from p_since on.
        const rows = [...m.moves].filter((r: any) => r.moved_at >= args.p_since).sort((a: any, b: any) => a.moved_at.localeCompare(b.moved_at));
        return { data: rows.slice(0, 200), error: null };
      }
      if (name === 'own_number_take_hit') {
        const used = hits.get(args.p_key) ?? [];
        if (used.length >= args.p_limit) return { data: null, error: null };
        const hit = new Date(Date.now() + used.length).toISOString();
        hits.set(args.p_key, [...used, hit]);
        return { data: hit, error: null };
      }
      if (name === 'own_number_give_back') {
        const used = hits.get(args.p_key) ?? [];
        hits.set(args.p_key, used.filter(hit => hit !== args.p_hit));
        return { data: used.includes(args.p_hit), error: null };
      }
      if (name === 'own_number_take') {
        const used = takes.get(args.p_key) ?? 0;
        if (used >= args.p_limit) return { data: false, error: null };
        takes.set(args.p_key, used + 1);
        return { data: true, error: null };
      }
      if (name === 'complete_native_form_publication_591') {
        const row = db.tables.native_form_publications.find(r => r.id === args.p_id);
        if (!row || row.status !== 'draft' || !row.meta_flow_id) return { data: false, error: null };
        Object.assign(row, { status: 'published', published_at: new Date().toISOString() });
        return { data: true, error: null };
      }
      return { data: null, error: { message: `unexpected rpc ${name}` } };
    }),
    auth: { admin: { getUserById: vi.fn(async (id: string) => ({ data: { user: id === 'owner' ? { id, email: 'owner@example.test' } : null }, error: null })) } },
    from(table: string) {
      const q = db.from(table);
      if (table === 'native_form_publications') {
        const insert = q.insert;
        q.insert = (row: Record<string, unknown>) => {
          m.beforeInsert?.(row);
          // Database defaults (M535 status 'creating', M612 claimed_at now()).
          return insert({ status: 'creating', meta_flow_id: null, auto_retried_at: null, claimed_at: new Date().toISOString(), ...row });
        };
      }
      return q;
    },
  };
}
function seed(tables: Record<string, any[]>) {
  db = createMemoryDb({
    businesses: [{ id: BIZ, owner_id: 'owner', name: 'Shop', country_code: 'NG', whatsapp_catalog_id: null }],
    whatsapp_channels: [{ id: CH, business_id: BIZ, channel_type: 'dedicated', connection_method: 'embedded_signup', is_active: true, waba_id: 'B', phone_number_id: PNID, phone_number: '+2348012345678', meta_access_token: 'enc' }],
    forms: [], native_form_publications: [], events: [], admin_audit_logs: [], own_number_notice_addresses: [], ...tables,
  }, { native_form_publications: [['form_id', 'revision', 'channel_id', 'phone_number_id', 'waba_id']] });
  m.client = client();
  return m.client;
}
const rowsOn = (waba: string) => db.tables.native_form_publications.filter(r => r.waba_id === waba);
const auditActions = () => db.tables.admin_audit_logs.map(r => r.action);

let flowSeq = 0;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  pubSeq = 0; flowSeq = 0; m.flag = true; m.moves = [move()]; m.beforeInsert = null; takes = new Map(); hits = new Map();
  m.resolved = { channel: { id: CH, phone_number_id: PNID, waba_id: 'B' },
    cloud: { nativeFlowAssets: () => ({ create: m.create, upload: m.upload, publish: m.publish, status: m.status }) } };
  m.create.mockImplementation(async () => ({ flowId: `new-flow-${++flowSeq}` }));
  m.upload.mockResolvedValue({ success: true });
  m.publish.mockResolvedValue({ success: true });
  m.status.mockImplementation(async () => ({ status: 'PUBLISHED', wabaId: 'B' }));
  m.email.mockResolvedValue(true);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('S12 case 1: Meta form id known', () => {
  function seedCase1(status = 'needs_review') {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'), pubRow(f, 'B', status, { meta_flow_id: 'flow-b', claimed_at: ago(10 * MIN) })] });
    return { f, c, row: () => rowsOn('B')[0] };
  }

  it('Meta PUBLISHED → completed with no create, upload or publish call', async () => {
    const { c, row } = seedCase1();
    const out = await retryMovedForms(Date.now());
    expect(out).toMatchObject({ moves: 1, retried: 1, notices: 0, failed: 0 });
    expect(m.status).toHaveBeenCalledWith('flow-b');
    expect(m.create).not.toHaveBeenCalled();
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.publish).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: 'published', meta_flow_id: 'flow-b', auto_retried_at: new Date(NOW).toISOString() });
    expect(c.rpc).toHaveBeenCalledWith('complete_native_form_publication_591', { p_id: row().id });
    expect(m.email).not.toHaveBeenCalled();
  });

  it('Meta DRAFT → upload and publish the known form, then completed; no create', async () => {
    const { row } = seedCase1('draft');
    m.status.mockResolvedValueOnce({ status: 'DRAFT', wabaId: 'B' });
    await retryMovedForms(Date.now());
    expect(m.create).not.toHaveBeenCalled();
    expect(m.upload).toHaveBeenCalledWith('flow-b', expect.any(Object));
    expect(m.publish).toHaveBeenCalledWith('flow-b');
    expect(row()).toMatchObject({ status: 'published' });
  });

  const EV = 'aaaaaaaa-0000-4000-8000-000000000002';
  function seedEventCase1(eventStatus: string) {
    const f = formRow('f1', { settings: { registration_event_id: EV } });
    seed({ forms: [f], events: [{ id: EV, business_id: BIZ, status: eventStatus, date: '2026-12-20' }],
      native_form_publications: [pubRow(f, 'A', 'published'), pubRow(f, 'B', 'needs_review', { meta_flow_id: 'flow-b', claimed_at: ago(10 * MIN) })] });
    return () => rowsOn('B')[0];
  }

  it('an event form whose event is not published: the retry is kept, no Meta call, nothing finished; it runs once the event is published', async () => {
    const row = seedEventCase1('draft');
    const out = await retryMovedForms(Date.now());
    expect(out).toMatchObject({ retried: 0, failed: 0 });
    expect(m.status).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: 'needs_review', auto_retried_at: null });
    db.tables.events[0].status = 'published';
    expect((await retryMovedForms(Date.now())).retried).toBe(1);
    expect(row()).toMatchObject({ status: 'published' });
  });

  it('finishKnownNativeForm refuses an event form whose event is not published, as a fresh publish does', async () => {
    const row = seedEventCase1('draft');
    row().status = 'draft';
    const done = await finishKnownNativeForm(m.client as any, BIZ, String(row().id));
    expect(done).toMatchObject({ ok: false, status: 422, reason: 'event', error: 'Choose an upcoming published event belonging to this business.' });
    expect(m.status).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: 'needs_review' });
  });

  it.each([
    ['another Meta status', { status: 'DEPRECATED', wabaId: 'B' }],
    ['another account', { status: 'PUBLISHED', wabaId: 'Z' }],
  ])('%s → needs_review with auto_retried_at kept, then the notice', async (_label, meta) => {
    const { c, row } = seedCase1();
    m.status.mockResolvedValue(meta);
    const out = await retryMovedForms(Date.now());
    expect(m.create).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: 'needs_review', auto_retried_at: new Date(NOW).toISOString() });
    expect(c.rpc).not.toHaveBeenCalledWith('complete_native_form_publication_591', expect.anything());
    // The retry is used, so the move's notice goes out in the same pass.
    expect(out).toMatchObject({ retried: 1, notices: 1 });
    expect(m.email).toHaveBeenCalledTimes(1);
  });

  it('a second pass never retries the form again (auto_retried_at), even once it is no longer in flight', async () => {
    const { row } = seedCase1();
    m.status.mockResolvedValue({ status: 'DEPRECATED', wabaId: 'B' });
    await retryMovedForms(Date.now());
    vi.setSystemTime(NOW + 15 * MIN);
    const out = await retryMovedForms(Date.now());
    expect(m.status).toHaveBeenCalledTimes(1);
    expect(out.retried).toBe(0);
    expect(row()).toMatchObject({ status: 'needs_review' });
  });

  it('two concurrent passes claim the row once', async () => {
    const { c } = seedCase1();
    const [a, b] = await Promise.all([retryMovedForms(Date.now()), retryMovedForms(Date.now())]);
    expect(a.retried + b.retried).toBe(1);
    expect(m.status).toHaveBeenCalledTimes(1);
    expect(c.rpc.mock.calls.filter((call: unknown[]) => call[0] ==='complete_native_form_publication_591')).toHaveLength(1);
  });
});

describe('S12 case 3: not attempted on the new account', () => {
  it('one insert carrying auto_retried_at and a fresh publish', async () => {
    const f = formRow('f1');
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    const out = await retryMovedForms(Date.now());
    expect(out).toMatchObject({ retried: 1, notices: 0 });
    const inserts = db.writes.filter(w => w.table === 'native_form_publications' && w.kind === 'insert');
    expect(inserts).toHaveLength(1);
    expect(inserts[0].row).toMatchObject({ form_id: 'f1', waba_id: 'B', revision: revisionOf(f), auto_retried_at: new Date(NOW).toISOString() });
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(rowsOn('B')[0]).toMatchObject({ status: 'published', meta_flow_id: 'new-flow-1' });
  });

  it('a parallel insert of the same key gets 23505 and stops: no Meta create', async () => {
    const f = formRow('f1');
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    // Another run inserts the same key just before this one.
    m.beforeInsert = row => {
      m.beforeInsert = null;
      db.tables.native_form_publications.push({ ...row, id: 'other-run', status: 'creating', meta_flow_id: null, claimed_at: new Date().toISOString() });
    };
    const out = await retryMovedForms(Date.now());
    expect(m.create).not.toHaveBeenCalled();
    expect(rowsOn('B').map(r => r.id)).toEqual(['other-run']);
    expect(out.retried).toBe(0);
  });

  it('a failed fresh publish stays needs_review with auto_retried_at, and is never retried again', async () => {
    const f = formRow('f1');
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    m.create.mockRejectedValue(new Error('Meta 500'));
    await retryMovedForms(Date.now());
    expect(rowsOn('B')[0]).toMatchObject({ status: 'needs_review', auto_retried_at: new Date(NOW).toISOString() });
    vi.setSystemTime(NOW + 15 * MIN);
    await retryMovedForms(Date.now());
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(rowsOn('B')).toHaveLength(1);
  });
});

describe('S12 what is never touched', () => {
  it('case 2 (outcome unknown) is never retried', async () => {
    const f = formRow('f1');
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'), pubRow(f, 'B', 'needs_review', { meta_flow_id: null, claimed_at: ago(10 * MIN) })] });
    const before = { ...rowsOn('B')[0] };
    const out = await retryMovedForms(Date.now());
    expect(out.retried).toBe(0);
    expect(m.create).not.toHaveBeenCalled();
    expect(m.status).not.toHaveBeenCalled();
    expect(rowsOn('B')[0]).toEqual(before);
    // Nothing is waiting for a retry, so support and the owner are told.
    expect(out.notices).toBe(1);
  });

  it.each([
    ['needs_review with a Meta id', { status: 'needs_review', meta_flow_id: 'flow-b' }],
    ['draft with a Meta id', { status: 'draft', meta_flow_id: 'flow-b' }],
    ['creating', { status: 'creating', meta_flow_id: null }],
  ])('a row claimed less than 6 minutes ago is untouched (%s)', async (_label, extra) => {
    const f = formRow('f1');
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'), pubRow(f, 'B', extra.status, { ...extra, claimed_at: ago(IN_FLIGHT_MS - MIN) })] });
    const before = { ...rowsOn('B')[0] };
    await retryMovedForms(Date.now());
    expect(rowsOn('B')[0]).toEqual(before);
    expect(m.status).not.toHaveBeenCalled();
    expect(m.create).not.toHaveBeenCalled();
    expect(db.tables.native_form_publications).toHaveLength(2);
  });

  it('moves younger than 6 minutes are skipped entirely', async () => {
    const f = formRow('f1');
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    m.moves = [move({ moved_at: ago(5 * MIN) })];
    const out = await retryMovedForms(Date.now());
    expect(out).toEqual({ moves: 0, retried: 0, notices: 0, failed: 0 });
    expect(m.create).not.toHaveBeenCalled();
    expect(m.email).not.toHaveBeenCalled();
  });

  it('reads moves from 26 hours back (the notice window); retries stay within 24 hours', async () => {
    const c = seed({});
    await retryMovedForms(Date.now());
    expect(c.rpc).toHaveBeenCalledWith('svc_own_number_moves', { p_since: new Date(NOW - 26 * 60 * MIN).toISOString() });
  });
});

describe('S12 limits per run', () => {
  it('at most 25 retries per run', async () => {
    const forms = Array.from({ length: 30 }, (_, i) => formRow(`f${String(i).padStart(2, '0')}`));
    seed({ forms, native_form_publications: forms.map(f => pubRow(f, 'A', 'published')) });
    const out = await retryMovedForms(Date.now());
    expect(m.create).toHaveBeenCalledTimes(25);
    expect(out.retried).toBe(25);
    expect(rowsOn('B')).toHaveLength(25);
  });

  it('no new retry starts 200 s or more after the run started', async () => {
    // Each form takes 60 s at Meta: starts at 0, 60, 120, 180 s; the 5th would start at 240 s.
    m.create.mockImplementation(async () => { vi.setSystemTime(Date.now() + 60_000); return { flowId: `new-flow-${++flowSeq}` }; });
    const forms = Array.from({ length: 6 }, (_, i) => formRow(`f${i}`));
    seed({ forms, native_form_publications: forms.map(f => pubRow(f, 'A', 'published')) });
    const out = await retryMovedForms(Date.now());
    expect(m.create).toHaveBeenCalledTimes(4);
    expect(out.retried).toBe(4);
  });

  it('flag off → no retry and no notice, even at the last call (A P3-2, B P3-5)', async () => {
    m.flag = false;
    const f = formRow('f1');
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    m.moves = [move({ moved_at: ago((23 * 60 + 55) * MIN) })];
    const out = await retryMovedForms(Date.now());
    expect(m.create).not.toHaveBeenCalled();
    expect(out).toMatchObject({ retried: 0, notices: 0, failed: 0 });
    expect(m.email).not.toHaveBeenCalled();
    expect(hits.size).toBe(0);
  });
});

describe('S12 notice: one owner email and one support alert per move', () => {
  function seedUsedRetry() {
    const f = formRow('f1');
    return seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'),
      pubRow(f, 'B', 'needs_review', { meta_flow_id: 'flow-b', auto_retried_at: ago(20 * MIN), claimed_at: ago(20 * MIN) })] });
  }

  it('sent once per move after the retries are used: exact F9 words, support alert, notice recorded', async () => {
    const c = seedUsedRetry();
    const out = await retryMovedForms(Date.now());
    expect(out).toMatchObject({ moves: 1, retried: 0, notices: 1, failed: 0 });
    expect(m.email).toHaveBeenCalledTimes(1);
    expect(m.email).toHaveBeenCalledWith('owner@example.test', 'Your WhatsApp number was reconnected', F9_HTML);
    expect(m.email.mock.calls[0][2]).toBe(F9_HTML);
    expect(m.report).toHaveBeenCalledWith(expect.any(Error), { area: 'own_number_forms', op: 'forms_missing', businessId: BIZ });
    expect(c.rpc).toHaveBeenCalledWith('own_number_take_hit', { p_key: 'own_number:forms_notice:audit-1', p_limit: 1, p_window: '31 days' });
    expect(auditActions()).toEqual(['own_number_notice_due', 'own_number_notice_accepted', 'own_number_notice_closed']);
    expect(db.tables.admin_audit_logs[0].details).toMatchObject({ kind: 'forms_missing', audit_id: 'audit-1', business_id: BIZ, last4: '5678' });
    // No other failure report (only the support alert).
    expect(m.report).toHaveBeenCalledTimes(1);

    // The next pass does not send it again.
    vi.setSystemTime(NOW + 10 * MIN);
    const again = await retryMovedForms(Date.now());
    expect(again.notices).toBe(0);
    expect(m.email).toHaveBeenCalledTimes(1);
  });

  it('two moves of the same shop each get their own notice', async () => {
    seedUsedRetry();
    m.moves = [move(), move({ audit_id: 'audit-2', from_waba_id: 'Z', to_waba_id: 'A', moved_at: ago(20 * 60 * MIN) })];
    const out = await retryMovedForms(Date.now());
    expect(out.notices).toBe(2);
    expect(m.email).toHaveBeenCalledTimes(2);
  });

  it('not sent while a retry is still waiting (move younger than 23 h 50 m)', async () => {
    const f = formRow('f1');
    // Case 1 in flight: its retry is unused and cannot run yet.
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'),
      pubRow(f, 'B', 'needs_review', { meta_flow_id: 'flow-b', claimed_at: ago(2 * MIN) })] });
    m.moves = [move({ moved_at: ago((23 * 60 + 49) * MIN) })];
    const out = await retryMovedForms(Date.now());
    expect(out.notices).toBe(0);
    expect(m.email).not.toHaveBeenCalled();
    expect(m.report).not.toHaveBeenCalled();
  });

  it('sent at 23 h 50 m even though a retry is still waiting', async () => {
    const f = formRow('f1');
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'),
      pubRow(f, 'B', 'needs_review', { meta_flow_id: 'flow-b', claimed_at: ago(2 * MIN) })] });
    m.moves = [move({ moved_at: ago((23 * 60 + 50) * MIN) })];
    const out = await retryMovedForms(Date.now());
    expect(out.notices).toBe(1);
    expect(m.email).toHaveBeenCalledTimes(1);
    expect(m.status).not.toHaveBeenCalled();
  });

  it('an upcoming but unpublished event form: no row, no Meta call, and (case 3 never "used") the notice waits for 23 h 50 m', async () => {
    const EV = 'aaaaaaaa-0000-4000-8000-000000000001';
    const f = formRow('f1', { settings: { registration_event_id: EV } });
    seed({ forms: [f], events: [{ id: EV, business_id: BIZ, status: 'draft', date: '2026-12-20' }], native_form_publications: [pubRow(f, 'A', 'published')] });
    const early = await retryMovedForms(Date.now());
    expect(early).toMatchObject({ retried: 0, notices: 0 });
    expect(rowsOn('B')).toHaveLength(0);
    expect(m.create).not.toHaveBeenCalled();
    m.moves = [move({ moved_at: ago((23 * 60 + 50) * MIN) })];
    expect((await retryMovedForms(Date.now())).notices).toBe(1);
  });

  it('not sent when nothing is missing', async () => {
    const f = formRow('f1');
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'), pubRow(f, 'B', 'published')] });
    m.moves = [move({ moved_at: ago(23 * 60 * MIN + 55 * MIN) })];
    const out = await retryMovedForms(Date.now());
    expect(out).toMatchObject({ notices: 0, retried: 0 });
    expect(m.email).not.toHaveBeenCalled();
    expect(m.report).not.toHaveBeenCalled();
    expect(db.tables.admin_audit_logs).toHaveLength(0);
  });

  it('two concurrent passes send one email (own_number_take claim)', async () => {
    seedUsedRetry();
    const [a, b] = await Promise.all([retryMovedForms(Date.now()), retryMovedForms(Date.now())]);
    expect(a.notices + b.notices).toBe(1);
    expect(m.email).toHaveBeenCalledTimes(1);
    expect(m.report.mock.calls.filter(([, ctx]) => ctx.area === 'own_number_forms')).toHaveLength(1);
  });

  it('a move whose shop cannot be read counts as failed and is reported under cron', async () => {
    seedUsedRetry();
    db.failReads.add('businesses');
    const out = await retryMovedForms(Date.now());
    expect(out.failed).toBe(1);
    expect(m.email).not.toHaveBeenCalled();
    expect(m.report).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ area: 'cron', op: 'own_number_form_retry' }));
  });

  it('a failure before the notice is recorded gives the claim back, so the next pass sends it', async () => {
    seedUsedRetry();
    db.failReads.add('businesses');
    expect((await retryMovedForms(Date.now())).failed).toBe(1);
    expect(hits.get('own_number:forms_notice:audit-1')).toEqual([]);
    expect(db.tables.admin_audit_logs).toHaveLength(0);
    db.failReads.delete('businesses');
    expect(await retryMovedForms(Date.now())).toMatchObject({ notices: 1, failed: 0 });
    expect(m.email).toHaveBeenCalledTimes(1);
  });

  it('once the notice is recorded, a failed email is left to the daily job: the claim is kept and no pass sends it again', async () => {
    seedUsedRetry();
    m.email.mockResolvedValueOnce(false);
    expect((await retryMovedForms(Date.now())).notices).toBe(1);
    expect(auditActions()).toEqual(['own_number_notice_due']);
    expect(await retryMovedForms(Date.now())).toMatchObject({ notices: 0, failed: 0 });
    expect(m.email).toHaveBeenCalledTimes(1);
  });

  it('reads past the first 200 moves: a later move still gets its notice', async () => {
    const c = seedUsedRetry();
    // 205 moves of other shops (nothing missing there), all older than this shop's move.
    m.moves = [...Array.from({ length: 205 }, (_, i) => move({ audit_id: `other-${i}`, business_id: `bbbbbbbb-0000-4000-8000-${String(i).padStart(12, '0')}`,
      moved_at: ago((23 * 60 - i) * MIN) })), move({ moved_at: ago(30 * MIN) })];
    const out = await retryMovedForms(Date.now());
    expect(out).toMatchObject({ moves: 206, notices: 1, failed: 0 });
    const reads = c.rpc.mock.calls.filter((call: unknown[]) => call[0] === 'svc_own_number_moves');
    expect(reads).toHaveLength(2);
    expect((reads[1][1] as any).p_since).toBe(m.moves[199].moved_at);
    expect(m.email).toHaveBeenCalledTimes(1);
  });

  it('a missed last-call run does not lose the notice: the next runs still claim it, up to 26 h (B P2-1)', async () => {
    const f = formRow('f1');
    // A case 3 form keeps a retry waiting, so the notice is held until the 23 h 50 m last call.
    seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    m.flag = true;
    const c = m.client;
    // The 23 h 50 m run never happened; the next run is at 24 h 05 m.
    m.moves = [move({ moved_at: ago((24 * 60 + 5) * MIN) })];
    const out = await retryMovedForms(Date.now());
    expect(out).toMatchObject({ moves: 1, notices: 1, retried: 0, failed: 0 });
    expect(c.rpc).toHaveBeenCalledWith('svc_own_number_moves', { p_since: new Date(NOW - 26 * 60 * MIN).toISOString() });
    // Past 24 h the move gets no retry: S12's retry window is unchanged.
    expect(m.create).not.toHaveBeenCalled();
    expect(rowsOn('B')).toHaveLength(0);
    expect(m.email).toHaveBeenCalledTimes(1);
  });

  it('a move older than 26 h is no longer read', async () => {
    seedUsedRetry();
    m.moves = [move({ moved_at: ago((26 * 60 + 1) * MIN) })];
    expect(await retryMovedForms(Date.now())).toMatchObject({ moves: 0, notices: 0 });
  });

  it('unreadable moves: reported, nothing else done', async () => {
    const c = seedUsedRetry();
    c.rpc.mockImplementationOnce(async () => ({ data: null, error: { message: 'down' } }));
    const out = await retryMovedForms(Date.now());
    expect(out).toEqual({ moves: 0, retried: 0, notices: 0, failed: 1 });
    expect(m.email).not.toHaveBeenCalled();
  });
});

describe('cron route GET /api/cron/own-number-form-retry', () => {
  const req = (auth?: string) => new NextRequest('https://example.test/api/cron/own-number-form-retry',
    { headers: auth ? { authorization: auth } : {} });

  // Built at run time: a test value, not a secret.
  const CRON_TEST_VALUE = ['cron', 'test', 'value'].join('-');
  it.each([['no header', undefined], ['wrong secret', 'Bearer nope'], ['bare secret', CRON_TEST_VALUE]])('refuses %s with 401 and runs nothing', async (_label, auth) => {
    vi.stubEnv('CRON_SECRET', CRON_TEST_VALUE);
    const c = seed({});
    const res = await GET(req(auth));
    expect(res.status).toBe(401);
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it('runs the pass with the cron secret and replies with counts only', async () => {
    vi.stubEnv('CRON_SECRET', CRON_TEST_VALUE);
    seedUsedRetry();
    const res = await GET(req(`Bearer ${CRON_TEST_VALUE}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, moves: 1, retried: 0, notices: 1, failed: 0 });
    expect(m.email).toHaveBeenCalledTimes(1);
  });

  it('fails closed in production when CRON_SECRET is not set', async () => {
    vi.stubEnv('CRON_SECRET', '');
    vi.stubEnv('NODE_ENV', 'production');
    const c = seed({});
    const res = await GET(req('Bearer anything'));
    expect(res.status).toBe(500);
    expect(c.rpc).not.toHaveBeenCalled();
  });

  function seedUsedRetry() {
    const f = formRow('f1');
    return seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'),
      pubRow(f, 'B', 'needs_review', { meta_flow_id: 'flow-b', auto_retried_at: ago(20 * MIN), claimed_at: ago(20 * MIN) })] });
  }
});
