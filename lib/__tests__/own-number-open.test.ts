/**
 * Own number, public "open" value (S4): yes only for env switch on AND mode everyone; never one_shop; no on a
 * missing, ended, unknown, slow or unreadable mode. It returns one yes or no, and nothing that shows it is cached.
 * Real helper and real routes; the database is stubbed at the service client.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

type Answer = { data: unknown; error?: unknown };
const H = vi.hoisted(() => ({
  answers: {} as Record<string, Answer | Error | 'hang'>,
  reads: [] as Array<{ table: string; columns: string; filters: Record<string, unknown> }>,
  limited: null as Response | null,
  user: 'member' as string | null,
  clientFails: false,
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => {
  if (H.clientFails) throw new Error('Missing SUPABASE_URL');
  return { from: (table: string) => {
    const read = { table, columns: '', filters: {} as Record<string, unknown> };
    let signal: AbortSignal | undefined;
    const answer = () => new Promise((resolve, reject) => {
      H.reads.push(read);
      const a = H.answers[table];
      if (a instanceof Error) reject(a);
      else if (a === 'hang') signal?.addEventListener('abort', () => resolve({ data: null, error: { message: 'aborted' } }));
      else resolve({ error: null, ...(a ?? { data: null }) });
    });
    const q: Record<string, unknown> = {};
    q.select = (c: string) => { read.columns = c; return q; };
    q.eq = (c: string, v: unknown) => { read.filters[c] = v; return q; };
    q.limit = () => q;
    q.order = () => q;
    q.abortSignal = (s: AbortSignal) => { signal = s; return q; };
    q.maybeSingle = answer;
    q.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => answer().then(ok, bad);
    return q;
  } };
} }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => H.limited, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/api-auth', async () => {
  const { createServiceClient } = await import('@/lib/supabase/service');
  return { authenticateRequest: async () => (H.user ? { user: { id: H.user }, service: createServiceClient() } : NextResponse.json({ error: 'Unauthorized' }, { status: 401 })) };
});

import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { sendRefusalReason, usesOwnNumber } from '@/lib/channels/own-number-shop';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { createServiceClient } from '@/lib/supabase/service';
import { GET as openRoute, dynamic as openDynamic } from '@/app/api/own-number/open/route';
import { GET as inUseRoute } from '@/app/api/own-number/in-use/route';
import { GET as llms, dynamic as llmsDynamic } from '@/app/llms.txt/route';

const mode = (data: unknown, error: unknown = null) => { H.answers.own_number_connect_mode = { data, error }; };
const EVERYONE = { mode: 'everyone', ends_at: null };

beforeEach(() => {
  H.answers = {}; H.reads = []; H.limited = null; H.user = 'member'; H.clientFails = false;
  vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
  mode(EVERYONE);
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('open value', () => {
  it('env on and mode everyone: yes', async () => {
    expect(await ownNumberOpenToEveryone()).toBe(true);
  });
  it.each([undefined, '', 'false', 'TRUE', '1', ' true', 'true '])('env %j: no, and the database is not read', async (value) => {
    vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', value as string);
    expect(await ownNumberOpenToEveryone()).toBe(false);
    expect(H.reads).toEqual([]);
  });
  const soon = new Date(Date.now() + 60_000).toISOString();
  const past = new Date(Date.now() - 1).toISOString();
  it.each([
    ['one_shop, running', { mode: 'one_shop', business_id: 'shop', ends_at: soon }],
    ['one_shop, ended', { mode: 'one_shop', business_id: 'shop', ends_at: past }],
    ['off', { mode: 'off', ends_at: null }],
    ['unknown mode', { mode: 'all', ends_at: null }],
    ['EVERYONE in capitals', { mode: 'EVERYONE', ends_at: null }],
    ['no mode', { ends_at: null }],
    ['everyone, ended', { mode: 'everyone', ends_at: past }],
    ['everyone, unreadable end', { mode: 'everyone', ends_at: 'soon' }],
    ['no end column', { mode: 'everyone' }],
    ['no row', null],
  ])('%s: no', async (_name, data) => {
    mode(data);
    expect(await ownNumberOpenToEveryone()).toBe(false);
  });
  it('a read error is no, even with a row', async () => {
    mode(EVERYONE, { message: 'permission denied' });
    expect(await ownNumberOpenToEveryone()).toBe(false);
  });
  it('a thrown read and a missing client are no', async () => {
    H.answers.own_number_connect_mode = new Error('network');
    expect(await ownNumberOpenToEveryone()).toBe(false);
    H.clientFails = true;
    expect(await ownNumberOpenToEveryone()).toBe(false);
  });
  it('a database that never answers is no within two seconds', async () => {
    H.answers.own_number_connect_mode = 'hang';
    const started = Date.now();
    expect(await ownNumberOpenToEveryone()).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
  it('is read again every time: a close shows at once', async () => {
    expect(await ownNumberOpenToEveryone()).toBe(true);
    mode({ mode: 'off', ends_at: null });
    expect(await ownNumberOpenToEveryone()).toBe(false);
    expect(H.reads).toHaveLength(2);
  });
  it('reads only the mode and its end, never the shop', async () => {
    await ownNumberOpenToEveryone();
    expect(H.reads).toEqual([{ table: 'own_number_connect_mode', columns: 'mode, ends_at', filters: {} }]);
  });
});

describe('GET /api/own-number/open', () => {
  const get = () => openRoute(new NextRequest('https://x.test/api/own-number/open?business_id=shop'));
  it('answers exactly one yes or no, uncached', async () => {
    const res = await get();
    expect(await res.json()).toEqual({ open: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(openDynamic).toBe('force-dynamic');
  });
  it('a one-shop live test answers no, whatever the caller sends, and shows nothing about it', async () => {
    mode({ mode: 'one_shop', business_id: 'shop', ends_at: new Date(Date.now() + 60_000).toISOString() });
    expect(await (await get()).text()).toBe('{"open":false}');
  });
  it('is rate limited before any read', async () => {
    H.limited = NextResponse.json({ error: 'Too many' }, { status: 429 });
    expect((await get()).status).toBe(429);
    expect(H.reads).toEqual([]);
  });
});

describe('nothing that shows the value is cached', () => {
  it.each([
    ['home', () => import('@/app/(marketing)/page')],
    ['help', () => import('@/app/(marketing)/help/page')],
    ['detty', () => import('@/app/(marketing)/detty/page')],
    ['white-label', () => import('@/app/(marketing)/white-label/page')],
  ])('%s is rendered on every request', async (_name, load) => {
    const page: Record<string, unknown> = await load();
    expect(page.dynamic).toBe('force-dynamic');
    expect(page.revalidate).toBeUndefined();
  });
  it('llms.txt is a route, not a file, and is not stored', async () => {
    expect(llmsDynamic).toBe('force-dynamic');
    expect((await llms()).headers.get('cache-control')).toBe('no-store');
    const { existsSync } = await import('node:fs');
    expect(existsSync('public/llms.txt')).toBe(false);
  });
  it('no shared-cache header covers these pages', async () => {
    const { readFileSync } = await import('node:fs');
    const sources = [...readFileSync('next.config.mjs', 'utf8').matchAll(/source: '([^']+)'/g)].map((m) => m[1]);
    expect(sources).toContain('/(about|pricing|contact|features|directory|privacy|terms|dpa|cookies|acceptable-use)');
    for (const path of ['', 'help', 'detty', 'white-label', 'llms.txt', 'api/own-number']) {
      expect(sources.filter((s) => s === `/${path}` || (path && new RegExp(`[(|/]${path}([)|/]|$)`).test(s)))).toEqual([]);
    }
  });
});

const SHOP = { assigned_channel_id: 'ch', whatsapp_channel_id: null };
const ROW = { phone_number_id: 'pn', meta_access_token: 'enc:key', channel_type: 'dedicated', connection_method: 'embedded_signup' };
const own = () => { H.answers.businesses = { data: SHOP }; H.answers.whatsapp_channels = { data: ROW }; };

describe('does this shop use its own number', () => {
  beforeEach(own);
  it('yes: its pointer row, active, its own, dedicated Embedded Signup, with its own key', async () => {
    expect(await usesOwnNumber(createServiceClient(), 'shop')).toBe(true);
    expect(H.reads[1]).toMatchObject({ table: 'whatsapp_channels', filters: { id: 'ch', business_id: 'shop', is_active: true } });
    expect(H.reads[1].columns).toContain('channel_type');
    expect(H.reads[1].columns).toContain('connection_method');
  });
  it('follows the second pointer only when the first is empty', async () => {
    H.answers.businesses = { data: { assigned_channel_id: null, whatsapp_channel_id: 'ch2' } };
    expect(await usesOwnNumber(createServiceClient(), 'shop')).toBe(true);
    expect(H.reads[1].filters.id).toBe('ch2');
  });
  it.each<[string, Record<string, Answer | Error>]>([
    ['no pointer', { businesses: { data: { assigned_channel_id: null, whatsapp_channel_id: null } } }],
    ['no shop', { businesses: { data: null } }],
    ['no such row (retired or another shop)', { whatsapp_channels: { data: null } }],
    ['shared row', { whatsapp_channels: { data: { ...ROW, channel_type: 'shared', connection_method: null } } }],
    ['Waaiio-hosted row', { whatsapp_channels: { data: { ...ROW, connection_method: 'waaiio_hosted' } } }],
    ['dedicated row from an older method', { whatsapp_channels: { data: { ...ROW, connection_method: 'manual' } } }],
    ['no key', { whatsapp_channels: { data: { ...ROW, meta_access_token: null } } }],
    ['blank key', { whatsapp_channels: { data: { ...ROW, meta_access_token: '  ' } } }],
    ['no phone id', { whatsapp_channels: { data: { ...ROW, phone_number_id: null } } }],
    ['shop read error', { businesses: { data: SHOP, error: { message: 'x' } } }],
    ['row read error', { whatsapp_channels: { data: ROW, error: { message: 'x' } } }],
    ['thrown', { businesses: new Error('network') }],
  ])('%s: no', async (_name, answers) => {
    Object.assign(H.answers, answers);
    expect(await usesOwnNumber(createServiceClient(), 'shop')).toBe(false);
  });
});

describe('GET /api/own-number/in-use', () => {
  const get = (q = '?business_id=shop') => inUseRoute(new NextRequest(`https://x.test/api/own-number/in-use${q}`));
  // businesses is read twice: the role check (id and owner) first, then the pointers.
  beforeEach(() => { H.answers.businesses = { data: { id: 'shop', ...SHOP } }; H.answers.whatsapp_channels = { data: ROW }; });
  it('a member gets one yes or no, uncached', async () => {
    const res = await get();
    expect(await res.json()).toEqual({ in_use: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
  it('signed out: 401, nothing read', async () => {
    H.user = null;
    expect((await get()).status).toBe(401);
    expect(H.reads).toEqual([]);
  });
  it('someone else: 404, and the channel is never read', async () => {
    H.answers.businesses = { data: null }; H.answers.business_members = { data: null };
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Business not found' });
    expect(H.reads.map((r) => r.table)).not.toContain('whatsapp_channels');
  });
  it('no shop named: 400', async () => {
    expect((await get('')).status).toBe(400);
  });
});

describe('why a staff send was refused (Q7, I3: in this order)', () => {
  const closed = new MetaApiError('re-engagement', 400, 131047);
  const ask = (error: unknown) => sendRefusalReason(createServiceClient(), 'shop', 'ch', '+234 801-234', error);
  beforeEach(() => { own(); H.answers.whatsapp_inbound_receipts = { data: [] }; });
  it('1. own number, Meta says the window is closed, no message from them on that number: not_messaged_yet', async () => {
    expect(await ask(closed)).toBe('not_messaged_yet');
    expect(H.reads.at(-1)).toMatchObject({ table: 'whatsapp_inbound_receipts', filters: { channel_id: 'ch', sender_phone: '234801234' } });
  });
  it('2. own number, they wrote before (the window just ran out): window_closed', async () => {
    H.answers.whatsapp_inbound_receipts = { data: [{ message_id: 'm' }] };
    expect(await ask(closed)).toBe('window_closed');
  });
  it.each<[string, Record<string, Answer>]>([
    ['no own row', { whatsapp_channels: { data: null } }],
    ['shared row', { whatsapp_channels: { data: { ...ROW, channel_type: 'shared', connection_method: null } } }],
    ['no pointer', { businesses: { data: { assigned_channel_id: null, whatsapp_channel_id: null } } }],
  ])('2. shared number (%s): window_closed, receipts never read', async (_name, answers) => {
    Object.assign(H.answers, answers);
    expect(await ask(closed)).toBe('window_closed');
    expect(H.reads.map((r) => r.table)).not.toContain('whatsapp_inbound_receipts');
  });
  it.each<[string, Record<string, Answer | Error>]>([
    ['receipts read error', { whatsapp_inbound_receipts: { data: null, error: { message: 'x' } } }],
    ['receipts read throws', { whatsapp_inbound_receipts: new Error('network') }],
    ['shop read error', { businesses: { data: SHOP, error: { message: 'x' } } }],
    ['row read error', { whatsapp_channels: { data: ROW, error: { message: 'x' } } }],
    ['shop read throws', { businesses: new Error('network') }],
  ])('3. a failed read (%s): null, the generic text', async (_name, answers) => {
    Object.assign(H.answers, answers);
    expect(await ask(closed)).toBeNull();
  });
  it.each([new MetaApiError('other', 400, 131026), new Error('(#131047)'), null])('3. any other failure (%s): null, nothing read', async (error) => {
    expect(await ask(error)).toBeNull();
    expect(H.reads).toEqual([]);
  });
});
