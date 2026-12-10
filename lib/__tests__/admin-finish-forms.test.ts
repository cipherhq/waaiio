/**
 * #1336 S13: support's "Finish forms" tool (app/api/admin/own-number-forms). Handler test over the in-memory
 * Supabase stand-in; only admin auth, the audit writer, the rate limiter, the channel resolver and Meta are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import { compilePublication } from '@/lib/whatsapp-forms/publication';

const m = vi.hoisted(() => {
  const log: any = {}; for (const name of ['info', 'warn', 'error', 'debug']) log[name] = () => {}; log.withContext = () => log;
  return {
    db: null as unknown as MemoryDb, log, rpc: vi.fn(), admin: vi.fn(), audit: vi.fn(), limit: vi.fn(),
    create: vi.fn(), upload: vi.fn(), publish: vi.fn(), status: vi.fn(), assetsFor: vi.fn(),
    resolved: {} as Record<string, any>, beforeWrite: null as null | ((kind: 'update' | 'delete') => void),
  };
});
function client() {
  return {
    rpc: m.rpc,
    from(table: string) {
      const q = m.db.from(table);
      if (table === 'native_form_publications') {
        const insert = q.insert, update = q.update, del = q.delete;
        // Database defaults (M535 + M612): status 'creating', claimed_at now(), auto_retried_at NULL.
        q.insert = (row: any) => insert({ status: 'creating', meta_flow_id: null, auto_retried_at: null, claimed_at: new Date().toISOString(), ...row });
        // A one-shot hook that runs between the route's read and its claim (a concurrent writer).
        q.update = (p: any) => { const h = m.beforeWrite; m.beforeWrite = null; h?.('update'); return update(p); };
        q.delete = () => { const h = m.beforeWrite; m.beforeWrite = null; h?.('delete'); return del(); };
      }
      return q;
    },
  };
}
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => client() }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: (...args: unknown[]) => m.admin(...args) }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: (...args: unknown[]) => m.audit(...args) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: (...args: unknown[]) => m.limit(...args), getRateLimitKey: () => 'test' }));
vi.mock('@/lib/logger', () => ({ logger: m.log, generateRequestId: () => 'test' }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: () => {} }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class {
  resolveByBusinessId = async (id: string) => m.resolved[id] ?? null;
} }));
import { GET, POST } from '@/app/api/admin/own-number-forms/route';

const bizA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', bizB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const chA = 'c1111111-1111-4111-8111-111111111111', chB = 'c2222222-2222-4222-8222-222222222222';
const f1 = 'f1111111-1111-4111-8111-111111111111', f2 = 'f2222222-2222-4222-8222-222222222222', f3 = 'f3333333-3333-4333-8333-333333333333';
const fB = 'fbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const oldA = '1001', newA = '1002', oldB = '2001', newB = '2002';
const def = (title: string) => ({ title, description: null, fields: [{ id: 'name', type: 'text' as const, label: 'Name', required: true }], settings: {} });
const rev = (title: string) => compilePublication(def(title)).revision;
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
let seq = 0;
const pubId = () => `99999999-9999-4999-8999-${String(++seq).padStart(12, '0')}`;
function pub(form: string, title: string, biz: string, ch: string, pn: string, waba: string, extra: Record<string, unknown> = {}) {
  const compiled = compilePublication(def(title));
  return { id: pubId(), form_id: form, business_id: biz, channel_id: ch, phone_number_id: pn, waba_id: waba, revision: compiled.revision,
    config: compiled.config, flow_json: compiled.flowJson, status: 'published', meta_flow_id: '100', auto_retried_at: null, claimed_at: ago(60 * 24), ...extra };
}
let c1: any, c2: any, cB: any;
const rows = () => m.db.tables.native_form_publications as any[];
const row = (id: string) => rows().find(r => r.id === id);
const shopRows = (biz: string) => JSON.stringify(rows().filter(r => r.business_id === biz));
const get = (biz: string) => new NextRequest(`https://example.test/api/admin/own-number-forms?businessId=${biz}`);
const post = (body: Record<string, unknown>) => new NextRequest('https://example.test/api/admin/own-number-forms', { method: 'POST', body: JSON.stringify(body) });
const IN_PROGRESS = 'in progress; try again in a few minutes';

beforeEach(() => {
  vi.clearAllMocks(); seq = 0; m.beforeWrite = null;
  vi.stubEnv('WHATSAPP_NATIVE_FORMS_ENABLED', 'true');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('NETWORK DENIED')));
  m.admin.mockResolvedValue({ userId: 'admin-1' });
  m.audit.mockResolvedValue({});
  m.limit.mockResolvedValue(null);
  c1 = pub(f1, 'Case one', bizA, chA, 'pnA', newA, { status: 'needs_review', meta_flow_id: '5551', auto_retried_at: ago(10), claimed_at: ago(10) });
  c2 = pub(f2, 'Case two', bizA, chA, 'pnA', newA, { status: 'creating', meta_flow_id: null, claimed_at: ago(10) });
  cB = pub(fB, 'Shop B form', bizB, chB, 'pnB', newB, { status: 'needs_review', meta_flow_id: null, claimed_at: ago(10) });
  m.db = createMemoryDb({
    businesses: [{ id: bizA, owner_id: 'ownerA' }, { id: bizB, owner_id: 'ownerB' }],
    whatsapp_channels: [
      { id: chA, business_id: bizA, channel_type: 'dedicated', connection_method: 'embedded_signup', is_active: true, phone_number: '+2348000000001', phone_number_id: 'pnA', waba_id: newA, meta_access_token: 'SECRET-TOKEN-A' },
      { id: chB, business_id: bizB, channel_type: 'dedicated', connection_method: 'embedded_signup', is_active: true, phone_number: '+2348000000002', phone_number_id: 'pnB', waba_id: newB, meta_access_token: 'SECRET-TOKEN-B' },
    ],
    forms: [
      { id: f1, business_id: bizA, is_active: true, ...def('Case one') },
      { id: f2, business_id: bizA, is_active: true, ...def('Case two') },
      { id: f3, business_id: bizA, is_active: true, ...def('Case three') },
      { id: fB, business_id: bizB, is_active: true, ...def('Shop B form') },
    ],
    native_form_publications: [
      pub(f1, 'Case one', bizA, chA, 'pnA', oldA), c1,
      pub(f2, 'Case two', bizA, chA, 'pnA', oldA), c2,
      pub(f3, 'Case three', bizA, chA, 'pnA', oldA),
      pub(fB, 'Shop B form', bizB, chB, 'pnB', oldB), cB,
    ],
  }, { native_form_publications: [['form_id', 'revision', 'channel_id', 'phone_number_id', 'waba_id']] });
  // The stand-in copies seed rows: point the handles at the stored rows so a test can change them.
  c1 = row(c1.id); c2 = row(c2.id); cB = row(cB.id);
  m.create.mockResolvedValue({ flowId: '7770' }); m.upload.mockResolvedValue({ success: true }); m.publish.mockResolvedValue({ success: true });
  // The name the case 2 attempt for "Case two" used, as Meta reports it (S13 bind checks it).
  m.status.mockResolvedValue({ status: 'PUBLISHED', wabaId: newA, name: `Waaiio Case two ${rev('Case two').slice(0, 12)}` });
  m.assetsFor.mockImplementation(() => ({ create: m.create, upload: m.upload, publish: m.publish, status: m.status }));
  m.resolved = {
    [bizA]: { channel: { id: chA, phone_number_id: 'pnA', waba_id: newA }, cloud: { nativeFlowAssets: m.assetsFor } },
    [bizB]: { channel: { id: chB, phone_number_id: 'pnB', waba_id: newB }, cloud: { nativeFlowAssets: m.assetsFor } },
  };
  m.rpc.mockImplementation(async (name: string, args: { p_id: string }) => {
    if (name !== 'complete_native_form_publication_591') return { data: null, error: { message: 'unknown rpc' } };
    const target = rows().find(r => r.id === args.p_id);
    if (!target || target.status !== 'draft' || !target.meta_flow_id) return { data: false, error: null };
    target.status = 'published';
    return { data: true, error: null };
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('S13 access, input and rate limit', () => {
  it('refuses a non-admin (or no aal2) with 403 on GET and POST, and asks for the admin role', async () => {
    m.admin.mockResolvedValue(null);
    const before = JSON.stringify(m.db.tables);
    const g = await GET(get(bizA));
    expect(g.status).toBe(403); expect(await g.json()).not.toHaveProperty('forms');
    const p = await POST(post({ businessId: bizA, formId: f3, action: 'publish' }));
    expect(p.status).toBe(403);
    expect(m.admin).toHaveBeenCalledTimes(2);
    for (const call of m.admin.mock.calls) expect(call[1]).toEqual({ requiredRole: 'admin' });
    expect(JSON.stringify(m.db.tables)).toBe(before); expect(m.assetsFor).not.toHaveBeenCalled(); expect(m.audit).not.toHaveBeenCalled();
  });
  it.each([
    ['GET non-UUID business', () => GET(get('not-a-uuid'))],
    ['POST non-UUID business', () => POST(post({ businessId: 'x', formId: f3, action: 'publish' }))],
    ['POST non-UUID form', () => POST(post({ businessId: bizA, formId: 'nope', action: 'publish' }))],
    ['POST unknown action', () => POST(post({ businessId: bizA, formId: f3, action: 'delete' }))],
  ])('%s → 400 and nothing done', async (_name, call) => {
    const before = JSON.stringify(m.db.tables);
    const res = await call();
    expect(res.status).toBe(400); expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(JSON.stringify(m.db.tables)).toBe(before); expect(m.assetsFor).not.toHaveBeenCalled();
  });
  it('applies the per-shop limit finish-forms:<businessId>, 10 per minute, and a limited call does nothing', async () => {
    m.limit.mockResolvedValueOnce(NextResponse.json({ error: 'Too many requests' }, { status: 429 }));
    const before = JSON.stringify(m.db.tables);
    const res = await POST(post({ businessId: bizA, formId: f3, action: 'publish' }));
    expect(res.status).toBe(429); expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(m.limit).toHaveBeenCalledWith(`finish-forms:${bizA}`, 10, 60_000);
    expect(JSON.stringify(m.db.tables)).toBe(before); expect(m.create).not.toHaveBeenCalled();
    // The next call is within the limit and proceeds.
    expect((await POST(post({ businessId: bizA, formId: f3, action: 'publish' }))).status).toBe(200);
    expect(m.limit).toHaveBeenLastCalledWith(`finish-forms:${bizA}`, 10, 60_000);
  });
});

describe('S13 GET listing', () => {
  it('lists every missing form with case, retry_used, in_progress and meta_name, and no tokens', async () => {
    c2.claimed_at = ago(2);
    const res = await GET(get(bizA));
    expect(res.status).toBe(200); expect(res.headers.get('Cache-Control')).toBe('no-store');
    const text = await res.clone().text();
    const body = await res.json();
    expect(body.account).toBe(newA);
    expect(body.case_2_check).toBe('I checked Facebook: no form with this name exists on this account');
    const byId = Object.fromEntries(body.forms.map((f: any) => [f.form_id, f]));
    expect(Object.keys(byId).sort()).toEqual([f1, f2, f3].sort());
    expect(byId[f1]).toMatchObject({ case: 1, retry_used: true, in_progress: false, status: 'needs_review', meta_flow_id: '5551', meta_name: `Waaiio Case one ${rev('Case one').slice(0, 12)}` });
    expect(byId[f2]).toMatchObject({ case: 2, retry_used: false, in_progress: true, status: 'creating', meta_flow_id: null, meta_name: `Waaiio Case two ${rev('Case two').slice(0, 12)}` });
    expect(byId[f3]).toMatchObject({ case: 3, retry_used: false, in_progress: false, status: null, meta_flow_id: null });
    expect(text).not.toContain('SECRET-TOKEN'); expect(text).not.toMatch(/token/i);
    expect(text).not.toContain(fB);
  });
});

describe('S13 in-flight rule', () => {
  it.each([
    ['needs_review', 'finish', { meta_flow_id: '5551' }],
    ['draft', 'finish', { meta_flow_id: '5551' }],
    ['creating', 'restart', { meta_flow_id: null }],
    ['needs_review', 'bind', { meta_flow_id: null }],
  ])('a row claimed under 6 min ago (status %s) is refused for %s', async (status, action, extra) => {
    const target = action === 'finish' ? c1 : c2;
    Object.assign(target, { status, claimed_at: ago(2), ...extra });
    const before = JSON.stringify(m.db.tables);
    const res = await POST(post({ businessId: bizA, formId: target.form_id, action, checked: true, metaFlowId: '8888' }));
    expect(res.status).toBe(409); expect((await res.json()).error).toBe(IN_PROGRESS);
    expect(JSON.stringify(m.db.tables)).toBe(before);
    expect(m.assetsFor).not.toHaveBeenCalled(); expect(m.rpc).not.toHaveBeenCalled();
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ outcome: 'in_progress' }) }));
  });
});

describe('S13 every change is conditional (claim first)', () => {
  it('finish: a concurrent claim between read and claim affects no row; no Meta call, nothing completed', async () => {
    m.beforeWrite = () => { c1.claimed_at = new Date().toISOString(); };
    const res = await POST(post({ businessId: bizA, formId: f1, action: 'finish' }));
    expect(res.status).toBe(409); expect((await res.json()).error).toBe(IN_PROGRESS);
    expect(row(c1.id)).toMatchObject({ status: 'needs_review', meta_flow_id: '5551' });
    expect(m.db.writes.filter(w => w.table === 'native_form_publications')).toHaveLength(0);
    expect(m.status).not.toHaveBeenCalled(); expect(m.create).not.toHaveBeenCalled(); expect(m.rpc).not.toHaveBeenCalled();
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ outcome: 'claim_lost' }) }));
  });
  it('bind: a concurrent claim affects no row; nothing bound or published', async () => {
    m.status.mockResolvedValue({ status: 'DRAFT', wabaId: newA, name: `Waaiio Case two ${rev('Case two').slice(0, 12)}` });
    m.beforeWrite = () => { c2.claimed_at = new Date().toISOString(); };
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'bind', metaFlowId: '8888' }));
    expect(res.status).toBe(409); expect((await res.json()).error).toBe(IN_PROGRESS);
    expect(row(c2.id).meta_flow_id).toBeNull();
    expect(m.db.writes.filter(w => w.table === 'native_form_publications')).toHaveLength(0);
    expect(m.create).not.toHaveBeenCalled(); expect(m.upload).not.toHaveBeenCalled(); expect(m.publish).not.toHaveBeenCalled(); expect(m.rpc).not.toHaveBeenCalled();
  });
  it('bind: a second admin binding first (meta_flow_id now set) makes this bind affect no row', async () => {
    m.beforeWrite = () => { c2.meta_flow_id = '4444'; };
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'bind', metaFlowId: '8888' }));
    expect(res.status).toBe(409);
    expect(row(c2.id).meta_flow_id).toBe('4444');
    expect(m.db.writes.filter(w => w.table === 'native_form_publications')).toHaveLength(0);
    expect(m.create).not.toHaveBeenCalled(); expect(m.rpc).not.toHaveBeenCalled();
  });
  it('restart: a concurrent claim (claimed_at changed) deletes nothing and publishes nothing', async () => {
    m.beforeWrite = () => { c2.claimed_at = new Date().toISOString(); };
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'restart', checked: true }));
    expect(res.status).toBe(409); expect((await res.json()).error).toBe(IN_PROGRESS);
    expect(row(c2.id)).toBeTruthy();
    expect(m.db.writes).toHaveLength(0);
    expect(m.create).not.toHaveBeenCalled();
  });
  it('restart: claimed_at moved (but older than 6 min) still deletes nothing (exact claimed_at match)', async () => {
    m.beforeWrite = () => { c2.claimed_at = ago(8); };
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'restart', checked: true }));
    expect(res.status).toBe(409);
    expect(row(c2.id)).toBeTruthy(); expect(m.db.writes).toHaveLength(0); expect(m.create).not.toHaveBeenCalled();
  });
});

describe('S13 case 1 finish', () => {
  it('reads Meta status first and completes a PUBLISHED Meta form without create or upload', async () => {
    const res = await POST(post({ businessId: bizA, formId: f1, action: 'finish' }));
    expect(res.status).toBe(200); expect(await res.json()).toEqual({ published: true });
    expect(m.status).toHaveBeenCalledWith('5551');
    expect(m.status.mock.invocationCallOrder[0]).toBeLessThan(m.rpc.mock.invocationCallOrder[0]);
    expect(m.create).not.toHaveBeenCalled(); expect(m.upload).not.toHaveBeenCalled();
    expect(row(c1.id)).toMatchObject({ status: 'published', meta_flow_id: '5551' });
    expect(m.audit).toHaveBeenCalledWith({
      actorId: 'admin-1', action: 'own_number_finish_form', entityType: 'form', entityId: f1,
      details: expect.objectContaining({ business_id: bizA, form_id: f1, case: 1, action: 'finish', outcome: 'published', manual_check: false }),
      ipAddress: null,
    });
  });
  it('a DRAFT Meta form is uploaded and published, still without create', async () => {
    m.status.mockResolvedValueOnce({ status: 'DRAFT', wabaId: newA }).mockResolvedValue({ status: 'PUBLISHED', wabaId: newA });
    expect((await POST(post({ businessId: bizA, formId: f1, action: 'finish' }))).status).toBe(200);
    expect(m.status.mock.invocationCallOrder[0]).toBeLessThan(m.upload.mock.invocationCallOrder[0]);
    expect(m.upload).toHaveBeenCalledOnce(); expect(m.publish).toHaveBeenCalledOnce(); expect(m.create).not.toHaveBeenCalled();
    expect(row(c1.id).status).toBe('published');
  });
  it('a Meta form on another account is not finished and is left needs_review', async () => {
    m.status.mockResolvedValue({ status: 'PUBLISHED', wabaId: oldA });
    const res = await POST(post({ businessId: bizA, formId: f1, action: 'finish' }));
    expect(res.status).toBe(502);
    expect(m.create).not.toHaveBeenCalled(); expect(m.rpc).not.toHaveBeenCalled();
    expect(row(c1.id).status).toBe('needs_review');
  });
  it('finish is refused for a case 2 row (Meta id unknown)', async () => {
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'finish' }));
    expect(res.status).toBe(409); expect(m.assetsFor).not.toHaveBeenCalled(); expect(m.db.writes).toHaveLength(0);
  });
});

describe('S13 case 2 restart and bind', () => {
  it('restart without the manual check → 400 and nothing deleted', async () => {
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'restart' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('I checked Facebook: no form with this name exists on this account');
    expect(row(c2.id)).toBeTruthy(); expect(m.db.writes).toHaveLength(0); expect(m.assetsFor).not.toHaveBeenCalled();
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ case: 2, action: 'restart', outcome: 'not_checked', manual_check: false }) }));
  });
  it('restart with the check deletes the stuck row and publishes fresh with exactly one create', async () => {
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'restart', checked: true }));
    expect(res.status).toBe(200);
    expect(row(c2.id)).toBeUndefined();
    expect(m.db.writes.filter(w => w.kind === 'delete').map(w => w.row.id)).toEqual([c2.id]);
    expect(m.create).toHaveBeenCalledOnce();
    expect(m.create).toHaveBeenCalledWith(`Waaiio Case two ${rev('Case two').slice(0, 12)}`);
    const fresh = rows().filter(r => r.form_id === f2 && r.waba_id === newA);
    expect(fresh).toHaveLength(1); expect(fresh[0]).toMatchObject({ status: 'published', meta_flow_id: '7770', channel_id: chA, phone_number_id: 'pnA' });
    // P3-3: the fresh row is the form's one automatic retry.
    expect(fresh[0].auto_retried_at).toBeTruthy();
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'admin-1', action: 'own_number_finish_form',
      details: expect.objectContaining({ business_id: bizA, form_id: f2, case: 2, action: 'restart', outcome: 'published', manual_check: true }) }));
  });
  it('P3-3: a restart whose fresh publish fails is marked retry-used, so the retry job never retries it', async () => {
    m.create.mockRejectedValueOnce(new Error('meta down'));
    await POST(post({ businessId: bizA, formId: f2, action: 'restart', checked: true }));
    const fresh = rows().filter(r => r.form_id === f2 && r.waba_id === newA);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ status: 'needs_review' });
    expect(fresh[0].auto_retried_at).toBeTruthy();
    const listed = await (await GET(get(bizA))).json();
    expect(listed.forms.find((f: { form_id: string }) => f.form_id === f2)).toMatchObject({ retry_used: true });
  });
  it('bind reads Meta first and refuses an id that is not on the shop\'s current account', async () => {
    m.status.mockResolvedValue({ status: 'PUBLISHED', wabaId: oldA });
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'bind', metaFlowId: '8888' }));
    expect(res.status).toBe(409);
    expect(m.status).toHaveBeenCalledWith('8888');
    expect(m.assetsFor).toHaveBeenCalledWith(newA); expect(m.assetsFor).not.toHaveBeenCalledWith(oldA);
    expect(row(c2.id).meta_flow_id).toBeNull(); expect(m.db.writes).toHaveLength(0);
    expect(m.create).not.toHaveBeenCalled(); expect(m.rpc).not.toHaveBeenCalled();
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ outcome: 'not_on_account', action: 'bind' }) }));
  });
  it('bind refuses a Meta form in an unusable state (e.g. DEPRECATED)', async () => {
    m.status.mockResolvedValue({ status: 'DEPRECATED', wabaId: newA });
    expect((await POST(post({ businessId: bizA, formId: f2, action: 'bind', metaFlowId: '8888' }))).status).toBe(409);
    expect(row(c2.id).meta_flow_id).toBeNull(); expect(m.db.writes).toHaveLength(0);
  });
  it('bind refuses a malformed id before any Meta call', async () => {
    expect((await POST(post({ businessId: bizA, formId: f2, action: 'bind', metaFlowId: 'abc' }))).status).toBe(400);
    expect(m.status).not.toHaveBeenCalled(); expect(m.db.writes).toHaveLength(0);
  });
  it('bind refuses an id another row already holds (A P3-3, B P3-1), before any Meta call', async () => {
    cB.meta_flow_id = '8888';
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'bind', metaFlowId: '8888' }));
    expect(res.status).toBe(409); expect((await res.json()).error).toBe('That form id is already used by another form.');
    expect(m.status).not.toHaveBeenCalled();
    expect(row(c2.id).meta_flow_id).toBeNull(); expect(m.db.writes).toHaveLength(0); expect(m.rpc).not.toHaveBeenCalled();
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ action: 'bind', outcome: 'already_bound' }) }));
  });
  it('bind refuses a form whose name in Meta is not the one this attempt used', async () => {
    m.status.mockResolvedValue({ status: 'PUBLISHED', wabaId: newA, name: `Waaiio Case one ${rev('Case one').slice(0, 12)}` });
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'bind', metaFlowId: '8888' }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(`That form's name in Facebook is not "Waaiio Case two ${rev('Case two').slice(0, 12)}".`);
    expect(row(c2.id).meta_flow_id).toBeNull(); expect(m.db.writes).toHaveLength(0); expect(m.rpc).not.toHaveBeenCalled();
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ action: 'bind', outcome: 'wrong_name' }) }));
  });
  it('two binds of one id racing on different rows: the one that sees the other after its write takes its bind back', async () => {
    // Another bind writes the same id to shop B's row between this bind's read and its write.
    m.beforeWrite = () => { cB.meta_flow_id = '8888'; };
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'bind', metaFlowId: '8888' }));
    expect(res.status).toBe(409); expect((await res.json()).error).toBe('That form id is already used by another form.');
    expect(row(c2.id)).toMatchObject({ meta_flow_id: null, status: 'needs_review' });
    expect(rows().filter(r => r.meta_flow_id === '8888').map(r => r.id)).toEqual([cB.id]);
    expect(m.rpc).not.toHaveBeenCalled(); expect(m.create).not.toHaveBeenCalled();
  });
  it('a good bind binds the id without create and completes', async () => {
    const res = await POST(post({ businessId: bizA, formId: f2, action: 'bind', metaFlowId: ' 8888 ' }));
    expect(res.status).toBe(200);
    expect(m.status.mock.calls[0][0]).toBe('8888');
    expect(m.create).not.toHaveBeenCalled();
    expect(row(c2.id)).toMatchObject({ meta_flow_id: '8888', status: 'published' });
    expect(rows().filter(r => r.form_id === f2 && r.waba_id === newA)).toHaveLength(1);
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ case: 2, action: 'bind', outcome: 'published' }) }));
  });
});

describe('S13 case 3 publish and scope', () => {
  it('publishes a not-attempted form fresh on the current account', async () => {
    const res = await POST(post({ businessId: bizA, formId: f3, action: 'publish' }));
    expect(res.status).toBe(200);
    expect(m.create).toHaveBeenCalledOnce(); expect(m.assetsFor).toHaveBeenCalledWith(newA); expect(m.assetsFor).not.toHaveBeenCalledWith(oldA);
    const fresh = rows().filter(r => r.form_id === f3 && r.waba_id === newA);
    expect(fresh).toHaveLength(1); expect(fresh[0]).toMatchObject({ status: 'published', business_id: bizA, channel_id: chA });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ case: 3, action: 'publish', outcome: 'published' }) }));
  });
  it('publish is refused for a form that already has an attempt (case 1)', async () => {
    expect((await POST(post({ businessId: bizA, formId: f1, action: 'publish' }))).status).toBe(409);
    expect(m.create).not.toHaveBeenCalled(); expect(m.db.writes).toHaveLength(0);
  });
  it('touches only rows of that shop: another shop\'s rows and old-account rows are unchanged', async () => {
    const shopB = shopRows(bizB);
    const oldRows = JSON.stringify(rows().filter(r => r.waba_id === oldA));
    expect((await POST(post({ businessId: bizA, formId: f1, action: 'finish' }))).status).toBe(200);
    expect((await POST(post({ businessId: bizA, formId: f2, action: 'restart', checked: true }))).status).toBe(200);
    expect((await POST(post({ businessId: bizA, formId: f3, action: 'publish' }))).status).toBe(200);
    expect(shopRows(bizB)).toBe(shopB);
    expect(JSON.stringify(rows().filter(r => r.waba_id === oldA))).toBe(oldRows);
    for (const w of m.db.writes) expect(w.row.business_id).toBe(bizA);
    expect(m.assetsFor.mock.calls.every(call => call[0] === newA)).toBe(true);
  });
  it('shop B\'s form id under shop A is refused as not missing and touches nothing', async () => {
    const before = JSON.stringify(m.db.tables);
    const res = await POST(post({ businessId: bizA, formId: fB, action: 'restart', checked: true }));
    expect(res.status).toBe(409);
    expect(JSON.stringify(m.db.tables)).toBe(before); expect(m.assetsFor).not.toHaveBeenCalled();
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ business_id: bizA, form_id: fB, outcome: 'not_missing' }) }));
  });
});
