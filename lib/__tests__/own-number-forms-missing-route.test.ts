/**
 * #1336 S14: GET /api/whatsapp/forms-missing, the owner's banner route. Handler test over the in-memory Supabase
 * stand-in. authenticateRequest is replaced by an owner check over the same data (same 403 for unknown and
 * someone else's shop); every read the route makes is recorded to prove it is filtered by the checked shop (B9-1).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import { compilePublication } from '@/lib/whatsapp-forms/publication';

const m = vi.hoisted(() => {
  const log: any = {}; for (const name of ['info', 'warn', 'error', 'debug']) log[name] = () => {}; log.withContext = () => log;
  return { db: null as unknown as MemoryDb, log, user: 'ownerA', limit: vi.fn(), authOptions: [] as unknown[],
    reads: [] as Array<{ table: string; filters: Array<[string, unknown]> }> };
});
/** A service client that records the eq() filters of every query. */
function recordingClient() {
  return {
    rpc: async () => ({ data: null, error: { message: 'no rpc expected' } }),
    from(table: string) {
      const q = m.db.from(table);
      const entry = { table, filters: [] as Array<[string, unknown]> };
      m.reads.push(entry);
      const eq = q.eq;
      q.eq = (c: string, v: unknown) => { entry.filters.push([c, v]); return eq(c, v); };
      return q;
    },
  };
}
vi.mock('@/lib/api-auth', () => ({
  authenticateRequest: async (request: NextRequest, options: { requireBusinessOwnership?: boolean; businessIdKey?: string }) => {
    m.authOptions.push(options);
    if (!m.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const businessId = request.nextUrl.searchParams.get(options.businessIdKey ?? 'businessId');
    const owned = (m.db.tables.businesses ?? []).find(b => b.id === businessId && b.owner_id === m.user);
    if (!owned) return NextResponse.json({ error: 'Forbidden: you do not own this business' }, { status: 403 });
    return { user: { id: m.user }, businessId, service: recordingClient() };
  },
}));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: (...args: unknown[]) => m.limit(...args), getRateLimitKey: () => 'test' }));
vi.mock('@/lib/logger', () => ({ logger: m.log, generateRequestId: () => 'test' }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: () => {} }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => { throw new Error('the banner route must use the checked service client'); } }));
import { GET } from '@/app/api/whatsapp/forms-missing/route';

const bizA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', bizB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', unknown = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const chA = 'c1111111-1111-4111-8111-111111111111', chB = 'c2222222-2222-4222-8222-222222222222';
const fA = 'f1111111-1111-4111-8111-111111111111', fB = 'f2222222-2222-4222-8222-222222222222';
const def = (title: string) => ({ title, description: null, fields: [{ id: 'name', type: 'text' as const, label: 'Name', required: true }], settings: {} });
let seq = 0;
function pub(form: string, title: string, biz: string, ch: string, pn: string, waba: string, status = 'published') {
  const compiled = compilePublication(def(title));
  return { id: `99999999-9999-4999-8999-${String(++seq).padStart(12, '0')}`, form_id: form, business_id: biz, channel_id: ch, phone_number_id: pn,
    waba_id: waba, revision: compiled.revision, status, meta_flow_id: status === 'published' ? '100' : null, auto_retried_at: null,
    claimed_at: new Date(Date.now() - 60 * 60_000).toISOString() };
}
const channel = (id: string, biz: string, pn: string, waba: string) => ({ id, business_id: biz, channel_type: 'dedicated', connection_method: 'embedded_signup',
  is_active: true, phone_number: '+2348000000000', phone_number_id: pn, waba_id: waba, meta_access_token: 'SECRET' });
const req = (biz: string) => new NextRequest(`https://example.test/api/whatsapp/forms-missing?businessId=${biz}`);
async function missing(biz: string) {
  const res = await GET(req(biz));
  expect(res.status).toBe(200); expect(res.headers.get('Cache-Control')).toBe('no-store');
  const body = await res.json();
  expect(Object.keys(body)).toEqual(['missing']);
  return body.missing as boolean;
}
const pubs = () => m.db.tables.native_form_publications as any[];
const setWaba = (ch: string, waba: string) => { (m.db.tables.whatsapp_channels as any[]).find(c => c.id === ch).waba_id = waba; };

beforeEach(() => {
  vi.clearAllMocks(); seq = 0; m.user = 'ownerA'; m.reads = []; m.authOptions = [];
  vi.stubEnv('WHATSAPP_NATIVE_FORMS_ENABLED', 'true');
  m.limit.mockResolvedValue(null);
  // Shop A: form published on account 1001, channel now on 1002, nothing on 1002 → missing.
  // Shop B: form published on 2001 and on its current 2002 → not missing.
  m.db = createMemoryDb({
    businesses: [{ id: bizA, owner_id: 'ownerA' }, { id: bizB, owner_id: 'ownerB' }],
    whatsapp_channels: [channel(chA, bizA, 'pnA', '1002'), channel(chB, bizB, 'pnB', '2002')],
    forms: [{ id: fA, business_id: bizA, is_active: true, ...def('Shop A form') }, { id: fB, business_id: bizB, is_active: true, ...def('Shop B form') }],
    native_form_publications: [
      pub(fA, 'Shop A form', bizA, chA, 'pnA', '1001'),
      pub(fB, 'Shop B form', bizB, chB, 'pnB', '2001'), pub(fB, 'Shop B form', bizB, chB, 'pnB', '2002'),
    ],
  });
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('S14 route hygiene', () => {
  it('refuses a non-UUID businessId with 400, no-store, before any auth or read', async () => {
    const res = await GET(req('not-a-uuid'));
    expect(res.status).toBe(400); expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(m.authOptions).toHaveLength(0); expect(m.reads).toHaveLength(0);
  });
  it('uses the standard ownership check with businessIdKey businessId', async () => {
    await missing(bizA);
    expect(m.authOptions).toEqual([{ requireBusinessOwnership: true, businessIdKey: 'businessId' }]);
  });
  it('someone else\'s shop and an unknown shop get the same 403 with no data, no-store', async () => {
    const other = await GET(req(bizB));
    const none = await GET(req(unknown));
    expect(other.status).toBe(403); expect(none.status).toBe(403);
    expect(other.headers.get('Cache-Control')).toBe('no-store'); expect(none.headers.get('Cache-Control')).toBe('no-store');
    const [a, b] = [await other.json(), await none.json()];
    expect(a).toEqual(b); expect(a).not.toHaveProperty('missing');
    expect(m.reads).toHaveLength(0); expect(m.limit).not.toHaveBeenCalled();
  });
  it('applies the per-user limit forms-missing:<userId>, 60 per minute; a limited call reads nothing', async () => {
    m.limit.mockResolvedValueOnce(NextResponse.json({ error: 'Too many requests' }, { status: 429 }));
    const res = await GET(req(bizA));
    expect(res.status).toBe(429); expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(m.limit).toHaveBeenCalledWith('forms-missing:ownerA', 60, 60_000);
    expect(m.reads).toHaveLength(0);
    expect(await missing(bizA)).toBe(true);
  });
  it('a read failure gives 503 no-store and no data', async () => {
    m.db.failReads.add('native_form_publications');
    const res = await GET(req(bizA));
    expect(res.status).toBe(503); expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).not.toHaveProperty('missing');
  });
  it('while native forms are switched off: false, after the ownership check, with no form read (A P3-2, B P3-5)', async () => {
    vi.stubEnv('WHATSAPP_NATIVE_FORMS_ENABLED', 'false');
    m.db.failReads.add('native_form_publications');
    expect(await missing(bizA)).toBe(false);
    expect(m.authOptions).toHaveLength(1);
    m.user = 'ownerB';
    expect((await GET(req(bizA))).status).toBe(403);
  });
});

describe('S14 missing rule (S10a)', () => {
  it('is true while a covered form is unpublished on the current account, false once published', async () => {
    expect(await missing(bizA)).toBe(true);
    pubs().push(pub(fA, 'Shop A form', bizA, chA, 'pnA', '1002', 'needs_review'));
    expect(await missing(bizA)).toBe(true);
    pubs().find(r => r.waba_id === '1002').status = 'published';
    expect(await missing(bizA)).toBe(false);
  });
  it('a form missing from an earlier Reconnect stays missing after a second one (A → B → C)', async () => {
    pubs().push(pub(fA, 'Shop A form', bizA, chA, 'pnA', '1002', 'needs_review'));
    setWaba(chA, '1003');
    expect(await missing(bizA)).toBe(true);
    pubs().push(pub(fA, 'Shop A form', bizA, chA, 'pnA', '1003'));
    expect(await missing(bizA)).toBe(false);
  });
  it('a shop with no active own-number channel → false', async () => {
    (m.db.tables.whatsapp_channels as any[]).find(c => c.id === chA).is_active = false;
    expect(await missing(bizA)).toBe(false);
  });
  it('reply holds only { missing }: no ids, names or counts', async () => {
    const res = await GET(req(bizA));
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ missing: true });
    for (const leak of [fA, chA, 'Shop A form', '1001', '1002', 'SECRET']) expect(text).not.toContain(leak);
  });
});

describe('S14 cross-shop negatives (B9-1, B9-2)', () => {
  it('shop B\'s missing forms never turn on shop A\'s banner', async () => {
    // Flip: B missing, A complete.
    setWaba(chB, '2003');
    pubs().push(pub(fA, 'Shop A form', bizA, chA, 'pnA', '1002'));
    // Even a row of shop B carrying shop A's channel id is not read for A.
    pubs().push({ ...pub(fB, 'Shop B form', bizB, chA, 'pnA', '1001') });
    expect(await missing(bizA)).toBe(false);
    m.user = 'ownerB';
    expect(await missing(bizB)).toBe(true);
  });
  it('shop A\'s missing forms never turn on shop B\'s banner', async () => {
    m.user = 'ownerB';
    expect(await missing(bizB)).toBe(false);
    m.user = 'ownerA';
    expect(await missing(bizA)).toBe(true);
  });
  it('every read is filtered by the checked business id', async () => {
    await missing(bizA);
    const tables = m.reads.map(r => r.table);
    expect(tables).toEqual(expect.arrayContaining(['whatsapp_channels', 'native_form_publications', 'forms']));
    for (const read of m.reads) {
      expect(read.filters).toContainEqual(['business_id', bizA]);
      expect(read.filters.some(([c, v]) => c === 'business_id' && v !== bizA)).toBe(false);
    }
    expect(m.reads.find(r => r.table === 'native_form_publications')!.filters).toContainEqual(['channel_id', chA]);
    expect(m.reads.find(r => r.table === 'whatsapp_channels')!.filters).toEqual(expect.arrayContaining([
      ['business_id', bizA], ['channel_type', 'dedicated'], ['connection_method', 'embedded_signup'], ['is_active', true]]));
  });
});
