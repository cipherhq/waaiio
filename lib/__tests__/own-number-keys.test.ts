/**
 * Own number S3: which key is used, by every reader of a stored channel key, and which channel each kind of
 * shop resolves to. Real handlers, resolver and sender; Meta is stubbed at fetch, the database by rows.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { rows: {} as Record<string, any>, errors: {} as Record<string, { code?: string; message: string }>, reads: [] as string[], logs: [] as unknown[][], db: null as any };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.db }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.db }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/logger', () => {
  const log = (...a: unknown[]) => { m.logs.push(a); };
  const logger: any = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: () => {} }));

const PLATFORM = 'EAAplatform';
vi.stubEnv('META_CLOUD_ACCESS_TOKEN', PLATFORM);
vi.stubEnv('META_CLOUD_WABA_ID', '100000000000001');

import { GET as templates } from '@/app/api/whatsapp/templates/route';
import { POST as provision } from '@/app/api/whatsapp/templates/provision/route';
import { POST as catalogSync } from '@/app/api/catalog/sync/route';
import { GET as catalogCron } from '@/app/api/cron/catalog-sync/route';
import { channelAccessToken, isOwnNumber, senderAccessToken } from '@/lib/channels/channel-key';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { decryptStoredToken, decryptToken, encryptToken } from '@/lib/encryption';

type Row = Record<string, any>;
const SHOP = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const KEY = 'EAAshopkey';
const good = () => encryptToken(KEY);
const bad = () => { const [iv, tag, text] = good().split(':'); return `${iv}:${tag}:${text.slice(0, -2)}${text.endsWith('00') ? 'ff' : '00'}`; };
const channel = (over: Row = {}): Row => ({
  id: 'ch', country_code: 'NG', phone_number: '2348000000000', channel_type: 'dedicated', connection_method: 'embedded_signup', business_id: SHOP, is_active: true,
  provider: 'meta_cloud', connection_status: 'active', waba_id: '100000000000002', phone_number_id: '100000000000003', meta_access_token: good(), meta_token_expires_at: null, ...over,
});
const own = (over: Row = {}) => channel(over);
const hosted = (over: Row = {}) => channel({ connection_method: 'waaiio_hosted', ...over });
const legacy = (over: Row = {}) => channel({ connection_method: null, ...over });
const shared = (over: Row = {}) => channel({ id: 'shared', channel_type: 'shared', connection_method: 'shared', business_id: null, meta_access_token: null, phone_number_id: '10001', waba_id: '20001', connection_status: 'active', shared_routing_priority: 100, ...over });

/** A fake of the app's client: rows filtered by the equalities it was given. */
function client() {
  const from = (table: string) => {
    const eq: Row = {};
    const b: Row = {};
    for (const name of ['select', 'not', 'is', 'in', 'order', 'limit', 'update', 'insert']) b[name] = () => b;
    b.eq = (c: string, v: unknown) => { eq[c] = v; return b; };
    const rows = () => {
      m.reads.push(table);
      if (m.errors[table]) return { data: null, error: m.errors[table] };
      const all: Row[] = m.rows[table] ?? [];
      return { data: all.filter(row => Object.entries(eq).every(([c, v]) => !(c in row) || row[c] === v)), error: null as any };
    };
    b.maybeSingle = async () => { const out = rows(); return { data: out.data?.[0] ?? null, error: out.error }; };
    b.single = async () => { const out = rows(); return out.data?.length === 1 || out.error ? { data: out.data?.[0] ?? null, error: out.error } : { data: null, error: { code: 'PGRST116', message: 'none' } }; };
    b.then = (ok: any, no: any) => Promise.resolve(rows()).then(ok, no);
    return b;
  };
  return { from, rpc: async () => ({ data: null, error: null }), auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) } };
}

let calls: { url: string; auth: string }[] = [];
const keysUsed = () => [...new Set(calls.map(c => c.auth.replace('Bearer ', '')))];
beforeEach(() => {
  Object.assign(m, { rows: {}, errors: {}, reads: [], logs: [], db: client() });
  calls = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), auth: String((init?.headers as Row)?.Authorization) });
    if (String(url).includes('message_templates')) return Response.json(init?.method === 'POST' ? { id: 't', status: 'PENDING', category: 'UTILITY' } : { data: [] });
    return Response.json({ data: [{ id: 'cat' }], id: 'cat' });
  });
});

describe('the one key helper', () => {
  it('own number = dedicated and embedded_signup, nothing else', () => {
    expect([own(), hosted(), legacy(), shared(), shared({ connection_method: 'embedded_signup' }), channel({ connection_method: 'coexist' })].map(isOwnNumber))
      .toEqual([true, false, false, false, false, false]);
  });
  it.each([
    ['encrypted', good(), KEY, KEY],
    ['null', null, null, null],
    ['empty', '', null, null],
    ['spaces', '  ', null, null],
    ['changed ciphertext', bad(), null, null],
    ['wrong shape with colons', 'a:b:c', null, null],
    ['plain text', KEY, null, null],
    ['cut ciphertext', good().split(':').slice(0, 2).join(':'), null, null],
    ['encrypted empty text', encryptToken(''), null, null],
  ])('own number, %s: reader and sender', (_n, stored, reader, sender) => {
    expect(channelAccessToken(own({ meta_access_token: stored }))).toBe(reader);
    expect(senderAccessToken(own({ meta_access_token: stored }))).toBe(sender);
  });
  it.each([['hosted', hosted], ['no method', legacy], ['shared', shared]])('%s row: sender keeps today\'s rule', (_n, make) => {
    expect(senderAccessToken(make({ meta_access_token: good() }))).toBe(KEY);
    expect(senderAccessToken(make({ meta_access_token: KEY }))).toBe(KEY);
    expect(senderAccessToken(make({ meta_access_token: null }))).toBe(PLATFORM);
    const broken = bad();
    expect(senderAccessToken(make({ meta_access_token: broken }))).toBe(broken);
  });
  it.each([['hosted', hosted], ['no method', legacy], ['shared', shared]])('%s row: reader gets the row\'s own key or nothing', (_n, make) => {
    expect(channelAccessToken(make({ meta_access_token: good() }))).toBe(KEY);
    expect(channelAccessToken(make({ meta_access_token: KEY }))).toBe(KEY);
    expect(channelAccessToken(make({ meta_access_token: null }))).toBeNull();
    expect(channelAccessToken(make({ meta_access_token: bad() }))).toBeNull();
  });
  it('the key and the stored text are never logged', () => {
    channelAccessToken(own({ meta_access_token: bad() }));
    senderAccessToken(hosted({ meta_access_token: bad() }));
    expect(JSON.stringify(m.logs)).not.toMatch(/[0-9a-f]{16}|EAA/);
  });
  it('strict decrypt throws in every environment; the older one is unchanged', () => {
    expect(() => decryptStoredToken('plain')).toThrow();
    expect(() => decryptStoredToken(bad())).toThrow();
    expect(decryptStoredToken(good())).toBe(KEY);
    expect(decryptToken('plain')).toBe('plain');
    expect(decryptToken('a:b')).toBe('a:b');
    expect(decryptToken(good())).toBe(KEY);
    const broken = bad();
    expect(decryptToken(broken)).toBe(broken);
    vi.stubEnv('NODE_ENV', 'production');
    try { expect(() => decryptToken(broken)).toThrow('Decryption failed'); } finally { vi.stubEnv('NODE_ENV', 'test'); }
  });
});

describe('readers of a stored key', () => {
  const PRODUCTS = [{ id: 'p', name: 'Rice', description: null, price: 1, category: null, image_url: null, stock_quantity: null, track_inventory: false, is_active: true, business_id: SHOP }];
  const shop = { id: SHOP, name: 'Ada', status: 'active', owner_id: 'user', country_code: 'NG', whatsapp_catalog_id: 'cat' };
  const readers: [string, () => Promise<Response>, 'has_shared_answer' | 'none'][] = [
    ['templates', () => templates(new NextRequest(`https://waaiio.test/api/whatsapp/templates?business_id=${SHOP}`)), 'has_shared_answer'],
    ['templates/provision', () => provision(new NextRequest('https://waaiio.test/x', { method: 'POST', body: JSON.stringify({ business_id: SHOP, capability: 'whatsapp_sign' }) })), 'has_shared_answer'],
    ['catalog/sync', () => catalogSync(new NextRequest('https://waaiio.test/x', { method: 'POST', body: JSON.stringify({ business_id: SHOP }) })), 'none'],
    ['cron/catalog-sync', () => catalogCron(new NextRequest('https://waaiio.test/x')), 'none'],
  ];
  describe.each(readers)('%s', (name, run, sharedAnswer) => {
    const setUp = (row: Row | null) => { m.rows = { businesses: [shop], whatsapp_channels: row ? [row] : [], products: PRODUCTS }; };

    it.each([['own number', own], ['waaiio_hosted', hosted], ['no method', legacy]])('%s, encrypted key: asks Meta with the decrypted key', async (_n, make) => {
      setUp(make());
      expect((await run()).status).toBe(200);
      expect(keysUsed()).toEqual([KEY]);
    });
    it.each([['waaiio_hosted', hosted], ['no method', legacy]])('%s, older plain key: used as it is', async (_n, make) => {
      setUp(make({ meta_access_token: KEY }));
      expect((await run()).status).toBe(200);
      expect(keysUsed()).toEqual([KEY]);
    });
    it.each([['null', null], ['unreadable', bad()], ['plain', KEY]])('own number, %s key: nothing is asked, never the platform key', async (_n, stored) => {
      setUp(own({ meta_access_token: stored }));
      const res = await run();
      expect(calls).toEqual([]);
      const text = await res.text();
      expect(text).not.toMatch(/EAA|shared|[0-9a-f]{24}/);
      if (name !== 'cron/catalog-sync') expect(res.status).toBeGreaterThanOrEqual(400);
      else expect(JSON.parse(text)).toMatchObject({ synced: 0 });
    });
    it('waaiio_hosted, unreadable key: nothing is asked', async () => {
      setUp(hosted({ meta_access_token: bad() }));
      await run();
      expect(calls).toEqual([]);
    });
    it('no key on a waaiio_hosted row, and no row: as before', async () => {
      for (const row of [hosted({ meta_access_token: null }), null]) {
        setUp(row);
        calls = [];
        const res = await run();
        if (name === 'templates') { expect(res.status).toBe(200); expect(keysUsed()).toEqual([PLATFORM]); }
        else { expect(calls).toEqual([]); if (sharedAnswer !== 'none') expect(await res.json()).toMatchObject({ shared: true }); }
      }
    });
  });
});

describe('dedicated template inventory is read-only and bound to the current shop', () => {
  const request = () => templates(new NextRequest(`https://waaiio.test/api/whatsapp/templates?business_id=${SHOP}`));
  const shop = { id: SHOP, status: 'active', owner_id: 'user', assigned_channel_id: 'ch', whatsapp_channel_id: null, wa_method: 'transfer' };
  const row = (id: string, name: string) => ({ id, name, language: 'en_US', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Custom message.' }] });
  const setUp = (channels: Row[], business: Row = shop) => { m.rows = { businesses: [business], whatsapp_channels: channels }; };

  it('reads every page on the exact dedicated account and reports actual status without writing', async () => {
    setUp([own()]);
    const requested: Array<{ url: string; method?: string; auth: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      requested.push({ url: String(url), method: init?.method, auth: String((init?.headers as Row)?.Authorization) });
      return Response.json(requested.length === 1
        ? { data: [row('1', 'custom_first')], paging: { next: 'opaque', cursors: { after: 'a+b' } } }
        : { data: [row('2', 'custom_second')] });
    });
    const res = await request();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.inventoryScope).toBe('dedicated');
    expect(json.data.map((t: Row) => t.name)).toEqual(['custom_first', 'custom_second']);
    expect(json.readiness.rows).toMatchObject([{ providerStatus: 'APPROVED', contractMatch: 'custom_or_untracked' }, { providerStatus: 'APPROVED' }]);
    expect(json.readiness.missing).toContainEqual(expect.objectContaining({ name: 'booking_confirmation', language: 'en_US' }));
    expect(requested).toHaveLength(2);
    expect(requested.every(call => call.url.includes('/100000000000002/message_templates?') && !call.method && call.auth === `Bearer ${KEY}`)).toBe(true);
    expect(new URL(requested[1].url).searchParams.get('after')).toBe('a+b');
    expect(JSON.stringify(json)).not.toContain(KEY);
  });

  it.each([
    ['wrong assigned number', [own()], { ...shop, assigned_channel_id: OTHER }],
    ['wrong owned account', [own({ business_id: OTHER })], shop],
    ['missing owned number', [], shop],
    ['missing provider account', [own({ waba_id: null })], shop],
    ['missing provider phone', [own({ phone_number_id: null })], shop],
    ['malformed provider account', [own({ waba_id: '12/34' })], shop],
    ['provider account whitespace', [own({ waba_id: ' 123' })], shop],
    ['zero provider account', [own({ waba_id: '0' })], shop],
    ['malformed provider phone', [own({ phone_number_id: '123/456' })], shop],
    ['provider phone whitespace', [own({ phone_number_id: '123 ' })], shop],
    ['retired channel', [own({ connection_status: 'disconnected' })], shop],
    ['expired key', [own({ meta_token_expires_at: '2000-01-01T00:00:00.000Z' })], shop],
    ['duplicate active channels', [own(), own({ id: 'ch-other' })], shop],
    ['stale legacy dedicated pointer', [own({ is_active: false })], { ...shop, wa_method: null }],
  ] as const)('fails closed on %s without a platform fallback', async (_label, channels, business) => {
    setUp([...channels], business);
    expect((await request()).status).toBe(409);
    expect(calls).toEqual([]);
  });

  it.each([
    { id: 'moved' }, { waba_id: 'different-waba' }, { phone_number_id: 'different-phone' },
    { meta_access_token: encryptToken('EAArotated') }, { connection_method: 'waaiio_hosted' },
    { is_active: false }, { business_id: OTHER },
  ])('suppresses provider data when channel identity changes during the read (%o)', async change => {
    setUp([own()]);
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      expect((init?.headers as Row).Authorization).toBe(`Bearer ${KEY}`);
      m.rows.whatsapp_channels = [own(change)];
      return Response.json({ data: [row('1', 'private_template')] });
    });
    const res = await request();
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain('private_template');
  });

  it('suppresses provider data when shop authorization changes during the read', async () => {
    setUp([own()]);
    vi.stubGlobal('fetch', async () => {
      m.rows.businesses = [{ ...shop, owner_id: 'new-owner' }];
      return Response.json({ data: [row('1', 'private_template')] });
    });
    const res = await request();
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain('private_template');
  });

  it('returns no partial inventory or provider error details after a failed second page', async () => {
    setUp([own()]);
    let pages = 0;
    vi.stubGlobal('fetch', async () => ++pages === 1
      ? Response.json({ data: [row('1', 'private_first')], paging: { next: 'opaque', cursors: { after: 'later' } } })
      : Response.json({ error: { message: 'provider error EAAprivate' } }, { status: 403 }));
    const res = await request();
    expect(res.status).toBe(502);
    expect(await res.text()).not.toMatch(/private_first|EAAprivate/);
    expect(JSON.stringify(m.logs)).not.toContain('EAAprivate');
  });

  it('denies a different owner and a suspended shop before any provider read', async () => {
    for (const business of [{ ...shop, owner_id: 'other-owner' }, { ...shop, status: 'suspended' }]) {
      setUp([own()], business);
      expect((await request()).status).toBe(403);
      expect(calls).toEqual([]);
    }
  });

  it('preserves the default shared inventory for a valid shared pointer, without dedicated certification', async () => {
    setUp([shared()], { ...shop, assigned_channel_id: 'shared', wa_method: 'shared' });
    const res = await request();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.inventoryScope).toBe('shared_default');
    expect(json.readiness).toBeUndefined();
    expect(keysUsed()).toEqual([PLATFORM]);
  });

  it.each([null, SHOP, OTHER])('preserves an explicit transfer-to-shared pointer with historical business_id %s', async staleBusiness => {
    setUp([shared({ business_id: staleBusiness })], { ...shop, assigned_channel_id: 'shared', wa_method: 'transfer' });
    const res = await request();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.inventoryScope).toBe('shared_default');
    expect(json.readiness).toBeUndefined();
    expect(keysUsed()).toEqual([PLATFORM]);
  });

  it('denies an inactive shared pointer rather than certifying a transfer shop', async () => {
    setUp([shared({ is_active: false })], { ...shop, assigned_channel_id: 'shared', wa_method: 'transfer' });
    expect((await request()).status).toBe(409);
    expect(calls).toEqual([]);
  });

  it('certifies a hosted number only on its exact configured platform account', async () => {
    setUp([hosted({ meta_access_token: null, waba_id: '100000000000001' })], { ...shop, wa_method: null });
    const res = await request();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.inventoryScope).toBe('dedicated');
    expect(json.readiness).toBeDefined();
    expect(keysUsed()).toEqual([PLATFORM]);
    expect(calls.every(call => call.url.includes('/100000000000001/message_templates?'))).toBe(true);
  });

  it('suppresses hosted inventory if its platform credential source changes during the read', async () => {
    setUp([hosted({ meta_access_token: null, waba_id: '100000000000001' })], { ...shop, wa_method: null });
    vi.stubGlobal('fetch', async () => {
      vi.stubEnv('META_CLOUD_ACCESS_TOKEN', 'EAArotated-platform');
      return Response.json({ data: [row('1', 'private_template')] });
    });
    try {
      const res = await request();
      expect(res.status).toBe(409);
      expect(await res.text()).not.toContain('private_template');
    } finally {
      vi.stubEnv('META_CLOUD_ACCESS_TOKEN', PLATFORM);
    }
  });

  it('labels the existing hosted platform-default read without certifying dedicated readiness', async () => {
    setUp([hosted({ meta_access_token: null })], { ...shop, wa_method: null });
    const json = await (await request()).json();
    expect(json.inventoryScope).toBe('shared_default');
    expect(json.readiness).toBeUndefined();
    expect(keysUsed()).toEqual([PLATFORM]);
  });
});

describe('resolver, every kind of shop', () => {
  const biz = (over: Row) => ({ id: SHOP, country_code: 'NG', assigned_channel_id: null, whatsapp_channel_id: null, wa_method: 'shared', ...over });
  const setUp = (business: Row, channels: Row[]) => { m.rows = { businesses: [biz(business)], whatsapp_channels: channels }; };
  const resolve = async () => (await new ChannelResolver(m.db).resolveByBusinessId(SHOP))?.channel.id ?? null;

  it.each<[string, Row, Row[], string | null]>([
    // Shared shops, as before
    ['shared, assigned', { assigned_channel_id: 'shared' }, [shared()], 'shared'],
    ['shared, only the old pointer', { whatsapp_channel_id: 'shared' }, [shared()], 'shared'],
    ['shared, nothing assigned', {}, [shared()], null],
    ['shared, assigned row inactive', { assigned_channel_id: 'off' }, [shared(), shared({ id: 'off', is_active: false })], null],
    ['shared, with its own active number', {}, [shared(), own()], 'ch'],
    // Own-number shops
    ['transfer, own number', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [shared(), own()], 'ch'],
    ['transfer, own number, no pointer', { wa_method: 'transfer' }, [shared(), own()], 'ch'],
    ['transfer, own number inactive', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [shared(), own({ is_active: false })], null],
    ['transfer, own number without a key', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [shared(), own({ meta_access_token: null })], null],
    ['transfer, own number unreadable key', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [shared(), own({ meta_access_token: bad() })], null],
    ['transfer, no channel at all', { wa_method: 'transfer' }, [shared()], null],
    ['transfer, pointer to another shop\'s number', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [shared(), own({ business_id: OTHER })], null],
    ['transfer, pointer to a number without a shop', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [shared(), own({ business_id: null })], null],
    ['transfer, shared number assigned on purpose', { wa_method: 'transfer', assigned_channel_id: 'shared' }, [shared()], 'shared'],
    ['transfer, waaiio_hosted', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [hosted()], 'ch'],
    ['transfer, waaiio_hosted without a key (platform key, as before)', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [hosted({ meta_access_token: null })], 'ch'],
    ['transfer, no method recorded', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [legacy()], 'ch'],
    ['transfer, hosted row inactive', { wa_method: 'transfer', assigned_channel_id: 'ch' }, [shared(), hosted({ is_active: false })], null],
    // Others: fallback unchanged (r5), but no other key for an own number
    ['no method, no channel', { wa_method: null }, [shared()], 'shared'],
    ['coexist, no channel', { wa_method: 'coexist' }, [shared()], 'shared'],
    ['own_phone, no channel', { wa_method: 'own_phone' }, [shared()], 'shared'],
    ['no method, other country', { wa_method: null, country_code: 'US' }, [shared()], 'shared'],
    ['coexist, own number without a key', { wa_method: 'coexist', assigned_channel_id: 'ch' }, [shared(), own({ meta_access_token: null })], null],
    ['no method, own number without a key, no pointer', { wa_method: null }, [shared(), own({ meta_access_token: null })], null],
  ])('%s', async (_n, business, channels, expected) => {
    setUp(business, channels);
    expect(await resolve()).toBe(expected);
    if (business.wa_method === 'transfer' && expected === null) {
      expect(JSON.stringify(m.logs)).toMatch(/resolved to nothing|without a shop/);
    }
  });

  it('business unreadable: nothing, never an arbitrary shared number', async () => {
    setUp({ wa_method: 'transfer' }, [shared()]);
    m.errors.businesses = { code: '57014', message: 'timeout' };
    const resolver = new ChannelResolver(m.db);
    expect(await resolver.resolveByBusinessId(SHOP)).toBeNull();
    await expect(resolver.resolveByBusinessId(SHOP, true)).rejects.toThrow('Channel business lookup unavailable.');
    m.errors = {};
    m.rows.businesses = [biz({ assigned_channel_id: 'shared' })];
    expect((await resolver.resolveByBusinessId(SHOP))?.channel.id).toBe('shared');
  });

  it('a nothing-answer of an own-number shop is not cached; a repaired number works at once', async () => {
    setUp({ wa_method: 'transfer', assigned_channel_id: 'ch' }, [shared(), own({ is_active: false })]);
    const resolver = new ChannelResolver(m.db);
    expect(await resolver.resolveByBusinessId(SHOP)).toBeNull();
    m.rows.whatsapp_channels = [own()];
    expect((await resolver.resolveByBusinessId(SHOP))?.channel.id).toBe('ch');
  });

  it('reads: shared and own shops two, as before', async () => {
    for (const [business, rows] of [[{ assigned_channel_id: 'shared' }, [shared()]], [{ wa_method: 'transfer', assigned_channel_id: 'ch' }, [own()]]] as const) {
      setUp(business, [...rows]);
      m.reads = [];
      await resolve();
      expect(m.reads).toEqual(['businesses', 'whatsapp_channels']);
    }
  });

  it.each<[string, Row, boolean, boolean]>([
    ['shared', shared({ id: 'ch', phone_number_id: '100000000000003' }), true, true],
    ['shared with a stale shop on it', shared({ id: 'ch', phone_number_id: '100000000000003', business_id: OTHER }), true, true],
    ['own', own(), true, true],
    ['own without a key', own({ meta_access_token: null }), false, true],
    ['own with an unreadable key', own({ meta_access_token: bad() }), false, true],
    ['waaiio_hosted without a key', hosted({ meta_access_token: null }), true, true],
    ['dedicated without a shop', own({ business_id: null }), false, false],
    ['hosted without a shop', hosted({ business_id: null }), false, false],
  ])('by id and by number: %s', async (_n, row, sends, receives) => {
    m.rows = { businesses: [biz({ wa_method: 'transfer', assigned_channel_id: 'ch' })], whatsapp_channels: [row] };
    const r = new ChannelResolver(m.db);
    expect(!!await r.resolveByChannelId('ch')).toBe(sends);
    expect(!!await r.resolveByChannelIdForBusiness('ch', SHOP)).toBe(sends);
    for (let i = 0; i < 2; i++) { // second time from the cache
      expect(!!await r.resolveByPhoneNumberId('100000000000003')).toBe(receives);
      expect(!!await r.resolveByPhone('2348000000000')).toBe(receives);
    }
  });

  it('another shop\'s dedicated number is refused even when the shop\'s own record points to it', async () => {
    for (const row of [own({ business_id: OTHER }), hosted({ business_id: OTHER })]) {
      m.rows = { businesses: [biz({ wa_method: 'transfer', assigned_channel_id: 'ch', whatsapp_channel_id: 'ch' })], whatsapp_channels: [row] };
      expect(await new ChannelResolver(m.db).resolveByChannelIdForBusiness('ch', SHOP)).toBeNull();
    }
  });
});

describe('own number left after billing and before sending', () => {
  it('nothing is sent and the reservation is released', async () => {
    m.rows = { businesses: [{ id: SHOP, country_code: 'NG', assigned_channel_id: 'ch', whatsapp_channel_id: null, wa_method: 'transfer', messaging_suspended: false }],
      whatsapp_channels: [own()], message_send_attempts: [{ id: 'attempt' }] };
    const rpcs: unknown[][] = [];
    m.db.rpc = async (name: string, args: Row) => {
      rpcs.push([name, args.p_outcome]);
      if (name === 'check_or_authorize_send') { m.rows.whatsapp_channels = [own({ is_active: false })]; return { data: { authorized: true }, error: null }; }
      return { data: { settled: true }, error: null };
    };
    const sender = (await new ChannelResolver(m.db).resolveByBusinessId(SHOP))!.sender;
    await expect(sender.sendText({ to: '+2348012345678', text: 'hi' })).rejects.toThrow('not usable now');
    expect(rpcs).toEqual([['check_or_authorize_send', undefined], ['settle_message_cost', 'released']]);
    expect(calls).toEqual([]);
  });
});
