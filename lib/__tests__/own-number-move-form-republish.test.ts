/**
 * #1336 S10, S11, F8, F10: the work after a Reconnect moved an own number to a new Meta account
 * (lib/channels/own-number-forms.ts `afterOwnNumberMove`). In-memory database; Meta, templates and catalog stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import { compilePublication } from '@/lib/whatsapp-forms/publication';

const m = vi.hoisted(() => {
  const log: any = {}; for (const name of ['info', 'warn', 'error', 'debug']) log[name] = vi.fn(); log.withContext = () => log;
  return {
    log, client: null as any, resolved: null as any, flag: true, order: [] as string[],
    create: vi.fn(), upload: vi.fn(), publish: vi.fn(), status: vi.fn(),
    provision: vi.fn(), catalog: vi.fn(), report: vi.fn(), email: vi.fn(),
  };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.client }));
vi.mock('@/lib/logger', () => ({ logger: m.log, generateRequestId: () => 'test' }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByBusinessId = async () => m.resolved; } }));
vi.mock('@/lib/whatsapp-forms/release-gate', () => ({ nativeFormsEnabled: () => m.flag, partyRsvpFormsEnabled: () => false }));
vi.mock('@/lib/channels/provision-templates', () => ({ provisionTemplates: (...a: unknown[]) => m.provision(...a) }));
vi.mock('@/lib/channels/catalog-sync', () => ({ syncShopCatalog: (...a: unknown[]) => m.catalog(...a) }));
vi.mock('@/lib/observability/report-failure', async orig => ({ ...(await orig<object>()), reportFailure: (...a: unknown[]) => m.report(...a) }));
vi.mock('@/lib/channels/own-number-notice', async orig => ({ ...(await orig<object>()), noticeEmailAccepted: (...a: unknown[]) => m.email(...a) }));

import { AFTER_WORK_UNTIL_MS, FORMS_START_BY_MS, afterOwnNumberMove } from '@/lib/channels/own-number-forms';
// Loaded up front so the dynamic import inside afterOwnNumberMove is served from the module cache under fake timers.
import '@/lib/channels/provision-templates';

const BIZ = '11111111-1111-4111-8111-111111111111';
const CH = '44444444-4444-4444-8444-444444444444';
const PNID = '123456789';
const DAY = 86_400_000;
const EV_PAST = 'aaaaaaaa-0000-4000-8000-000000000001';
const EV_LIVE = 'aaaaaaaa-0000-4000-8000-000000000002';
const EV_DRAFT = 'aaaaaaaa-0000-4000-8000-000000000003';
const MOVE = { businessId: BIZ, fromWabaId: 'A', toWabaId: 'B', token: 'new-account-key', ownerId: 'synthetic-owner', channelId: CH, phoneId: PNID };

const field = { id: 'name', type: 'text', label: 'Name', required: true };
function formRow(id: string, extra: Record<string, unknown> = {}) {
  return { id, business_id: BIZ, is_active: true, title: `Form ${id}`, description: null, fields: [field], settings: {}, ...extra };
}
const revisionOf = (form: Record<string, any>) => compilePublication(form as any).revision;
let pubSeq = 0;
function pubRow(form: Record<string, any>, waba: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id: `seed-${++pubSeq}`, form_id: form.id, business_id: BIZ, channel_id: CH, phone_number_id: PNID, waba_id: waba,
    revision: revisionOf(form), status, meta_flow_id: status === 'published' ? `old-flow-${pubSeq}` : null, auto_retried_at: null,
    claimed_at: new Date(Date.now() - 60 * 60_000).toISOString(), ...extra,
  };
}

let db: MemoryDb;
function client() {
  return {
    rpc: vi.fn(async (name: string, args: any) => {
      if (name === 'complete_native_form_publication_591') {
        const row = db.tables.native_form_publications.find(r => r.id === args.p_id);
        if (!row || row.status !== 'draft' || !row.meta_flow_id) return { data: false, error: null };
        Object.assign(row, { status: 'published', published_at: new Date().toISOString() });
        return { data: true, error: null };
      }
      if (name === 'own_number_take') return { data: true, error: null };
      return { data: null, error: { message: `unexpected rpc ${name}` } };
    }),
    auth: { admin: { getUserById: vi.fn(async () => ({ data: { user: { email: 'owner@example.test' } }, error: null })) } },
    from(table: string) {
      const q = db.from(table);
      if (table === 'native_form_publications') {
        const insert = q.insert;
        // Database defaults (M535 status 'creating', M612 claimed_at now()).
        q.insert = (row: Record<string, unknown>) => insert({ status: 'creating', meta_flow_id: null, auto_retried_at: null, claimed_at: new Date().toISOString(), ...row });
      }
      return q;
    },
  };
}
function seed(tables: Record<string, any[]>) {
  db = createMemoryDb({
    businesses: [{ id: BIZ, owner_id: 'owner', name: 'Shop', country_code: 'NG', whatsapp_catalog_id: null }],
    whatsapp_channels: [{ id: CH, business_id: BIZ, channel_type: 'dedicated', connection_method: 'embedded_signup', is_active: true, waba_id: 'B', phone_number_id: PNID, phone_number: '+2348012345678', meta_access_token: 'enc' }],
    forms: [], native_form_publications: [], events: [], ...tables,
  }, { native_form_publications: [['form_id', 'revision', 'channel_id', 'phone_number_id', 'waba_id']] });
  m.client = client();
  return m.client;
}
const rowsOn = (waba: string) => db.tables.native_form_publications.filter(r => r.waba_id === waba);

let flowSeq = 0;
beforeEach(() => {
  vi.clearAllMocks();
  pubSeq = 0; flowSeq = 0; m.flag = true; m.order = [];
  m.resolved = { channel: { id: CH, phone_number_id: PNID, waba_id: 'B' },
    cloud: { nativeFlowAssets: () => ({ create: m.create, upload: m.upload, publish: m.publish, status: m.status }) } };
  m.create.mockImplementation(async (name: string) => { m.order.push(`form:${name}`); return { flowId: `new-flow-${++flowSeq}` }; });
  m.upload.mockResolvedValue({ success: true });
  m.publish.mockResolvedValue({ success: true });
  m.status.mockImplementation(async () => ({ status: 'PUBLISHED', wabaId: m.resolved.channel.waba_id }));
  m.provision.mockImplementation(async () => { m.order.push('templates'); });
  m.catalog.mockImplementation(async () => { m.order.push('catalog'); });
  m.email.mockResolvedValue(true);
});
afterEach(() => { vi.useRealTimers(); });

describe('S10 which forms are republished on the new account', () => {
  it('only active forms whose current revision is published on the old account and not attempted on the new one', async () => {
    const covered = formRow('covered');
    const draftOnly = formRow('draft-only');
    const inactive = formRow('inactive', { is_active: false });
    const never = formRow('never');
    const editedBefore = formRow('edited');
    const edited = formRow('edited', { title: 'Edited' });
    const pastEvent = formRow('past-event', { settings: { registration_event_id: EV_PAST } });
    const liveEvent = formRow('live-event', { settings: { registration_event_id: EV_LIVE } });
    const draftEvent = formRow('draft-event', { settings: { registration_event_id: EV_DRAFT } });
    const otherAccount = formRow('other-account');
    const attempted = formRow('attempted');
    const c = seed({
      forms: [covered, draftOnly, inactive, never, edited, pastEvent, liveEvent, draftEvent, otherAccount, attempted],
      events: [
        { id: EV_PAST, business_id: BIZ, status: 'published', date: new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10) },
        { id: EV_LIVE, business_id: BIZ, status: 'published', date: new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10) },
        { id: EV_DRAFT, business_id: BIZ, status: 'draft', date: new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10) },
      ],
      native_form_publications: [
        pubRow(covered, 'A', 'published'),
        pubRow(draftOnly, 'A', 'draft'),
        pubRow(inactive, 'A', 'published'),
        pubRow(editedBefore, 'A', 'published'),
        pubRow(pastEvent, 'A', 'published'),
        pubRow(liveEvent, 'A', 'published'),
        pubRow(draftEvent, 'A', 'published'),
        pubRow(otherAccount, 'Z', 'published'),
        pubRow(attempted, 'A', 'published'),
        pubRow(attempted, 'B', 'needs_review', { meta_flow_id: 'flow-earlier' }),
      ],
    });
    await afterOwnNumberMove(c as any, MOVE, Date.now());

    const createdFor = m.create.mock.calls.map(([name]) => name);
    expect(createdFor.sort()).toEqual([`Waaiio Form covered ${revisionOf(covered).slice(0, 12)}`, `Waaiio Form live-event ${revisionOf(liveEvent).slice(0, 12)}`].sort());
    const newRows = rowsOn('B').filter(r => r.form_id !== 'attempted');
    expect(newRows.map(r => [r.form_id, r.status]).sort()).toEqual([['covered', 'published'], ['live-event', 'published']]);
    expect(newRows.find(r => r.form_id === 'covered')!.revision).toBe(revisionOf(covered));
    expect(newRows.find(r => r.form_id === 'live-event')!.revision).toBe(revisionOf(liveEvent));
    expect(newRows.every(r => r.auto_retried_at === null)).toBe(true);
    // The earlier attempt on the new account is never repeated, and old-account rows are left as they are.
    expect(rowsOn('B').find(r => r.form_id === 'attempted')).toMatchObject({ status: 'needs_review', meta_flow_id: 'flow-earlier' });
    expect(rowsOn('A').every(r => typeof r.id === 'string' && (r.id as string).startsWith('seed-'))).toBe(true);
    expect(m.status.mock.calls.every(([flowId]) => String(flowId).startsWith('new-flow-'))).toBe(true);
  });

  it('flag off → no form is published, but templates and catalog still run', async () => {
    m.flag = false;
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    await afterOwnNumberMove(c as any, MOVE, Date.now());
    expect(m.create).not.toHaveBeenCalled();
    expect(rowsOn('B')).toHaveLength(0);
    expect(m.provision).toHaveBeenCalledWith('B', 'new-account-key', { kind: 'dedicated', scope: expect.objectContaining({
      businessId: BIZ, ownerId: MOVE.ownerId, channelId: CH, phoneId: PNID, wabaId: 'B', token: 'new-account-key', deadline: expect.any(Number),
    }) });
  });

  it('at most 10 forms per move', async () => {
    const forms = Array.from({ length: 12 }, (_, i) => formRow(`f${String(i).padStart(2, '0')}`));
    const c = seed({ forms, native_form_publications: forms.map(f => pubRow(f, 'A', 'published')) });
    await afterOwnNumberMove(c as any, MOVE, Date.now());
    expect(m.create).toHaveBeenCalledTimes(10);
    expect(rowsOn('B')).toHaveLength(10);
  });

  it('no form starts 200 s or more after the callback started', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
    const startedAt = Date.now();
    // Each form takes 60 s at Meta: starts at 0, 60, 120, 180 s; the 5th would start at 240 s.
    m.create.mockImplementation(async () => { vi.setSystemTime(Date.now() + 60_000); return { flowId: `new-flow-${++flowSeq}` }; });
    const forms = Array.from({ length: 6 }, (_, i) => formRow(`f${i}`));
    const c = seed({ forms, native_form_publications: forms.map(f => pubRow(f, 'A', 'published')) });
    await afterOwnNumberMove(c as any, MOVE, startedAt);
    expect(m.create).toHaveBeenCalledTimes(4);
    expect(FORMS_START_BY_MS).toBe(200_000);
  });

  it('a callback that starts its forms step past 200 s starts none', async () => {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    await afterOwnNumberMove(c as any, MOVE, Date.now() - FORMS_START_BY_MS);
    expect(m.create).not.toHaveBeenCalled();
  });

  it('a repeated afterOwnNumberMove creates no second row or Meta create (success, then failure)', async () => {
    const ok = formRow('ok');
    const c = seed({ forms: [ok], native_form_publications: [pubRow(ok, 'A', 'published')] });
    await afterOwnNumberMove(c as any, MOVE, Date.now());
    await afterOwnNumberMove(c as any, MOVE, Date.now());
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(rowsOn('B')).toHaveLength(1);

    const bad = formRow('bad');
    seed({ forms: [bad], native_form_publications: [pubRow(bad, 'A', 'published')] });
    m.publish.mockRejectedValue(new Error('Meta timeout'));
    await afterOwnNumberMove(m.client, MOVE, Date.now());
    await afterOwnNumberMove(m.client, MOVE, Date.now());
    expect(m.create).toHaveBeenCalledTimes(2);
    expect(rowsOn('B')).toHaveLength(1);
    expect(rowsOn('B')[0]).toMatchObject({ status: 'needs_review', auto_retried_at: null });
  });

  it('a Meta failure leaves the row needs_review, never published, and the function does not throw', async () => {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    m.create.mockRejectedValue(new Error('Meta 500'));
    await expect(afterOwnNumberMove(c as any, MOVE, Date.now())).resolves.toBeUndefined();
    expect(rowsOn('B')).toHaveLength(1);
    expect(rowsOn('B')[0]).toMatchObject({ status: 'needs_review', meta_flow_id: null });
    expect(c.rpc).not.toHaveBeenCalledWith('complete_native_form_publication_591', expect.anything());
    // The later steps still run.
    expect(m.provision).toHaveBeenCalledTimes(1);
  });

  it('an unreadable forms table does not throw and still runs templates', async () => {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    db.failReads.add('forms');
    await expect(afterOwnNumberMove(c as any, MOVE, Date.now())).resolves.toBeUndefined();
    expect(m.create).not.toHaveBeenCalled();
    expect(m.provision).toHaveBeenCalledTimes(1);
  });
});

describe('S11 order and time limits; F8 templates; F10 catalog', () => {
  it('order is forms → provisionTemplates(new account, key) → syncShopCatalog', async () => {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    db.tables.businesses[0].whatsapp_catalog_id = 'cat-1';
    await afterOwnNumberMove(c as any, MOVE, Date.now());
    expect(m.order).toEqual([`form:Waaiio Form f1 ${revisionOf(f).slice(0, 12)}`, 'templates', 'catalog']);
    expect(m.provision).toHaveBeenCalledWith('B', 'new-account-key', { kind: 'dedicated', scope: expect.objectContaining({
      businessId: BIZ, ownerId: MOVE.ownerId, channelId: CH, phoneId: PNID, wabaId: 'B', token: 'new-account-key', deadline: expect.any(Number),
    }) });
    expect(m.catalog).toHaveBeenCalledTimes(1);
    expect(m.catalog.mock.calls[0][0]).toBe(c);
    expect(m.catalog.mock.calls[0][1]).toMatchObject({ id: BIZ, whatsapp_catalog_id: 'cat-1', country_code: 'NG', name: 'Shop' });
  });

  it('catalog sync only when businesses.whatsapp_catalog_id is set', async () => {
    const c = seed({});
    await afterOwnNumberMove(c as any, MOVE, Date.now());
    expect(m.catalog).not.toHaveBeenCalled();
    expect(m.provision).toHaveBeenCalledTimes(1);
  });

  it('a failing template call or catalog call does not throw', async () => {
    const c = seed({});
    db.tables.businesses[0].whatsapp_catalog_id = 'cat-1';
    m.provision.mockRejectedValue(new Error('templates down'));
    m.catalog.mockRejectedValue(new Error('catalog down'));
    await expect(afterOwnNumberMove(c as any, MOVE, Date.now())).resolves.toBeUndefined();
    expect(m.catalog).toHaveBeenCalledTimes(1);
  });

  it('a never-resolving provisionTemplates and a never-resolving catalog sync stop being waited for at 280 s', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    db.tables.businesses[0].whatsapp_catalog_id = 'cat-1';
    m.provision.mockImplementation(() => { m.order.push('templates'); return new Promise(() => {}); });
    m.catalog.mockImplementation(() => { m.order.push('catalog'); return new Promise(() => {}); });
    let settled = false;
    const run = afterOwnNumberMove(c as any, MOVE, Date.now()).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(AFTER_WORK_UNTIL_MS - 1_000);
    expect(settled).toBe(false);
    // Forms ran first, before the stuck template call.
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(rowsOn('B')[0]).toMatchObject({ status: 'published' });
    await vi.advanceTimersByTimeAsync(1_000);
    // At 280 s the template wait ends; the catalog wait then has 0 ms left (a 0 ms timer fires 1 ms later, as in Node).
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(settled).toBe(true);
    expect(Date.now() - Date.parse('2026-12-10T12:00:00.000Z')).toBe(AFTER_WORK_UNTIL_MS + 1);
    expect(m.order).toEqual([expect.stringMatching(/^form:/), 'templates', 'catalog']);
  });

  it('a never-resolving catalog sync alone is cut at 280 s from the start', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
    const c = seed({});
    db.tables.businesses[0].whatsapp_catalog_id = 'cat-1';
    m.catalog.mockImplementation(() => new Promise(() => {}));
    let settled = false;
    const startedAt = Date.now() - 100_000; // the callback started 100 s ago
    const run = afterOwnNumberMove(c as any, MOVE, startedAt).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(179_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await run;
    expect(settled).toBe(true);
  });
});

describe('S11: no notice from the after-reply work', () => {
  it('sends no email, takes no notice claim, records no notice and raises no alert, even when forms stay missing', async () => {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    m.publish.mockRejectedValue(new Error('Meta timeout'));
    await afterOwnNumberMove(c as any, MOVE, Date.now());
    expect(rowsOn('B')[0].status).toBe('needs_review');
    expect(m.email).not.toHaveBeenCalled();
    expect(c.rpc).not.toHaveBeenCalledWith('own_number_take', expect.anything());
    expect(c.auth.admin.getUserById).not.toHaveBeenCalled();
    expect(db.tables.admin_audit_logs ?? []).toHaveLength(0);
    expect(m.report).not.toHaveBeenCalled();
  });
});
