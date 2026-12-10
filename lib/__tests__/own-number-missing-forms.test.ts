/**
 * #1336 S10a: the one "missing form" rule, worked out when read (lib/channels/own-number-forms.ts `missingForms`).
 * In-memory database; no Meta call is made by the rule.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import { compilePublication } from '@/lib/whatsapp-forms/publication';

const m = vi.hoisted(() => {
  const log: any = {}; for (const name of ['info', 'warn', 'error', 'debug']) log[name] = () => {}; log.withContext = () => log;
  return { log, client: null as any };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.client }));
vi.mock('@/lib/logger', () => ({ logger: m.log, generateRequestId: () => 'test' }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByBusinessId = async () => null; } }));
vi.mock('@/lib/whatsapp-forms/release-gate', () => ({ nativeFormsEnabled: () => true, partyRsvpFormsEnabled: () => false }));
vi.mock('@/lib/channels/provision-templates', () => ({ provisionTemplates: async () => undefined }));
vi.mock('@/lib/channels/catalog-sync', () => ({ syncShopCatalog: async () => undefined }));
vi.mock('@/lib/observability/report-failure', async orig => ({ ...(await orig<object>()), reportFailure: () => {} }));

import { IN_FLIGHT_MS, missingForms } from '@/lib/channels/own-number-forms';

const BIZ = '11111111-1111-4111-8111-111111111111';
const OTHER_BIZ = '99999999-9999-4999-8999-999999999999';
const CH = '44444444-4444-4444-8444-444444444444';
const PNID = '123456789';
const DAY = 86_400_000;
const EV_PAST = 'aaaaaaaa-0000-4000-8000-000000000001';
const EV_DRAFT = 'aaaaaaaa-0000-4000-8000-000000000002';
const EV_LIVE = 'aaaaaaaa-0000-4000-8000-000000000003';
const EV_GONE = 'aaaaaaaa-0000-4000-8000-000000000004';
const EV_X = 'aaaaaaaa-0000-4000-8000-000000000005';

const field = { id: 'name', type: 'text', label: 'Name', required: true };
function formRow(id: string, extra: Record<string, unknown> = {}) {
  return { id, business_id: BIZ, is_active: true, title: `Form ${id}`, description: null, fields: [field], settings: {}, ...extra };
}
const revisionOf = (form: Record<string, any>) => compilePublication(form as any).revision;

let pubSeq = 0;
function pubRow(form: Record<string, any>, waba: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id: `pub-${++pubSeq}`, form_id: form.id, business_id: BIZ, channel_id: CH, phone_number_id: PNID, waba_id: waba,
    revision: revisionOf(form), status, meta_flow_id: status === 'published' ? `flow-${pubSeq}` : null, auto_retried_at: null,
    claimed_at: new Date(Date.now() - 60 * 60_000).toISOString(), ...extra,
  };
}
function channelRow(waba: string, extra: Record<string, unknown> = {}) {
  return { id: CH, business_id: BIZ, channel_type: 'dedicated', connection_method: 'embedded_signup', is_active: true,
    waba_id: waba, phone_number_id: PNID, phone_number: '+234 801 234 5678', meta_access_token: 'enc', ...extra };
}

let db: MemoryDb;
function client() {
  return { rpc: vi.fn(), from: (table: string) => db.from(table) };
}
function seed(tables: Record<string, any[]>) {
  db = createMemoryDb({ whatsapp_channels: [channelRow('B')], forms: [], native_form_publications: [], events: [], ...tables },
    { native_form_publications: [['form_id', 'revision', 'channel_id', 'phone_number_id', 'waba_id']] });
  m.client = client();
  return m.client;
}
const ids = (result: Awaited<ReturnType<typeof missingForms>>) => result.forms.map(f => f.form.id).sort();

beforeEach(() => { pubSeq = 0; });
afterEach(() => { vi.useRealTimers(); });

describe('S10a missing form rule', () => {
  it('published on A, channel moved to B, no row on B → missing (case 3), and still missing after B → C', async () => {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    const first = await missingForms(c as any, BIZ);
    expect(first.channel).toMatchObject({ id: CH, waba_id: 'B', phone_number_id: PNID });
    expect(ids(first)).toEqual(['f1']);
    expect(first.forms[0]).toMatchObject({ case: 3, current: null, publishedOn: ['A'], retryUsed: false, inFlight: false, revision: revisionOf(f) });
    expect(first.forms[0].metaName).toBe(`Waaiio Form f1 ${revisionOf(f).slice(0, 12)}`);

    // A failed attempt on B, then a second Reconnect B → C (same channel row).
    db.tables.native_form_publications.push(pubRow(f, 'B', 'needs_review', { meta_flow_id: 'flow-b' }));
    db.tables.whatsapp_channels[0].waba_id = 'C';
    const second = await missingForms(c as any, BIZ);
    expect(ids(second)).toEqual(['f1']);
    expect(second.forms[0]).toMatchObject({ case: 3, current: null });
    // Published on A only: B is not "published" so it does not count as an account it is published on.
    expect(second.forms[0].publishedOn).toEqual(['A']);
  });

  it('a form published on B before the move to C counts B as published-on', async () => {
    const f = formRow('f1');
    const c = seed({ whatsapp_channels: [channelRow('C')], forms: [f], native_form_publications: [pubRow(f, 'A', 'published'), pubRow(f, 'B', 'published')] });
    const result = await missingForms(c as any, BIZ);
    expect(result.forms[0].publishedOn.sort()).toEqual(['A', 'B']);
  });

  it('a missing form whose old publication is more than 31 days old is still missing (no time limit)', async () => {
    const f = formRow('f1');
    const old = new Date(Date.now() - 45 * DAY).toISOString();
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published', { claimed_at: old, created_at: old, published_at: old })] });
    expect(ids(await missingForms(c as any, BIZ))).toEqual(['f1']);
  });

  it('published on the current account → not missing', async () => {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'), pubRow(f, 'B', 'published')] });
    expect((await missingForms(c as any, BIZ)).forms).toEqual([]);
  });

  it('form switched off (is_active false) → not missing', async () => {
    const f = formRow('f1', { is_active: false });
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    expect((await missingForms(c as any, BIZ)).forms).toEqual([]);
  });

  it('event form: past event → not missing; upcoming-but-unpublished event → missing; upcoming published → missing', async () => {
    const past = formRow('fpast', { settings: { registration_event_id: EV_PAST } });
    const draft = formRow('fdraft', { settings: { registration_event_id: EV_DRAFT } });
    const live = formRow('flive', { settings: { registration_event_id: EV_LIVE } });
    const gone = formRow('fgone', { settings: { registration_event_id: EV_GONE } });
    const today = new Date().toISOString().slice(0, 10);
    const later = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
    const before = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
    const c = seed({
      forms: [past, draft, live, gone],
      events: [
        { id: EV_PAST, business_id: BIZ, status: 'published', date: before },
        { id: EV_DRAFT, business_id: BIZ, status: 'draft', date: later },
        { id: EV_LIVE, business_id: BIZ, status: 'published', date: today },
      ],
      native_form_publications: [pubRow(past, 'A', 'published'), pubRow(draft, 'A', 'published'), pubRow(live, 'A', 'published'), pubRow(gone, 'A', 'published')],
    });
    expect(ids(await missingForms(c as any, BIZ))).toEqual(['fdraft', 'flive']);

    // The event passes after the move: it stops counting.
    db.tables.events.find(e => e.id === EV_DRAFT)!.date = before;
    expect(ids(await missingForms(c as any, BIZ))).toEqual(['flive']);
  });

  it("an event of another shop is treated as gone (passed): not missing", async () => {
    const f = formRow('f1', { settings: { registration_event_id: EV_X } });
    const c = seed({
      forms: [f],
      events: [{ id: EV_X, business_id: OTHER_BIZ, status: 'published', date: new Date(Date.now() + DAY).toISOString().slice(0, 10) }],
      native_form_publications: [pubRow(f, 'A', 'published')],
    });
    expect((await missingForms(c as any, BIZ)).forms).toEqual([]);
  });

  it('edited form (new revision, only the old revision has a row) → not missing', async () => {
    const before = formRow('f1');
    const after = formRow('f1', { title: 'Edited title' });
    expect(revisionOf(before)).not.toBe(revisionOf(after));
    const c = seed({ forms: [after], native_form_publications: [pubRow(before, 'A', 'published')] });
    expect((await missingForms(c as any, BIZ)).forms).toEqual([]);
  });

  it.each([
    ['shared channel', { channel_type: 'shared' }],
    ['not embedded signup', { connection_method: 'manual' }],
    ['inactive channel', { is_active: false }],
    ['no account id', { waba_id: null }],
    ['no phone number id', { phone_number_id: null }],
  ])('no usable own-number channel (%s) → empty', async (_label, extra) => {
    const f = formRow('f1');
    const c = seed({ whatsapp_channels: [channelRow('B', extra)], forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    expect(await missingForms(c as any, BIZ)).toEqual({ channel: null, forms: [] });
  });

  it('two active own-number channels → empty (ownChannel returns none)', async () => {
    const f = formRow('f1');
    const c = seed({ whatsapp_channels: [channelRow('B'), { ...channelRow('B'), id: 'ch-2' }], forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    expect(await missingForms(c as any, BIZ)).toEqual({ channel: null, forms: [] });
  });

  it("reads are filtered by business: another shop's rows and forms never appear or count (B9-1)", async () => {
    const mine = formRow('f1');
    const theirs = { ...formRow('f-other'), business_id: OTHER_BIZ };
    const c = seed({
      whatsapp_channels: [channelRow('B'), { ...channelRow('B'), id: 'ch-other', business_id: OTHER_BIZ }],
      forms: [mine, theirs],
      native_form_publications: [
        pubRow(mine, 'A', 'published'),
        // Another shop's row on the current account for my form must not hide my missing form.
        { ...pubRow(mine, 'B', 'published'), business_id: OTHER_BIZ },
        // Another shop's published-on-A row on the same channel id must not add their form to my list.
        { ...pubRow(theirs, 'A', 'published'), business_id: OTHER_BIZ },
      ],
    });
    const result = await missingForms(c as any, BIZ);
    expect(ids(result)).toEqual(['f1']);
    expect(result.forms[0].case).toBe(3);

    // The other shop with only another shop's published row: nothing for them from my rows.
    db.tables.native_form_publications = [pubRow(mine, 'A', 'published')];
    db.tables.whatsapp_channels = [{ ...channelRow('B'), business_id: OTHER_BIZ }];
    expect((await missingForms(c as any, OTHER_BIZ)).forms).toEqual([]);
  });

  it("a form id published by this shop but owned by another shop is not listed", async () => {
    const theirs = { ...formRow('f-other'), business_id: OTHER_BIZ };
    const c = seed({ forms: [theirs], native_form_publications: [pubRow(theirs, 'A', 'published')] });
    expect((await missingForms(c as any, BIZ)).forms).toEqual([]);
  });

  describe('case classification, retryUsed and inFlight', () => {
    const settledAt = () => new Date(Date.now() - IN_FLIGHT_MS - 60_000).toISOString();
    const recentAt = () => new Date(Date.now() - IN_FLIGHT_MS + 60_000).toISOString();

    it.each([
      ['needs_review with a Meta form id', { status: 'needs_review', meta_flow_id: 'flow-x' }, 1],
      ['draft with a Meta form id', { status: 'draft', meta_flow_id: 'flow-x' }, 1],
      ['needs_review without a Meta form id', { status: 'needs_review', meta_flow_id: null }, 2],
      ['creating without a Meta form id', { status: 'creating', meta_flow_id: null }, 2],
    ])('%s → case %s', async (_label, row, expected) => {
      const f = formRow('f1');
      const current = pubRow(f, 'B', row.status, { meta_flow_id: row.meta_flow_id, claimed_at: settledAt() });
      const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'), current] });
      const [item] = (await missingForms(c as any, BIZ)).forms;
      expect(item.case).toBe(expected);
      expect(item.current?.id).toBe(current.id);
      expect(item.retryUsed).toBe(false);
      expect(item.inFlight).toBe(false);
    });

    it('auto_retried_at set → retryUsed', async () => {
      const f = formRow('f1');
      const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'),
        pubRow(f, 'B', 'needs_review', { meta_flow_id: 'flow-x', auto_retried_at: settledAt(), claimed_at: settledAt() })] });
      const [item] = (await missingForms(c as any, BIZ)).forms;
      expect(item).toMatchObject({ case: 1, retryUsed: true, inFlight: false });
    });

    it('claimed_at less than 6 minutes ago → inFlight, whatever the status; 6 minutes or more → not', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
      const f = formRow('f1');
      const row = pubRow(f, 'B', 'needs_review', { meta_flow_id: null, claimed_at: recentAt() });
      const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'), row] });
      expect((await missingForms(c as any, BIZ)).forms[0]).toMatchObject({ case: 2, inFlight: true });
      db.tables.native_form_publications[1].status = 'draft';
      db.tables.native_form_publications[1].meta_flow_id = 'flow-x';
      expect((await missingForms(c as any, BIZ)).forms[0]).toMatchObject({ case: 1, inFlight: true });
      vi.setSystemTime(new Date(Date.parse(row.claimed_at) + IN_FLIGHT_MS));
      expect((await missingForms(c as any, BIZ)).forms[0]).toMatchObject({ case: 1, inFlight: false });
    });

    it('a published row on the current account wins over an older failed row (not missing)', async () => {
      const f = formRow('f1');
      const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published'), pubRow(f, 'B', 'published')] });
      expect((await missingForms(c as any, BIZ)).forms).toEqual([]);
    });
  });

  it('no form published on another account → channel returned, forms empty, forms table not read', async () => {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'B', 'published'), pubRow(f, 'A', 'draft')] });
    db.failReads.add('forms');
    expect(await missingForms(c as any, BIZ)).toMatchObject({ channel: { id: CH }, forms: [] });
  });

  it('fails closed: unreadable publications or forms throw instead of reporting "nothing missing"', async () => {
    const f = formRow('f1');
    const c = seed({ forms: [f], native_form_publications: [pubRow(f, 'A', 'published')] });
    db.failReads.add('forms');
    await expect(missingForms(c as any, BIZ)).rejects.toThrow('Forms could not be read.');
    db.failReads.delete('forms');
    db.failReads.add('native_form_publications');
    await expect(missingForms(c as any, BIZ)).rejects.toThrow('Publications could not be read.');
  });
});
