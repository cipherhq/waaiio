/**
 * Own number S2: the real discover, callback, connection-status, finish and daily clean-up handlers on a real
 * PostgreSQL with every migration applied. Runs twice: on a production-like database (no M430, promote as
 * M391 made it) and on a staging-like one (M430, staging's promote body). The app's client is a stand-in that
 * runs each call as service_role (or as the signed-in owner, through RLS). Meta is stubbed at fetch only.
 * FAILS, never skips, without both databases. It must not share a database with another suite.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const URLS = { production: process.env.TEST_DATABASE_URL || '', staging: process.env.TEST_DATABASE_URL_M430 || '' };
if (!URLS.production || !URLS.staging) throw new Error('TEST_DATABASE_URL and TEST_DATABASE_URL_M430 are required for the own-number route tests');

const m = vi.hoisted(() => {
  // Read once, when the encryption module loads.
  process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
  return {
  user: null as null | { id: string; email?: string },
  mail: [] as { to: string; subject: string; html: string }[],
  mailOk: (_to: string): boolean => true,
  events: [] as { name: string; user: string; props: Record<string, unknown> }[],
  logs: [] as unknown[][],
  reports: [] as { message: string; ctx: Record<string, unknown> }[],
  templates: [] as unknown[][],
  /** #1336 S11: work the callback hands to next/server after(); run by the test. */
  after: [] as (() => unknown)[],
  catalogs: [] as unknown[],
  templatesFail: false,
  /** Runs before a database call; may answer instead of it (an error or a lost answer). */
  onRpc: null as null | ((name: string, run: () => Promise<unknown>) => Promise<unknown>),
  service: null as unknown, owner: null as unknown,
  /** The signed-in session id the emailed-code steps bind to (auth.sessions). */
  session: 'session',
  };
});
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.owner }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/email/client', () => ({ sendEmail: async (mail: { to: string; subject: string; html: string }) => {
  m.mail.push(mail);
  return m.mailOk(mail.to) ? { success: true, id: 'mail' } : { success: false };
} }));
vi.mock('@/lib/observability/server-events', () => ({ emitServerEvent: (_r: unknown, name: string, user: string, props: Record<string, unknown>) => { m.events.push({ name, user, props }); } }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: (e: Error, ctx: Record<string, unknown>) => { m.reports.push({ message: e.message, ctx }); } }));
vi.mock('@/lib/logger', () => { const log = (...a: unknown[]) => { m.logs.push(a); }; const logger = { debug: log, info: log, warn: log, error: log }; return { logger: { ...logger, withContext: () => logger } }; });
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'test' }));
vi.mock('@/lib/channels/provision-templates', () => ({ provisionTemplates: async (...a: unknown[]) => { m.templates.push(a); if (m.templatesFail) throw new Error('meta down'); } }));
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (task: () => unknown) => { m.after.push(task); } }));
vi.mock('@/lib/channels/catalog-sync', () => ({ syncShopCatalog: async (_db: unknown, shop: { id: string }) => { m.catalogs.push(shop.id); return { ok: true }; } }));

/** Database functions that return rows rather than one value. */
const ROW_FUNCTIONS: Record<string, true> = { svc_own_number_held_transfers: true };
const TOKEN = 'EAAsecretMETAtoken';
const APP = '999000111';
vi.stubEnv('NEXT_PUBLIC_META_APP_ID', APP);
vi.stubEnv('META_APP_SECRET', 'meta-app-secret');
vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example');
vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service');
vi.stubEnv('CRON_SECRET', 'cron');

import { POST as discover } from '@/app/api/auth/facebook/discover/route';
import { POST as callback } from '@/app/api/auth/facebook/callback/route';
import { GET as status } from '@/app/api/whatsapp/connection-status/route';
import { POST as finish } from '@/app/api/whatsapp/add-number/finish/route';
import { POST as codePost } from '@/app/api/whatsapp/own-number-code/route';
import { POST as leavePost } from '@/app/api/whatsapp/own-number-leave/route';
import { POST as againPost } from '@/app/api/whatsapp/own-number-again/route';
import { cleanUpOwnNumberAttempts } from '@/lib/channels/own-number-cleanup';
import { retryOwnerNotices } from '@/lib/channels/own-number-notify';
import { decryptToken, encryptToken } from '@/lib/encryption';

type Row = Record<string, any>;
let serial = 0;
const newDigits = () => `23480${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 15);
const metaId = () => String(Math.floor(1e14 + Math.random() * 9e14));
const UNAVAILABLE = 'Connecting your own WhatsApp number is coming soon. Nothing has changed for your shop.';

describe.each(['production', 'staging'] as const)('own-number routes on a %s-like database', env => {
  const pool = new pg.Pool({ connectionString: URLS[env], max: 30 });
  const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
  const one = async <T = string>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;

  async function as(role: string, sub: string | null, sql: string, args: unknown[]) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE ${role}`);
      await c.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`,
        [JSON.stringify({ role, ...(sub ? { sub } : {}) }), sub ?? '']);
      const { rows } = await c.query(sql, args);
      await c.query('COMMIT');
      return { data: rows as Row[], error: null };
    } catch (e) {
      await c.query('ROLLBACK');
      return { data: null, error: { message: (e as Error).message, code: (e as { code?: string }).code } };
    } finally { c.release(); }
  }
  const col = (c: string) => (c.includes('->>') ? `${c.split('->>')[0]}->>'${c.split('->>')[1]}'` : c);
  /** The part of the app's client these routes use. */
  function client(role: string, sub: () => string | null) {
    const from = (table: string) => {
      const args: unknown[] = [], where: string[] = [];
      let columns = '*', kind = 'select', set = '', order = '', limit = '', returning = false;
      const p = (v: unknown) => { args.push(v); return `$${args.length}`; };
      const run = () => {
        const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
        const back = returning ? ` RETURNING ${columns}` : '';
        return as(role, sub(), kind === 'select' ? `SELECT ${columns} FROM ${table}${w}${order}${limit}`
          : kind === 'update' ? `UPDATE ${table} SET ${set}${w}${back}`
            : kind === 'delete' ? `DELETE FROM ${table}${w}${back}` : `INSERT INTO ${table} ${set}${back}`, args);
      };
      const b: Row = {
        select: (c = '*') => { columns = c; if (kind !== 'select') returning = true; return b; },
        update: (row: Row) => { kind = 'update'; set = Object.entries(row).map(([k, v]) => `${k} = ${p(v && typeof v === 'object' ? JSON.stringify(v) : v)}`).join(', '); return b; },
        insert: (row: Row) => {
          kind = 'insert';
          set = `(${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(v => p(v && typeof v === 'object' ? JSON.stringify(v) : v)).join(',')})`;
          return b;
        },
        delete: () => { kind = 'delete'; return b; },
        in: (c: string, v: unknown[]) => { where.push(`${col(c)} = ANY (${p(v)})`); return b; },
        not: (c: string, _op: string, _v: null) => { where.push(`${col(c)} IS NOT NULL`); return b; },
        order: (c: string, o?: { ascending?: boolean }) => { order = ` ORDER BY ${c}${o?.ascending === false ? ' DESC' : ''}`; return b; },
        limit: (n: number) => { limit = ` LIMIT ${n}`; return b; },
        then: (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => run().then(ok, no),
        maybeSingle: async () => {
          const out = await run();
          if (out.error) return out;
          return out.data!.length > 1 ? { data: null, error: { message: 'many', code: 'PGRST116' } } : { data: out.data![0] ?? null, error: null };
        },
        single: async () => { const out = await b.maybeSingle(); return out.data || out.error ? out : { data: null, error: { message: 'none', code: 'PGRST116' } }; },
      };
      for (const [name, op] of [['eq', '='], ['lt', '<'], ['lte', '<='], ['gt', '>'], ['gte', '>=']] as const) {
        b[name] = (c: string, v: unknown) => { where.push(`${col(c)} ${op} ${p(v)}`); return b; };
      }
      return b;
    };
    const rpc = async (name: string, args: Row = {}) => {
      const run = async () => {
        const keys = Object.keys(args);
        const call = `public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')})`;
        // A function that returns rows answers with its rows, as PostgREST does (e.g. svc_own_number_held_transfers).
        if (name in ROW_FUNCTIONS) return as(role, sub(), `SELECT * FROM ${call}`, Object.values(args));
        const out = await as(role, sub(), `SELECT ${call} AS r`, Object.values(args));
        return { data: out.data ? out.data[0].r : null, error: out.error };
      };
      return m.onRpc ? m.onRpc(name, run) : run();
    };
    return { from, rpc };
  }
  const service = { ...client('service_role', () => null), auth: {
    admin: { getUserById: async (id: string) => ({ data: { user: (await q('SELECT id, email FROM auth.users WHERE id = $1', [id]))[0] ?? null }, error: null }) },
    getClaims: async () => ({ data: { claims: { sub: m.user?.id, session_id: m.session } } }),
  } };
  const owner = { ...client('authenticated', () => m.user?.id ?? null), auth: {
    getUser: async () => ({ data: { user: m.user } }), getSession: async () => ({ data: { session: { access_token: 'jwt' } } }),
  } };

  let SHARED = '';
  type Num = { digits: string; pid: string; waba: string };
  type Shop = { id: string; owner: string; email: string; n: Num };
  const signIn = (s: Shop) => { m.user = { id: s.owner, email: s.email }; };
  async function makeShop(over: Row = {}, notice = true): Promise<Shop> {
    const id = randomUUID(), ownerId = randomUUID(), email = `${ownerId}@test.example`;
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [ownerId, email]);
    const row: Row = { id, name: 'Ada <b>Shop</b>', slug: `s2-${id}`, owner_id: ownerId, country_code: 'NG', address: '1 Test', city: 'T', neighborhood: 'T',
      phone: '+1', status: 'active', wa_method: 'shared', assigned_channel_id: SHARED, ...over };
    await q(`INSERT INTO businesses (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
    if (notice) await q(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [ownerId, email]);
    const shop = { id, owner: ownerId, email, n: { digits: newDigits(), pid: metaId(), waba: metaId() } };
    signIn(shop);
    return shop;
  }
  const setMode = (mode: string, shop?: string, ends = '1 hour') => shop
    ? q(`SELECT private.own_number_set_mode($1,'test','test',$2, clock_timestamp() + $3::interval)`, [mode, shop, ends])
    : q(`SELECT private.own_number_set_mode($1,'test','test')`, [mode]);

  // ── Meta, stubbed at fetch. Shapes as Meta documents them. ──
  type Call = { method: string; path: string; url: string; body: Row | null; auth: string };
  let calls: Call[] = [];
  let meta: Row = {};
  const metaError = (code: number, status = 400) => Response.json({ error: { message: `(#${code}) SECRET PROVIDER TEXT`, type: 'OAuthException', code, error_data: { details: 'SECRET PROVIDER TEXT' }, fbtrace_id: 'trace' } }, { status });
  function stubMeta(n: Num) {
    calls = [];
    meta = {
      exchange: () => Response.json({ access_token: TOKEN, token_type: 'bearer', expires_in: 5183944 }),
      debug: () => Response.json({ data: { app_id: APP, type: 'SYSTEM_USER', is_valid: true, expires_at: 0, granular_scopes: [
        { scope: 'whatsapp_business_management', target_ids: [n.waba] }, { scope: 'whatsapp_business_messaging', target_ids: [n.waba] }] } }),
      waba: () => Response.json({ id: n.waba, name: 'Ada account' }),
      phones: () => Response.json({ data: [{ id: n.pid, display_phone_number: `+${n.digits}`, verified_name: 'Ada Shop', quality_rating: 'UNKNOWN' }], paging: { cursors: { before: 'a', after: 'b' } } }),
      info: () => Response.json({ verified_name: 'Ada Shop', display_phone_number: `+${n.digits}`, quality_rating: 'UNKNOWN', platform_type: 'CLOUD_API', id: n.pid }),
      register: () => Response.json({ success: true }),
      subscribe: () => Response.json({ success: true }),
      subscribed: () => Response.json({ data: [{ whatsapp_business_api_data: { link: 'https://x', name: 'Waaiio App', id: APP } }] }),
      profile: () => Response.json({ success: true }),
    };
  }
  const kindOf = (c: Call) => c.path.endsWith('/oauth/access_token') ? 'exchange' : c.path.endsWith('/debug_token') ? 'debug'
    : c.path.endsWith('/phone_numbers') ? 'phones' : c.path.endsWith('/register') ? 'register'
      : c.path.endsWith('/subscribed_apps') ? (c.method === 'POST' ? 'subscribe' : 'subscribed')
        : c.path.endsWith('/whatsapp_business_profile') ? 'profile' : c.url.includes('fields=id,name') ? 'waba' : 'info';
  const did = (kind: string) => calls.filter(c => kindOf(c) === kind);
  const changedMeta = () => calls.filter(c => ['register', 'subscribe', 'profile'].includes(kindOf(c))).length;
  vi.stubGlobal('fetch', async () => { throw new Error('not stubbed'); });

  const post = async (handler: (r: NextRequest) => Promise<Response>, path: string, body: unknown, origin: string | null = 'https://waaiio.test') => {
    const res = await handler(new NextRequest(`https://waaiio.test${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) } }));
    const text = await res.text();
    expect(text).not.toMatch(/EAAsecret|SECRET PROVIDER|meta-app-secret/);
    return { status: res.status, body: JSON.parse(text) as Row };
  };
  const runDiscover = (shop: Shop, over: Row = {}, origin?: string | null) => post(discover, '/api/auth/facebook/discover', { code: 'meta-code', business_id: shop.id, ...over }, origin);
  const runCallback = (shop: Shop, connection: string, over: Row = {}, origin?: string | null) =>
    post(callback, '/api/auth/facebook/callback', { business_id: shop.id, connection_id: connection, waba_id: shop.n.waba, phone_number_id: shop.n.pid, ...over }, origin);
  async function session(shop: Shop) {
    const out = await runDiscover(shop);
    expect(out.status).toBe(200);
    return out.body.connection_id as string;
  }
  const connect = async (shop: Shop) => runCallback(shop, await session(shop));
  async function connected() {
    const shop = await makeShop();
    stubMeta(shop.n);
    const out = await connect(shop);
    expect(out.status).toBe(200);
    m.mail = []; m.events = []; m.templates = []; calls = [];
    return { shop, channel: out.body.channel_id as string };
  }
  const getStatus = async (shop: Shop) => {
    const res = await status(new NextRequest(`https://waaiio.test/api/whatsapp/connection-status?business_id=${shop.id}`));
    return { status: res.status, body: await res.json() as Row };
  };
  const biz = async (shop: Shop) => (await q('SELECT wa_method, assigned_channel_id, whatsapp_channel_id FROM businesses WHERE id = $1', [shop.id]))[0];
  const channels = (shop: Shop) => q(`SELECT * FROM whatsapp_channels WHERE business_id = $1 ORDER BY created_at`, [shop.id]);
  const attempts = (shop: Shop) => q(`SELECT * FROM whatsapp_channel_candidates WHERE business_id = $1 ORDER BY created_at`, [shop.id]);
  const audits = (shop: Shop, action: string) => one<number>(`SELECT count(*)::int FROM own_number_audit WHERE business_id = $1 AND action = $2`, [shop.id, action]);
  const sessions = () => one<number>('SELECT count(*)::int FROM whatsapp_signup_sessions');
  const onShared = async (shop: Shop) => {
    expect(await biz(shop)).toEqual({ wa_method: 'shared', assigned_channel_id: SHARED, whatsapp_channel_id: null });
    expect(await channels(shop)).toEqual([]);
    expect(await audits(shop, 'connect')).toBe(0);
  };
  const failedRow = async (shop: Shop, code: string, pin: boolean) => {
    const rows = await attempts(shop);
    const row = rows.at(-1)!;
    expect({ status: row.status, reason: row.failure_reason, key: row.meta_access_token, pin: row.encrypted_registration_pin !== null })
      .toEqual({ status: 'failed', reason: code, key: null, pin });
    return row;
  };

  beforeAll(async () => {
    if (env === 'staging') await q(readFileSync('lib/__tests__/fixtures/staging-promote-channel-candidate.sql', 'utf8'));
    SHARED = await one(`INSERT INTO whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method, connection_status, is_active, shared_routing_priority)
      VALUES ('NG','shared','meta_cloud',$1,$2,$3,'shared','active',true,100) RETURNING id`, [newDigits(), metaId(), metaId()]);
  });
  beforeEach(async () => {
    Object.assign(m, { user: null, mail: [], mailOk: () => true, events: [], logs: [], reports: [], templates: [], after: [], catalogs: [], templatesFail: false, onRpc: null, service, owner, session: 'session' });
    vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
    vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', undefined);
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.origin !== 'https://graph.facebook.com') throw new Error('unexpected host');
      const call: Call = { method: init?.method ?? 'GET', path: u.pathname, url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null,
        auth: String((init?.headers as Row)?.Authorization ?? '') };
      calls.push(call);
      return meta[kindOf(call)](call);
    });
    await setMode('everyone');
  });
  afterAll(async () => { await pool.end(); });

  describe('first connect', () => {
    it('discover, choose, connect: the shop moves to its number, and nothing secret leaves', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const found = await runDiscover(shop);
      expect(found).toEqual({ status: 200, body: { connection_id: expect.stringMatching(/^[0-9a-f]{64}$/), refresh: false, wabas: [{ waba_id: shop.n.waba, waba_name: 'Ada account',
        phones: [{ id: shop.n.pid, display_phone_number: `+${shop.n.digits}`, verified_name: 'Ada Shop', quality_rating: 'UNKNOWN' }] }] } });
      expect(changedMeta()).toBe(0);
      await onShared(shop);
      const out = await runCallback(shop, found.body.connection_id);
      const [row] = await channels(shop);
      expect(out).toEqual({ status: 200, body: { message: 'WhatsApp number connected successfully', channel_id: row.id, display_name: 'Ada Shop',
        phone_number: `+${shop.n.digits}`, connection_status: 'active', refreshed: false } });
      // Digits only, the merchant's own encrypted key, and the pointers (C3).
      expect(row).toMatchObject({ phone_number: shop.n.digits, phone_number_id: shop.n.pid, waba_id: shop.n.waba, channel_type: 'dedicated', connection_method: 'embedded_signup', is_active: true });
      expect(row.meta_access_token).not.toContain(TOKEN);
      expect(decryptToken(row.meta_access_token)).toBe(TOKEN);
      expect(await biz(shop)).toEqual({ wa_method: 'transfer', assigned_channel_id: row.id, whatsapp_channel_id: row.id });
      expect(await audits(shop, 'connect')).toBe(1);
      expect(await attempts(shop)).toEqual([]);
      // The PIN Meta was given is the one kept, encrypted, with the channel.
      const pin = did('register')[0].body!.pin;
      expect(pin).toMatch(/^\d{6}$/);
      expect(decryptToken(await one('SELECT encrypted_registration_pin FROM whatsapp_channel_secrets WHERE channel_id = $1', [row.id]))).toBe(pin);
      expect(m.events).toEqual([{ name: 'whatsapp.connect_completed', user: shop.owner, props: { business_id: shop.id, entity_id: row.id } }]);
      expect(JSON.stringify(m.logs)).not.toMatch(new RegExp(`${TOKEN}|${pin}|${shop.n.digits}|SECRET`));
      expect(calls.filter(c => kindOf(c) !== 'debug').some(c => c.url.includes(TOKEN) || c.url.includes(pin))).toBe(false);
      expect(m.reports).toEqual([]);
    });

    it('order at Meta: read, then attempt stored, register, subscribe, read back, number still listed, then connect', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const order: string[] = [];
      const register = meta.register;
      meta.register = async () => {
        const [a] = await attempts(shop);
        order.push(`attempt ${a.status} registered=${a.provider_state.registered}`);
        return register();
      };
      m.onRpc = async (name, run) => { if (name.startsWith('own_number_') && name !== 'own_number_take') order.push(name); return run(); };
      const connection = await session(shop);
      calls = []; order.length = 0;
      expect((await runCallback(shop, connection)).status).toBe(200);
      expect(order).toEqual(['own_number_precheck', 'own_number_start_attempt', 'attempt validating registered=true', 'own_number_connect']);
      expect(calls.map(kindOf)).toEqual(['phones', 'info', 'register', 'subscribe', 'subscribed', 'phones', 'profile']);
      expect(calls.every(c => c.path.startsWith('/v22.0/'))).toBe(true);
      expect(calls.every(c => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    });

    it('the steps after a first connect are unchanged: allowance, profile, templates, invite', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const names: string[] = [];
      m.onRpc = async (name, run) => { names.push(name); return run(); };
      expect((await connect(shop)).status).toBe(200);
      expect(names.filter(n => n === 'reconcile_paid_allowance')).toHaveLength(1);
      expect(did('profile')).toHaveLength(1);
      expect(m.templates).toEqual([[shop.n.waba, TOKEN, { kind: 'dedicated', scope: expect.objectContaining({ businessId: shop.id, ownerId: shop.owner, wabaId: shop.n.waba, phoneId: shop.n.pid, token: TOKEN, channelId: expect.any(String), deadline: expect.any(Number) }) }]]);
    });

    it('a failure after the connect does not undo it or change the answer', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      meta.profile = () => { throw new Error('SECRET PROVIDER TEXT'); };
      m.mailOk = () => false;
      m.onRpc = async (name, run) => { if (name === 'reconcile_paid_allowance') throw new Error('down'); return run(); };
      m.service = { ...service, from: (t: string) => { if (t === 'admin_onboarding_invites') throw new Error('down'); return service.from(t); } };
      expect((await connect(shop)).status).toBe(200);
      expect((await biz(shop)).wa_method).toBe('transfer');
      expect(JSON.stringify(m.logs)).not.toContain('SECRET');
    });
  });

  describe('the switch', () => {
    const refusedDiscover = async (shop: Shop) => {
      stubMeta(shop.n);
      const before = await sessions();
      const out = await runDiscover(shop);
      expect(out).toEqual({ status: 503, body: { code: 'OWN_NUMBER_CONNECT_UNAVAILABLE', error: UNAVAILABLE, message: UNAVAILABLE } });
      expect(calls).toEqual([]);
      expect(await sessions()).toBe(before);
      expect((await getStatus(shop)).body).toMatchObject({ available: false, refresh: false, refusal: null });
    };
    it.each([undefined, '', 'false', 'TRUE', '1'])('env %j: refused, whatever the mode says', async value => {
      vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', value);
      vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
      await refusedDiscover(await makeShop());
    });
    it('mode off, and one_shop for another shop: refused', async () => {
      await setMode('off');
      await refusedDiscover(await makeShop());
      const other = await makeShop();
      await setMode('one_shop', other.id);
      await refusedDiscover(await makeShop());
    });
    it('one_shop for this shop: open, and closed once its time has passed', async () => {
      const shop = await makeShop();
      await setMode('one_shop', shop.id);
      stubMeta(shop.n);
      expect((await getStatus(shop)).body.available).toBe(true);
      expect((await runDiscover(shop)).status).toBe(200);
      await q(`UPDATE own_number_connect_mode SET ends_at = clock_timestamp() - interval '1 second'`);
      await refusedDiscover(shop);
    });
    it.each(['missing row', 'read error', 'unknown mode'])('%s: off', async how => {
      const shop = await makeShop();
      const real = service.from;
      m.service = { ...service, from: (table: string) => (table !== 'own_number_connect_mode' ? real(table)
        : { select: () => ({ maybeSingle: async () => how === 'read error' ? { data: { mode: 'everyone' }, error: { message: 'down' } }
          : { data: how === 'missing row' ? null : { mode: 'something', business_id: shop.id, ends_at: null }, error: null } }) }) };
      await refusedDiscover(shop);
    });
    it('switched off between the Meta sign-in and the confirm: refused before the sign-in is used up', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      calls = [];
      await setMode('off');
      expect((await runCallback(shop, connection)).status).toBe(503);
      expect(calls).toEqual([]);
      await setMode('everyone');
      expect((await runCallback(shop, connection)).status).toBe(200); // C1: the same sign-in still works
    });
    it('switched off while Meta registers: the database refuses, the shop stays on shared, the PIN is kept and the key erased', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      meta.register = async () => { await setMode('off'); return Response.json({ success: true }); };
      expect((await runCallback(shop, connection)).status).toBe(503);
      await onShared(shop);
      await failedRow(shop, 'mode_off', true);
    });
  });

  describe('who may connect', () => {
    it.each([
      ['not active', { status: 'suspended' }, true, 409, 'shop_not_active'],
      ['messaging paused', { messaging_suspended: true }, true, 409, 'shop_suspended'],
      ['another method', { wa_method: 'coexist' }, true, 409, 'support_required'],
      ['no confirmed email', {}, false, 409, 'notice_email_required'],
    ] as const)('%s: refused before Meta, with a reason', async (_n, over, notice, code, reason) => {
      const shop = await makeShop(over, notice);
      stubMeta(shop.n);
      const out = await runDiscover(shop);
      expect([out.status, out.body.code]).toEqual([code, reason]);
      expect(calls).toEqual([]);
      const seen = (await getStatus(shop)).body;
      expect(seen.available).toBe(true);
      expect(seen.refusal).toBe(reason === 'notice_email_required' ? null : out.body.message);
      const back = await runCallback(shop, 'a'.repeat(64));
      expect([back.status, back.body.code, back.body.keep]).toEqual([code, reason, true]);
      expect(calls).toEqual([]);
      expect(await channels(shop)).toEqual([]);
      expect(await attempts(shop)).toEqual([]);
    });
    it('a shop that left a number before is no longer refused with step_up_required: it takes the connect-again path', async () => {
      const shop = await makeShop();
      await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id) VALUES ($1,$2,'own_number_leave','2348000000001','1')`, [randomUUID(), shop.id]);
      stubMeta(shop.n);
      // The database still answers step_up_required for a first connect (M565); the app now offers connect again.
      expect(await one<Row>('SELECT own_number_precheck($1,$2)', [shop.id, shop.owner])).toEqual({ allowed: false, reason: 'step_up_required' });
      const found = await runDiscover(shop);
      expect([found.status, found.body.code]).toEqual([200, undefined]);
      expect((await getStatus(shop)).body).toMatchObject({ available: true, refusal: null });
    });
    it('another owner, a signed-out caller, another origin, a browser token and bad ids are refused before anything', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      calls = [];
      const other = await makeShop();
      const mine = { ...shop };
      for (const run of [runDiscover(mine), runCallback(mine, connection)]) expect((await run).status).toBe(403);
      signIn(shop);
      expect((await runDiscover(shop, {}, 'https://elsewhere.test')).status).toBe(403);
      expect((await runCallback(shop, connection, {}, 'https://elsewhere.test')).status).toBe(403);
      expect((await runDiscover(shop, { access_token: 'x' })).status).toBe(400);
      for (const over of [{ access_token: 'x' }, { code: 'x' }, { waba_id: '1/../2' }, { phone_number_id: 'abc' }, { phone_number_id: Number(shop.n.pid) },
        { waba_id: '1'.repeat(65) }, { connection_id: ['a'] }]) {
        expect((await runCallback(shop, connection, over)).status).toBe(400);
      }
      expect((await post(discover, '/api/auth/facebook/discover', 'not json')).status).toBe(400);
      expect((await post(callback, '/api/auth/facebook/callback', 'null')).status).toBe(400);
      m.user = null;
      expect((await runDiscover(shop)).status).toBe(401);
      expect((await runCallback(shop, connection)).status).toBe(401);
      expect(calls).toEqual([]);
      signIn(shop);
      expect((await runCallback(shop, connection)).status).toBe(200); // none of it used the sign-in up
      expect(other.id).not.toBe(shop.id);
    });
    it('coexistence is still refused first', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      expect((await runCallback(shop, 'a'.repeat(64), { connection_method: 'coexist' })).body.error).toBe('coexistence_not_ready');
      expect((await runCallback(shop, 'a'.repeat(64), { connection_method: 'other' })).status).toBe(400);
    });
  });

  describe('the one-use Meta sign-in', () => {
    it('works once, even for eight confirms at the same moment', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      calls = [];
      const all = await Promise.all(Array.from({ length: 8 }, () => runCallback(shop, connection)));
      expect(all.filter(r => r.status === 200)).toHaveLength(1);
      expect(did('register')).toHaveLength(1);
      expect(await channels(shop)).toHaveLength(1);
      expect(await audits(shop, 'connect')).toBe(1);
    });
    it('is bound to the owner and the shop', async () => {
      const a = await makeShop();
      stubMeta(a.n);
      const connection = await session(a);
      const b = await makeShop();
      calls = [];
      expect((await runCallback({ ...b, n: a.n }, connection)).body.code).toBe('session_used');
      expect(changedMeta()).toBe(0);
      // The shop was given to b: a's sign-in is refused, and b cannot use it either.
      await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [a.id, b.owner]);
      signIn(a);
      expect((await runCallback(a, connection)).status).toBe(403);
      signIn(b);
      expect((await runCallback(a, connection)).body.code).toBe('session_used');
      expect(changedMeta()).toBe(0);
    });
    it('a number that was not in it, or that Meta no longer lists, is refused and stored nowhere', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      let connection = await session(shop);
      calls = [];
      expect((await runCallback(shop, connection, { phone_number_id: metaId() })).body.code).toBe('meta_number_gone');
      expect(calls).toEqual([]);
      connection = await session(shop);
      meta.phones = () => Response.json({ data: [] });
      expect((await runCallback(shop, connection)).body.code).toBe('meta_number_gone');
      expect(await attempts(shop)).toEqual([]);
      expect(changedMeta()).toBe(0);
    });
    it('an expired one is refused', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      await q(`UPDATE whatsapp_signup_sessions SET expires_at = now() - interval '1 second'`);
      expect((await runCallback(shop, connection)).body).toMatchObject({ code: 'session_used' });
    });
    const scoped = (n: Num, ...messaging: Row[]) => () => Response.json({ data: { app_id: APP, is_valid: true, granular_scopes: [
      { scope: 'whatsapp_business_management', target_ids: [n.waba] }, ...messaging] } });
    it.each([['no messaging right', []], ['messaging right for another account only', [{ scope: 'whatsapp_business_messaging', target_ids: ['77'] }]]])('%s: refused for a first connect and for a refresh, nothing stored', async (_n, messaging) => {
      const first = await makeShop();
      const { shop, channel } = await connected();
      const before = await one('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [channel]);
      for (const s of [first, shop]) {
        signIn(s);
        stubMeta(s.n);
        meta.debug = scoped(s.n, ...messaging);
        const stored = await sessions();
        const out = await runDiscover(s);
        expect([out.status, out.body.code]).toEqual([422, 'meta_no_messaging']);
        expect(await sessions()).toBe(stored);
        expect(did('phones')).toEqual([]);
      }
      expect(await one('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [channel])).toBe(before);
    });
    it('a messaging right without a list of accounts covers them all; an account without it is not offered, and not swapped in', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      meta.debug = scoped(shop.n, { scope: 'whatsapp_business_messaging' });
      expect((await runDiscover(shop)).status).toBe(200);
      const other = metaId();
      meta.debug = () => Response.json({ data: { app_id: APP, is_valid: true, granular_scopes: [
        { scope: 'whatsapp_business_management', target_ids: [other, shop.n.waba] }, { scope: 'whatsapp_business_messaging', target_ids: [shop.n.waba] }] } });
      expect((await runDiscover(shop)).body.wabas.map((w: Row) => w.waba_id)).toEqual([shop.n.waba]);
      const c = await connected();
      stubMeta(c.shop.n);
      meta.debug = () => Response.json({ data: { app_id: APP, is_valid: true, granular_scopes: [
        { scope: 'whatsapp_business_management', target_ids: [other, c.shop.n.waba] }, { scope: 'whatsapp_business_messaging', target_ids: [other] }] } });
      expect((await runDiscover(c.shop)).body.code).toBe('meta_no_messaging');
    });
    it('a number with an odd Meta id is dropped', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const real = meta.phones;
      meta.phones = async () => { const b = await real().json(); b.data.push({ id: '1/../me', display_phone_number: '+15550001111' }); return Response.json(b); };
      expect((await runDiscover(shop)).body.wabas[0].phones.map((p: Row) => p.id)).toEqual([shop.n.pid]);
    });
    it('a Meta account with odd ids gives nothing to choose', async () => {
      const shop = await makeShop();
      stubMeta({ ...shop.n, waba: '1/../me' });
      expect((await runDiscover(shop)).status).toBe(400);
      expect(did('phones')).toEqual([]);
    });
  });

  describe('the number', () => {
    it.each([
      ['an active row of another shop, written with a plus', 'other', true],
      ['an inactive row with no shop', null, false],
    ] as const)('%s: refused before Meta changes anything', async (_n, who, active) => {
      const shop = await makeShop();
      const other = await makeShop();
      signIn(shop);
      await q(`INSERT INTO whatsapp_channels (business_id, country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method, is_active)
        VALUES ($1,'NG','dedicated','meta_cloud',$2,$3,'w','waaiio_hosted',$4)`, [who ? other.id : null, `+${shop.n.digits}`, metaId(), active]);
      stubMeta(shop.n);
      const out = await connect(shop);
      expect([out.status, out.body.code]).toEqual([409, 'number_in_use']);
      expect(changedMeta()).toBe(0);
      expect(await attempts(shop)).toEqual([]);
      await onShared(shop);
    });
    it('a number another shop left is blocked on day 29 and free on day 31', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const block = randomUUID();
      await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id, quarantined_until)
        VALUES ($1, gen_random_uuid(), 'own_number_leave', $2, 'old', clock_timestamp() + interval '1 day')`, [block, shop.n.digits]);
      expect((await connect(shop)).body.code).toBe('number_quarantined');
      expect(changedMeta()).toBe(0);
      await q(`UPDATE own_number_retirements SET quarantined_until = clock_timestamp() - interval '1 day' WHERE channel_id = $1`, [block]);
      expect((await connect(shop)).status).toBe(200);
    });
    it.each(['', '0', '+12', 'call us'])('Meta returns %j as the number: refused', async text => {
      const shop = await makeShop();
      stubMeta(shop.n);
      meta.info = () => Response.json({ display_phone_number: text, verified_name: 'x' });
      const out = await connect(shop);
      expect(out.status).toBe(422);
      expect(changedMeta()).toBe(0);
      expect(await attempts(shop)).toEqual([]);
    });
    it('two shops with the same number at the same moment: one wins, the other stays on shared', async () => {
      const a = await makeShop();
      stubMeta(a.n);
      const ca = await session(a);
      const b = { ...await makeShop(), n: a.n };
      const cb = await session(b);
      const results = await Promise.all([[a, ca], [b, cb]].map(async ([s, c]) => {
        signIn(s as Shop); // the session user is read at the start of each call
        return runCallback(s as Shop, c as string);
      }));
      expect(results.filter(r => r.status === 200)).toHaveLength(1);
      const loser = results.findIndex(r => r.status !== 200);
      await onShared([a, b][loser]);
      expect(await one<number>('SELECT count(*)::int FROM whatsapp_channels WHERE phone_number_id = $1', [a.n.pid])).toBe(1);
    });
    it('a row written with the number while Meta registers (no lock taken): a safe answer, and its detail is never logged', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.onRpc = async (name, run) => {
        if (name !== 'own_number_connect') return run();
        return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint', details: `Key (phone_number)=(${shop.n.digits}) already exists.` } };
      };
      const out = await connect(shop);
      expect([out.status, out.body.code]).toEqual([409, 'number_in_use']);
      expect(JSON.stringify([m.logs, m.events])).not.toContain(shop.n.digits);
      await failedRow(shop, 'number_in_use', true);
    });
  });

  describe('Meta refuses or fails', () => {
    const failing = async (code: string, http: number, pin: boolean, arrange: (shop: Shop) => void) => {
      const shop = await makeShop();
      stubMeta(shop.n);
      arrange(shop);
      const out = await connect(shop);
      expect([out.status, out.body.code]).toEqual([http, code]);
      expect(out.body.keep).toBeUndefined();
      await onShared(shop);
      await failedRow(shop, code, pin);
      expect(m.events).toEqual([{ name: 'whatsapp.connect_failed', user: shop.owner, props: { business_id: shop.id, error_code: code } }]);
      expect(m.mail).toEqual([]);
      expect(JSON.stringify([m.logs, await attempts(shop), (await getStatus(shop)).body])).not.toContain('SECRET');
      return shop;
    };
    it('wrong PIN: the approved words, and the key and PIN are erased', async () => {
      const shop = await failing('meta_pin', 422, false, () => { meta.register = () => metaError(133005); });
      expect((await getStatus(shop)).body.candidate.failure_message).toBe('Meta needs your number’s existing PIN. Reset it in WhatsApp Manager, then try again.');
    });
    it('not verified', async () => { await failing('meta_not_verified', 422, false, () => { meta.register = () => metaError(133006); }); });
    it.each([133000, 133004, 133008, 133009, 133015, 133016])('Meta limit %i: limit words', async code => { await failing('meta_wait', 429, false, () => { meta.register = () => metaError(code); }); });
    it.each([[100, 400], [190, 401], [4, 400], [80007, 400]])('any other Meta code (%i): plain words, never limit words', async (code, http) => {
      await failing('meta_register_failed', 422, false, () => { meta.register = () => metaError(code, http); });
    });
    it('a 5xx, a timeout or an odd answer may have registered: the PIN is kept', async () => {
      await failing('meta_register_failed', 422, true, () => { meta.register = () => new Response('<html>', { status: 503 }); });
      m.events = [];
      await failing('meta_register_failed', 422, true, () => { meta.register = () => { throw new DOMException('timeout', 'TimeoutError'); }; });
      m.events = [];
      await failing('meta_register_failed', 422, true, () => { meta.register = () => Response.json({ success: false }); });
    });
    it.each([
      ['subscribe refused', () => { meta.subscribe = () => metaError(200, 403); }, 'meta_subscribe_failed'],
      ['subscribe false', () => { meta.subscribe = () => Response.json({ success: false }); }, 'meta_subscribe_failed'],
      ['subscribed, but our app is not in the list', () => { meta.subscribed = () => Response.json({ data: [{ whatsapp_business_api_data: { id: '123', name: 'Another' } }] }); }, 'meta_subscribe_failed'],
      ['an empty list', () => { meta.subscribed = () => Response.json({ data: [] }); }, 'meta_subscribe_failed'],
      ['list unreadable', () => { meta.subscribed = () => Response.json({ oops: 1 }); }, 'meta_subscribe_failed'],
    ] as const)('%s: registered but not connected, PIN kept', async (_n, arrange, code) => { await failing(code, 422, true, arrange); });
    it('the number is gone after registering: not connected', async () => {
      await failing('meta_number_gone', 403, true, shop => {
        const phones = meta.phones;
        meta.phones = () => (did('register').length ? Response.json({ data: [{ id: metaId(), display_phone_number: `+${shop.n.digits}` }] }) : phones());
      });
    });
    it('recovery: the next try uses the same PIN and connects', async () => {
      const shop = await failing('meta_subscribe_failed', 422, true, () => { meta.subscribe = () => metaError(2, 500); });
      const first = did('register')[0].body!.pin;
      stubMeta(shop.n);
      expect((await connect(shop)).status).toBe(200);
      expect(did('register')[0].body!.pin).toBe(first);
    });
    it('a kept PIN survives a limit, and is dropped when Meta says it is wrong', async () => {
      const shop = await failing('meta_subscribe_failed', 422, true, () => { meta.subscribe = () => metaError(2, 500); });
      const first = did('register')[0].body!.pin;
      stubMeta(shop.n);
      meta.register = () => metaError(133016);
      expect((await connect(shop)).body.code).toBe('meta_wait');
      await failedRow(shop, 'meta_wait', true);
      stubMeta(shop.n);
      meta.register = () => metaError(133005);
      expect((await connect(shop)).body.code).toBe('meta_pin');
      expect(did('register')[0].body!.pin).toBe(first);
      expect((await attempts(shop)).every(a => a.encrypted_registration_pin === null)).toBe(true);
    });
    it('the kept PIN of one number is never used for another number of the same shop', async () => {
      const shop = await failing('meta_subscribe_failed', 422, true, () => { meta.subscribe = () => metaError(2, 500); });
      const first = did('register')[0].body!.pin;
      const next = { ...shop, n: { digits: newDigits(), pid: metaId(), waba: metaId() } };
      stubMeta(next.n);
      meta.register = () => metaError(133005);
      expect((await connect(next)).body.code).toBe('meta_pin');
      expect(did('register')[0].body!.pin).not.toBe(first);
      // And the first number's PIN is still there.
      expect(decryptToken((await attempts(shop))[0].encrypted_registration_pin)).toBe(first);
      // A wrong PIN of the first number erases only its own.
      await q(`UPDATE whatsapp_channel_candidates SET encrypted_registration_pin = 'kept' WHERE business_id = $1 AND phone_number_id = $2`, [shop.id, next.n.pid]);
      stubMeta(shop.n);
      meta.register = () => metaError(133005);
      expect((await connect(shop)).body.code).toBe('meta_pin');
      expect((await attempts(shop)).map(a => [a.phone_number_id === next.n.pid, a.encrypted_registration_pin]).sort()).toEqual([[false, null], [false, null], [true, 'kept']]);
    });
    it('the database text of a failed start is never logged or shown', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.onRpc = async (name, run) => (name === 'own_number_start_attempt' ? { data: null, error: { code: 'XX000', message: `SECRET ${shop.n.digits}` } } : run());
      expect((await connect(shop)).body.code).toBe('failed');
      expect(JSON.stringify([m.logs, m.reports, m.events])).not.toMatch(new RegExp(`SECRET|${shop.n.digits}`));
      expect(changedMeta()).toBe(0);
    });
    it("another shop's kept PIN is never used", async () => {
      const shop = await failing('meta_subscribe_failed', 422, true, () => { meta.subscribe = () => metaError(2, 500); });
      const first = did('register')[0].body!.pin;
      const other = { ...await makeShop(), n: shop.n };
      stubMeta(shop.n);
      expect((await connect(other)).status).toBe(200);
      expect(did('register')[0].body!.pin).not.toBe(first);
    });
    it('a failed exchange, another app, an expired key and a failed phone list store nothing', async () => {
      const shop = await makeShop();
      const before = await sessions();
      for (const [arrange, code] of [
        [() => { meta.exchange = () => metaError(100); }, 400], [() => { meta.exchange = () => Response.json({}); }, 500],
        [() => { meta.debug = () => Response.json({ data: { is_valid: true, app_id: 'other' } }); }, 403],
        [() => { meta.debug = () => Response.json({ data: { is_valid: true, app_id: APP, expires_at: 1 } }); }, 403],
        [() => { meta.phones = () => metaError(10, 403); }, 500],
      ] as const) {
        stubMeta(shop.n); arrange();
        expect((await runDiscover(shop)).status).toBe(code);
        await q(`DELETE FROM own_number_counters WHERE key LIKE '%discover%'`);
      }
      expect(await sessions()).toBe(before);
    });
  });

  describe('lost answers and races with the database', () => {
    it('connect succeeded but its answer was lost: the shop is connected and told so once', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.onRpc = async (name, run) => { const out = await run(); return name === 'own_number_connect' ? { data: null, error: { message: 'TypeError: fetch failed', code: '' } } : out; };
      const out = await connect(shop);
      expect(out.status).toBe(200);
      expect(out.body.channel_id).toBe((await channels(shop))[0].id);
      expect(await audits(shop, 'connect')).toBe(1);
      expect(m.mail).toHaveLength(1);
    });
    it('connect refused and nothing connected: the attempt is closed, so the next try can start at once', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.onRpc = async (name, run) => (name === 'own_number_connect' ? { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } } : run());
      expect((await connect(shop)).body.code).toBe('failed');
      await failedRow(shop, 'failed', true);
      m.onRpc = null;
      stubMeta(shop.n);
      expect((await connect(shop)).status).toBe(200);
    });
    it('promote refuses (the shop changed meanwhile): everything is as it was', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const another = await one(`INSERT INTO whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method, connection_status, is_active, shared_routing_priority)
        VALUES ('NG','shared','meta_cloud',$1,$2,$3,'shared','active',true,200) RETURNING id`, [newDigits(), metaId(), metaId()]);
      meta.register = async () => { await q('UPDATE businesses SET assigned_channel_id = $2 WHERE id = $1', [shop.id, another]); return Response.json({ success: true }); };
      const out = await connect(shop);
      expect([out.status, out.body.code]).toEqual([409, 'promote_refused']);
      expect(await channels(shop)).toEqual([]);
      await failedRow(shop, 'promote_refused', true);
    });
    it('suspended while Meta registers: refused by the database', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      meta.register = async () => { await q('UPDATE businesses SET messaging_suspended = true WHERE id = $1', [shop.id]); return Response.json({ success: true }); };
      expect((await connect(shop)).body.code).toBe('shop_suspended');
      await onShared(shop);
    });
    it('a connect in progress blocks a second one, and says how long', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const [first, second] = [await session(shop), await session(shop)];
      let open!: () => void;
      const gate = new Promise<void>(r => { open = r; });
      meta.register = async () => { await gate; return Response.json({ success: true }); };
      const running = runCallback(shop, first);
      for (let i = 0; i < 500 && !did('register').length; i++) await new Promise(r => setTimeout(r, 10));
      expect(did('register')).toHaveLength(1);
      expect((await runCallback(shop, second)).body).toMatchObject({ code: 'attempt_in_progress' });
      const seen = (await getStatus(shop)).body.candidate;
      expect(seen).toMatchObject({ status: 'validating', own: true, attempt: 'open', failure_message: null });
      expect(Date.parse(seen.retry_at)).toBeGreaterThan(Date.now() + 13 * 60_000);
      open();
      expect((await running).status).toBe(200);
    });
    it('an attempt that ended in the middle cannot connect, and its key is gone', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      meta.register = async () => {
        await q(`UPDATE own_number_attempts SET expires_at = clock_timestamp() - interval '1 second' WHERE attempt_id = (SELECT id FROM whatsapp_channel_candidates WHERE business_id = $1)`, [shop.id]);
        await q(`UPDATE whatsapp_channel_candidates SET created_at = now() - interval '20 minutes' WHERE business_id = $1`, [shop.id]);
        await cleanUpOwnNumberAttempts();
        return Response.json({ success: true });
      };
      const names: string[] = [];
      m.onRpc = async (name, run) => { names.push(name); return run(); };
      expect((await runCallback(shop, connection)).body.code).toBe('attempt_expired');
      expect(names).not.toContain('own_number_connect');
      await onShared(shop);
      await failedRow(shop, 'attempt_expired', true);
    });
    it('a closed attempt is never written again', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      meta.register = async () => {
        await q(`UPDATE whatsapp_channel_candidates SET status = 'failed', failure_reason = 'attempt_expired', meta_access_token = NULL WHERE business_id = $1`, [shop.id]);
        return metaError(133005);
      };
      expect((await runCallback(shop, connection)).body.code).toBe('meta_pin');
      await failedRow(shop, 'attempt_expired', true);
    });
  });

  describe('limits', () => {
    it('five sign-ins a minute for an owner, ten starts a day for a shop', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      for (let i = 0; i < 5; i++) expect((await runDiscover(shop)).status).toBe(200);
      calls = [];
      expect((await runDiscover(shop)).body.code).toBe('too_many_tries');
      for (let i = 0; i < 5; i++) {
        await q(`DELETE FROM own_number_counters WHERE key LIKE 'own_number:discover:%'`);
        expect((await runDiscover(shop)).status).toBe(200);
      }
      await q(`DELETE FROM own_number_counters WHERE key LIKE 'own_number:discover:%'`);
      calls = [];
      const out = await runDiscover(shop);
      expect([out.status, out.body.code]).toEqual([429, 'too_many_tries']);
      expect(calls).toEqual([]);
    });
    it('five confirms a minute, refused before the sign-in is used up', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      for (let i = 0; i < 5; i++) expect((await runCallback(shop, 'f'.repeat(64))).body.code).toBe('session_used');
      expect((await runCallback(shop, connection)).body).toMatchObject({ code: 'too_many_tries', keep: true });
      await q(`DELETE FROM own_number_counters WHERE key LIKE 'own_number:callback:%'`);
      expect((await runCallback(shop, connection)).status).toBe(200);
    });
    it('three registrations a day for a number, and no limit key holds a phone or email', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      meta.subscribe = () => Response.json({ success: false });
      for (let i = 0; i < 3; i++) expect((await connect(shop)).body.code).toBe('meta_subscribe_failed');
      calls = [];
      expect((await connect(shop)).body.code).toBe('too_many_tries');
      expect(did('register')).toEqual([]);
      await failedRow(shop, 'too_many_tries', true); // the PIN Meta already has is kept
      expect(await one<number>(`SELECT count(*)::int FROM own_number_counters WHERE key LIKE '%@%' OR key LIKE '%' || $1 || '%'`, [shop.n.digits])).toBe(0);
    });
    it('a limit that cannot be read refuses', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.onRpc = async (name, run) => (name === 'own_number_take' ? { data: null, error: { message: 'down' } } : run());
      expect((await runDiscover(shop)).status).toBe(500);
      expect(calls).toEqual([]);
    });
  });

  describe('refresh', () => {
    const key = async (channel: string) => one<string>('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [channel]);
    const NEW = 'EAAsecretMETAtoken-new';
    const refreshMeta = (n: Num) => { stubMeta(n); meta.exchange = () => Response.json({ access_token: NEW, expires_in: 5000000 }); };
    it('a connected shop gets a new key for the same number, with the switch off in both places', async () => {
      const { shop, channel } = await connected();
      const before = await key(channel), bizBefore = await biz(shop);
      await setMode('off');
      vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', undefined);
      refreshMeta(shop.n);
      expect((await getStatus(shop)).body).toMatchObject({ available: false, refresh: true, refusal: null });
      const found = await runDiscover(shop);
      expect(found.body).toMatchObject({ refresh: true, wabas: [{ waba_id: shop.n.waba, phones: [{ id: shop.n.pid }] }] });
      const out = await runCallback(shop, found.body.connection_id);
      expect([out.status, out.body.refreshed, out.body.channel_id]).toEqual([200, true, channel]);
      expect(await key(channel)).not.toBe(before);
      expect(decryptToken(await key(channel))).toBe(NEW);
      expect(await biz(shop)).toEqual(bizBefore);
      expect(await audits(shop, 'refresh')).toBe(1);
      // None of the first-connect work, no registration, no attempt, no connect event.
      expect(did('register')).toEqual([]);
      expect(did('profile')).toEqual([]);
      expect(m.templates).toEqual([]);
      expect(m.events).toEqual([]);
      expect(await attempts(shop)).toEqual([]);
      expect(m.mail.map(x => [x.to, x.subject])).toEqual([[shop.email, 'Your WhatsApp number was reconnected']]);
    });
    it('only the shop number is kept, whatever else Meta shares', async () => {
      const { shop } = await connected();
      refreshMeta(shop.n);
      const real = meta.phones;
      meta.phones = async () => { const b = await real().json(); b.data.push({ id: metaId(), display_phone_number: '+15550001111', verified_name: 'Other' }); return Response.json(b); };
      expect((await runDiscover(shop)).body.wabas[0].phones.map((p: Row) => p.id)).toEqual([shop.n.pid]);
    });
    it.each([
      ['another number', (n: Num) => ({ ...n, pid: metaId(), digits: newDigits() }), 'number_mismatch'],
      ['the same phone id with other digits', (n: Num) => ({ ...n, digits: newDigits() }), 'number_mismatch'],
      ['the same digits with a new phone id', (n: Num) => ({ ...n, pid: metaId() }), 'number_readded'],
    ] as const)('%s: refused, and nothing is stored', async (_n, change, code) => {
      const { shop, channel } = await connected();
      const before = await key(channel), stored = await sessions();
      refreshMeta(change(shop.n));
      const out = await runDiscover(shop);
      expect([out.status, out.body.code]).toEqual([409, code]);
      expect(await sessions()).toBe(stored);
      expect(await key(channel)).toBe(before);
      expect(changedMeta()).toBe(0);
    });
    it('a confirm for another number is refused before the sign-in is used up', async () => {
      const { shop } = await connected();
      refreshMeta(shop.n);
      const connection = await session(shop);
      calls = [];
      expect((await runCallback(shop, connection, { phone_number_id: metaId() })).body).toMatchObject({ code: 'number_mismatch', keep: true });
      expect((await runCallback(shop, connection, { waba_id: metaId() })).body).toMatchObject({ code: 'number_mismatch', keep: true });
      expect(calls).toEqual([]);
      expect((await runCallback(shop, connection)).status).toBe(200);
    });
    // #1336: the same phone id and digits under a new Meta Messaging Account (J4 repair).
    it('F1-F3, S7, F8: the same number under a new Meta account is accepted, stored and audited', async () => {
      const { shop, channel } = await connected();
      await q(`INSERT INTO own_number_health (channel_id, business_id, status, reason_code) VALUES ($1,$2,'blocked','key_ended')`, [channel, shop.id]);
      const old = shop.n.waba, moved = metaId();
      refreshMeta({ ...shop.n, waba: moved });
      const found = await runDiscover(shop);
      expect(found.body).toMatchObject({ refresh: true, wabas: [{ waba_id: moved, phones: [{ id: shop.n.pid }] }] });
      const out = await runCallback(shop, found.body.connection_id, { waba_id: moved });
      expect([out.status, out.body.refreshed, out.body.channel_id]).toEqual([200, true, channel]);
      const row = (await q('SELECT waba_id, phone_number_id, meta_access_token FROM whatsapp_channels WHERE id = $1', [channel]))[0];
      expect([row.waba_id, row.phone_number_id, decryptToken(row.meta_access_token)]).toEqual([moved, shop.n.pid, NEW]);
      expect(await one('SELECT status FROM own_number_health WHERE channel_id = $1', [channel])).toBe('ok');
      expect(await one(`SELECT details FROM own_number_audit WHERE business_id = $1 AND action = 'refresh'`, [shop.id])).toEqual({ from_waba_id: old, to_waba_id: moved });
      expect(m.mail.map(x => [x.to, x.subject])).toEqual([[shop.email, 'Your WhatsApp number was reconnected']]);
      // S7: no Meta call names the old account.
      expect(calls.filter(c => c.url.includes(old))).toEqual([]);
      // S11: nothing ran before the reply; then templates on the new account with the new key (F8).
      expect(m.templates).toEqual([]);
      expect(m.after).toHaveLength(1);
      await m.after[0]();
      expect(m.templates).toEqual([[moved, NEW, { kind: 'dedicated', scope: expect.objectContaining({ businessId: shop.id, ownerId: shop.owner, channelId: channel, phoneId: shop.n.pid, wabaId: moved, token: NEW, deadline: expect.any(Number) }) }]]);
      expect(m.catalogs).toEqual([]);
    });
    it('F6, F8: a refresh on the same account hands nothing to after()', async () => {
      const { shop } = await connected();
      refreshMeta(shop.n);
      expect((await runCallback(shop, await session(shop))).status).toBe(200);
      expect(m.after).toEqual([]);
      expect(await one(`SELECT details FROM own_number_audit WHERE business_id = $1 AND action = 'refresh'`, [shop.id])).toEqual({});
    });
    it('F10: after a move, a shop that had a catalog gets one sync; a failing step never changes the 200', async () => {
      const { shop } = await connected();
      await q(`UPDATE businesses SET whatsapp_catalog_id = '123' WHERE id = $1`, [shop.id]);
      const moved = metaId();
      refreshMeta({ ...shop.n, waba: moved });
      m.templatesFail = true;
      const out = await runCallback(shop, await session(shop), { waba_id: moved });
      expect(out.status).toBe(200);
      await m.after[0]();
      expect(m.catalogs).toEqual([shop.id]);
    });
    it('S2a: a confirm for the narrowed new account passes before the sign-in is used up; any other account does not, and the peek keeps the sign-in', async () => {
      const { shop, channel } = await connected();
      const moved = metaId();
      refreshMeta({ ...shop.n, waba: moved });
      const connection = await session(shop);
      const stored = await sessions();
      calls = [];
      expect((await runCallback(shop, connection, { waba_id: metaId() })).body).toMatchObject({ code: 'number_mismatch', keep: true });
      expect((await runCallback(shop, connection, { waba_id: shop.n.waba })).body).toMatchObject({ code: 'meta_number_gone' });
      expect(await sessions()).toBe(stored - 1);
      const again = await session(shop);
      calls = [];
      expect((await runCallback(shop, again, { waba_id: metaId() })).body).toMatchObject({ code: 'number_mismatch', keep: true });
      expect(calls).toEqual([]);
      expect(await sessions()).toBe(stored);
      expect((await runCallback(shop, again, { waba_id: moved })).body.channel_id).toBe(channel);
    });
    it('S4: a new account already used by another shop is refused by the database, and nothing changes', async () => {
      const { shop, channel } = await connected();
      const moved = metaId();
      const other = await makeShop();
      signIn(shop);
      await q(`INSERT INTO whatsapp_channels (business_id, country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method)
        VALUES ($1,'NG','dedicated','meta_cloud',$2,$3,$4,'embedded_signup')`, [other.id, newDigits(), metaId(), moved]);
      const before = await key(channel);
      refreshMeta({ ...shop.n, waba: moved });
      expect((await runCallback(shop, await session(shop), { waba_id: moved })).body.code).toBe('number_mismatch');
      expect(await key(channel)).toBe(before);
      expect(await one('SELECT waba_id FROM whatsapp_channels WHERE id = $1', [channel])).toBe(shop.n.waba);
      expect(m.after).toEqual([]);
      expect(m.mail).toEqual([]);
    });
    it('digits that changed at Meta since the sign-in are refused', async () => {
      const { shop, channel } = await connected();
      const before = await key(channel);
      refreshMeta(shop.n);
      const connection = await session(shop);
      meta.info = () => Response.json({ display_phone_number: `+${newDigits()}`, platform_type: 'CLOUD_API' });
      calls = [];
      expect((await runCallback(shop, connection)).body.code).toBe('number_mismatch');
      expect(changedMeta()).toBe(0);
      expect(await key(channel)).toBe(before);
    });
    it('two active own rows: support, never a guess', async () => {
      const { shop } = await connected();
      await q(`INSERT INTO whatsapp_channels (business_id, country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method)
        VALUES ($1,'NG','dedicated','meta_cloud',$2,$3,'1','embedded_signup')`, [shop.id, newDigits(), metaId()]);
      refreshMeta(shop.n);
      expect((await runDiscover(shop)).body.code).toBe('support_required');
      expect(calls).toEqual([]);
    });
    it('an old inactive row of the shop does not count', async () => {
      const { shop, channel } = await connected();
      await q(`INSERT INTO whatsapp_channels (business_id, country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method, is_active)
        VALUES ($1,'NG','dedicated','meta_cloud',$2,$3,'1','embedded_signup',false)`, [shop.id, newDigits(), metaId()]);
      refreshMeta(shop.n);
      expect((await runCallback(shop, await session(shop))).body.channel_id).toBe(channel);
    });
    it('a key erased or refreshed meanwhile is never overwritten', async () => {
      const { shop, channel } = await connected();
      refreshMeta(shop.n);
      const connection = await session(shop);
      meta.subscribe = async () => { await q('UPDATE whatsapp_channels SET meta_access_token = NULL WHERE id = $1', [channel]); return Response.json({ success: true }); };
      expect((await runCallback(shop, connection)).body.code).toBe('key_changed');
      expect(await key(channel)).toBeNull();
      expect(m.mail).toEqual([]);
    });
    it('a lost answer is settled by the stored key', async () => {
      const { shop, channel } = await connected();
      refreshMeta(shop.n);
      const connection = await session(shop);
      m.onRpc = async (name, run) => { const out = await run(); return name === 'own_number_refresh' ? { data: null, error: { message: 'fetch failed', code: '' } } : out; };
      expect((await runCallback(shop, connection)).status).toBe(200);
      expect(decryptToken(await key(channel))).toBe(NEW);
      m.onRpc = async (name, run) => (name === 'own_number_refresh' ? { data: null, error: { message: 'fetch failed', code: '' } } : run());
      expect((await runCallback(shop, await session(shop))).body.code).toBe('failed');
    });
    it('Meta says the number is not registered: registered once with the stored PIN', async () => {
      const { shop, channel } = await connected();
      const pin = decryptToken(await one('SELECT encrypted_registration_pin FROM whatsapp_channel_secrets WHERE channel_id = $1', [channel]));
      refreshMeta(shop.n);
      meta.info = () => Response.json({ display_phone_number: `+${shop.n.digits}`, platform_type: 'NOT_APPLICABLE' });
      expect((await runCallback(shop, await session(shop))).status).toBe(200);
      expect(did('register').map(c => c.body!.pin)).toEqual([pin]);
      meta.register = () => metaError(133005);
      const before = await key(channel);
      expect((await runCallback(shop, await session(shop))).body.code).toBe('meta_pin');
      expect(await key(channel)).toBe(before);
      await q('DELETE FROM whatsapp_channel_secrets WHERE channel_id = $1', [channel]);
      calls = [];
      expect((await runCallback(shop, await session(shop))).body.code).toBe('support_required');
      expect(did('register')).toEqual([]);
    });
    it.each([['suspended', { messaging_suspended: true }, 'shop_suspended'], ['not active', { status: 'suspended' }, 'shop_not_active']] as const)('a shop that is %s cannot refresh', async (_n, over, code) => {
      const { shop, channel } = await connected();
      const before = await key(channel);
      refreshMeta(shop.n);
      const connection = await session(shop);
      for (const [k, v] of Object.entries(over)) await q(`UPDATE businesses SET ${k} = $2 WHERE id = $1`, [shop.id, v]);
      expect((await runCallback(shop, connection)).body.code).toBe(code);
      expect((await getStatus(shop)).body).toMatchObject({ refresh: false, active_channel: { id: channel } });
      expect(await key(channel)).toBe(before);
    });
    it('a second number is not offered: a connected shop can only refresh', async () => {
      const { shop } = await connected();
      stubMeta({ digits: newDigits(), pid: metaId(), waba: metaId() });
      expect((await runDiscover(shop)).body.code).toBe('number_mismatch');
    });
    it('a retired number cannot be refreshed, and a blocked mark is cleared by a refresh', async () => {
      const { shop, channel } = await connected();
      await q(`INSERT INTO own_number_health (channel_id, business_id, status, reason_code) VALUES ($1,$2,'blocked','x')`, [channel, shop.id]);
      refreshMeta(shop.n);
      const connection = await session(shop);
      expect((await runCallback(shop, connection)).status).toBe(200);
      expect(await one('SELECT status FROM own_number_health WHERE channel_id = $1', [channel])).toBe('ok');
      await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id) VALUES ($1,$2,'own_number_leave',$3,$4)`, [channel, shop.id, shop.n.digits, shop.n.pid]);
      const before = await key(channel);
      expect((await runDiscover(shop)).status).not.toBe(200);
      expect(await key(channel)).toBe(before);
    });
  });

  describe('owner emails', () => {
    const realFrom = service.from;
    afterEach(() => { service.from = realFrom; });
    const rowsOf = (shop: Shop) => q(`SELECT action, details FROM admin_audit_logs WHERE entity_id = $1 AND action LIKE 'own_number_notice%' ORDER BY created_at`, [shop.id]);
    const actions = async (shop: Shop) => (await rowsOf(shop)).map(r => r.action.replace('own_number_notice_', ''));
    const mails = (shop: Shop) => m.mail.filter(x => x.to === shop.email);
    const settle = (shop: Shop, age = '1 hour') => q(`UPDATE admin_audit_logs SET created_at = now() - $2::interval WHERE entity_id = $1`, [shop.id, age]);
    const ops = () => m.reports.map(r => r.ctx.op);
    /** Every later run has only its own rows to look at. */
    beforeEach(() => q(`UPDATE admin_audit_logs SET created_at = now() - interval '30 days' WHERE action LIKE 'own_number_notice%'`));
    const daily = async (shop: Shop) => { await settle(shop); m.mail = []; m.reports = []; return retryOwnerNotices(); };
    /** The audit table refuses these rows. */
    const refuseAudit = (...names: string[]) => {
      m.service = { ...service, from: (t: string) => {
        const b = service.from(t);
        if (t !== 'admin_audit_logs') return b;
        const insert = b.insert;
        b.insert = (row: Row) => (names.includes(row.action.replace('own_number_notice_', '')) ? Promise.resolve({ error: { message: 'down' } }) : insert(row));
        return b;
      } };
    };
    /** The database does it, then its answer is lost and every later read and write of the request fails. */
    const loseEverythingAfter = (fn: string) => {
      m.onRpc = async (name, run) => {
        if (name !== fn) return run();
        await run();
        // The request already holds this client.
        service.from = (t: string) => realFrom(/^whatsapp_channel/.test(t) ? 'no_such_table' : t);
        return { data: null, error: { message: 'fetch failed', code: '' } };
      };
    };
    const back = () => { m.service = service; service.from = realFrom; m.onRpc = null; };
    const never = () => new Promise<never>(() => {});
    /** The server stops at this call, before or after the database did it. */
    async function stopAt(fn: string, when: 'before' | 'after', start: () => Promise<unknown>) {
      let stopped!: () => void;
      const at = new Promise<void>(r => { stopped = r; });
      m.onRpc = async (name, run) => {
        if (name !== fn) return run();
        if (when === 'after') await run();
        stopped();
        return never();
      };
      void start();
      await at;
      m.onRpc = null;
    }
    async function refreshable() {
      const { shop, channel } = await connected();
      await q(`DELETE FROM admin_audit_logs WHERE entity_id = $1`, [shop.id]);
      stubMeta(shop.n);
      return { shop, channel, connection: await session(shop) };
    }

    it('goes to the proved address, and to the account email if it is different', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.user = { id: shop.owner, email: 'New.Account@Test.Example' };
      await connect(shop);
      expect(m.mail.map(x => x.to).sort()).toEqual([shop.email, 'New.Account@Test.Example'].sort());
      expect(m.mail[0].subject).toBe('Your shop now uses its own WhatsApp number');
      expect(m.mail[0].html).toContain('Ada &lt;b&gt;Shop&lt;/b&gt;');
      expect(m.mail[0].html).toContain(`ending in ${shop.n.digits.slice(-4)}`);
      expect(m.mail[0].html).not.toContain(shop.n.digits);
      expect(await actions(shop)).toEqual(['due', 'accepted', 'accepted', 'closed']);
      const kept = JSON.stringify(await rowsOf(shop));
      expect(kept).not.toContain('@');
      expect(kept).not.toContain(shop.n.digits);
      await daily(shop);
      expect(m.mail).toEqual([]);
    });
    it.each(['same address in other letters', 'phone placeholder'])('%s: one email', async how => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.user = { id: shop.owner, email: how.startsWith('same') ? shop.email.toUpperCase() : '2348000000000@phone.waaiio.com' };
      expect((await connect(shop)).status).toBe(200);
      expect(m.mail).toHaveLength(1);
      expect(m.mail[0].to.toLowerCase()).toBe(shop.email);
    });
    it('the record is there before the database is asked, and without it nothing changes', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      let seen: string[] = [];
      m.onRpc = async (name, run) => { if (name === 'own_number_connect') seen = await actions(shop); return run(); };
      refuseAudit('due');
      expect((await connect(shop)).body.code).toBe('failed');
      await onShared(shop);
      await failedRow(shop, 'failed', true);
      m.service = service;
      stubMeta(shop.n);
      expect((await connect(shop)).status).toBe(200);
      expect(seen).toEqual(['due']);
      const r = await refreshable();
      const before = await one('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [r.channel]);
      refuseAudit('due');
      expect((await runCallback(r.shop, r.connection)).body.code).toBe('failed');
      expect(await one('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [r.channel])).toBe(before);
    });
    it.each(['connect', 'refresh'] as const)('%s took effect, its answer was lost and every read after it failed: the daily job emails the owner once', async kind => {
      const r = kind === 'refresh' ? await refreshable() : null;
      const shop = r?.shop ?? await makeShop();
      if (!r) stubMeta(shop.n);
      const connection = r?.connection ?? await session(shop);
      loseEverythingAfter(`own_number_${kind}`);
      expect((await runCallback(shop, connection)).body.code).toBe('failed');
      back();
      expect(await audits(shop, kind)).toBe(1);
      expect(mails(shop)).toEqual([]);
      expect(ops()).toEqual(['own_number_callback']);
      await daily(shop);
      expect(mails(shop).map(x => x.subject)).toEqual([kind === 'connect' ? 'Your shop now uses its own WhatsApp number' : 'Your WhatsApp number was reconnected']);
      expect(ops()).toEqual([]);
      await daily(shop);
      expect(mails(shop)).toEqual([]);
    });
    it.each(['connect', 'refresh'] as const)('the server stopped right after the %s: the daily job emails the owner', async kind => {
      const r = kind === 'refresh' ? await refreshable() : null;
      const shop = r?.shop ?? await makeShop();
      if (!r) stubMeta(shop.n);
      const connection = r?.connection ?? await session(shop);
      await stopAt(`own_number_${kind}`, 'after', () => runCallback(shop, connection));
      await daily(shop);
      expect(mails(shop)).toHaveLength(1);
      expect(await actions(shop)).toEqual(['due', 'accepted', 'closed']);
    });
    it('the server stopped before the connect: no email, not while the attempt is open and not after it ended', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      await stopAt('own_number_connect', 'before', () => runCallback(shop, connection));
      expect(await daily(shop)).toEqual({ open: 1, failed: 0 });
      expect(await actions(shop)).toEqual(['due']);
      await q(`UPDATE own_number_attempts SET expires_at = now() - interval '1 minute' WHERE attempt_id = (SELECT id FROM whatsapp_channel_candidates WHERE business_id = $1)`, [shop.id]);
      await q(`UPDATE whatsapp_channel_candidates SET created_at = now() - interval '20 minutes' WHERE business_id = $1`, [shop.id]);
      await cleanUpOwnNumberAttempts();
      await daily(shop);
      expect(m.mail).toEqual([]);
      expect(await actions(shop)).toEqual(['due', 'closed']);
    });
    it('a refused connect never mails, also when the same number connects later', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const connection = await session(shop);
      m.onRpc = async (name, run) => { if (name === 'own_number_connect') await setMode('off'); return run(); };
      expect((await runCallback(shop, connection)).status).toBe(503);
      m.onRpc = null;
      await setMode('everyone');
      stubMeta(shop.n);
      expect((await connect(shop)).status).toBe(200);
      expect(mails(shop)).toHaveLength(1); // the one that took effect
      await daily(shop);
      expect(m.mail).toEqual([]);
      expect((await actions(shop)).filter(x => x === 'closed')).toHaveLength(2);
    });
    it.each([['before the refresh', 'no'], ['after another key was stored', 'unclear']] as const)('the server stopped %s: no email', async (_n, what) => {
      const { shop, channel, connection } = await refreshable();
      await stopAt('own_number_refresh', 'before', () => runCallback(shop, connection));
      if (what === 'unclear') await q(`UPDATE whatsapp_channels SET meta_access_token = 'other' WHERE id = $1`, [channel]);
      expect(await daily(shop)).toEqual({ open: 1, failed: what === 'unclear' ? 1 : 0 });
      expect(m.mail).toEqual([]);
      expect(ops()).toEqual(what === 'unclear' ? ['own_number_notice_retry'] : []);
      expect(await actions(shop)).toEqual(what === 'unclear' ? ['due'] : ['due', 'closed']);
    });
    it('a refresh the database refuses is closed at once', async () => {
      const { shop, channel, connection } = await refreshable();
      meta.subscribe = async () => { await q('UPDATE whatsapp_channels SET meta_access_token = NULL WHERE id = $1', [channel]); return Response.json({ success: true }); };
      expect((await runCallback(shop, connection)).body.code).toBe('key_changed');
      expect(await actions(shop)).toEqual(['due', 'closed']);
      expect(m.mail).toEqual([]);
    });
    it('a connect whose number and attempt are both gone is reported, not mailed', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.mailOk = () => false;
      const channel = (await connect(shop)).body.channel_id;
      m.mailOk = () => true;
      await q('UPDATE businesses SET whatsapp_channel_id = NULL, assigned_channel_id = $2, wa_method = $3 WHERE id = $1', [shop.id, SHARED, 'shared']);
      await q('DELETE FROM whatsapp_channels WHERE id = $1', [channel]);
      expect(await daily(shop)).toEqual({ open: 1, failed: 1 });
      expect(m.mail).toEqual([]);
      expect(ops()).toEqual(['own_number_notice_retry']);
    });
    it('a failed email is on record, reported, and sent by the daily job once', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.mailOk = () => false;
      await connect(shop);
      expect(await actions(shop)).toEqual(['due']);
      expect(ops()).toEqual(['own_number_notice']);
      m.mailOk = () => true; m.mail = [];
      await retryOwnerNotices();
      expect(m.mail).toEqual([]); // not while the request may still be running
      m.mailOk = () => false;
      expect((await daily(shop)).failed).toBe(1);
      expect(ops()).toEqual(['own_number_notice_retry']);
      m.mailOk = () => true;
      await daily(shop);
      expect(mails(shop)).toHaveLength(1);
      await daily(shop);
      expect(m.mail).toEqual([]);
    });
    it('one address that is always refused does not repeat the email to the other', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      const other = `other-${shop.owner}@test.example`;
      await q('UPDATE auth.users SET email = $2 WHERE id = $1', [shop.owner, other]);
      m.user = { id: shop.owner, email: other };
      m.mailOk = to => to !== other;
      await connect(shop);
      const sent = [...m.mail];
      for (let i = 0; i < 5; i++) { await daily(shop); sent.push(...m.mail); expect(ops()).toEqual(['own_number_notice_retry']); }
      expect(sent.filter(x => x.to === shop.email)).toHaveLength(1);
      expect(sent.filter(x => x.to === other)).toHaveLength(4); // tries end, the reports do not
    });
    it.each([['accepted', 4], ['closed', 1]] as const)('the "%s" record cannot be written: reported every day, and the emails are bounded', async (row, most) => {
      const shop = await makeShop();
      stubMeta(shop.n);
      refuseAudit(row);
      expect((await connect(shop)).status).toBe(200);
      expect(ops()).toEqual(['own_number_notice']);
      const sent = [...m.mail];
      for (let i = 0; i < 6; i++) { await daily(shop); sent.push(...m.mail); expect(ops()).toEqual(['own_number_notice_retry']); }
      expect(sent.filter(x => x.to === shop.email)).toHaveLength(most);
    });
    it.each(['own_number_notice_addresses', 'own_number_take', 'accepted list'])('%s unreadable: reported and tried again', async what => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.mailOk = () => false;
      await connect(shop);
      m.mailOk = () => true;
      if (what === 'own_number_take') m.onRpc = async (name, run) => (name === what ? { data: null, error: { message: 'down' } } : run());
      else m.service = { ...service, from: (t: string) => {
        if (t === what) return service.from('no_such_table');
        const b = service.from(t);
        if (t === 'admin_audit_logs' && what === 'accepted list') { const eq = b.eq; b.eq = (c: string, v: unknown) => (v === 'own_number_notice_accepted' ? service.from('no_such_table').select() : eq(c, v)); }
        return b;
      } };
      expect((await daily(shop)).failed).toBe(1);
      back();
      await daily(shop);
      expect((await actions(shop)).at(-1)).toBe('closed');
    });
    it('an open one is found behind more than a thousand that are done', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.mailOk = () => false;
      await connect(shop);
      m.mailOk = () => true;
      await settle(shop);
      await q(`WITH n AS (SELECT gen_random_uuid() AS id FROM generate_series(1, 1200))
        , due AS (INSERT INTO admin_audit_logs (action, entity_type, created_at, details) SELECT 'own_number_notice_due', 'business', now() - interval '6 days', jsonb_build_object('notice_id', id) FROM n)
        INSERT INTO admin_audit_logs (action, entity_type, created_at, details) SELECT 'own_number_notice_closed', 'business', now() - interval '6 days', jsonb_build_object('notice_id', id) FROM n`);
      m.mail = [];
      expect(await retryOwnerNotices()).toEqual({ open: 1, failed: 0 });
      expect(mails(shop)).toHaveLength(1);
      await q(`DELETE FROM admin_audit_logs WHERE action LIKE 'own_number_notice%' AND entity_id IS NULL`);
    });
    it('after seven days it is not tried again', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      m.mailOk = () => false;
      await connect(shop);
      await settle(shop, '8 days');
      m.mailOk = () => true; m.mail = [];
      expect(await retryOwnerNotices()).toEqual({ open: 0, failed: 0 });
      expect(m.mail).toEqual([]);
    });
  });

  describe('connection status', () => {
    it('shows no secret, and masks the number', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      meta.subscribe = () => Response.json({ success: false });
      await connect(shop);
      const out = await getStatus(shop);
      expect(Object.keys(out.body).sort()).toEqual(['active_channel', 'available', 'candidate', 'change', 'email_step', 'refresh', 'refusal']);
      expect(Object.keys(out.body.candidate).sort()).toEqual(['again', 'attempt', 'connection_source', 'failure_message', 'id', 'own', 'phone_number_display', 'retry_at', 'status', 'updated_at']);
      expect(JSON.stringify(out.body)).not.toContain(shop.n.digits);
      expect(out.body.candidate).toMatchObject({ status: 'failed', failure_message: 'Meta couldn’t link this number to Waaiio. Please try again.' });
    });
    it('a failure from before the number was connected is not shown', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      meta.subscribe = () => Response.json({ success: false });
      await connect(shop);
      stubMeta(shop.n);
      expect((await connect(shop)).status).toBe(200);
      expect((await getStatus(shop)).body).toMatchObject({ candidate: null, refresh: true });
    });
    it('precheck cannot be read: 503 with the env on (mode on or off), "coming soon" with it off; never a way to connect', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      for (const answer of [{ data: null, error: { message: 'down' } }, { data: null, error: null }, { data: { allowed: 'true' }, error: null }, { data: { allowed: true, reason: null }, error: { message: 'down' } }]) {
        m.onRpc = async (name, run) => (name === 'own_number_precheck' ? answer : run());
        for (const mode of ['everyone', 'off']) {
          await setMode(mode);
          vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
          expect(await getStatus(shop)).toEqual({ status: 503, body: { error: 'Something went wrong. Please try again.' } });
          expect((await runDiscover(shop)).body.code).toBe('failed');
          vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', undefined);
          expect(await getStatus(shop)).toMatchObject({ status: 200, body: { available: false, refresh: false, refusal: null } });
          expect((await runDiscover(shop)).body.code).toBe('OWN_NUMBER_CONNECT_UNAVAILABLE');
        }
      }
      expect(calls).toEqual([]);
    });
    it('a connected shop that is paused or not active is told why, also with the switch off', async () => {
      const { shop } = await connected();
      await setMode('off');
      for (const [set, text] of [['messaging_suspended = true', 'Messaging is paused for your shop. Please contact Waaiio support.'], [`status = 'suspended'`, 'Your shop isn’t active yet, so a number can’t be connected.']]) {
        await q(`UPDATE businesses SET ${set} WHERE id = $1`, [shop.id]);
        expect((await getStatus(shop)).body).toMatchObject({ available: false, refresh: false, refusal: text });
      }
      const plain = await makeShop({ messaging_suspended: true });
      expect((await getStatus(plain)).body).toMatchObject({ available: false, refusal: null });
    });
    it("another owner's shop is not found, even when its row can be read", async () => {
      const { shop, channel } = await connected();
      await makeShop();
      const asService = client('service_role', () => null);
      m.owner = { ...owner, from: asService.from };
      const out = await getStatus(shop);
      expect(out.status).toBe(404);
      expect(JSON.stringify(out.body)).not.toContain(channel);
    });
    it.each([['whatsapp_channels'], ['whatsapp_channel_candidates'], ['own_number_attempts']])('%s cannot be read: 503, never "not connected"', async table => {
      const { shop } = await connected();
      await q(`INSERT INTO whatsapp_channel_candidates (business_id, connection_source, phone_number_id, status) VALUES ($1,'embedded_signup','1','pending')`, [shop.id]);
      const real = service.from;
      m.service = { ...service, from: (t: string) => (t === table ? real('no_such_table') : real(t)) };
      expect(await getStatus(shop)).toEqual({ status: 503, body: { error: 'Something went wrong. Please try again.' } });
    });
    it('an attempt of the old route is stuck after 15 minutes and points to support; it is counted, never failed', async () => {
      const shop = await makeShop();
      const id = await one(`INSERT INTO whatsapp_channel_candidates (business_id, connection_source, phone_number, phone_number_normalized, phone_number_id, waba_id, status, meta_access_token)
        VALUES ($1,'embedded_signup',$2,$2,$3,$4,'validating','enc') RETURNING id`, [shop.id, shop.n.digits, shop.n.pid, shop.n.waba]);
      expect((await getStatus(shop)).body.candidate).toMatchObject({ own: false, attempt: 'open', retry_at: null });
      await q(`UPDATE whatsapp_channel_candidates SET created_at = now() - interval '16 minutes' WHERE id = $1`, [id]);
      expect((await getStatus(shop)).body).toMatchObject({ refusal: 'Your number can’t be connected here. Please contact Waaiio support.', candidate: { attempt: 'stuck' } });
      stubMeta(shop.n);
      expect((await connect(shop)).body.code).toBe('attempt_in_progress');
      expect(changedMeta()).toBe(0);
      m.reports = [];
      const out = await cleanUpOwnNumberAttempts();
      expect(out.stuck).toBeGreaterThanOrEqual(1);
      expect(out.complete).toBe(true);
      expect(m.reports.map(r => r.ctx.op)).toEqual(['own_number_clean_up']);
      expect((await attempts(shop))[0]).toMatchObject({ status: 'validating', meta_access_token: 'enc' });
      await q('DELETE FROM whatsapp_channel_candidates WHERE id = $1', [id]);
    });
  });

  describe('daily clean-up', () => {
    /** An attempt whose server stopped in the middle. */
    async function crashed(shop: Shop, at: 'before Meta' | 'during registration') {
      stubMeta(shop.n);
      const connection = await session(shop);
      let stop!: () => void;
      const stopped = new Promise<void>(r => { stop = r; });
      if (at === 'before Meta') { m.onRpc = async (name, run) => { const out = await run(); if (name === 'own_number_start_attempt') { stop(); await new Promise(() => {}); } return out; }; }
      else meta.register = async () => { stop(); await new Promise(() => {}); };
      void runCallback(shop, connection);
      await stopped;
      m.onRpc = null;
      return (await attempts(shop))[0].id as string;
    }
    const end = (id: string) => q(`UPDATE own_number_attempts SET expires_at = clock_timestamp() - interval '1 minute' WHERE attempt_id = $1`, [id])
      .then(() => q(`UPDATE whatsapp_channel_candidates SET created_at = now() - interval '20 minutes' WHERE id = $1`, [id]));
    it.each([['before Meta', false], ['during registration', true]] as const)('a server that stopped %s: key erased after the attempt ends, PIN kept only if Meta may have it', async (at, pin) => {
      const shop = await makeShop();
      const id = await crashed(shop, at);
      await q(`UPDATE whatsapp_channel_candidates SET created_at = now() - interval '20 minutes' WHERE id = $1`, [id]);
      await cleanUpOwnNumberAttempts();
      expect((await attempts(shop))[0].meta_access_token).not.toBeNull(); // its end time decides, not its age
      await end(id);
      expect((await getStatus(shop)).body.candidate).toMatchObject({ attempt: 'ended', failure_message: 'This took too long. Please connect with Facebook again.' });
      expect((await cleanUpOwnNumberAttempts()).expired).toBe(1);
      await failedRow(shop, 'attempt_expired', pin);
      stubMeta(shop.n);
      expect((await connect(shop)).status).toBe(200);
    });
    it('the next start clears an ended attempt by itself, and uses its PIN', async () => {
      const shop = await makeShop();
      const id = await crashed(shop, 'during registration');
      await end(id);
      const pin = decryptToken((await attempts(shop))[0].encrypted_registration_pin);
      stubMeta(shop.n);
      expect((await connect(shop)).status).toBe(200);
      expect(did('register')[0].body!.pin).toBe(pin);
    });
    it('keys left on failed attempts, PINs older than 30 days and ended sign-ins go; the rest stays', async () => {
      const shop = await makeShop();
      const add = (age: string, status = 'failed', source = 'embedded_signup') => one(`INSERT INTO whatsapp_channel_candidates (business_id, connection_source, phone_number_id, status, meta_access_token, encrypted_registration_pin, updated_at)
        VALUES ($1,$4,'1',$3,'enc-key','enc-pin', now() - $2::interval) RETURNING id`, [shop.id, age, status, source]);
      const young = await add('29 days'), old = await add('31 days'), typed = await add('31 days', 'failed', 'waaiio_hosted');
      await q(`INSERT INTO whatsapp_signup_sessions (session_key, payload, expires_at) VALUES ($1,'x', now() - interval '1 minute'), ($2,'x', now() + interval '5 minutes')`, ['a'.repeat(64), 'b'.repeat(64)]);
      expect(await cleanUpOwnNumberAttempts()).toMatchObject({ complete: true });
      const row = async (id: string) => (await q('SELECT meta_access_token AS key, encrypted_registration_pin AS pin FROM whatsapp_channel_candidates WHERE id = $1', [id]))[0];
      expect(await row(young)).toEqual({ key: null, pin: 'enc-pin' });
      expect(await row(old)).toEqual({ key: null, pin: null });
      expect(await row(typed)).toEqual({ key: 'enc-key', pin: 'enc-pin' });
      expect((await q(`SELECT session_key FROM whatsapp_signup_sessions WHERE payload = 'x'`)).map(r => r.session_key)).toEqual(['b'.repeat(64)]);
      await q(`DELETE FROM whatsapp_signup_sessions WHERE payload = 'x'`);
    });
    it('a failed step is reported once and throws nothing', async () => {
      m.service = { ...service, from: () => service.from('no_such_table') };
      expect(await cleanUpOwnNumberAttempts()).toEqual({ expired: 0, stuck: 0, unlinked: 0, complete: false });
      expect(m.reports).toEqual([{ message: 'own number clean-up step failed', ctx: { area: 'cron', op: 'own_number_clean_up', job: 'cleanup' } }]);
    });
  });

  describe('change to another number (S7c)', () => {
    /** Meta shares the shop's number and a new one on the same account; Meta's answers are about the new one. */
    function changeMeta(shop: Shop) {
      const next: Num = { digits: newDigits(), pid: metaId(), waba: shop.n.waba };
      stubMeta(next);
      meta.phones = () => Response.json({ data: [
        { id: shop.n.pid, display_phone_number: `+${shop.n.digits}`, verified_name: 'Ada Shop', quality_rating: 'UNKNOWN' },
        { id: next.pid, display_phone_number: `+${next.digits}`, verified_name: 'Ada Shop', quality_rating: 'UNKNOWN' }] });
      return next;
    }
    const startChange = (shop: Shop, connection: string, n: Num, over: Row = {}) =>
      runCallback(shop, connection, { phone_number_id: n.pid, waba_id: n.waba, purpose: 'change', ...over });
    it('the status offers a change to a connected shop only while the switch is on for it (B P1-1)', async () => {
      // makeShop signs its owner in: the other shop is made first.
      const other = await makeShop();
      const { shop } = await connected();
      // The real answer for a connected shop: not `available` (that is a first connect), but `refresh` and `change`.
      expect((await getStatus(shop)).body).toMatchObject({ available: false, refresh: true, change: true });
      await setMode('one_shop', other.id);
      expect((await getStatus(shop)).body).toMatchObject({ refresh: true, change: false });
      await setMode('one_shop', shop.id);
      expect((await getStatus(shop)).body).toMatchObject({ refresh: true, change: true });
      await setMode('off');
      expect((await getStatus(shop)).body).toMatchObject({ refresh: true, change: false });
      await setMode('everyone');
      // A shop on the shared number connects (`available`); it has nothing to change.
      expect((await getStatus(await makeShop())).body).toMatchObject({ available: true, refresh: false, change: false });
    });
    it('a connected shop that is paused or not active is offered no change, with the switch on (review B P3-A)', async () => {
      const { shop } = await connected();
      for (const [set, text] of [['messaging_suspended = true', 'Messaging is paused for your shop. Please contact Waaiio support.'], [`status = 'suspended'`, 'Your shop isn’t active yet, so a number can’t be connected.']]) {
        await q(`UPDATE businesses SET ${set} WHERE id = $1`, [shop.id]);
        expect((await getStatus(shop)).body).toMatchObject({ refresh: false, change: false, refusal: text });
      }
    });
    it('discover lists every number but the one the shop uses; the callback sets the new one up and leaves it waiting, nothing changed for the shop', async () => {
      const { shop, channel } = await connected();
      const next = changeMeta(shop), bizBefore = await biz(shop);
      const found = await runDiscover(shop, { purpose: 'change' });
      expect(found).toEqual({ status: 200, body: { connection_id: expect.stringMatching(/^[0-9a-f]{64}$/), refresh: false, change: true,
        wabas: [{ waba_id: shop.n.waba, waba_name: 'Ada account', phones: [{ id: next.pid, display_phone_number: `+${next.digits}`, verified_name: 'Ada Shop', quality_rating: 'UNKNOWN' }] }] } });
      calls = [];
      const out = await startChange(shop, found.body.connection_id, next);
      const [row] = await attempts(shop);
      expect(out).toEqual({ status: 200, body: { change: true, attempt_id: row.id, phone_number: `+${next.digits}` } });
      expect(row).toMatchObject({ status: 'validating', phone_number_normalized: next.digits, phone_number_id: next.pid, waba_id: next.waba });
      expect(row.provider_state.registered).toBe(true);
      expect(decryptToken(row.meta_access_token)).toBe(TOKEN);
      expect(await one('SELECT kind FROM own_number_attempts WHERE attempt_id = $1', [row.id])).toBe('change');
      expect(calls.map(kindOf)).toEqual(['phones', 'info', 'register', 'subscribe', 'subscribed', 'phones']);
      // Nothing changed for the shop: same pointers, same single number, no connect, no email.
      expect(await biz(shop)).toEqual(bizBefore);
      expect((await channels(shop)).map(c => c.id)).toEqual([channel]);
      expect(await audits(shop, 'connect')).toBe(1);
      expect(await audits(shop, 'change_started')).toBe(1);
      expect(m.mail).toEqual([]);
      expect(m.events).toEqual([]);
    });
    it('the switch closes between discover and the callback: refused before the sign-in is used, nothing started (review B P3-3)', async () => {
      const { shop } = await connected();
      const next = changeMeta(shop);
      const found = await runDiscover(shop, { purpose: 'change' });
      expect(found.status).toBe(200);
      await setMode('off');
      const stored = await sessions();
      calls = [];
      expect(await startChange(shop, found.body.connection_id, next)).toMatchObject({ status: 503, body: { error: UNAVAILABLE } });
      expect(calls).toEqual([]);
      expect(await sessions()).toBe(stored);
      expect(await attempts(shop)).toHaveLength(0);
    });
    it('Meta shares only the number the shop uses: refused at discover, nothing stored', async () => {
      const { shop } = await connected();
      stubMeta(shop.n);
      const stored = await sessions();
      expect(await runDiscover(shop, { purpose: 'change' })).toMatchObject({ status: 409, body: { code: 'number_in_use' } });
      expect(await sessions()).toBe(stored);
    });
    it('the callback for the number the shop uses: refused before Meta is changed', async () => {
      const { shop } = await connected();
      changeMeta(shop);
      const found = await runDiscover(shop, { purpose: 'change' });
      calls = [];
      expect(await startChange(shop, found.body.connection_id, shop.n)).toMatchObject({ status: 409, body: { code: 'number_in_use' } });
      expect(changedMeta()).toBe(0);
      expect(await attempts(shop)).toEqual([]);
    });
    it('a shop without its own number cannot start a change', async () => {
      const shop = await makeShop();
      stubMeta(shop.n);
      expect(await runDiscover(shop, { purpose: 'change' })).toMatchObject({ status: 409, body: { code: 'not_connected' } });
      expect(await runCallback(shop, 'a'.repeat(64), { purpose: 'change' })).toMatchObject({ status: 409, body: { code: 'not_connected' } });
      await onShared(shop);
    });
    it('the switch off: no change starts', async () => {
      const { shop } = await connected();
      changeMeta(shop);
      await setMode('off');
      expect((await runDiscover(shop, { purpose: 'change' })).status).toBe(503);
      expect(changedMeta()).toBe(0);
    });
    it('another purpose: refused', async () => {
      const { shop } = await connected();
      stubMeta(shop.n);
      expect((await runDiscover(shop, { purpose: 'leave' })).status).toBe(400);
      expect((await runCallback(shop, 'a'.repeat(64), { purpose: 'leave' })).status).toBe(400);
    });
  });

  describe('connect again after leaving (M596, emailed code)', () => {
    beforeAll(async () => {
      await q('CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL)');
      // The CI replay database has no Supabase default privileges on tables older than the first catalog delta
      // (scripts/release-v3/catalog-oracle.mjs): the leave route reads these, so service_role gets the rights it has
      // on Supabase (same pattern as own-number-s7c-change-db and own-number-s7-app-db).
      await q(`DO $$ DECLARE t text; BEGIN
        FOREACH t IN ARRAY ARRAY['messaging_opt_outs','business_broadcasts','admin_audit_logs'] LOOP
          IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = t AND c.relacl IS NULL) THEN
            EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
          END IF;
        END LOOP; END $$`);
    });
    const post2 = (handler: (r: NextRequest) => Promise<Response>, path: string, body: Row) => post(handler, path, body);
    /** A real session for the signed-in owner: the code is bound to it (M568). */
    async function signedSession(shop: Shop) {
      m.session = randomUUID();
      await q('INSERT INTO auth.sessions (id, user_id) VALUES ($1, $2)', [m.session, shop.owner]);
    }
    /** Sends and confirms an emailed code through the real route; returns its id. The code is read from the email. */
    async function confirmedCode(shop: Shop, action: string, target: string) {
      m.mail = [];
      const sent = await post2(codePost, '/api/whatsapp/own-number-code', { step: 'send', business_id: shop.id, action, target_id: target });
      expect(sent.status).toBe(200);
      const code = /\b(\d{6})\b/.exec(m.mail.at(-1)!.html)![1];
      const ok = await post2(codePost, '/api/whatsapp/own-number-code', { step: 'confirm', business_id: shop.id, step_up_id: sent.body.step_up_id, code });
      expect(ok).toEqual({ status: 200, body: { confirmed: true } });
      m.mail = [];
      return sent.body.step_up_id as string;
    }
    /** Connected, then left through the real leave route with its code: back on the shared number. */
    async function leftShop() {
      const { shop, channel } = await connected();
      await signedSession(shop);
      const pin = decryptToken(await one('SELECT encrypted_registration_pin FROM whatsapp_channel_secrets WHERE channel_id = $1', [channel]));
      const stepUp = await confirmedCode(shop, 'leave', channel);
      const left = await post2(leavePost as (r: NextRequest) => Promise<Response>, '/api/whatsapp/own-number-leave', { business_id: shop.id, channel_id: channel, step_up_id: stepUp });
      expect(left.status).toBe(200);
      expect((await biz(shop)).wa_method).toBe('shared');
      m.mail = []; m.events = []; m.templates = []; calls = [];
      return { shop, channel, pin, leaveStepUp: stepUp };
    }
    const runAgain = (shop: Shop, body: Row) => post2(againPost, '/api/whatsapp/own-number-again', { business_id: shop.id, ...body });

    it('the same number: discover, callback sets it up with its old PIN and waits; the emailed code connects it; the owner is emailed', async () => {
      const { shop, channel, pin } = await leftShop();
      stubMeta(shop.n);
      expect((await getStatus(shop)).body).toMatchObject({ available: true, refresh: false, change: false, refusal: null });
      const found = await runDiscover(shop);
      expect(found.status).toBe(200);
      const out = await runCallback(shop, found.body.connection_id);
      const [row] = (await attempts(shop)).filter(a => a.status !== 'failed');
      expect(out).toEqual({ status: 200, body: { again: true, attempt_id: row.id, phone_number: `+${shop.n.digits}` } });
      expect(await one('SELECT kind FROM own_number_attempts WHERE attempt_id = $1', [row.id])).toBe('again');
      expect(row).toMatchObject({ status: 'ready', phone_number_normalized: shop.n.digits, phone_number_id: shop.n.pid });
      // C7: Meta is given the left number's own PIN, not a new one.
      expect(did('register').map(c => c.body!.pin)).toEqual([pin]);
      expect(did('subscribe')).toHaveLength(1);
      // Nothing changed for the shop yet; the status shows the attempt waiting for its code.
      expect((await biz(shop)).wa_method).toBe('shared');
      expect((await getStatus(shop)).body.candidate).toMatchObject({ id: row.id, status: 'ready', own: true, again: true, attempt: 'open' });
      expect(m.mail).toEqual([]);

      const stepUp = await confirmedCode(shop, 'connect_again', row.id);
      const done = await runAgain(shop, { attempt_id: row.id, step_up_id: stepUp });
      const live = (await channels(shop)).filter(c => c.is_active);
      expect(done).toEqual({ status: 200, body: { ok: true, channel_id: live[0].id, number: `+${shop.n.digits}` } });
      // A new row for the same digits; the left row keeps its retirement and stays off.
      expect(live).toHaveLength(1);
      expect(live[0].id).not.toBe(channel);
      expect(live[0]).toMatchObject({ phone_number: shop.n.digits, phone_number_id: shop.n.pid, connection_method: 'embedded_signup' });
      expect(await one<boolean>('SELECT is_active FROM whatsapp_channels WHERE id = $1', [channel])).toBe(false);
      expect(await biz(shop)).toEqual({ wa_method: 'transfer', assigned_channel_id: live[0].id, whatsapp_channel_id: live[0].id });
      expect(await one<Row>(`SELECT details FROM own_number_audit WHERE business_id = $1 AND action = 'connect' ORDER BY created_at DESC LIMIT 1`, [shop.id]))
        .toMatchObject({ case: 'again', attempt_id: row.id });
      expect(await one<number>(`SELECT count(*)::int FROM own_number_step_ups WHERE id = $1 AND consumed_at IS NOT NULL`, [stepUp])).toBe(1);
      // The owner email of a connect, once; the templates on the number's account, as after a first connect.
      expect(m.mail.map(mail => mail.to)).toContain(shop.email);
      expect(m.templates).toEqual([[shop.n.waba, TOKEN, { kind: 'dedicated', scope: expect.objectContaining({ businessId: shop.id, ownerId: shop.owner, wabaId: shop.n.waba, phoneId: shop.n.pid, token: TOKEN, channelId: expect.any(String), deadline: expect.any(Number) }) }]]);
      expect(JSON.stringify(m.logs)).not.toMatch(new RegExp(`${TOKEN}|${pin}|SECRET`));
      // The code was used up: a second try is refused and changes nothing.
      const again = await runAgain(shop, { attempt_id: row.id, step_up_id: stepUp });
      expect(again.status).toBeGreaterThanOrEqual(400);
      expect((await channels(shop)).filter(c => c.is_active)).toHaveLength(1);
      expect((await getStatus(shop)).body).toMatchObject({ available: false, refresh: true });
    });

    it('a new number connects again the same way, with a new PIN', async () => {
      const { shop, pin } = await leftShop();
      const next: Num = { digits: newDigits(), pid: metaId(), waba: metaId() };
      stubMeta(next);
      const out = await runCallback({ ...shop, n: next }, (await runDiscover(shop)).body.connection_id);
      expect(out.body.again).toBe(true);
      const newPin = did('register')[0].body!.pin;
      expect(newPin).toMatch(/^\d{6}$/);
      expect(newPin).not.toBe(pin);
      const done = await runAgain(shop, { attempt_id: out.body.attempt_id, step_up_id: await confirmedCode(shop, 'connect_again', out.body.attempt_id) });
      expect(done.body).toMatchObject({ ok: true, number: `+${next.digits}` });
      const [live] = (await channels(shop)).filter(c => c.is_active);
      expect(live.phone_number_id).toBe(next.pid);
      // A new account gets the templates the bot needs (Codex P2 on #1329).
      expect(m.templates).toEqual([[next.waba, TOKEN, { kind: 'dedicated', scope: expect.objectContaining({ businessId: shop.id, ownerId: shop.owner, channelId: expect.any(String), phoneId: next.pid, wabaId: next.waba, token: TOKEN, deadline: expect.any(Number) }) }]]);
    });

    it('without the code, with a wrong one, or with a code for something else: refused, nothing changes', async () => {
      const { shop, leaveStepUp } = await leftShop();
      stubMeta(shop.n);
      const out = await runCallback(shop, (await runDiscover(shop)).body.connection_id);
      const attempt = out.body.attempt_id as string;
      expect((await runAgain(shop, { attempt_id: attempt })).body.code).toBe('step_up_invalid');
      expect((await runAgain(shop, { attempt_id: attempt, step_up_id: randomUUID() })).status).toBeGreaterThanOrEqual(400);
      // The leave code (already used) is not a code for this.
      expect((await runAgain(shop, { attempt_id: attempt, step_up_id: leaveStepUp })).status).toBeGreaterThanOrEqual(400);
      // Sent but never confirmed.
      m.mail = [];
      const unconfirmed = await post2(codePost, '/api/whatsapp/own-number-code', { step: 'send', business_id: shop.id, action: 'connect_again', target_id: attempt });
      expect(unconfirmed.status).toBe(200);
      expect((await runAgain(shop, { attempt_id: attempt, step_up_id: unconfirmed.body.step_up_id })).status).toBeGreaterThanOrEqual(400);
      expect((await biz(shop)).wa_method).toBe('shared');
      expect((await channels(shop)).filter(c => c.is_active)).toEqual([]);
      expect(m.templates).toEqual([]);
      // Still connects once the right code is confirmed.
      const ok = await runAgain(shop, { attempt_id: attempt, step_up_id: await confirmedCode(shop, 'connect_again', attempt) });
      expect(ok.status).toBe(200);
    });

    it('another owner cannot finish the attempt, and a signed-out caller or another origin is refused first', async () => {
      const { shop } = await leftShop();
      stubMeta(shop.n);
      const out = await runCallback(shop, (await runDiscover(shop)).body.connection_id);
      const stepUp = await confirmedCode(shop, 'connect_again', out.body.attempt_id);
      const other = await makeShop();
      await signedSession(other);
      expect((await runAgain(shop, { attempt_id: out.body.attempt_id, step_up_id: stepUp })).body.code).toBe('not_owner');
      m.user = null;
      expect((await runAgain(shop, { attempt_id: out.body.attempt_id, step_up_id: stepUp })).body.code).toBe('session_ended');
      signIn(shop);
      expect((await post(againPost, '/api/whatsapp/own-number-again', { business_id: shop.id, attempt_id: out.body.attempt_id, step_up_id: stepUp }, 'https://elsewhere.test')).status).toBe(403);
      expect((await biz(shop)).wa_method).toBe('shared');
    });

    it('with the switch off for the shop: refused before Meta, and the code cannot connect either', async () => {
      const { shop } = await leftShop();
      stubMeta(shop.n);
      const out = await runCallback(shop, (await runDiscover(shop)).body.connection_id);
      const stepUp = await confirmedCode(shop, 'connect_again', out.body.attempt_id);
      await setMode('off');
      expect((await runAgain(shop, { attempt_id: out.body.attempt_id, step_up_id: stepUp })).body.code).toBe('OWN_NUMBER_CONNECT_UNAVAILABLE');
      calls = [];
      expect((await runDiscover(shop)).status).toBe(503);
      expect(calls).toEqual([]);
      expect((await getStatus(shop)).body).toMatchObject({ available: false });
      expect((await biz(shop)).wa_method).toBe('shared');
    });

    it('after connecting again, the same steps as a first connect run: allowance, profile, templates (on the new account)', async () => {
      const { shop } = await leftShop();
      const next: Num = { digits: newDigits(), pid: metaId(), waba: metaId() };
      stubMeta(next);
      const out = await runCallback({ ...shop, n: next }, (await runDiscover(shop)).body.connection_id);
      const stepUp = await confirmedCode(shop, 'connect_again', out.body.attempt_id);
      // Nothing yet: the steps run only once the code has connected the number.
      expect(did('profile')).toEqual([]);
      expect(m.templates).toEqual([]);
      const names: string[] = [];
      m.onRpc = async (name, run) => { names.push(name); return run(); };
      expect((await runAgain(shop, { attempt_id: out.body.attempt_id, step_up_id: stepUp })).status).toBe(200);
      expect(names.filter(n => n === 'reconcile_paid_allowance')).toHaveLength(1);
      expect(did('profile').map(c => c.url)).toEqual([expect.stringContaining(`/${next.pid}/whatsapp_business_profile`)]);
      expect(m.templates).toEqual([[next.waba, TOKEN, { kind: 'dedicated', scope: expect.objectContaining({ businessId: shop.id, ownerId: shop.owner, channelId: expect.any(String), phoneId: next.pid, wabaId: next.waba, token: TOKEN, deadline: expect.any(Number) }) }]]);
    });

    it('a failure in any step after connecting again does not undo it or change the answer', async () => {
      const { shop } = await leftShop();
      stubMeta(shop.n);
      const out = await runCallback(shop, (await runDiscover(shop)).body.connection_id);
      const stepUp = await confirmedCode(shop, 'connect_again', out.body.attempt_id);
      meta.profile = () => { throw new Error('SECRET PROVIDER TEXT'); };
      m.onRpc = async (name, run) => { if (name === 'reconcile_paid_allowance') throw new Error('down'); return run(); };
      const templates = await import('@/lib/channels/provision-templates');
      const spy = vi.spyOn(templates, 'provisionTemplates').mockRejectedValueOnce(new Error('SECRET template failure'));
      try {
        const done = await runAgain(shop, { attempt_id: out.body.attempt_id, step_up_id: stepUp });
        expect(done.body).toMatchObject({ ok: true, number: `+${shop.n.digits}` });
        expect(spy).toHaveBeenCalledTimes(1);
      } finally { spy.mockRestore(); }
      expect((await biz(shop)).wa_method).toBe('transfer');
      expect(JSON.stringify(m.logs)).not.toContain('SECRET');
    });

    it('the environment switch turned off while an attempt waits: the confirmed code cannot connect (Codex P2 on #1329)', async () => {
      const { shop } = await leftShop();
      stubMeta(shop.n);
      const out = await runCallback(shop, (await runDiscover(shop)).body.connection_id);
      const stepUp = await confirmedCode(shop, 'connect_again', out.body.attempt_id);
      vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'false');
      try {
        expect((await runAgain(shop, { attempt_id: out.body.attempt_id, step_up_id: stepUp })).body.code).toBe('OWN_NUMBER_CONNECT_UNAVAILABLE');
      } finally { vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true'); }
      expect((await biz(shop)).wa_method).toBe('shared');
      expect(await one<number>(`SELECT count(*)::int FROM own_number_step_ups WHERE id = $1 AND consumed_at IS NULL`, [stepUp])).toBe(1);
      // With the switch back on, the same code still connects.
      expect((await runAgain(shop, { attempt_id: out.body.attempt_id, step_up_id: stepUp })).status).toBe(200);
    });

    it('a shop whose last number was stolen: the database refuses before Meta registers anything (support)', async () => {
      const { shop } = await leftShop();
      await q(`UPDATE own_number_retirements SET reason = 'own_number_theft' WHERE business_id = $1`, [shop.id]);
      stubMeta(shop.n);
      const out = await runCallback(shop, (await runDiscover(shop)).body.connection_id);
      expect([out.status, out.body.code]).toEqual([409, 'support_only']);
      expect(changedMeta()).toBe(0);
      expect((await attempts(shop)).filter(a => a.status !== 'failed')).toEqual([]);
    });
  });

  describe('database behaviour the S1b review asked S2 to test', () => {
    const refusal = async (sql: string, args: unknown[]) => { const out = await as('service_role', null, sql, args); return out.error?.message ?? 'accepted'; };
    const start = (s: Shop) => refusal('SELECT own_number_start_attempt($1,$2,$3,$4,$5,$6,NULL,$7)', [s.id, s.owner, s.n.digits, s.n.pid, s.n.waba, 'enc', 'enc']);
    const reason = (s: Shop) => one<string>(`SELECT own_number_precheck($1,$2) ->> 'reason'`, [s.id, s.owner]);
    const prove = (s: Shop, email: string, proof = randomUUID()) => one<string>(`SELECT own_number_notice_prove($1,$2,'code',$3)`, [s.owner, email, proof]);
    const changeEmail = (s: Shop, email: string) => q('UPDATE auth.users SET email = $2 WHERE id = $1', [s.owner, email]);
    const address = async (s: Shop) => (await q('SELECT * FROM own_number_notice_addresses WHERE owner_id = $1', [s.owner]))[0];
    async function open<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> { // always rolled back
      const c = await pool.connect();
      try { await c.query('BEGIN'); return await fn(c); } finally { await c.query('ROLLBACK'); c.release(); }
    }
    const blocked = async (c: pg.PoolClient) => {
      for (let i = 0; i < 100; i++) {
        if ((await c.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rowCount) return true;
        await new Promise(r => setTimeout(r, 20));
      }
      return false;
    };
    it('a retirement blocks and stays usable for 30 days unless told otherwise', async () => {
      const id = randomUUID();
      await q(`INSERT INTO own_number_retirements (channel_id, reason, digits, phone_number_id) VALUES ($1,'own_number_leave','1','1')`, [id]);
      const [r] = await q(`SELECT extract(epoch FROM usable_until - retired_at)::int AS u, extract(epoch FROM quarantined_until - retired_at)::int AS b, key_erased_at FROM own_number_retirements WHERE channel_id = $1`, [id]);
      expect(Math.abs(r.u - 30 * 86400)).toBeLessThan(60);
      expect(Math.abs(r.b - 30 * 86400)).toBeLessThan(60);
      expect(r.key_erased_at).toBeNull();
    });
    it('no right was given on single columns', async () => {
      expect(await q(`SELECT c.relname, a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname LIKE 'own\_number\_%' AND a.attacl IS NOT NULL`)).toEqual([]);
    });
    it('an active own row that has a retirement record is sent to support', async () => {
      const shop = await makeShop();
      const id = await one(`INSERT INTO whatsapp_channels (business_id, country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method)
        VALUES ($1,'NG','dedicated','meta_cloud',$2,$3,'1','embedded_signup') RETURNING id`, [shop.id, shop.n.digits, shop.n.pid]);
      expect(await reason(shop)).toBe('already_connected');
      await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id) VALUES ($1,$2,'own_number_leave','1','1')`, [id, shop.id]);
      expect(await reason(shop)).toBe('support_required');
    });
    it('a promote answer with "true" as text is not ok', async () => {
      const shop = await makeShop();
      const attempt = await one(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,'enc',NULL,'enc')`, [shop.id, shop.owner, shop.n.digits, shop.n.pid, shop.n.waba]);
      await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
      await open(async c => {
        await c.query(`CREATE OR REPLACE FUNCTION public.promote_channel_candidate(p_candidate_id uuid, p_business_id uuid) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = ''
          AS $f$ SELECT '{"ok":"true","channel_id":"00000000-0000-4000-8000-000000000000"}'::jsonb $f$`);
        await expect(c.query('SELECT own_number_connect($1,$2,$3)', [attempt, shop.id, shop.owner])).rejects.toThrow('own_number:promote_refused');
      });
    });
    it('a limit reads the clock after it waited', async () => {
      const key = `test:${randomUUID()}`;
      const take = `SELECT own_number_take('${key}', 1, interval '300 milliseconds') AS r`;
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        expect((await c.query(take)).rows[0].r).toBe(true);
        const second = one<boolean>(take);
        expect(await blocked(c)).toBe(true);
        await new Promise(r => setTimeout(r, 400));
        await c.query('COMMIT');
        expect(await second).toBe(true);
      } finally { c.release(); }
    });
    it('a start waits for a change of the shop and sees it', async () => {
      const shop = await makeShop();
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('UPDATE businesses SET messaging_suspended = true WHERE id = $1', [shop.id]);
        const result = start(shop);
        expect(await blocked(c)).toBe(true);
        await c.query('COMMIT');
        expect(await result).toContain('own_number:shop_suspended');
      } finally { c.release(); }
    });
    it('a start never waits for an ended attempt that is being used right now', async () => {
      const a = await makeShop();
      expect(await start(a)).toBe('accepted');
      const b = { ...await makeShop(), n: a.n };
      await q(`UPDATE own_number_attempts SET expires_at = clock_timestamp() - interval '1 second' WHERE attempt_id = (SELECT id FROM whatsapp_channel_candidates WHERE business_id = $1)`, [a.id]);
      await open(async c => {
        await c.query('SELECT 1 FROM whatsapp_channel_candidates WHERE business_id = $1 FOR UPDATE', [a.id]);
        expect(await start(b)).toContain('own_number:attempt_in_progress');
      });
      expect(await start(b)).toBe('accepted');
    });
    it('a connect waits for a change of the shared number it leaves', async () => {
      const shop = await makeShop();
      const attempt = await one(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,'enc',NULL,'enc')`, [shop.id, shop.owner, shop.n.digits, shop.n.pid, shop.n.waba]);
      await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
      let result!: Promise<string>;
      await open(async c => {
        await c.query('SELECT 1 FROM whatsapp_channels WHERE id = $1 FOR NO KEY UPDATE', [SHARED]);
        result = refusal('SELECT own_number_connect($1,$2,$3)', [attempt, shop.id, shop.owner]);
        expect(await blocked(c)).toBe(true);
      });
      expect(await result).toBe('accepted');
    });
    it('a second email change restarts the 7 days with its own proof, and both are in the audit', async () => {
      const shop = await makeShop();
      const [b, c] = [`b-${shop.owner}@test.example`, `c-${shop.owner}@test.example`];
      const [proofB, proofC] = [randomUUID(), randomUUID()];
      await changeEmail(shop, b);
      expect(await prove(shop, b, proofB)).toBe('pending');
      await q('SELECT own_number_notice_old_told($1,$2)', [shop.owner, b]);
      await q(`UPDATE own_number_notice_addresses SET old_told_at = now() - interval '8 days' WHERE owner_id = $1`, [shop.owner]);
      await changeEmail(shop, c);
      expect(await prove(shop, c, proofC)).toBe('pending');
      expect(await address(shop)).toMatchObject({ email: shop.email, pending_email: c, pending_proof_id: proofC, old_told_at: null });
      expect(await one(`SELECT own_number_notice_sync($1) ->> 'status'`, [shop.owner])).toBe('tell_old');
      await q('SELECT own_number_notice_old_told($1,$2)', [shop.owner, c]);
      await q(`UPDATE own_number_notice_addresses SET old_told_at = now() - interval '8 days' WHERE owner_id = $1`, [shop.owner]);
      expect(await one(`SELECT own_number_notice_sync($1) ->> 'status'`, [shop.owner])).toBe('changed');
      expect(await address(shop)).toMatchObject({ email: c, proof_id: proofC, pending_email: null, pending_proof_id: null, old_told_at: null });
      expect((await q(`SELECT action, details ->> 'proof_id' AS proof FROM own_number_audit WHERE actor = $1 ORDER BY created_at`, [shop.owner])).slice(1)).toEqual([
        { action: 'notice_change_started', proof: proofB }, { action: 'notice_change_started', proof: proofC }, { action: 'notice_changed', proof: null }]);
    });
    it('the old address is never "told" without a waiting change', async () => {
      const shop = await makeShop();
      expect(await one('SELECT own_number_notice_old_told($1,$2)', [shop.owner, shop.email])).toBe(false);
      await expect(q('UPDATE own_number_notice_addresses SET old_told_at = now() WHERE owner_id = $1', [shop.owner])).rejects.toThrow('own_number_notice_told_needs_pending');
    });
    it('a waiting change needs a proof that exists', async () => {
      const shop = await makeShop();
      await expect(q(`UPDATE own_number_notice_addresses SET pending_email = 'x@test.example', pending_proof_id = gen_random_uuid() WHERE owner_id = $1`, [shop.owner])).rejects.toThrow('foreign key');
    });
    it("Supabase's own confirmed mark opens nothing", async () => {
      const shop = await makeShop({}, false);
      await open(async c => {
        await c.query('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
        await c.query('UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1', [shop.owner]);
        expect((await c.query(`SELECT own_number_precheck($1,$2) ->> 'reason' AS r`, [shop.id, shop.owner])).rows[0].r).toBe('notice_email_required');
      });
    });
  });

  it('the old finish route cannot finish an own-number attempt, whatever the old switch says', async () => {
    const shop = await makeShop();
    stubMeta(shop.n);
    vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
    const id = await one<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,$6,NULL,$7)`, [shop.id, shop.owner, shop.n.digits, shop.n.pid, shop.n.waba, encryptToken(TOKEN), encryptToken('123456')]);
    await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [id]);
    const names: string[] = [];
    m.onRpc = async (name, run) => { names.push(name); return run(); };
    const call = () => post(finish, '/api/whatsapp/add-number/finish', { business_id: shop.id, candidate_id: id, step_up_id: randomUUID() });
    expect((await call()).status).toBe(409);
    // Nor when the side table cannot be read.
    m.service = { ...service, from: (t: string) => service.from(t === 'own_number_attempts' ? 'no_such_table' : t) };
    expect((await call()).status).toBe(409);
    expect(names).toEqual([]);
    await onShared(shop);
  });
});
