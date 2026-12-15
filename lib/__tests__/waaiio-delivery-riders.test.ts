/**
 * Waaiio Delivery PR-4 rider library (M605): keyed HMAC and masking (WD-F48), the name match (WD-F46), Paystack
 * resolve/recipient fail closed (Release Gate V2 §4), photo checks into the private bucket only (AT-27f), the
 * WhatsApp RIDER JOIN / BANK handler and the retention sweep. The database functions themselves are proven on real
 * PostgreSQL in waaiio-delivery-605.pg.test.ts; here the database is a small in-memory stand-in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identityHmac, maskedNumber, namesMatch, normaliseAccountNumber, normaliseIdNumber, uploadToken } from '@/lib/waaiio-delivery/riders/identity';
import { clearBankCache, createRecipient, findBanks, listBanks, resolveAccount } from '@/lib/waaiio-delivery/riders/paystack';
import { sniffImage, storeRiderDocument, storeRecordedDocument, RIDER_DOCUMENTS_BUCKET } from '@/lib/waaiio-delivery/riders/documents';
import { clearRiderSwitchCache, handlePoolRiderMessage, parseDate, parsePhone } from '@/lib/waaiio-delivery/riders/whatsapp';
import { sweepRiderDocuments } from '@/lib/waaiio-delivery/riders/retention';
import { ORIENTATION, RIDER_COPY } from '@/lib/waaiio-delivery/riders/copy';
// A made-up test-mode key, built at runtime so the secret scan does not mistake it for a real one.
const FAKE_KEY = ['sk', 'test', '605'].join('_');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
const RIDER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const APP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CITY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PHONE = '2348031234567';

beforeEach(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'test-key-605';
  process.env.PAYSTACK_RIDER_PAYOUT_SECRET_KEY = FAKE_KEY;
  clearBankCache();
  clearRiderSwitchCache();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('identity (WD-F48, WD-F46)', () => {
  it('stores last 4 plus a keyed HMAC, never the number; a NIN has one label whether typed as the ID or as the NIN', () => {
    const m = maskedNumber('nin', '12345678901');
    expect(m).toEqual({ last4: '8901', hmac: identityHmac('nin', '12345678901') });
    expect(m.hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(m)).not.toContain('12345678901');
    // Keyed: another server secret gives another value; not a plain hash of the number.
    process.env.TOKEN_ENCRYPTION_KEY = 'other';
    expect(identityHmac('nin', '12345678901')).not.toBe(m.hmac);
    delete process.env.TOKEN_ENCRYPTION_KEY;
    expect(() => identityHmac('nin', '1')).toThrow(/TOKEN_ENCRYPTION_KEY/);
  });

  it('checks ID and account numbers', () => {
    expect(normaliseIdNumber('nin', ' 123 4567 8901 ')).toBe('12345678901');
    expect(normaliseIdNumber('nin', '1234567890')).toBeNull();
    expect(normaliseIdNumber('voters_card', '90f5 b123 4567 8901 23a')).toBe('90F5B1234567890123A');
    expect(normaliseIdNumber('drivers_licence', 'ABC12345AA12')).toBe('ABC12345AA12');
    expect(normaliseIdNumber('drivers_licence', 'AB1')).toBeNull();
    expect(normaliseAccountNumber('0123-456-789')).toBe('0123456789');
    expect(normaliseAccountNumber('12345')).toBeNull();
  });

  it('name match: order, case, punctuation and one slip in a long name pass; fewer than two names in common do not', () => {
    expect(namesMatch('Ada Obi', 'OBI ADA CHIOMA')).toBe(true);
    expect(namesMatch('Adaeze Okonkwo-Obi', 'OKONKWO OBI ADAEZE')).toBe(true);
    expect(namesMatch('Chukwuemeka Obi', 'OBI CHUKWUEMEKAA')).toBe(true);
    expect(namesMatch('Ada Obi', 'OBI JOHN')).toBe(false);
    expect(namesMatch('Ada Obi', 'ADA')).toBe(false);
    expect(namesMatch('Ada', 'ADA OBI')).toBe(false);
    expect(namesMatch('Ada Obi', 'ADE OBA')).toBe(false); // short names must match exactly
  });
});

describe('Paystack (Release Gate V2 §4 resolve-account; test keys only, fetch is stubbed)', () => {
  it('fails closed without the rider payout key; never calls Paystack', async () => {
    delete process.env.PAYSTACK_RIDER_PAYOUT_SECRET_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await resolveAccount('0123456789', '058')).toEqual({ ok: false, reason: 'not_configured' });
    expect(await createRecipient('ADA OBI', '0123456789', '058')).toEqual({ ok: false, reason: 'not_configured' });
    expect(await listBanks()).toEqual({ ok: false, reason: 'not_configured' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves the account name with the rider payout key; a 422 is not found, a 5xx or timeout is unavailable', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: true, data: { account_name: '  ADA   OBI ' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await resolveAccount('0123456789', '058')).toEqual({ ok: true, value: 'ADA OBI' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.paystack.co/bank/resolve?account_number=0123456789&bank_code=058');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_KEY}`);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ status: false, message: 'Could not resolve' }), { status: 422 }));
    expect(await resolveAccount('0123456789', '058')).toEqual({ ok: false, reason: 'not_found' });
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 502 }));
    expect(await resolveAccount('0123456789', '058')).toEqual({ ok: false, reason: 'unavailable' });
    fetchMock.mockRejectedValueOnce(new Error('timeout'));
    expect(await resolveAccount('0123456789', '058')).toEqual({ ok: false, reason: 'unavailable' });
    expect(await resolveAccount('12', '058')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('creates a NUBAN recipient; finds banks by name', async () => {
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(url.includes('/bank?')
      ? { status: true, data: [{ code: '058', name: 'Guaranty Trust Bank', active: true }, { code: '044', name: 'Access Bank', active: true },
        { code: '063', name: 'Access Bank (Diamond)', active: true }, { code: '999', name: 'Old Bank', active: false }] }
      : { status: true, data: { recipient_code: 'RCP_abc123' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await createRecipient('ADA OBI', '0123456789', '058')).toEqual({ ok: true, value: 'RCP_abc123' });
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body)).toEqual({ type: 'nuban', name: 'ADA OBI', account_number: '0123456789',
      bank_code: '058', currency: 'NGN' });
    const banks = await listBanks();
    expect(banks.ok && banks.value.map(b => b.code)).toEqual(['058', '044', '063']);
    if (!banks.ok) throw new Error('no banks');
    expect(findBanks(banks.value, 'access bank').map(b => b.code)).toEqual(['044']);
    expect(findBanks(banks.value, 'access').map(b => b.code)).toEqual(['044']);
    expect(findBanks(banks.value, 'guaranty').map(b => b.code)).toEqual(['058']);
    expect(findBanks(banks.value, 'x')).toEqual([]);
  });
});

/** A storage + rpc stand-in that records what was uploaded where. */
function fakeDb(rpcImpl: (fn: string, args: any) => any) {
  const uploads: Array<{ bucket: string; path: string; type: string }> = [];
  const removed: string[] = [];
  const files = new Map<string, Buffer>();
  const rpc = vi.fn(async (fn: string, args: any) => {
    try { return { data: await rpcImpl(fn, args), error: null }; } catch (e) { return { data: null, error: { message: String((e as Error).message) } }; }
  });
  const tables: Record<string, any> = {};
  const db: any = {
    rpc,
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, buf: Buffer, o: { contentType: string }) => { uploads.push({ bucket, path, type: o.contentType }); files.set(path, buf); return { error: null }; },
        remove: async (paths: string[]) => { removed.push(...paths); return { error: null }; },
        download: async (path: string) => (files.has(path) ? { data: new Blob([new Uint8Array(files.get(path)!)]), error: null } : { data: null, error: { message: 'no' } }),
      }),
    },
    from: (table: string) => {
      const q: any = {};
      for (const k of ['select', 'eq', 'order', 'limit', 'in']) q[k] = () => q;
      q.maybeSingle = async () => ({ data: tables[table] ?? null, error: null });
      q.then = (res: any) => res({ data: tables[`${table}[]`] ?? [], error: null });
      return q;
    },
  };
  return { db, rpc, uploads, removed, files, tables };
}

describe('documents (AT-27f, WD-F48)', () => {
  it('recognises JPEG and PNG by their bytes only', () => {
    expect(sniffImage(JPEG)).toBe('image/jpeg');
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(Buffer.from('%PDF-1.4'))).toBeNull();
    expect(sniffImage(Buffer.from('GIF89a'))).toBeNull();
  });

  it('a WhatsApp photo goes only to the private rider-documents bucket under the rider; a refusal removes it again', async () => {
    const f = fakeDb(async (fn) => (fn === 'svc_wdr_add_document' ? { id: 'doc-1', application: { id: APP } } : null));
    const r = await storeRiderDocument(f.db, { applicationId: APP, riderId: RIDER, kind: 'id_photo', buffer: JPEG, phone: PHONE, adminId: null });
    expect(r).toMatchObject({ ok: true, documentId: 'doc-1' });
    expect(f.uploads).toEqual([{ bucket: RIDER_DOCUMENTS_BUCKET, path: expect.stringMatching(new RegExp(`^${RIDER}/[0-9a-f-]{36}\\.jpg$`)), type: 'image/jpeg' }]);
    const args = f.rpc.mock.calls[0][1];
    expect(args).toMatchObject({ p_kind: 'id_photo', p_content_type: 'image/jpeg', p_size: JPEG.length, p_phone: PHONE, p_admin_id: null });
    expect(args.p_sha256).toMatch(/^[0-9a-f]{64}$/);

    const refused = fakeDb(async () => ({ refused: 'not_open' }));
    expect(await storeRiderDocument(refused.db, { applicationId: APP, riderId: RIDER, kind: 'selfie', buffer: PNG, phone: PHONE, adminId: null }))
      .toEqual({ ok: false, reason: 'refused', refusal: 'not_open' });
    expect(refused.removed).toEqual([refused.uploads[0].path]);

    const none = fakeDb(async () => null);
    expect(await storeRiderDocument(none.db, { applicationId: APP, riderId: RIDER, kind: 'selfie', buffer: Buffer.from('%PDF'), phone: PHONE, adminId: null }))
      .toEqual({ ok: false, reason: 'not_image' });
    expect(await storeRiderDocument(none.db, { applicationId: APP, riderId: RIDER, kind: 'selfie', buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 0xff), phone: PHONE, adminId: null }))
      .toEqual({ ok: false, reason: 'too_large' });
    expect(none.uploads).toEqual([]);
    expect(none.rpc).not.toHaveBeenCalled();
  });

  const confirm = (db: any, path: string, token: unknown = uploadToken(APP, path), applicationId = APP) =>
    storeRecordedDocument(db, { applicationId, kind: 'licence', path, adminId: 'admin-1', uploadToken: token });

  it('desk upload: the server reads the file back; a PNG named .jpg or a non-image is removed and not recorded', async () => {
    const f = fakeDb(async () => ({ id: 'doc-2', application: { id: APP } }));
    f.files.set(`${RIDER}/x.jpg`, PNG);
    expect(await confirm(f.db, `${RIDER}/x.jpg`)).toEqual({ ok: false, reason: 'not_image' });
    expect(f.removed).toEqual([`${RIDER}/x.jpg`]);
    f.files.set(`${RIDER}/y.jpg`, JPEG);
    expect(await confirm(f.db, `${RIDER}/y.jpg`)).toMatchObject({ ok: true, documentId: 'doc-2' });
    expect(f.rpc.mock.calls.at(-1)![1]).toMatchObject({ p_admin_id: 'admin-1', p_phone: null, p_storage_path: `${RIDER}/y.jpg` });
  });

  it('desk upload: confirming the same photo twice is a replay and the file is kept', async () => {
    let calls = 0;
    const f = fakeDb(async () => (calls++ === 0 ? { id: 'doc-3', application: { id: APP } } : { id: 'doc-3', replayed: true, application: { id: APP } }));
    f.files.set(`${RIDER}/z.jpg`, JPEG);
    expect(await confirm(f.db, `${RIDER}/z.jpg`)).toMatchObject({ ok: true, documentId: 'doc-3' });
    expect(await confirm(f.db, `${RIDER}/z.jpg`)).toMatchObject({ ok: true, documentId: 'doc-3', replayed: true });
    expect(f.removed).toEqual([]);
  });

  it('desk upload: a recorded path is never removed, even when the database refuses it here', async () => {
    const f = fakeDb(async () => ({ refused: 'path_taken' }));
    f.tables.rider_documents = { id: 'doc-other' };
    f.files.set(`${RIDER}/r.jpg`, JPEG);
    expect(await confirm(f.db, `${RIDER}/r.jpg`)).toEqual({ ok: false, reason: 'refused', refusal: 'path_taken' });
    // A database error does not remove a recorded file either.
    const g = fakeDb(async () => { throw new Error('connection reset'); });
    g.tables.rider_documents = { id: 'doc-4' };
    g.files.set(`${RIDER}/s.jpg`, JPEG);
    expect(await confirm(g.db, `${RIDER}/s.jpg`)).toMatchObject({ ok: false, reason: 'refused' });
    expect([...f.removed, ...g.removed]).toEqual([]);
  });

  it('desk upload: a path not issued for this sign-up (another sign-up\'s, or no token) is refused before storage is touched', async () => {
    const f = fakeDb(async () => ({ id: 'never' }));
    f.files.set(`${RIDER}/f.jpg`, JPEG);
    const OTHER_APP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    // A token issued for another sign-up's upload, or none at all.
    for (const token of [uploadToken(OTHER_APP, `${RIDER}/f.jpg`), null, '', 'x'.repeat(64)]) {
      expect(await confirm(f.db, `${RIDER}/f.jpg`, token)).toEqual({ ok: false, reason: 'refused', refusal: 'upload_not_issued' });
    }
    expect(f.removed).toEqual([]);
    expect(f.rpc).not.toHaveBeenCalled();
    expect(f.files.has(`${RIDER}/f.jpg`)).toBe(true);
  });
});

describe('retention sweep (WD-F48)', () => {
  it('removes the file, then marks the row; a failed removal leaves the row for next time', async () => {
    let round = 0;
    const f = fakeDb(async (fn, args) => {
      if (fn === 'svc_wdr_documents_due') return round++ === 0 ? [{ id: 'd1', storage_path: `${RIDER}/a.jpg` }, { id: 'd2', storage_path: `${RIDER}/b.jpg` }] : [];
      return null;
    });
    expect(await sweepRiderDocuments(f.db)).toEqual({ deleted: 2, failed: 0 });
    expect(f.removed).toEqual([`${RIDER}/a.jpg`, `${RIDER}/b.jpg`]);
    expect(f.rpc.mock.calls.filter(c => c[0] === 'svc_wdr_document_deleted').map(c => c[1].p_document_id)).toEqual(['d1', 'd2']);
  });
});

describe('dates and phones', () => {
  it('parses DD/MM/YYYY only for real dates; phone numbers need the country code', () => {
    expect(parseDate('25/12/1995')).toBe('1995-12-25');
    expect(parseDate('5-1-2000')).toBe('2000-01-05');
    expect(parseDate('31/02/2000')).toBeNull();
    expect(parseDate('1995-12-25')).toBeNull();
    expect(parsePhone('+234 801 234 5678')).toBe('2348012345678');
    expect(parsePhone('0801')).toBeNull();
  });
});

// ── The WhatsApp handler ──

type App = { id: string; status: string; step: string | null; step_data: Record<string, any>; full_name: string | null; id_type: string | null;
  emergency_name: string | null; decision_reason: string | null; missing: string[]; channel: string };

function riderWorld(o: { on?: boolean; signup?: boolean; member?: string | null; app?: Partial<App> | null; bankChange?: boolean; memberStep?: any } = {}) {
  const app: App | null = o.app === null ? null : { id: APP, status: 'in_progress', step: null, step_data: {}, full_name: null, id_type: null,
    emergency_name: null, decision_reason: null, channel: 'whatsapp', missing: ['full_name', 'date_of_birth', 'city'], ...(o.app ?? {}) };
  const sent: string[] = [];
  const buttons: Array<{ body: string; ids: string[] }> = [];
  const f = fakeDb(async (fn, a) => {
    switch (fn) {
      case 'svc_wdr_whatsapp_state':
        return { open: true, member_status: o.member ?? null, member_name: 'Ada Obi', member_step: o.memberStep ?? null,
          application: app && app.step ? app : (app && o.app ? app : null), bank_change: o.bankChange ? { id: 'chg', bank_name: 'Access Bank', account_last4: '0004' } : null };
      case 'svc_wdr_start': return { application: { ...app!, step: null }, resumed: false };
      case 'svc_wdr_answer':
        if (!app) return { refused: 'not_open' };
        if (a.p_field === 'full_name') { app.full_name = a.p_value; app.missing = app.missing.filter(m => m !== 'full_name'); }
        else if (a.p_field) app.missing = app.missing.filter(m => m !== a.p_field && !(a.p_field === 'nin_number' && m === 'nin_number'));
        app.step = a.p_step; app.step_data = a.p_step_data;
        return { application: { ...app } };
      case 'svc_wdr_add_document': app!.missing = app!.missing.filter(m => m !== a.p_kind); return { id: 'doc', application: { ...app! } };
      case 'svc_wdr_signup_bank': app!.missing = app!.missing.filter(m => m !== 'bank'); return { id: 'acct', application: { ...app! } };
      case 'svc_wdr_submit': return { status: 'submitted' };
      case 'svc_wdr_withdraw': return { status: 'withdrawn' };
      case 'svc_wdr_member_step': return { step: a.p_step };
      case 'svc_wdr_bank_change_reply': return a.p_yes ? { status: 'awaiting_admin', id: 'chg' } : { status: 'cancelled', id: 'chg' };
      case 'svc_wdr_bank_change_start': return { id: 'chg', status: 'awaiting_rider' };
      default: throw new Error(`unexpected ${fn}`);
    }
  });
  f.tables['delivery_operational_settings[]'] = [
    { key: 'waaiio_delivery_enabled', value: o.on ?? true },
    { key: 'waaiio_delivery_rider_signup_enabled', value: o.signup ?? false },
  ];
  f.tables.riders = { id: RIDER };
  f.tables['delivery_cities[]'] = [{ id: CITY, name: 'Lagos' }];
  f.tables.rider_terms = { version: 1, body: 'Rider terms text.' };
  const sender: any = {
    sendText: vi.fn(), sendButtons: vi.fn(),
    sendPlatformText: vi.fn(async (m: { text: string }) => { sent.push(m.text); return { success: true }; }),
    sendPlatformButtons: vi.fn(async (m: { body: string; buttons: Array<{ id: string; title: string }> }) => {
      buttons.push({ body: m.body, ids: m.buttons.map(b => b.id) });
      for (const b of m.buttons) expect(b.title.length).toBeLessThanOrEqual(20);
      return { success: true };
    }),
  };
  const say = (text: string, media: { id: string } | null = null, download: any = null) =>
    handlePoolRiderMessage({ supabase: f.db, sender, from: PHONE, text, media, download });
  return { f, app, sent, buttons, sender, say };
}

describe('WhatsApp RIDER JOIN (WD-F46, AT-23)', () => {
  it('switched off: one cached setting read, nothing else, the bot answers', async () => {
    const w = riderWorld({ on: false });
    expect(await w.say('RIDER JOIN')).toBe(false);
    expect(await w.say('hello')).toBe(false);
    expect(w.f.rpc).not.toHaveBeenCalled();
    expect(w.sent).toEqual([]);
  });

  it('M619: both switches off is the same as before — the bot answers', async () => {
    const w = riderWorld({ on: false, signup: false });
    expect(await w.say('RIDER JOIN')).toBe(false);
    expect(w.f.rpc).not.toHaveBeenCalled();
    expect(w.sent).toEqual([]);
  });

  it('M619: the sign-up-only switch alone opens RIDER JOIN and BANK; a garbage setting value does not', async () => {
    const w = riderWorld({ on: false, signup: true, app: { step: null } });
    expect(await w.say('RIDER JOIN')).toBe(true);
    expect(w.sent).toEqual([RIDER_COPY.welcome]);
    clearRiderSwitchCache();
    const member = riderWorld({ on: false, signup: true, member: 'approved', app: null });
    expect(await member.say('BANK')).toBe(true);
    expect(member.sent.length).toBeGreaterThan(0);
    clearRiderSwitchCache();
    const odd = riderWorld({ on: false, app: { step: null } });
    odd.f.tables['delivery_operational_settings[]'] = [{ key: 'waaiio_delivery_rider_signup_enabled', value: 'true' }, { key: 'other', value: true }];
    expect(await odd.say('RIDER JOIN')).toBe(false);
  });

  it('ordinary messages from someone with no sign-up go to the bot', async () => {
    const w = riderWorld({ app: null });
    expect(await w.say('hi, I want to order')).toBe(false);
    expect(await w.say('RIDER')).toBe(false);
    expect(w.sent).toEqual([]);
  });

  it('RIDER JOIN starts with the approved welcome (W-D60), then each answer asks the next missing item', async () => {
    const w = riderWorld({ app: { step: null } });
    expect(await w.say('  rider join ')).toBe(true);
    expect(w.sent).toEqual([RIDER_COPY.welcome]);
    expect(w.app!.step).toBe('full_name');
    expect(await w.say('Ada Obi')).toBe(true);
    expect(w.app!.full_name).toBe('Ada Obi');
    expect(w.sent.at(-1)).toBe(RIDER_COPY.dateOfBirth);
    expect(w.app!.step).toBe('date_of_birth');
    expect(await w.say('31/02/1990')).toBe(true);
    expect(w.sent.at(-1)).toBe(RIDER_COPY.dateInvalid);
    expect(await w.say('25/12/1995')).toBe(true);
    expect(w.f.rpc.mock.calls.some(c => c[0] === 'svc_wdr_answer' && c[1].p_field === 'date_of_birth' && c[1].p_value === '1995-12-25')).toBe(true);
    expect(w.buttons.at(-1)).toEqual({ body: RIDER_COPY.city, ids: [`wdr:city:${CITY}`] });
    // Every message is a platform send; nothing is billed to a shop.
    expect(w.sender.sendText).not.toHaveBeenCalled();
    expect(w.sender.sendButtons).not.toHaveBeenCalled();
  });

  it('the ID number reaches the database only as last 4 + keyed HMAC', async () => {
    const w = riderWorld({ app: { step: 'id_number', id_type: 'nin', missing: ['id_number', 'nin_photo'] } });
    expect(await w.say('1234 5678 901')).toBe(true);
    const call = w.f.rpc.mock.calls.find(c => c[0] === 'svc_wdr_answer' && c[1].p_field === 'id_number')!;
    expect(call[1].p_value).toEqual({ last4: '8901', hmac: identityHmac('nin', '12345678901') });
    expect(JSON.stringify(w.f.rpc.mock.calls)).not.toContain('12345678901');
    expect(w.sent.at(-1)).toBe(RIDER_COPY.photo('your NIN slip or NIN card'));
  });

  it('a photo step takes a WhatsApp image into the private bucket; text or a PDF is asked for again', async () => {
    const w = riderWorld({ app: { step: 'selfie', missing: ['selfie', 'licence'] } });
    expect(await w.say('here')).toBe(true);
    expect(w.sent.at(-1)).toBe(RIDER_COPY.photoNeeded('your face (a selfie), in good light'));
    const download = vi.fn(async () => ({ ok: true, buffer: Buffer.from('%PDF-1.4'), mimeType: 'image/jpeg' }));
    expect(await w.say('', { id: 'm1' }, download)).toBe(true);
    expect(w.sent.at(-1)).toBe(RIDER_COPY.photoBad);
    expect(w.f.uploads).toEqual([]);
    download.mockResolvedValueOnce({ ok: true, buffer: JPEG, mimeType: 'image/jpeg' });
    expect(await w.say('', { id: 'm2' }, download)).toBe(true);
    expect(download).toHaveBeenLastCalledWith('m2', 5 * 1024 * 1024);
    expect(w.f.uploads.map(u => u.bucket)).toEqual(['rider-documents']);
    expect(w.sent.at(-1)).toBe(RIDER_COPY.photo("your rider's or driver's licence"));
  });

  it('bank: name → account → Paystack resolve, name match and recipient → stored masked with the match result', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
      url.includes('/bank?') ? { status: true, data: [{ code: '058', name: 'Guaranty Trust Bank' }] }
        : url.includes('/bank/resolve') ? { status: true, data: { account_name: 'OBI ADA' } }
          : { status: true, data: { recipient_code: 'RCP_x9y8z7' } }), { status: 200 })));
    const w = riderWorld({ app: { step: 'bank_name', full_name: 'Ada Obi', missing: ['bank', 'emergency_contact'] } });
    expect(await w.say('Guaranty')).toBe(true);
    expect(w.app!.step).toBe('account_number');
    expect(w.app!.step_data).toEqual({ bank_code: '058', bank_name: 'Guaranty Trust Bank' });
    expect(await w.say('123')).toBe(true);
    expect(w.sent.at(-1)).toBe(RIDER_COPY.accountInvalid);
    expect(await w.say('0123456789')).toBe(true);
    const bank = w.f.rpc.mock.calls.find(c => c[0] === 'svc_wdr_signup_bank')![1];
    expect(bank).toMatchObject({ p_bank_code: '058', p_bank_name: 'Guaranty Trust Bank', p_last4: '6789', p_resolved_name: 'OBI ADA',
      p_name_match: 'pass', p_recipient_code: 'RCP_x9y8z7', p_hmac: identityHmac('bank', '0123456789') });
    expect(JSON.stringify(w.f.rpc.mock.calls)).not.toContain('0123456789');
    expect(w.sent.at(-1)).toBe(RIDER_COPY.emergencyName);
  });

  it('orientation: all five right passes; one wrong starts again', async () => {
    const w = riderWorld({ app: { step: 'orientation', step_data: { i: 0, score: 0 }, missing: ['orientation', 'terms'] } });
    for (let i = 0; i < 5; i++) await w.say(`wdr:or:${i}:${i === 2 ? 0 : ORIENTATION[i].answer}`);
    expect(w.sent.at(-1)).toBe(RIDER_COPY.orientationRetry(4));
    expect(w.app!.step_data).toEqual({ i: 0, score: 0 });
    expect(w.f.rpc.mock.calls.some(c => c[1]?.p_field === 'orientation' && c[1].p_value === 4)).toBe(true);
    for (let i = 0; i < 5; i++) await w.say(`wdr:or:${i}:${ORIENTATION[i].answer}`);
    expect(w.sent).toContain(RIDER_COPY.orientationPassed);
    expect(w.buttons.at(-1)!.ids).toEqual(['wdr:terms:agree', 'wdr:terms:cancel']);
    // Terms → submit → W-D61.
    await w.say('wdr:terms:agree');
    expect(w.sent.at(-1)).toBe(RIDER_COPY.submitted('rider'));
  });

  it('CANCEL withdraws the sign-up', async () => {
    const w = riderWorld({ app: { step: 'plate_number', missing: ['plate_number'] } });
    expect(await w.say('cancel')).toBe(true);
    expect(w.f.rpc.mock.calls.map(c => c[0])).toContain('svc_wdr_withdraw');
    expect(w.sent.at(-1)).toBe(RIDER_COPY.cancelled);
  });
});

describe('WhatsApp review fixes (PR #1318)', () => {
  it('a database error answers exactly the approved error line, once, and the message never goes to the bot', async () => {
    const w = riderWorld({ app: { step: 'full_name' } });
    w.f.rpc.mockImplementation(async () => ({ data: null, error: { message: 'connection reset' } }));
    // Even the state read failing: this may be a sign-up answer (a NIN, an account number), so it is handled here.
    expect(await w.say('12345678901')).toBe(true);
    expect(w.sent).toEqual(['Something went wrong. Please try again.']);
    expect(RIDER_COPY.error).toBe('Something went wrong. Please try again.');

    const x = riderWorld({ app: { step: 'full_name' } });
    const real = x.f.rpc.getMockImplementation()!;
    x.f.rpc.mockImplementation(async (fn: string, a: any) => (fn === 'svc_wdr_answer' ? { data: null, error: { message: 'deadlock detected' } } : real(fn, a)));
    expect(await x.say('Ada Obi')).toBe(true);
    expect(x.sent).toEqual([RIDER_COPY.error]);
    expect(x.sent).not.toContain(RIDER_COPY.closed);
  });

  it('a refusal that is not "closed" never says the pool is not taking riders', async () => {
    const w = riderWorld({ app: { step: 'lasrra_held' } });
    const real = w.f.rpc.getMockImplementation()!;
    w.f.rpc.mockImplementation(async (fn: string, a: any) => (fn === 'svc_wdr_answer' ? { data: { refused: 'not_open' }, error: null } : real(fn, a)));
    expect(await w.say('wdr:lasrra_held:no')).toBe(true);
    expect(w.sent).toEqual([RIDER_COPY.error]);
  });

  it('after the 30-minute step expiry, "I want jollof rice" reaches the shop bot; RIDER JOIN resumes the sign-up', async () => {
    // The database returns the sign-up with no step once step_at is over 30 minutes old.
    const w = riderWorld({ app: { step: null, full_name: 'Ada Obi', missing: ['date_of_birth', 'city'] } });
    expect(await w.say('I want jollof rice')).toBe(false);
    expect(w.sent).toEqual([]);
    expect(w.f.rpc.mock.calls.map(c => c[0])).toEqual(['svc_wdr_whatsapp_state']);
    expect(await w.say('RIDER JOIN')).toBe(true);
    expect(w.sent.at(-1)).toBe(RIDER_COPY.dateOfBirth);
  });

  it('a desk-entered account is shown to the rider; YES confirms it, NO says it will not be used', async () => {
    const acct = { bank_name: 'GTBank', account_last4: '7890' };
    const w = riderWorld({ app: { step: null, channel: 'desk', full_name: 'Ada Obi', missing: ['bank_confirm', 'orientation'], pending_account: acct } as any });
    expect(await w.say('RIDER JOIN')).toBe(true);
    expect(w.buttons.at(-1)).toEqual({ body: RIDER_COPY.deskBankConfirm('GTBank', '7890'), ids: ['wdr:bank_confirm:yes', 'wdr:bank_confirm:no'] });
    expect(RIDER_COPY.deskBankConfirm('GTBank', '7890')).toBe('Waaiio staff added GTBank ••••7890 as your payout account. Is this your account?');
    expect(await w.say('wdr:bank_confirm:yes')).toBe(true);
    expect(w.f.rpc.mock.calls.find(c => c[0] === 'svc_wdr_answer' && c[1].p_field === 'bank_confirm')![1]).toMatchObject({ p_value: true, p_phone: PHONE });
    expect(w.sent).not.toContain(RIDER_COPY.deskBankRefused);

    const n = riderWorld({ app: { step: 'bank_confirm', channel: 'desk', full_name: 'Ada Obi', missing: ['bank_confirm', 'orientation'], pending_account: acct } as any });
    expect(await n.say('wdr:bank_confirm:no')).toBe(true);
    expect(n.f.rpc.mock.calls.find(c => c[0] === 'svc_wdr_answer' && c[1].p_field === 'bank_confirm')![1]).toMatchObject({ p_value: false });
    expect(n.sent).toContain("OK, we won't use that account.");
  });
});

describe('WhatsApp BANK change (WD-F56, AT-27)', () => {
  it('BANK starts the change for an approved member; YES and NO answer W-D69', async () => {
    const w = riderWorld({ member: 'approved', app: null });
    expect(await w.say('BANK')).toBe(true);
    expect(w.f.rpc.mock.calls.find(c => c[0] === 'svc_wdr_member_step')![1]).toMatchObject({ p_step: 'bank_name' });
    expect(w.sent.at(-1)).toBe(RIDER_COPY.bankName);

    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
      url.includes('/bank?') ? { status: true, data: [{ code: '044', name: 'Access Bank' }] }
        : url.includes('/bank/resolve') ? { status: true, data: { account_name: 'ADA OBI' } }
          : { status: true, data: { recipient_code: 'RCP_q1w2e3' } }), { status: 200 })));
    const v = riderWorld({ member: 'approved', app: null, memberStep: { step: 'account_number', data: { bank_code: '044', bank_name: 'Access Bank' } } });
    expect(await v.say('4000000004')).toBe(true);
    expect(v.f.rpc.mock.calls.find(c => c[0] === 'svc_wdr_bank_change_start')![1]).toMatchObject({ p_name_match: 'pass', p_last4: '0004' });
    expect(v.sent.at(-1)).toBe(RIDER_COPY.bankConfirm('Access Bank', '0004'));

    const y = riderWorld({ member: 'approved', app: null, bankChange: true });
    expect(await y.say('YES')).toBe(true);
    expect(y.sent.at(-1)).toBe(RIDER_COPY.bankChangeWaiting);
    expect(await y.say('no')).toBe(true);
    expect(y.sent.at(-1)).toBe(RIDER_COPY.bankChangeCancelled);
  });

  it('BANK from someone who is not a member goes to the bot', async () => {
    const w = riderWorld({ member: null, app: null });
    expect(await w.say('BANK')).toBe(false);
  });
});
