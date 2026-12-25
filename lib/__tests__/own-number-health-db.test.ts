/**
 * Own number S3 on a real PostgreSQL with every migration applied: the real refresh-meta-tokens job, the real
 * resolver and sender, the public link and own_number_refresh. Meta is stubbed at fetch only; the app's client
 * is a stand-in that runs each call as service_role. A second database has M565 rolled back, as production
 * has today. FAILS, never skips, without both databases. It must not share them with another suite.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const URLS = { full: process.env.TEST_DATABASE_URL || '', before: process.env.TEST_DATABASE_URL_NO_M565 || '' };
if (!URLS.full || !URLS.before) throw new Error('TEST_DATABASE_URL and TEST_DATABASE_URL_NO_M565 are required for the own-number health tests');

type Row = Record<string, any>;
const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
  return {
    mail: [] as { to: string; subject: string; html: string }[],
    mailOk: (_to: string): boolean => true,
    reports: [] as { message: string; code?: string; ctx: Record<string, unknown> }[],
    logs: [] as unknown[][],
    sql: [] as string[],
    /** Runs before one database call of the app. */
    before: null as null | ((sql: string) => Promise<void>),
    service: null as unknown,
  };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/email/client', () => ({ sendEmail: async (mail: { to: string; subject: string; html: string }) => {
  m.mail.push(mail);
  return m.mailOk(mail.to) ? { success: true, id: 'mail' } : { success: false };
} }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: (e: Error & { code?: string }, ctx: Record<string, unknown>) => { m.reports.push({ message: e.message, code: e.code, ctx }); } }));
vi.mock('@/lib/logger', () => {
  const log = (...a: unknown[]) => { m.logs.push(a); };
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'test' }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
const breaker = vi.hoisted(() => ({ failures: 0 }));
vi.mock('@/lib/circuit-breaker', () => ({ isCircuitOpen: () => false, recordSuccess: () => {}, recordFailure: () => { breaker.failures++; }, CircuitBreakerOpenError: class extends Error {} }));

const APP = '999000111';
const PLATFORM_KEY = 'EAAplatform';
vi.stubEnv('NEXT_PUBLIC_META_APP_ID', APP);
vi.stubEnv('META_APP_SECRET', 'meta-app-secret');
vi.stubEnv('META_CLOUD_ACCESS_TOKEN', PLATFORM_KEY);
vi.stubEnv('CRON_SECRET', 'cron-secret');

import { GET as job, maxDuration } from '@/app/api/cron/refresh-meta-tokens/route';
import { GET as link } from '@/app/m/[businessId]/route';
import { GET as actionLink } from '@/app/m/[businessId]/[action]/route';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { noteOwnNumberSendFailure, markBlocked, readHealth, assertOwnNumberLive } from '@/lib/channels/own-number-health';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { decryptToken, encryptToken } from '@/lib/encryption';

// Times as the app's client gets them: text with microseconds.
pg.types.setTypeParser(1184, v => v.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));

let serial = 0;
const newDigits = () => `23481${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 15);
const metaId = () => String(Math.floor(1e14 + Math.random() * 9e14));
const DAY = 86_400_000;

function database(url: string) {
  const pool = new pg.Pool({ connectionString: url, max: 20, options: '-c timezone=UTC' });
  const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
  async function run(sql: string, args: unknown[]) {
    m.sql.push(sql);
    if (m.before) await m.before(sql);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE service_role');
      await c.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true), set_config('request.jwt.claim.role', 'service_role', true)`);
      const { rows } = await c.query(sql, args);
      await c.query('COMMIT');
      return { data: rows as Row[], error: null };
    } catch (e) {
      await c.query('ROLLBACK');
      return { data: null, error: { message: (e as Error).message, code: (e as { code?: string }).code } };
    } finally { c.release(); }
  }
  const from = (table: string) => {
    const args: unknown[] = [], where: string[] = [];
    let columns = '*', kind = 'select', set = '', tail = '', returning = false;
    const p = (v: unknown) => { args.push(v); return `$${args.length}`; };
    const val = (v: unknown) => p(v && typeof v === 'object' ? JSON.stringify(v) : v);
    const go = () => {
      const w = where.length ? ` WHERE ${where.join(' AND ')}` : '', back = returning ? ` RETURNING ${columns}` : '';
      return run(kind === 'select' ? `SELECT ${columns} FROM ${table}${w}${tail}`
        : kind === 'update' ? `UPDATE ${table} SET ${set}${w}${back}` : `INSERT INTO ${table} ${set}${back}`, args);
    };
    const b: Row = {
      select: (c = '*') => { columns = c; if (kind !== 'select') returning = true; return b; },
      update: (row: Row) => { kind = 'update'; set = Object.entries(row).map(([k, v]) => `${k} = ${val(v)}`).join(', '); return b; },
      insert: (row: Row) => { kind = 'insert'; set = `(${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(val).join(',')})`; return b; },
      eq: (c: string, v: unknown) => { where.push(`${c} = ${p(v)}`); return b; },
      gt: (c: string, v: unknown) => { where.push(`${c} > ${p(v)}`); return b; },
      gte: (c: string, v: unknown) => { where.push(`${c} >= ${p(v)}`); return b; },
      lte: (c: string, v: unknown) => { where.push(`${c} <= ${p(v)}`); return b; },
      in: (c: string, v: unknown[]) => { where.push(`${c} = ANY (${p(v)})`); return b; },
      not: (c: string) => { where.push(`${c} IS NOT NULL`); return b; },
      or: (text: string) => {
        where.push(`(${text.split(',').map(part => {
          const [c, op, v] = part.split('.');
          return op === 'is' ? `${c} IS NULL` : `${c} ${op === 'neq' ? '<>' : '='} ${p(v)}`;
        }).join(' OR ')})`);
        return b;
      },
      order: (c: string, o?: { ascending?: boolean }) => { tail += ` ORDER BY ${c}${o?.ascending === false ? ' DESC' : ''}`; return b; },
      limit: (n: number) => { tail += ` LIMIT ${n}`; return b; },
      then: (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => go().then(ok, no),
      maybeSingle: async () => {
        const out = await go();
        if (out.error) return out;
        return out.data!.length > 1 ? { data: null, error: { message: 'many', code: 'PGRST116' } } : { data: out.data![0] ?? null, error: null };
      },
      single: async () => { const out = await b.maybeSingle(); return out.data || out.error ? out : { data: null, error: { message: 'none', code: 'PGRST116' } }; },
    };
    return b;
  };
  const rpc = async (name: string, args: Row = {}) => {
    const keys = Object.keys(args);
    const out = await run(`SELECT public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')}) AS r`, Object.values(args));
    return { data: out.data ? out.data[0].r : null, error: out.error };
  };
  const service = { from, rpc, auth: { admin: { getUserById: async (id: string) => ({ data: { user: (await q('SELECT id, email FROM auth.users WHERE id = $1', [id]))[0] ?? null }, error: null }) } } };

  async function makeChannel(over: Row = {}) {
    const row: Row = { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: newDigits(), phone_number_id: metaId(), waba_id: metaId(),
      connection_method: 'embedded_signup', connection_status: 'active', is_active: true, meta_access_token: encryptToken(`EAAown${serial++}`),
      meta_token_expires_at: new Date(Date.now() + 50 * DAY).toISOString(), ...over };
    return (await q(`INSERT INTO whatsapp_channels (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, Object.values(row)))[0];
  }
  async function makeShop(over: Row = {}) {
    const id = randomUUID(), owner = randomUUID(), email = over.email ?? `${owner}@test.example`;
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, email]);
    const row: Row = { id, name: "Ada's <b>Shop</b>", slug: `s3-${id}`, bot_code: `S3${id.replace(/-/g, '').slice(0, 18).toUpperCase()}`, owner_id: owner, country_code: 'NG', address: '1 Test', city: 'T',
      neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'transfer', ...over };
    delete row.email;
    await q(`INSERT INTO businesses (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
    return { id, owner, email, code: row.bot_code as string };
  }
  async function ownShop(channelOver: Row = {}, shopOver: Row = {}) {
    const shop = await makeShop(shopOver);
    const channel = await makeChannel({ business_id: shop.id, ...channelOver });
    await q('UPDATE businesses SET assigned_channel_id = $2, whatsapp_channel_id = $2 WHERE id = $1', [shop.id, channel.id]);
    return { shop, channel };
  }
  return { pool, q, service, makeChannel, makeShop, ownShop };
}

// ── Meta, stubbed at fetch ──
type Call = { method: string; path: string; search: string; auth: string };
let calls: Call[] = [];
let meta: Record<string, (c: Call) => Response | Promise<Response>> = {};
const metaError = (code: number, subcode?: number, status = 400) =>
  Response.json({ error: { message: 'SECRET PROVIDER TEXT', code, ...(subcode ? { error_subcode: subcode } : {}) } }, { status });
const kindOf = (c: Call) => c.path.endsWith('/oauth/access_token') ? 'exchange' : c.path.endsWith('/subscribed_apps') ? 'apps' : c.path.endsWith('/messages') ? 'send' : 'phone';
const did = (kind: string) => calls.filter(c => kindOf(c) === kind);
const APPS_OK = () => Response.json({ data: [{ whatsapp_business_api_data: { id: APP } }] });

beforeEach(() => {
  Object.assign(m, { mail: [], mailOk: () => true, reports: [], logs: [], sql: [], before: null });
  calls = [];
  meta = {
    exchange: () => Response.json({ access_token: 'EAAnew', expires_in: 5184000 }),
    phone: () => Response.json({ id: 'x', status: 'CONNECTED' }),
    apps: APPS_OK,
    send: () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }], contacts: [] }),
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    const call = { method: init?.method ?? 'GET', path: u.pathname, search: u.search, auth: String((init?.headers as Row)?.Authorization ?? '') };
    calls.push(call);
    return meta[kindOf(call)](call);
  });
});

const runJob = async () => {
  const res = await job(new NextRequest('https://waaiio.test/api/cron/refresh-meta-tokens', { headers: { authorization: 'Bearer cron-secret' } }));
  return { status: res.status, body: await res.json() as Row };
};
const open = async (key: string) => {
  const res = await link(new NextRequest(`https://waaiio.test/m/${key}`), { params: Promise.resolve({ businessId: key }) });
  return { status: res.status, to: res.headers.get('location'), html: res.status === 302 ? '' : await res.text() };
};
const expectedEntryLink = (phone: string, code: string) =>
  `https://wa.me/${phone}?text=Hi! I'd like to connect with Ada's <b>Shop</b>. Tap Send to continue. (Ref: ${code})`;
const BLOCKED_TEXT = 'Ada&#039;s &lt;b&gt;Shop&lt;/b&gt;&#039;s WhatsApp isn&#039;t working right now. Please try again later.';

describe('with M565', () => {
  const db = database(URLS.full);
  const { q, makeChannel, makeShop, ownShop } = db;
  afterAll(() => db.pool.end());
  beforeEach(async () => {
    m.service = db.service;
    await q(`UPDATE whatsapp_channels SET is_active = false`);
    await q('DELETE FROM own_number_health');
    await q('DELETE FROM own_number_counters');
    await q(`DELETE FROM admin_audit_logs WHERE action IN ('own_number_waaiio_alerted','own_number_send_hold')`);
  });
  const health = async (id: string) => (await q('SELECT * FROM own_number_health WHERE channel_id = $1', [id]))[0];
  const channelRow = async (id: string) => (await q('SELECT * FROM whatsapp_channels WHERE id = $1', [id]))[0];
  const block = (c: Row, reason = 'access_lost', updated = '1 day') =>
    q(`INSERT INTO own_number_health (channel_id, business_id, status, reason_code, since, updated_at) VALUES ($1,$2,'blocked',$3, now() - $4::interval, now() - $4::interval)`, [c.id, c.business_id, reason, updated]);
  /** Time passes: everything recorded so far, and every key's end, moves back. A block's beginning names its
   * emails, so it stays. */
  const later = async (hours: number) => {
    const by = `${hours} hours`;
    await q(`UPDATE own_number_health SET since = CASE status WHEN 'ok' THEN since - $1::interval ELSE since END, updated_at = updated_at - $1::interval`, [by]);
    await q(`UPDATE own_number_counters SET hits = ARRAY(SELECT h - $1::interval FROM unnest(hits) h)`, [by]);
    await q(`UPDATE admin_audit_logs SET created_at = created_at - $1::interval`, [by]);
    await q(`UPDATE whatsapp_channels SET meta_token_expires_at = meta_token_expires_at - $1::interval WHERE is_active`, [by]);
  };
  const send = async (shopId: string, to: string, text = 'hi') => {
    const resolved = await new ChannelResolver(m.service as any).resolveByBusinessId(shopId);
    return resolved!.sender.sendText({ to, text, noRetry: true });
  };

  describe('key job', () => {
    it.each([[undefined], ['Bearer wrong'], ['cron-secret']])('without the right login (%s): 401, nothing read, nothing asked', async authorization => {
      await ownShop();
      const res = await job(new NextRequest('https://waaiio.test/api/cron/refresh-meta-tokens', { headers: authorization ? { authorization } : {} }));
      expect(res.status).toBe(401);
      expect([m.sql, calls, m.mail]).toEqual([[], [], []]);
    });
    it('the job may run 300 seconds, more than renewal and the check together', () => { expect(maxDuration).toBe(300); });
    const soon = () => new Date(Date.now() + 5 * DAY).toISOString();
    it.each([
      ['shared', { channel_type: 'shared', connection_method: 'shared' }],
      ['waaiio_hosted', { connection_method: 'waaiio_hosted' }],
      ['no method', { connection_method: null }],
      ['transfer method', { connection_method: 'transfer' }],
      ['shared row marked embedded_signup', { channel_type: 'shared', connection_method: 'embedded_signup' }],
    ] as [string, Row][])('%s row: exchanged and stored as before', async (_n, over) => {
      const shop = over.channel_type === 'shared' ? null : await makeShop();
      const c = await makeChannel({ ...over, business_id: shop?.id ?? null, meta_token_expires_at: soon() });
      const out = await runJob();
      expect(out.body).toMatchObject({ ok: true, processed: 1, refreshed: 1, errors: 0 });
      expect(decryptToken((await channelRow(c.id)).meta_access_token)).toBe('EAAnew');
    });

    it('own number: never exchanged, never written', async () => {
      const { channel } = await ownShop({ meta_token_expires_at: soon() });
      const before = await channelRow(channel.id);
      expect((await runJob()).body).toMatchObject({ processed: 0, refreshed: 0 });
      expect(did('exchange')).toHaveLength(0);
      expect(await channelRow(channel.id)).toEqual(before);
    });

    it.each([
      ['erased', `UPDATE whatsapp_channels SET meta_access_token = NULL WHERE id = $1`],
      ['switched off', `UPDATE whatsapp_channels SET is_active = false WHERE id = $1`],
      ['replaced by promote', `UPDATE whatsapp_channels SET meta_access_token = 'other', meta_token_expires_at = now() + interval '60 days', updated_at = now() WHERE id = $1`],
      ['replaced with the same end time', `UPDATE whatsapp_channels SET meta_access_token = 'other', updated_at = now() WHERE id = $1`],
      ['only the end time moved', `UPDATE whatsapp_channels SET meta_token_expires_at = meta_token_expires_at + interval '1 day' WHERE id = $1`],
      ['turned into an own number', `UPDATE whatsapp_channels SET connection_method = 'embedded_signup' WHERE id = $1`],
    ])('%s while Meta answers: left as it is', async (_n, sql) => {
      const shop = await makeShop();
      const c = await makeChannel({ business_id: shop.id, connection_method: 'waaiio_hosted', meta_token_expires_at: soon() });
      let after: Row = {};
      meta.exchange = async () => { await q(sql, [c.id]); after = await channelRow(c.id); return Response.json({ access_token: 'EAAnew', expires_in: 5184000 }); };
      expect((await runJob()).body).toMatchObject({ processed: 1, refreshed: 0, errors: 0 });
      expect(await channelRow(c.id)).toEqual(after);
    });

    it('two runs at once: the second changes nothing', async () => {
      const c = await makeChannel({ channel_type: 'shared', connection_method: 'shared', meta_token_expires_at: soon() });
      let n = 0;
      let both!: () => void;
      const barrier = new Promise<void>(resolve => { both = resolve; });
      meta.exchange = async () => { const key = `EAArun${++n}`; if (n === 2) both(); await barrier; return Response.json({ access_token: key, expires_in: 5184000 }); };
      const [a, b] = await Promise.all([runJob(), runJob()]);
      expect([a.body.refreshed, b.body.refreshed].sort()).toEqual([0, 1]);
      expect(decryptToken((await channelRow(c.id)).meta_access_token)).toMatch(/^EAArun[12]$/);
    });

    it('the stored key is never a filter (it would be in the request address)', async () => {
      await makeChannel({ channel_type: 'shared', connection_method: 'shared', meta_token_expires_at: soon() });
      await runJob();
      expect(m.sql.filter(s => /WHERE.*meta_access_token = /.test(s))).toEqual([]);
    });
  });

  describe('daily check', () => {
    it('no own number: one extra read, nothing asked at Meta', async () => {
      await makeChannel({ channel_type: 'shared', connection_method: 'shared' });
      const shop = await makeShop();
      await makeChannel({ business_id: shop.id, connection_method: 'waaiio_hosted' });
      const out = await runJob();
      expect(out.body.own_numbers).toEqual({ numbers: 0, checked: 0, blocked: 0, cleared: 0, held: 0, unknown: 0, failed: 0, complete: true, waaiio_side: false });
      expect(m.sql).toHaveLength(2);
      expect(calls).toEqual([]);
    });

    it('working number: recorded ok, asked with its own key, no email, nothing else changed', async () => {
      const { shop, channel } = await ownShop();
      const before = await channelRow(channel.id);
      const out = await runJob();
      expect(out.body.own_numbers).toMatchObject({ numbers: 1, checked: 1, blocked: 0, unknown: 0, failed: 0, complete: true });
      expect(await health(channel.id)).toMatchObject({ business_id: shop.id, status: 'ok', reason_code: null });
      const key = decryptToken(channel.meta_access_token);
      expect(calls.map(c => c.auth)).toEqual([`Bearer ${key}`, `Bearer ${key}`]);
      expect(calls.map(c => c.search).join()).not.toContain(key);
      expect(m.mail).toEqual([]);
      expect(await channelRow(channel.id)).toEqual(before);
    });

    it.each([
      ['key ended', 'key_ended', () => { meta.phone = () => metaError(190, 463, 401); }],
      ['permission lost', 'access_lost', () => { meta.phone = () => metaError(200); }],
      ['number not there for this key', 'access_lost', () => { meta.phone = () => metaError(100, 33); }],
      ['account locked', 'access_lost', () => { meta.phone = () => metaError(131031); }],
      ['number banned', 'number_banned', () => { meta.phone = () => Response.json({ id: 'x', status: 'BANNED' }); }],
      ['Waaiio removed at Meta', 'app_removed', () => { meta.apps = () => Response.json({ data: [{ whatsapp_business_api_data: { id: 'other' } }] }); }],
      ['nothing subscribed', 'app_removed', () => { meta.apps = () => Response.json({ data: [] }); }],
      ['subscription unreadable for good', 'access_lost', () => { meta.apps = () => metaError(10); }],
    ])('%s: blocked, once, with one email to the owner and one to Waaiio', async (_n, reason, broken) => {
      const { shop, channel } = await ownShop();
      const before = await channelRow(channel.id);
      broken();
      expect((await runJob()).body.own_numbers).toMatchObject({ blocked: 1, failed: 0 });
      const row = await health(channel.id);
      expect(row).toMatchObject({ status: 'blocked', reason_code: reason, business_id: shop.id });
      expect(m.mail.map(x => x.to).sort()).toEqual([shop.email, 'support@waaiio.com'].sort());
      expect(m.reports.filter(r => r.ctx.op === 'own_number_blocked')).toHaveLength(1);
      // Again tomorrow: same block, no more mail, no is_active or status change.
      m.mail = [];
      await runJob();
      expect(await health(channel.id)).toEqual(row);
      expect(m.mail).toEqual([]);
      expect(await channelRow(channel.id)).toEqual(before);
      expect((await q('SELECT wa_method, assigned_channel_id FROM businesses WHERE id = $1', [shop.id]))[0]).toEqual({ wa_method: 'transfer', assigned_channel_id: channel.id });
    });

    it.each([
      ['time out', () => { meta.phone = () => { throw new DOMException('t', 'TimeoutError'); }; }],
      ['server error', () => { meta.phone = () => new Response('x', { status: 500 }); }],
      ['rate limit', () => { meta.phone = () => metaError(4); }],
      ['account rate limit', () => { meta.phone = () => metaError(80007); }],
      ['bad request of ours', () => { meta.phone = () => metaError(100); }],
      ['payment problem at Meta', () => { meta.phone = () => metaError(131042); }],
      ['list without our app but with more pages', () => { meta.apps = () => Response.json({ data: [], paging: { next: 'https://x' } }); }],
      ['null instead of the number', () => { meta.phone = () => Response.json(null); }],
      ['a number instead of an object', () => { meta.phone = () => Response.json(5); }],
      ['null instead of the list', () => { meta.apps = () => Response.json(null); }],
      ['list with null in it and more pages', () => { meta.apps = () => Response.json({ data: [null], paging: { next: 'https://x' } }); }],
      ['unexpected list', () => { meta.apps = () => Response.json({ data: 'x' }); }],
      ['flagged number', () => { meta.phone = () => Response.json({ id: 'x', status: 'FLAGGED' }); meta.apps = () => metaError(2); }],
    ])('%s: unclear, nothing written, nothing sent', async (_n, broken) => {
      const { channel } = await ownShop();
      broken();
      expect((await runJob()).body.own_numbers).toMatchObject({ checked: 1, blocked: 0, unknown: 1 });
      expect(await health(channel.id)).toBeUndefined();
      expect(m.mail).toEqual([]);
      // An existing block is not cleared by an unclear answer either.
      await block(channel);
      await runJob();
      expect((await health(channel.id)).status).toBe('blocked');
    });

    it.each([
      ['no key', null, 'key_missing'],
      ['key that cannot be read', `${'aa'.repeat(12)}:${'bb'.repeat(16)}:cc`, 'key_unreadable'],
      ['key stored as plain text', 'EAAplain', 'key_unreadable'],
    ])('%s: blocked without asking Meta', async (_n, stored, reason) => {
      const { channel } = await ownShop({ meta_access_token: stored });
      await runJob();
      expect(await health(channel.id)).toMatchObject({ status: 'blocked', reason_code: reason });
      expect(calls).toEqual([]);
    });

    it('our own encryption setting broken: no number is blocked for it', async () => {
      const { channel } = await ownShop({ meta_access_token: 'not-a-key' });
      vi.stubEnv('TOKEN_ENCRYPTION_KEY', '');
      try { await runJob(); } finally { vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32)); }
      expect(await health(channel.id)).toBeUndefined();
      expect(m.mail.map(x => x.to)).toEqual(['support@waaiio.com']);
      expect(m.mail[0].html).toContain('encryption_setting: 1');
    });

    it('works again: cleared by the next check, page open again', async () => {
      const { shop, channel } = await ownShop();
      await block(channel);
      expect((await open(shop.code)).status).toBe(503);
      expect((await runJob()).body.own_numbers).toMatchObject({ cleared: 1 });
      expect(await health(channel.id)).toMatchObject({ status: 'ok', reason_code: null });
      expect(decodeURIComponent((await open(shop.code)).to ?? '')).toBe(expectedEntryLink(channel.phone_number, shop.code));
    });

    it('a block from failing sends clears only when sends have been quiet and Meta says connected', async () => {
      const { channel } = await ownShop();
      await block(channel, 'sends_failing', '1 hour');
      await runJob();
      expect((await health(channel.id)).status).toBe('blocked');
      await q(`UPDATE own_number_health SET updated_at = now() - interval '21 hours' WHERE channel_id = $1`, [channel.id]);
      meta.phone = () => Response.json({ id: 'x' });
      await runJob();
      expect((await health(channel.id)).status).toBe('blocked');
      meta.phone = () => Response.json({ id: 'x', status: 'CONNECTED' });
      await runJob();
      expect((await health(channel.id)).status).toBe('ok');
    });

    it('a failing send noted while the check runs: not cleared', async () => {
      const { channel } = await ownShop();
      await block(channel, 'sends_failing', '21 hours');
      meta.apps = async () => { await q('UPDATE own_number_health SET updated_at = now() WHERE channel_id = $1', [channel.id]); return APPS_OK(); };
      expect((await runJob()).body.own_numbers).toMatchObject({ cleared: 0 });
      expect((await health(channel.id)).status).toBe('blocked');
    });

    it('key refreshed while Meta answers about the old one: not blocked', async () => {
      const { shop, channel } = await ownShop();
      meta.phone = async () => {
        await q(`SELECT own_number_refresh($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '60 days')`,
          [shop.id, shop.owner, channel.id, channel.phone_number, channel.phone_number_id, channel.waba_id, channel.meta_access_token, encryptToken('EAAfresh')]);
        return metaError(190);
      };
      await runJob();
      expect(await health(channel.id)).toBeUndefined();
      expect(m.mail).toEqual([]);
      expect((await open(shop.code)).status).toBe(302);
    });

    it('key refreshed between the last look and the mark: the mark is taken back', async () => {
      const { shop, channel } = await ownShop();
      const fresh = encryptToken('EAAfresh');
      m.before = async sql => {
        if (!sql.startsWith('INSERT INTO own_number_health')) return;
        m.before = null;
        await q(`SELECT own_number_refresh($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '60 days')`,
          [shop.id, shop.owner, channel.id, channel.phone_number, channel.phone_number_id, channel.waba_id, channel.meta_access_token, fresh]);
      };
      meta.phone = () => metaError(190);
      await runJob();
      expect(await health(channel.id)).toMatchObject({ status: 'ok' });
      expect(m.mail).toEqual([]);
      expect((await channelRow(channel.id)).meta_access_token).toBe(fresh);
    });

    it('switched off while Meta answers: not blocked', async () => {
      const { channel } = await ownShop();
      meta.phone = async () => { await q('UPDATE whatsapp_channels SET is_active = false WHERE id = $1', [channel.id]); return metaError(190); };
      await runJob();
      expect(await health(channel.id)).toBeUndefined();
    });

    it('two checks at once: one block, one alert', async () => {
      const { channel } = await ownShop();
      const found = { channelId: channel.id, businessId: channel.business_id, storedKey: channel.meta_access_token, reason: 'key_ended' };
      const results = await Promise.all([markBlocked(m.service as any, found, undefined), markBlocked(m.service as any, found, undefined)]);
      expect(results.sort()).toEqual([false, true]);
      const known = (await readHealth(m.service as any, [channel.id])).get(channel.id)!;
      await q(`UPDATE own_number_health SET status = 'ok' WHERE channel_id = $1`, [channel.id]);
      const again = await Promise.all([1, 2].map(() => markBlocked(m.service as any, found, { ...known, status: 'ok' })));
      expect(again.sort()).toEqual([false, true]);
      expect(m.reports.filter(r => r.ctx.op === 'own_number_blocked')).toHaveLength(2);
    });

    it('more than one page: every number is checked once', async () => {
      const list = await Promise.all(Array.from({ length: 205 }, () => ownShop()));
      const broken = list[7].channel;
      meta.phone = c => c.path.includes(broken.phone_number_id) ? metaError(190) : Response.json({ id: 'x', status: 'CONNECTED' });
      expect((await runJob()).body.own_numbers).toMatchObject({ numbers: 205, checked: 205, blocked: 1, failed: 0, complete: true });
      expect(new Set(did('phone').map(c => c.path)).size).toBe(205);
      expect(did('phone')).toHaveLength(205);
      expect((await health(broken.id)).status).toBe('blocked');
      expect(await q('SELECT count(*)::int AS n FROM own_number_health')).toEqual([{ n: 205 }]);
      // The records of every page are read too.
      await q(`UPDATE own_number_health SET status = 'blocked', reason_code = 'key_ended'`);
      meta.phone = () => Response.json({ id: 'x', status: 'CONNECTED' });
      expect((await runJob()).body.own_numbers).toMatchObject({ cleared: 205 });
    });

    it('exactly one page', async () => {
      await Promise.all(Array.from({ length: 100 }, () => ownShop()));
      expect((await runJob()).body.own_numbers).toMatchObject({ numbers: 100, checked: 100, complete: true });
    });

    it('slow key renewals stop in time: the rest is reported and left for tomorrow, own numbers are checked', async () => {
      const { channel } = await ownShop();
      const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
      const list: Row[] = [];
      for (const days of [3, 1, 2]) list.push(await makeChannel({ channel_type: 'shared', connection_method: 'shared', meta_token_expires_at: at(days) }));
      const real = Date.now;
      let moved = 0;
      Date.now = () => real() + moved;
      try {
        meta.exchange = () => { moved += 70_000; return Response.json({ access_token: 'EAAnew', expires_in: 5184000 }); };
        const out = await runJob();
        expect(out.body).toMatchObject({ ok: true, processed: 2, refreshed: 2, errors: 0, skipped: 1, own_numbers: { checked: 1, complete: true } });
      } finally { Date.now = real; }
      // The ones that end first went first.
      expect(await Promise.all(list.map(async c => decryptToken((await channelRow(c.id)).meta_access_token) === 'EAAnew'))).toEqual([false, true, true]);
      expect(m.reports.map(r => r.message)).toEqual(['meta keys not renewed in time']);
      expect((await health(channel.id)).status).toBe('ok');
    });

    it('slow answers from Meta: what was not reached is reported, what was is written', async () => {
      await Promise.all(Array.from({ length: 12 }, () => ownShop()));
      const real = Date.now;
      let moved = 0;
      Date.now = () => real() + moved;
      try {
        meta.apps = () => { moved += 13_000; return APPS_OK(); };
        const { own_numbers } = (await runJob()).body;
        expect(own_numbers).toMatchObject({ numbers: 12, complete: false, waaiio_side: false });
        expect(own_numbers.checked).toBeGreaterThanOrEqual(5);
        expect(own_numbers.checked).toBeLessThan(12);
        expect(await q('SELECT count(*)::int AS n FROM own_number_health')).toEqual([{ n: own_numbers.checked }]);
      } finally { Date.now = real; }
      expect(m.reports.map(r => r.message)).toEqual(['own number check did not finish']);
    });

    it('a row without a shop is not checked', async () => {
      await makeChannel({ business_id: null });
      expect((await runJob()).body.own_numbers).toMatchObject({ numbers: 0 });
    });

    it('one broken number does not stop the others', async () => {
      const a = await ownShop(), b = await ownShop();
      m.before = async sql => { if (sql.startsWith('INSERT INTO own_number_health')) { m.before = null; throw new Error('database away'); } };
      expect((await runJob()).body.own_numbers).toMatchObject({ numbers: 2, checked: 2, failed: 1 });
      expect([await health(a.channel.id), await health(b.channel.id)].filter(Boolean)).toHaveLength(1);
    });
  });

  describe('many at once: Waaiio\'s side', () => {
    const shops = (n: number) => Promise.all(Array.from({ length: n }, () => ownShop()));
    type Own = Awaited<ReturnType<typeof ownShop>>;
    /** These fail, the others work. */
    const failing = (bad: { channel: Row }[], answer: () => Response = () => metaError(190)) => {
      const ids = new Set(bad.map(s => s.channel.phone_number_id));
      meta.phone = c => ids.has(c.path.split('/').pop()) ? answer() : Response.json({ id: 'x', status: 'CONNECTED' });
    };
    const rows = () => q('SELECT * FROM own_number_health ORDER BY channel_id');
    const blockedIds = async () => (await rows()).filter(r => r.status === 'blocked').map(r => r.channel_id).sort();
    const ids = (list: Own[]) => list.map(s => s.channel.id).sort();
    const heldIds = async () => (await rows()).filter(r => r.status === 'ok' && ['held', 'held_sends'].includes(r.reason_code)).map(r => r.channel_id).sort();
    const ALERT = 'Several shops’ own WhatsApp numbers are failing';
    const alerts = () => m.mail.filter(x => x.subject === ALERT);
    const ownerMail = () => m.mail.filter(x => x.to !== 'support@waaiio.com').map(x => x.to).sort();
    const check = async () => { m.mail = []; return (await runJob()).body.own_numbers; };
    const alertHtml = (checked: number, counts: string, list: Own[], reason: string) => {
      const html = alerts()[0].html;
      expect(html).toContain(`<p>This may be on Waaiio’s side, so the shops below were not marked and their owners were not emailed about it. Check our Meta app and encryption key.</p><p>Checked today: ${checked}. ${counts}.</p>`);
      for (const s of list) expect(html).toContain(`Ada&#39;s &#60;b&#62;Shop&#60;/b&#62;, number ending in ${s.channel.phone_number.slice(-4)}. Reason: ${reason}. Shop ${s.shop.id}, channel ${s.channel.id}.`);
      expect(html).not.toMatch(/EAA|\d{7}@|SECRET/);
      for (const s of list) { expect(html).not.toContain(s.channel.phone_number); expect(html).not.toContain(s.shop.email); }
    };

    it.each([[2, 2], [3, 2], [4, 2], [5, 3], [6, 3], [7, 4], [8, 4], [12, 4], [16, 5]])('%s shops, %s fail: held, only Waaiio is told, links stay open', async (n, bad) => {
      const list = await shops(n);
      failing(list.slice(0, bad));
      expect(await check()).toMatchObject({ numbers: n, checked: n, waaiio_side: true, held: bad, blocked: 0, complete: true, failed: 0 });
      expect(await blockedIds()).toEqual([]);
      expect(await heldIds()).toEqual(ids(list.slice(0, bad)));
      expect(m.mail.map(x => x.to)).toEqual(['support@waaiio.com']);
      alertHtml(n, `key_ended: ${bad}`, list.slice(0, bad), 'key_ended');
      expect(m.reports.filter(r => r.ctx.op === 'own_number_daily_check')).toHaveLength(1);
      expect(m.reports.filter(r => r.ctx.op === 'own_number_blocked')).toEqual([]);
      for (const s of list) expect((await open(s.shop.code)).status).toBe(302);
    });
    it.each([[1, 1], [5, 2], [7, 3], [12, 3], [16, 4]])('%s shops, %s fail: marked and emailed as before', async (n, bad) => {
      const list = await shops(n);
      failing(list.slice(0, bad));
      expect(await check()).toMatchObject({ checked: n, waaiio_side: false, held: 0, blocked: bad });
      expect(await blockedIds()).toEqual(ids(list.slice(0, bad)));
      expect(m.mail).toHaveLength(2 * bad);
    });

    it('sixteen days, two really dead of four: held one day, then marked and the owners emailed; nothing is held again', async () => {
      const list = await shops(4);
      await q(`UPDATE whatsapp_channels SET meta_token_expires_at = now() + interval '14 days 23 hours' WHERE id = $1`, [list[2].channel.id]);
      failing(list.slice(0, 2));
      const days: string[] = [];
      const told: string[][] = [];
      const warned: string[] = [];
      for (let day = 0; day < 15; day++) {
        const out = await check();
        days.push(`${out.held}/${(await blockedIds()).length}`);
        told.push(ownerMail().filter(to => list.slice(0, 2).some(s => s.shop.email === to)));
        warned.push(...m.mail.filter(x => x.to === list[2].shop.email).map(x => x.html.match(/ends in (\d+)/)![1]));
        expect((await open(list[0].shop.code)).status).toBe(day === 0 ? 302 : 503);
        await later(24);
      }
      expect(days).toEqual(['2/0', ...Array(14).fill('0/2')]);
      expect(told.map(t => t.length)).toEqual([0, 2, ...Array(13).fill(0)]);
      // A third shop's warnings are never lost (its end time moves here, so each day is a new one).
      expect(warned).toEqual(Array.from({ length: 14 }, (_, i) => String(14 - i)));
    });
    it('the hold counts from its beginning: a run an hour later does not end it, a run half an hour early the next day does, a gap of days does', async () => {
      const list = await shops(4);
      failing(list.slice(0, 2));
      await check();
      await later(1);
      expect(await check()).toMatchObject({ held: 2 });
      await later(22);
      expect(await check()).toMatchObject({ held: 2 });
      await later(0.6);
      expect(await check()).toMatchObject({ held: 0, blocked: 2 });
      expect(ownerMail()).toHaveLength(2);
    });
    it('no run for five days: at the next one the hold is over', async () => {
      const list = await shops(4);
      failing(list.slice(0, 2));
      await check();
      await later(120);
      expect(await check()).toMatchObject({ held: 0, blocked: 2 });
      expect(await blockedIds()).toEqual(ids(list.slice(0, 2)));
    });
    it('different numbers joining: each is held at most 24 hours from its own first failure and lengthens nobody else\'s', async () => {
      const list = await shops(6);
      failing(list.slice(0, 3));
      await check();
      await later(12);
      failing(list.slice(0, 5));
      expect(await check()).toMatchObject({ held: 5 });
      await later(12);
      failing(list);
      expect(await check()).toMatchObject({ blocked: 3 });
      expect(await blockedIds()).toEqual(ids(list.slice(0, 3)));
      await later(12);
      await check();
      expect(await blockedIds()).toEqual(expect.arrayContaining(ids(list.slice(0, 5))));
      await later(24);
      await check();
      expect(await blockedIds()).toEqual(ids(list));
    });
    it('one held number recovers: cleared at once; the other stays held until its own time is over', async () => {
      const list = await shops(4);
      failing(list.slice(0, 2));
      await check();
      await later(2);
      failing(list.slice(0, 1));
      expect(await check()).toMatchObject({ held: 1 });
      expect(await heldIds()).toEqual(ids(list.slice(0, 1)));
      await later(22);
      expect(await check()).toMatchObject({ held: 0, blocked: 1 });
    });
    it('Reconnect during a hold does not start a new one', async () => {
      const list = await shops(4);
      failing(list.slice(0, 2));
      await check();
      const c = await channelRow(list[0].channel.id);
      await q(`SELECT own_number_refresh($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '60 days')`,
        [list[0].shop.id, list[0].shop.owner, c.id, c.phone_number, c.phone_number_id, c.waba_id, c.meta_access_token, encryptToken('EAAfresh')]);
      await later(24);
      expect(await check()).toMatchObject({ held: 0, blocked: 2 });
    });
    it('one owner failing again and again cannot hold the next shop', async () => {
      const list = await shops(4);
      const toggler = list[0];
      failing([toggler, list[1]]);
      expect(await check()).toMatchObject({ held: 2 });
      for (let round = 0; round < 2; round++) {
        await later(24);
        failing([]);
        await check(); // the toggler is repaired, nothing is held
        await later(24);
        failing([toggler, list[2 + round]]);
        expect(await check()).toMatchObject({ held: 0, blocked: 2 });
        expect(await blockedIds()).toEqual(expect.arrayContaining(ids([list[2 + round]])));
        failing([]);
        await check();
      }
    });
    it('a repeating owner is left out, the others are still held', async () => {
      const list = await shops(4);
      failing(list.slice(0, 2));
      await check();
      await later(3);
      failing([]);
      await check();
      await later(48);
      failing([list[0], list[2], list[3]]);
      expect(await check()).toMatchObject({ held: 2, blocked: 1 });
      expect(await blockedIds()).toEqual(ids([list[0]]));
    });
    it('a number in its own hold still counts when another one joins', async () => {
      const list = await shops(4);
      failing(list.slice(0, 2));
      await check();
      await later(2);
      failing([list[0], list[2]]);
      expect(await check()).toMatchObject({ held: 2, blocked: 0 });
    });
    it('a number marked by someone else while the run goes on stays marked', async () => {
      const list = await shops(4);
      failing([]);
      await check();
      failing(list.slice(0, 2));
      m.before = async sql => {
        if (!sql.startsWith('UPDATE own_number_health')) return;
        m.before = null;
        await q(`UPDATE own_number_health SET status = 'blocked', reason_code = 'sends_failing', since = now(), updated_at = now() WHERE channel_id = ANY ($1)`, [ids(list.slice(0, 2))]);
      };
      await check();
      expect(await blockedIds()).toEqual(ids(list.slice(0, 2)));
    });
    it('a second outage within a week that several owners share is held again', async () => {
      const list = await shops(4);
      failing(list);
      expect(await check()).toMatchObject({ held: 4 });
      await later(3);
      failing([]);
      await check();
      expect(await heldIds()).toEqual([]);
      await later(72);
      failing(list);
      expect(await check()).toMatchObject({ held: 4, blocked: 0 });
    });

    it('counted once: one owner with several shops, and shops of different owners on one Meta account', async () => {
      const list = await shops(3);
      await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [list[1].shop.id, list[0].shop.owner]);
      failing(list.slice(0, 2));
      expect(await check()).toMatchObject({ held: 0, blocked: 2 });
      await q('DELETE FROM own_number_health'); await q('UPDATE whatsapp_channels SET is_active = false');
      const other = await shops(3);
      await q('UPDATE whatsapp_channels SET waba_id = $2 WHERE id = $1', [other[1].channel.id, other[0].channel.waba_id]);
      failing(other.slice(0, 2));
      expect(await check()).toMatchObject({ held: 0, blocked: 2 });
      await q('DELETE FROM own_number_health'); await q('UPDATE whatsapp_channels SET is_active = false');
      // Through a third shop: A and B share an owner, B and C an account.
      const chain = await shops(4);
      await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [chain[1].shop.id, chain[0].shop.owner]);
      await q('UPDATE whatsapp_channels SET waba_id = $2 WHERE id = $1', [chain[2].channel.id, chain[1].channel.waba_id]);
      failing([chain[0], chain[2]]);
      expect(await check()).toMatchObject({ held: 0, blocked: 2 });
    });
    it('a key that ended on its stored date is the shop\'s own: not counted, marked at once, also during a hold', async () => {
      const list = await shops(6);
      for (const s of list.slice(0, 4)) await q(`UPDATE whatsapp_channels SET meta_token_expires_at = now() - interval '1 hour' WHERE id = $1`, [s.channel.id]);
      failing(list.slice(0, 4));
      expect(await check()).toMatchObject({ held: 0, blocked: 4 });
      expect(ownerMail()).toHaveLength(4);
      await q('DELETE FROM own_number_health');
      for (const s of list.slice(1, 4)) await q(`UPDATE whatsapp_channels SET meta_token_expires_at = now() + interval '40 days' WHERE id = $1`, [s.channel.id]);
      expect(await check()).toMatchObject({ held: 3, blocked: 1 });
      expect(await blockedIds()).toEqual(ids(list.slice(0, 1)));
      expect(alerts()[0].html).toContain('key_ended: 3');
    });

    describe('only our own fault holds for longer', () => {
      it('Meta refuses our app for everyone it was asked about: held until fixed, Waaiio told once a day, nothing starts the 24 hours', async () => {
        const list = await shops(3);
        await q(`UPDATE whatsapp_channels SET meta_token_expires_at = now() + interval '10 days' WHERE id = $1`, [list[0].channel.id]);
        meta.phone = c => c.path.includes(list[2].channel.phone_number_id) ? metaError(190) : metaError(101);
        for (let day = 0; day < 5; day++) {
          expect(await check()).toMatchObject({ waaiio_side: true, held: 1, blocked: 0 });
          expect(m.mail.map(x => [x.to, x.subject])).toEqual([['support@waaiio.com', ALERT]]);
          expect(alerts()[0].html).toContain('app_refused: 2, key_ended: 1');
          expect(await rows()).toEqual([]);
          await later(24);
        }
        // Mended: the one that still fails is treated as a single failure, marked and told.
        failing([list[2]]);
        expect(await check()).toMatchObject({ held: 0, blocked: 1 });
      });
      it('refused for two while others work: those are unclear, Waaiio is told, and a single failure is marked as usual', async () => {
        const list = await shops(8);
        for (const code of [3, 101]) {
          await q('DELETE FROM own_number_health'); await q(`DELETE FROM admin_audit_logs WHERE action = 'own_number_waaiio_alerted'`); await q('DELETE FROM own_number_counters');
          meta.phone = c => list.slice(0, 2).some(s => c.path.includes(s.channel.phone_number_id)) ? metaError(code)
            : c.path.includes(list[2].channel.phone_number_id) ? metaError(190) : Response.json({ id: 'x', status: 'CONNECTED' });
          expect(await check()).toMatchObject({ waaiio_side: false, held: 0, blocked: 1, unknown: 2 });
          expect(alerts()).toHaveLength(1);
          expect(await blockedIds()).toEqual(ids([list[2]]));
        }
      });
      it('no stored key opens: held until fixed', async () => {
        const list = await shops(3);
        for (const s of list) await q('UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1', [s.channel.id, `${'aa'.repeat(12)}:${'bb'.repeat(16)}:cc`]);
        for (let day = 0; day < 3; day++) {
          expect(await check()).toMatchObject({ waaiio_side: true, held: 3, blocked: 0 });
          expect(m.mail.map(x => x.to)).toEqual(['support@waaiio.com']);
          expect(await rows()).toEqual([]);
          await later(24);
        }
        for (const s of list) await q('UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1', [s.channel.id, s.channel.meta_access_token]);
        expect(await check()).toMatchObject({ waaiio_side: false, held: 0, blocked: 0 });
      });
      it('some keys of the right form that do not open, while others do, or all of one owner: no proof', async () => {
        const list = await shops(12);
        const damaged = `${'aa'.repeat(12)}:${'bb'.repeat(16)}:cc`;
        for (const s of list.slice(0, 2)) await q('UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1', [s.channel.id, damaged]);
        expect(await check()).toMatchObject({ waaiio_side: false, held: 0, blocked: 2 });
        await q('UPDATE whatsapp_channels SET is_active = false WHERE id <> ALL ($1)', [ids(list.slice(0, 2))]);
        await q('DELETE FROM own_number_health');
        await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [list[1].shop.id, list[0].shop.owner]);
        expect(await check()).toMatchObject({ waaiio_side: false, held: 0, blocked: 2 });
      });
      it('our app refused for one owner only: unclear, no hold, no alert', async () => {
        const list = await shops(2);
        await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [list[1].shop.id, list[0].shop.owner]);
        failing(list, () => metaError(101));
        expect(await check()).toMatchObject({ waaiio_side: false, unknown: 2 });
        expect(m.mail).toEqual([]);
      });
      it('a few rows whose key was stored wrongly never hold the others', async () => {
        const list = await shops(12);
        for (const s of list.slice(0, 2)) await q('UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1', [s.channel.id, 'EAAplain']);
        await block(list[5].channel);
        failing([list[3]]);
        expect(await check()).toMatchObject({ waaiio_side: false, held: 0, blocked: 3, cleared: 1 });
        // Only such rows and nothing that opens: still no proof about our setting. Two of two are held for a day like any others.
        await q('UPDATE whatsapp_channels SET is_active = false WHERE id <> ALL ($1)', [ids(list.slice(0, 2))]);
        await q('DELETE FROM own_number_health'); await q('DELETE FROM own_number_counters');
        expect(await check()).toMatchObject({ held: 2 });
        await later(24);
        expect(await check()).toMatchObject({ held: 0, blocked: 2 });
      });
      it('mixed: unreadable rows and dead numbers together are held one day, then handled', async () => {
        const list = await shops(6);
        await q('UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1', [list[0].channel.id, 'EAAplain']);
        failing(list.slice(1, 4), () => metaError(200));
        expect(await check()).toMatchObject({ held: 4 });
        expect(alerts()[0].html).toContain('access_lost: 3, key_unreadable: 1');
        await later(24);
        expect(await check()).toMatchObject({ held: 0, blocked: 4 });
        expect(ownerMail()).toHaveLength(4);
      });
      it('a 24 hour hold that began before is not ended by the days our fault lasts', async () => {
        const list = await shops(3);
        failing(list.slice(0, 2));
        expect(await check()).toMatchObject({ held: 2 });
        await later(24);
        meta.phone = () => metaError(101);
        expect(await check()).toMatchObject({ waaiio_side: true, blocked: 0 });
        expect(ownerMail()).toEqual([]);
        await later(24);
        failing(list.slice(0, 1));
        expect(await check()).toMatchObject({ held: 0, blocked: 1 });
      });
    });

    it('during a hold repaired shops are cleared and key-ending emails of working numbers go out; a young block waits, an older one is told', async () => {
      const list = await shops(7);
      await block(list[3].channel);                                   // repaired
      await block(list[5].channel, 'key_ended', '2 hours');            // young
      await block(list[6].channel, 'key_ended', '30 hours');           // older
      await q(`UPDATE whatsapp_channels SET meta_token_expires_at = now() + interval '5 days' WHERE id = ANY ($1)`, [[list[0].channel.id, list[2].channel.id]]);
      failing([list[0], list[1], list[5], list[6]]);
      expect(await check()).toMatchObject({ waaiio_side: true, held: 2, cleared: 1 });
      expect((await health(list[3].channel.id)).status).toBe('ok');
      expect((await open(list[3].shop.code)).status).toBe(302);
      expect(m.mail.filter(x => x.subject === 'Reconnect your WhatsApp number').map(x => x.to)).toEqual([list[2].shop.email]);
      expect(m.mail.filter(x => x.subject === 'Your WhatsApp number isn’t working').map(x => x.to)).toEqual([list[6].shop.email]);
    });
    it('shops already blocked count on neither side', async () => {
      const list = await shops(3);
      await block(list[0].channel); await block(list[1].channel);
      failing(list);
      expect(await check()).toMatchObject({ waaiio_side: false });
      expect((await health(list[2].channel.id)).status).toBe('blocked');
    });
    it('unclear answers do not hide that all clear ones failed', async () => {
      const list = await shops(5);
      meta.phone = c => list.slice(0, 2).some(s => c.path.includes(s.channel.phone_number_id)) ? metaError(190) : metaError(4);
      expect(await check()).toMatchObject({ waaiio_side: true, held: 2 });
    });
    it('unclear answers count on neither side', async () => {
      const list = await shops(6);
      meta.phone = c => c.path.includes(list[0].channel.phone_number_id) ? metaError(190) : metaError(4);
      expect(await check()).toMatchObject({ waaiio_side: false, blocked: 1, unknown: 5 });
    });
    it('the alert: once a day; refused by the provider it is tried at the next run; never an owner email instead', async () => {
      const list = await shops(2);
      failing(list);
      m.mailOk = () => false;
      expect(await check()).toMatchObject({ waaiio_side: true, failed: 1 });
      expect(new Set(m.mail.map(x => x.to))).toEqual(new Set(['support@waaiio.com']));
      expect(m.reports.some(r => r.message === 'own number alert not sent')).toBe(true);
      m.mailOk = () => true;
      expect(await check()).toMatchObject({ failed: 0 });
      expect(alerts()).toHaveLength(1);
      await check();
      expect(alerts()).toHaveLength(0);
      expect(await blockedIds()).toEqual([]);
      // At most 5 tries a day.
      await q(`DELETE FROM admin_audit_logs WHERE action = 'own_number_waaiio_alerted'`);
      m.mailOk = () => false;
      let tries = 0;
      for (let i = 0; i < 6; i++) { await check(); tries += alerts().length; }
      expect(tries).toBe(3);
    });
    it('a long list is cut in the email, with the number of the others', async () => {
      const list = await shops(53);
      failing(list);
      expect(await check()).toMatchObject({ held: 53 });
      expect(alerts()[0].html.match(/number ending in/g)).toHaveLength(50);
      expect(alerts()[0].html).toContain('<br>And 3 more.</p>');
    });

    // ── Live sends ──
    const failSends = async (list: { shop: { id: string } }[], from = 0) => {
      meta.send = () => metaError(131031);
      for (const s of list) for (let i = 1; i <= 3; i++) await send(s.shop.id, `+2348020${from}000${i}`).catch(() => {});
    };
    it('three owners in 24 hours are marked; a fourth takes those marks back and tells Waaiio once, with the shops', async () => {
      const list = await shops(6);
      await failSends(list.slice(0, 3));
      expect(await blockedIds()).toEqual(ids(list.slice(0, 3)));
      expect(m.mail).toEqual([]);
      await failSends(list.slice(3));
      expect(await blockedIds()).toEqual([]);
      expect(await heldIds()).toEqual(ids(list));
      expect(await q(`SELECT count(*)::int AS n FROM admin_audit_logs WHERE action = 'own_number_send_hold'`)).toEqual([{ n: 1 }]); // it has one beginning
      expect(m.mail.map(x => x.to)).toEqual(['support@waaiio.com']);
      expect(m.mail[0].html).toContain('<p>This may be on Waaiio’s side, so shops marked for failing sends in the last 24 hours were unmarked. An owner may already have been emailed. Check our Meta app and encryption key.</p><p>Found while sending. sends_failing: 4.</p>');
      for (const s of list.slice(0, 4)) expect(m.mail[0].html).toContain(`channel ${s.channel.id}.`);
      for (const s of list) { expect((await open(s.shop.code)).status).toBe(302); expect(m.mail[0].html).not.toContain(s.channel.phone_number); }
      m.mail = [];
      await runJob();
      expect(ownerMail()).toEqual([]);
    });
    it('that hold ends after 24 hours: those still failing are marked, nothing is held again', async () => {
      const list = await shops(5);
      await failSends(list.slice(0, 4));
      expect(await heldIds()).toEqual(ids(list.slice(0, 4)));
      await later(12);
      await failSends(list.slice(0, 4), 1);
      expect(await blockedIds()).toEqual([]);
      await later(12);
      await failSends(list.slice(0, 4), 2);
      expect(await blockedIds()).toEqual(ids(list.slice(0, 4)));
      await failSends([list[4]]);
      expect(await blockedIds()).toEqual(ids(list)); // and someone new is one owner again
      meta.phone = () => metaError(4);
      await check();
      expect(ownerMail()).toHaveLength(5);
    });
    it('a daily run that reads the number well does not forget a running hold while sends still fail', async () => {
      const list = await shops(4);
      await failSends(list);
      await later(20.5);
      await failSends(list, 1);
      await later(2);
      await check();
      expect(await heldIds()).toEqual(ids(list));
      await later(21);
      await check(); // quiet for 21 hours and connected
      expect(await heldIds()).toEqual([]);
    });
    it('one owner takes one place, whatever happens to the key: failing and reconnecting again cannot touch another shop', async () => {
      const list = await shops(5);
      await failSends([list[0]]);
      expect(await blockedIds()).toEqual(ids([list[0]]));
      for (let round = 0; round < 4; round++) {
        await failSends([list[1]], round);
        expect((await health(list[1].channel.id)).status).toBe(round === 0 ? 'blocked' : 'ok'); // once a day, whatever its key
        const c = await channelRow(list[1].channel.id);
        await q(`SELECT own_number_refresh($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '60 days')`,
          [list[1].shop.id, list[1].shop.owner, c.id, c.phone_number, c.phone_number_id, c.waba_id, c.meta_access_token, encryptToken(`EAAfresh${round}`)]);
      }
      expect((await health(list[0].channel.id)).status).toBe('blocked');
      expect(m.mail).toEqual([]);
      await failSends([list[2]]);
      expect(await blockedIds()).toEqual(ids([list[0], list[2]]));
    });
    it('several numbers of one owner, or on one Meta account, take one place', async () => {
      const list = await shops(8);
      for (const s of list.slice(1, 3)) await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [s.shop.id, list[0].shop.owner]);
      for (const s of list.slice(3, 5)) await q('UPDATE whatsapp_channels SET waba_id = $2 WHERE id = $1', [s.channel.id, list[0].channel.waba_id]);
      await failSends(list.slice(0, 7));
      expect(await blockedIds()).toEqual(ids(list.slice(0, 7)));
      expect(m.mail).toEqual([]);
      await failSends([list[7]]);
      expect(await blockedIds()).toEqual([]);
    });
    it('four owners at the same moment: no mark is left behind', async () => {
      for (let run = 0; run < 6; run++) {
        await q('UPDATE whatsapp_channels SET is_active = false'); await q('DELETE FROM own_number_health'); await q('DELETE FROM own_number_counters');
        await q(`DELETE FROM admin_audit_logs WHERE action IN ('own_number_waaiio_alerted','own_number_send_hold')`);
        const list = await shops(4);
        await failSends(list.map(s => ({ shop: s.shop })).slice(0, 0));
        meta.send = () => metaError(131031);
        for (const s of list) for (let i = 1; i <= 2; i++) await send(s.shop.id, `+234802000000${i}`).catch(() => {});
        await Promise.all(list.map(s => send(s.shop.id, '+2348020000003').catch(() => {})));
        expect(await blockedIds()).toEqual([]);
      }
    });
    it('a mark written after the hold began takes itself back', async () => {
      const list = await shops(5);
      await failSends(list.slice(0, 2));
      meta.send = () => metaError(131031);
      for (let i = 1; i <= 2; i++) await send(list[2].shop.id, `+234802000000${i}`).catch(() => {});
      // The third takes its place, then waits before writing; meanwhile a fourth owner fails and the hold begins.
      let waited = false;
      m.before = async sql => {
        if (waited || !sql.startsWith('INSERT INTO own_number_health')) return;
        waited = true;
        await failSends([list[3]]);
      };
      await send(list[2].shop.id, '+2348020000003').catch(() => {});
      expect(await blockedIds()).toEqual([]);
      expect(await heldIds()).toEqual(ids(list.slice(0, 4)));
    });
    it('the live alert refused by the provider is tried again by the next number that fails', async () => {
      const list = await shops(6);
      m.mailOk = () => false;
      await failSends(list.slice(0, 4));
      expect(alerts().length).toBe(1);
      m.mailOk = () => true;
      await failSends([list[4]]);
      expect(alerts().length).toBe(2);
      await failSends([list[5]]);
      expect(alerts().length).toBe(2);
    });
    it('an owner emailed by a daily run before the fourth owner fails: the marks go, as the alert says', async () => {
      const list = await shops(8);
      await failSends(list.slice(0, 3));
      meta.phone = () => metaError(4);
      await check();
      expect(ownerMail()).toEqual(list.slice(0, 3).map(s => s.shop.email).sort());
      m.mail = [];
      await failSends(list.slice(3, 4));
      expect(await blockedIds()).toEqual([]);
      expect(m.mail.map(x => x.to)).toEqual(['support@waaiio.com']);
    });
    it('taking marks back leaves other and older blocks alone', async () => {
      const list = await shops(6);
      await block(list[4].channel, 'key_ended', '1 hour');
      await block(list[5].channel, 'sends_failing', '2 days');
      await failSends(list.slice(0, 4));
      expect(await blockedIds()).toEqual(ids(list.slice(4)));
    });
    it('many customers of one shop at the same moment use one place only', async () => {
      const list = await shops(3);
      meta.send = () => metaError(131031);
      await Promise.all(Array.from({ length: 12 }, (_, i) => send(list[0].shop.id, `+2348030000${100 + i}`).catch(() => {})));
      expect((await health(list[0].channel.id)).status).toBe('blocked');
      await failSends(list.slice(1));
      expect(await blockedIds()).toHaveLength(3);
      expect(m.mail).toEqual([]);
    });
  });

  describe('missing app settings', () => {
    const without = async (name: string) => {
      const value = process.env[name]!;
      vi.stubEnv(name, '');
      try { return await runJob(); } finally { vi.stubEnv(name, value); }
    };
    it('no secret: still 500 and reported, no key exchanged, own numbers checked', async () => {
      const { channel } = await ownShop();
      await makeChannel({ channel_type: 'shared', connection_method: 'shared', meta_token_expires_at: new Date(Date.now() + DAY).toISOString() });
      const out = await without('META_APP_SECRET');
      expect(out.status).toBe(500);
      expect(out.body).toMatchObject({ ok: false, error: 'Meta app credentials not configured', own_numbers: { checked: 1, complete: true } });
      expect(did('exchange')).toEqual([]);
      expect((await health(channel.id)).status).toBe('ok');
      expect(m.reports.map(r => r.message)).toEqual(['meta app credentials missing']);
    });
    it('no app id: 500 and reported, nothing else', async () => {
      await ownShop();
      const out = await without('NEXT_PUBLIC_META_APP_ID');
      expect([out.status, out.body]).toEqual([500, { ok: false, error: 'Meta app credentials not configured' }]);
      expect([calls, m.sql]).toEqual([[], []]);
      expect(m.reports.map(r => r.message)).toEqual(['meta app credentials missing']);
    });
  });

  describe('emails', () => {
    it('blocked: goes to the proved address and the account email; nothing secret, names escaped, no address in the audit', async () => {
      const { shop, channel } = await ownShop();
      await q(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [shop.owner, shop.email]);
      await q('UPDATE auth.users SET email = $2 WHERE id = $1', [shop.owner, `new-${shop.email}`]);
      meta.phone = () => metaError(190);
      await runJob();
      expect(m.mail.map(x => x.to).sort()).toEqual([shop.email, `new-${shop.email}`, 'support@waaiio.com'].sort());
      const owner = m.mail.find(x => x.to === shop.email)!;
      expect(owner.subject).toBe('Your WhatsApp number isn’t working');
      expect(owner.html).toContain(channel.phone_number.slice(-4));
      expect(owner.html).not.toContain(channel.phone_number);
      expect(owner.html).not.toContain('<b>Shop');
      const text = JSON.stringify([m.mail, m.logs, m.reports, await q(`SELECT details FROM admin_audit_logs WHERE entity_id::text = $1`, [channel.id])]);
      expect(text).not.toMatch(/EAAown|SECRET PROVIDER|meta-app-secret/);
      expect(JSON.stringify(await q(`SELECT details FROM admin_audit_logs WHERE entity_id::text = $1`, [channel.id]))).not.toContain('@');
    });

    const REFRESH_TEXT = 'Sign in to Waaiio, open WhatsApp Setup and choose Reconnect.';
    // E2: notices arrive in the shared layout; the approved words are the layout's body, unchanged.
    const ownerMail = (shop: { email: string }) => {
      const html = m.mail.find(x => x.to === shop.email)!.html;
      expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
      return /<!-- Body -->\s*<tr>\s*<td[^>]*>\s*([\s\S]*?)\s*<\/td>/.exec(html)![1];
    };
    const refresh = (shop: Row, c: Row) => q(`SELECT own_number_refresh($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '60 days')`,
      [shop.id, shop.owner, c.id, c.phone_number, c.phone_number_id, c.waba_id, c.meta_access_token, encryptToken('EAAfresh')]);
    it.each<[string, Row, string | null]>([
      ['active', { status: 'active' }, null],
      ['pending', { status: 'pending' }, 'shop_not_active'],
      ['suspended', { status: 'suspended' }, 'shop_not_active'],
      ['messaging paused', { messaging_suspended: true }, 'shop_suspended'],
      ['suspended and messaging paused', { status: 'suspended', messaging_suspended: true }, 'shop_not_active'],
    ])('%s shop: the last sentence says what Reconnect would answer', async (_n, over, refusal) => {
      for (const kind of ['blocked', 'expiring']) {
        m.mail = [];
        const { shop, channel } = await ownShop({ meta_token_expires_at: new Date(Date.now() + 5 * DAY).toISOString() }, over);
        meta.phone = c => kind === 'blocked' && c.path.includes(channel.phone_number_id) ? metaError(190) : Response.json({ id: 'x', status: 'CONNECTED' });
        await runJob();
        const name = `Ada&#39;s &lt;b&gt;Shop&lt;/b&gt;, ending in ${channel.phone_number.slice(-4)}`;
        expect(m.mail.find(x => x.to === shop.email)!.subject).toBe(kind === 'blocked' ? 'Your WhatsApp number isn’t working'
          : refusal ? 'Your WhatsApp number needs attention' : 'Reconnect your WhatsApp number');
        const [first, last] = ownerMail(shop).split('</p><p>');
        expect(first.replace(/&#0?39;/g, '&#39;')).toContain(name);
        expect(first).toMatch(kind === 'blocked' ? /^<p>Meta isn’t letting .* Your shop’s link tells customers to try again later\.$/ : /^<p>Waaiio’s access .* ends in 5 days\. After that, customers won’t get replies\.$/);
        expect(last).toBe(`${refusal ? 'Please contact Waaiio support.' : kind === 'blocked' ? `${REFRESH_TEXT} If it still doesn’t work, contact Waaiio support.` : REFRESH_TEXT}</p>`);
        if (refusal) await expect(refresh(shop, channel)).rejects.toThrow(`own_number:${refusal}`);
        else await refresh(shop, channel);
        await q('UPDATE whatsapp_channels SET is_active = false WHERE id = $1', [channel.id]);
      }
    });

    it('two addresses, one refused: only that one is tried again', async () => {
      const { shop } = await ownShop();
      await q(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [shop.owner, shop.email]);
      await q('UPDATE auth.users SET email = $2 WHERE id = $1', [shop.owner, `new-${shop.email}`]);
      meta.phone = () => metaError(190);
      m.mailOk = to => to !== `new-${shop.email}`;
      const sent: string[][] = [];
      for (let day = 0; day < 3; day++) { m.mail = []; await runJob(); sent.push(m.mail.map(x => x.to).sort()); await later(24); }
      expect(sent).toEqual([[shop.email, `new-${shop.email}`, 'support@waaiio.com'].sort(), [`new-${shop.email}`], [`new-${shop.email}`]]);
      m.mailOk = () => true; m.mail = [];
      await runJob();
      expect(m.mail.map(x => x.to)).toEqual([`new-${shop.email}`]);
      m.mail = [];
      await runJob();
      expect(m.mail).toEqual([]);
    });
    it('a refused email is tried again the next day; an accepted one is not repeated', async () => {
      const { shop } = await ownShop();
      meta.phone = () => metaError(190);
      m.mailOk = to => to !== shop.email;
      expect((await runJob()).body.own_numbers).toMatchObject({ failed: 1 });
      m.mail = []; m.mailOk = () => true;
      expect((await runJob()).body.own_numbers).toMatchObject({ failed: 0 });
      expect(m.mail.map(x => x.to)).toEqual([shop.email]);
    });

    it('owner without a usable email: Waaiio is told, the missing email is reported', async () => {
      await ownShop({}, { email: `${randomUUID()}@phone.waaiio.com` });
      meta.phone = () => metaError(190);
      expect((await runJob()).body.own_numbers).toMatchObject({ failed: 1 });
      expect(m.mail.map(x => x.to)).toEqual(['support@waaiio.com']);
      expect(m.reports.some(r => r.message === 'own number notice not sent')).toBe(true);
    });

    it('blocked, cleared, blocked again: told again', async () => {
      const { channel } = await ownShop();
      meta.phone = () => metaError(190);
      await runJob();
      meta.phone = () => Response.json({ id: 'x', status: 'CONNECTED' });
      await runJob();
      m.mail = [];
      meta.phone = () => metaError(190);
      await runJob();
      expect((await health(channel.id)).status).toBe('blocked');
      expect(m.mail).toHaveLength(2);
    });

    it.each([
      [20, null], [14.5, null], [13.5, 14], [8.5, 9], [6.5, 7], [2.5, 3], [0.5, 1], [-1, null],
    ])('key ends in %s days: email says %s', async (left, says) => {
      const { shop, channel } = await ownShop({ meta_token_expires_at: new Date(Date.now() + Number(left) * DAY).toISOString() });
      await runJob();
      await runJob();
      expect(m.mail.map(x => x.to)).toEqual(says === null ? [] : [shop.email]);
      if (says !== null) expect(m.mail[0].html).toContain(`ends in ${says === 1 ? '1 day' : `${says} days`}`);
      expect((await health(channel.id)).status).toBe('ok');
    });

    it('one email per step: 14, 7 and 1', async () => {
      const { channel } = await ownShop();
      const set = (days: number) => q('UPDATE whatsapp_channels SET meta_token_expires_at = date_trunc(\'second\', now()) + $2::interval WHERE id = $1', [channel.id, `${days * 24} hours`]);
      // The end time itself must stay the same between steps, so time is moved by a fixed end and a moved clock.
      await set(13);
      const end = Date.parse((await channelRow(channel.id)).meta_token_expires_at);
      const real = Date.now;
      const told: string[] = [];
      try {
        for (let left = 13; left >= 1; left--) {
          const at = end - left * DAY + 1000;
          Date.now = () => at;
          m.mail = [];
          await runJob();
          told.push(...m.mail.map(x => x.html.match(/ends in (\d+)/)![1]));
        }
      } finally { Date.now = real; }
      expect(told).toEqual(['13', '7', '1']);
    });

    it('refreshed key with a new end time starts over; a blocked number gets no expiry email', async () => {
      const { channel } = await ownShop({ meta_token_expires_at: new Date(Date.now() + 5 * DAY).toISOString() });
      meta.phone = () => metaError(190);
      await runJob();
      expect(m.mail.map(x => x.subject)).not.toContain('Reconnect your WhatsApp number');
      expect((await health(channel.id)).status).toBe('blocked');
    });
  });

  describe('failing sends', () => {
    const phones = ['+2348010000001', '+2348010000002', '+2348010000003', '+2348010000004'];
    const failing = (code: number) => { meta.send = () => metaError(code); };

    it.each([10, 190, 200, 294, 368, 131005, 131031, 131045, 133010])('code %s for three different customers: blocked at the third', async code => {
      const { shop, channel } = await ownShop();
      failing(code);
      for (const [i, phone] of phones.slice(0, 3).entries()) {
        await expect(send(shop.id, phone)).rejects.toThrow();
        expect((await health(channel.id))?.status).toBe(i === 2 ? 'blocked' : undefined);
      }
      expect(await health(channel.id)).toMatchObject({ reason_code: 'sends_failing' });
      expect(did('send').every(c => c.auth !== `Bearer ${PLATFORM_KEY}`)).toBe(true);
      expect((await channelRow(channel.id)).is_active).toBe(true);
      // The owner and Waaiio are told by the next daily run, which does not clear it.
      await runJob();
      expect(m.mail).toHaveLength(2);
      expect((await open(shop.code)).html).toContain(BLOCKED_TEXT);
    });

    it('the same customer three times, also written differently, counts once', async () => {
      const { shop, channel } = await ownShop();
      failing(131031);
      for (const to of ['+2348010000001', '2348010000001', '+234 801 000 0001', '+2348010000001']) await send(shop.id, to).catch(() => {});
      expect(await health(channel.id)).toBeUndefined();
    });

    it.each([131026, 131047, 130429, 131056, 4, 80007, 131042, 100, 131000, 131049])('code %s is about one message: nothing is even read', async code => {
      const { shop, channel } = await ownShop();
      failing(code);
      m.sql = [];
      for (const phone of phones) await send(shop.id, phone).catch(() => {});
      expect(await health(channel.id)).toBeUndefined();
      expect(m.sql.filter(s => /own_number_(health|take)/.test(s))).toEqual([]);
    });

    it('a failure with a key that was replaced since does not count', async () => {
      const { shop, channel } = await ownShop();
      failing(190);
      m.before = async sql => {
        if (!sql.startsWith('UPDATE message_send_attempts')) return;
        await q(`UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1`, [channel.id, encryptToken('EAAfresh')]);
      };
      for (const phone of phones) await send(shop.id, phone).catch(() => {});
      expect(did('send')).toHaveLength(4);
      for (const phone of phones) await noteOwnNumberSendFailure(m.service as any, { channelId: channel.id, storedKey: channel.meta_access_token, phone, error: new MetaApiError('x', 400, 190) });
      expect(await health(channel.id)).toBeUndefined();
    });

    it('two customers before the refresh and one after are not three', async () => {
      const { shop, channel } = await ownShop();
      failing(190);
      for (const phone of phones.slice(0, 2)) await send(shop.id, phone).catch(() => {});
      await q(`UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1`, [channel.id, encryptToken('EAAfresh')]);
      await send(shop.id, phones[2]).catch(() => {});
      expect(await health(channel.id)).toBeUndefined();
    });

    it('blocked and still failing: the block stays fresh, no more counter rows', async () => {
      const { shop, channel } = await ownShop();
      await block(channel, 'sends_failing', '21 hours');
      const counters = await q('SELECT count(*)::int AS n FROM own_number_counters');
      failing(131031);
      await send(shop.id, phones[0]).catch(() => {});
      expect(Date.parse((await health(channel.id)).updated_at)).toBeGreaterThan(Date.now() - 60_000);
      expect(await q('SELECT count(*)::int AS n FROM own_number_counters')).toEqual(counters);
      await runJob();
      expect((await health(channel.id)).status).toBe('blocked');
    });

    it('counter keys hold no phone', async () => {
      const { shop, channel } = await ownShop();
      failing(131031);
      await send(shop.id, phones[0]).catch(() => {});
      const keys = (await q('SELECT key FROM own_number_counters WHERE key LIKE $1', [`%${channel.id}%`])).map(r => r.key).join();
      expect(keys).not.toBe('');
      expect(keys).not.toContain('8010000001');
    });

    it('concurrent: blocked exactly once', async () => {
      const { shop, channel } = await ownShop();
      failing(131031);
      await Promise.all(phones.map(phone => send(shop.id, phone).catch(() => {})));
      expect((await health(channel.id)).status).toBe('blocked');
      expect(m.reports.filter(r => r.ctx.op === 'own_number_blocked')).toHaveLength(1);
    });

    it('a shared number and a waaiio_hosted one are never counted', async () => {
      const shared = await makeChannel({ channel_type: 'shared', connection_method: 'shared', business_id: null });
      const shop = await makeShop({ wa_method: 'shared', assigned_channel_id: shared.id });
      const hosted = await ownShop({ connection_method: 'waaiio_hosted' });
      failing(131031);
      m.sql = [];
      for (const phone of phones) { await send(shop.id, phone).catch(() => {}); await send(hosted.shop.id, phone).catch(() => {}); }
      expect(m.sql.filter(s => s.includes('own_number'))).toEqual([]);
    });

    it('a counting error never changes what the sender answers', async () => {
      const { shop } = await ownShop();
      failing(131031);
      m.before = async sql => { if (/own_number/.test(sql)) throw new Error('away'); };
      await expect(send(shop.id, phones[0])).rejects.toBeInstanceOf(MetaApiError);
      await expect(noteOwnNumberSendFailure(null as any, { channelId: 'x', storedKey: 'k', phone: '1', error: new MetaApiError('x', 400, 190) })).resolves.toBeUndefined();
    });

    it('refresh clears the block (own_number_refresh)', async () => {
      const { shop, channel } = await ownShop();
      await block(channel, 'sends_failing');
      await q(`SELECT own_number_refresh($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '60 days')`,
        [shop.id, shop.owner, channel.id, channel.phone_number, channel.phone_number_id, channel.waba_id, channel.meta_access_token, encryptToken('EAAfresh')]);
      expect((await health(channel.id)).status).toBe('ok');
      expect((await open(shop.code)).status).toBe(302);
    });
  });

  describe('sending on an own number', () => {
    it('uses its own key; the attempt carries the channel; nothing is charged to a shared rule', async () => {
      const { shop, channel } = await ownShop();
      await send(shop.id, '+2348010000001');
      expect(did('send').map(c => [c.path.split('/').at(-2), c.auth])).toEqual([[channel.phone_number_id, `Bearer ${decryptToken(channel.meta_access_token)}`]]);
      expect((await q('SELECT channel_id, phone_number_id, status FROM message_send_attempts WHERE business_id = $1', [shop.id])))
        .toEqual([{ channel_id: channel.id, phone_number_id: channel.phone_number_id, status: 'accepted' }]);
    });

    it.each([
      ['key erased', `UPDATE whatsapp_channels SET meta_access_token = NULL WHERE id = $1`],
      ['number left', `UPDATE whatsapp_channels SET is_active = false WHERE id = $1`],
      ['row deleted', `DELETE FROM whatsapp_channels WHERE id = $1`],
    ])('cached sender after: %s: nothing is sent', async (_n, sql) => {
      const { shop, channel } = await ownShop();
      const resolver = new ChannelResolver(m.service as any);
      await (await resolver.resolveByBusinessId(shop.id))!.sender.sendText({ to: '+2348010000001', text: 'hi' });
      await q('UPDATE businesses SET assigned_channel_id = NULL, whatsapp_channel_id = NULL WHERE id = $1', [shop.id]);
      await q(sql, [channel.id]);
      const cached = await resolver.resolveByBusinessId(shop.id);
      await expect(cached!.sender.sendText({ to: '+2348010000001', text: 'hi' })).rejects.toThrow('not usable now');
      expect(did('send')).toHaveLength(1);
      expect(breaker.failures).toBe(0);
    });

    it('cached sender after a Reconnect sends with the new key, also from the resolver\'s cache', async () => {
      const { shop, channel } = await ownShop();
      const resolver = new ChannelResolver(m.service as any);
      const first = (await resolver.resolveByBusinessId(shop.id))!.sender;
      await q(`UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1`, [channel.id, encryptToken('EAAfresh')]);
      // The old key has ended.
      meta.send = c => c.auth === 'Bearer EAAfresh' ? Response.json({ messages: [{ id: 'x' }] }) : metaError(190);
      await first.sendText({ to: '+2348010000001', text: 'hi', noRetry: true });
      await first.sendText({ to: '+2348010000001', text: 'hi', noRetry: true });
      await (await resolver.resolveByBusinessId(shop.id))!.sender.sendText({ to: '+2348010000001', text: 'hi', noRetry: true });
      expect(did('send').map(c => [c.path.split('/').at(-2), c.auth])).toEqual(Array(3).fill([channel.phone_number_id, 'Bearer EAAfresh']));
      expect(m.sql.filter(s => s.startsWith('SELECT is_active, business_id, waba_id'))).toHaveLength(3);
    });
    it('a failure after that counts against the new key', async () => {
      const { shop, channel } = await ownShop();
      const sender = (await new ChannelResolver(m.service as any).resolveByBusinessId(shop.id))!.sender;
      await q(`UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1`, [channel.id, encryptToken('EAAfresh')]);
      meta.send = () => metaError(131031);
      for (let i = 1; i <= 3; i++) await sender.sendText({ to: `+234801000000${i}`, text: 'hi', noRetry: true }).catch(() => {});
      expect((await health(channel.id)).status).toBe('blocked');
    });
    it.each([['unreadable', `${'aa'.repeat(12)}:${'bb'.repeat(16)}:cc`], ['plain', 'EAAplain'], ['blank', '  ']])('cached sender, the stored key is now %s: refused, no other key is used', async (_n, stored) => {
      const { shop, channel } = await ownShop();
      const sender = (await new ChannelResolver(m.service as any).resolveByBusinessId(shop.id))!.sender;
      await q(`UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1`, [channel.id, stored]);
      await expect(sender.sendText({ to: '+2348010000001', text: 'hi', noRetry: true })).rejects.toThrow('no usable key');
      expect(did('send')).toEqual([]);
    });
    it('cached sender, the row now belongs to another shop or none: refused', async () => {
      const { shop, channel } = await ownShop();
      const other = await makeShop();
      const sender = (await new ChannelResolver(m.service as any).resolveByBusinessId(shop.id))!.sender;
      for (const id of [other.id, null]) {
        await q(`UPDATE whatsapp_channels SET business_id = $2 WHERE id = $1`, [channel.id, id]);
        await expect(sender.sendText({ to: '+2348010000001', text: 'hi', noRetry: true })).rejects.toThrow('not usable now');
      }
      expect(did('send')).toEqual([]);
    });

    it('unreadable: refused', async () => {
      await expect(assertOwnNumberLive(null, 'x', 'x')).rejects.toThrow('not usable now');
      const { shop } = await ownShop();
      const resolved = await new ChannelResolver(m.service as any).resolveByBusinessId(shop.id);
      m.before = async sql => { if (sql.startsWith('SELECT is_active, business_id, waba_id')) throw new Error('away'); };
      await expect(resolved!.sender.sendText({ to: '+2348010000001', text: 'hi', noRetry: true })).rejects.toThrow();
      expect(did('send')).toHaveLength(0);
    });

    it('query budget: a shared and a waaiio_hosted send run exactly the same statements as each other; an own number adds one read', async () => {
      const shared = await makeChannel({ channel_type: 'shared', connection_method: 'shared', business_id: null });
      const shop = await makeShop({ wa_method: 'shared', assigned_channel_id: shared.id });
      const hosted = await ownShop({ connection_method: 'waaiio_hosted' });
      const own = await ownShop();
      const count = async (id: string) => { m.sql = []; await send(id, '+2348010000001'); return m.sql.length; };
      const base = await count(shop.id);
      expect(base).toBe(10); // the number before this change
      expect(await count(hosted.shop.id)).toBe(base);
      expect(await count(own.shop.id)).toBe(base + 1);
    });

    it.each([['no key', null], ['unreadable key', 'iv:tag:text'], ['plain key', 'EAAplain']])('%s: outbound resolves to nothing, not to the shared number', async (_n, stored) => {
      await makeChannel({ channel_type: 'shared', connection_method: 'shared', business_id: null });
      const { shop, channel } = await ownShop({ meta_access_token: stored });
      const resolver = new ChannelResolver(m.service as any);
      expect(await resolver.resolveByBusinessId(shop.id)).toBeNull();
      expect(await resolver.resolveByChannelId(channel.id)).toBeNull();
      expect(await resolver.resolveByChannelIdForBusiness(channel.id, shop.id)).toBeNull();
      // Repaired: works at once on the same server.
      await q('UPDATE whatsapp_channels SET meta_access_token = $2 WHERE id = $1', [channel.id, encryptToken('EAAok')]);
      expect((await resolver.resolveByBusinessId(shop.id))?.channel.id).toBe(channel.id);
    });

    it.each([['no key', null], ['unreadable key', 'iv:tag:text']])('%s: messages still come in, and no reply leaves', async (_n, stored) => {
      const { channel, shop } = await ownShop({ meta_access_token: stored });
      for (let i = 0; i < 2; i++) {
        const inbound = (await new ChannelResolver(m.service as any).resolveByPhoneNumberId(channel.phone_number_id))!;
        expect(inbound.channel.business_id).toBe(shop.id);
        expect(inbound.cloud).toBeUndefined();
        await expect(inbound.sender.sendText({ to: '+2348010000001', text: 'hi' })).rejects.toThrow('no usable key');
        await expect(inbound.sender.sendPlatformText!({ to: '+2348010000001', text: 'hi' })).rejects.toThrow('no usable key');
      }
      expect(calls).toEqual([]);
      expect(await q('SELECT 1 FROM message_send_attempts WHERE business_id = $1', [shop.id])).toEqual([]);
    });
  });

  describe('public link', () => {
    it('blocked: the page, for the code, the id and every action; no number on it', async () => {
      const { shop, channel } = await ownShop();
      await block(channel);
      for (const key of [shop.code, shop.code.toLowerCase(), shop.id]) {
        const page = await open(key);
        expect([page.status, page.to]).toEqual([503, null]);
        expect(page.html).toContain(BLOCKED_TEXT);
        expect(page.html).not.toContain(channel.phone_number);
      }
      for (const action of ['order', 'book', 'queue', 'generic']) {
        const res = await actionLink(new NextRequest(`https://waaiio.test/m/${shop.code}/${action}`), { params: Promise.resolve({ businessId: shop.code, action }) });
        expect(res.status).toBe(503);
        expect(res.headers.get('cache-control')).toContain('no-store');
        expect(await res.text()).toContain(BLOCKED_TEXT);
      }
    });
    it('ok or not judged yet: opens the correct number with friendly entry', async () => {
      const { shop, channel } = await ownShop();
      expect(decodeURIComponent((await open(shop.code)).to ?? '')).toBe(expectedEntryLink(channel.phone_number, shop.code));
      await runJob();
      expect(decodeURIComponent((await open(shop.code)).to ?? '')).toBe(expectedEntryLink(channel.phone_number, shop.code));
    });
    it('back on a shared number: an old block on the old number does not matter', async () => {
      const { shop, channel } = await ownShop();
      await block(channel);
      const shared = await makeChannel({ channel_type: 'shared', connection_method: 'shared', business_id: null });
      await q(`UPDATE businesses SET wa_method = 'shared', assigned_channel_id = $2, whatsapp_channel_id = NULL WHERE id = $1`, [shop.id, shared.id]);
      expect(decodeURIComponent((await open(shop.code)).to ?? '')).toBe(expectedEntryLink(shared.phone_number, shop.code));
    });
    it('shared and waaiio_hosted shops: two reads, as before', async () => {
      const shared = await makeChannel({ channel_type: 'shared', connection_method: 'shared', business_id: null });
      const shop = await makeShop({ wa_method: 'shared', assigned_channel_id: shared.id });
      const hosted = await ownShop({ connection_method: 'waaiio_hosted' });
      for (const key of [shop.code, hosted.shop.code]) {
        m.sql = [];
        expect((await open(key)).status).toBe(302);
        expect(m.sql).toHaveLength(2);
      }
    });
    it('health unreadable: opens the number', async () => {
      const { shop, channel } = await ownShop();
      await block(channel);
      await q('REVOKE SELECT ON own_number_health FROM service_role');
      try { expect((await open(shop.code)).status).toBe(302); } finally { await q('GRANT SELECT ON own_number_health TO service_role'); }
    });
  });
});

describe('before M565 is applied (production today)', () => {
  const db = database(URLS.before);
  afterAll(() => db.pool.end());
  beforeEach(async () => {
    m.service = db.service;
    await db.q(`UPDATE whatsapp_channels SET is_active = false`);
    expect((await db.q(`SELECT to_regclass('public.own_number_health')::text AS t`))[0].t).toBeNull();
  });

  it('the job runs as before, asks Meta nothing new, reports nothing and emails nobody', async () => {
    await db.ownShop();
    const c = await db.makeChannel({ channel_type: 'shared', connection_method: 'shared', meta_token_expires_at: new Date(Date.now() + DAY).toISOString() });
    const out = await runJob();
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, processed: 1, refreshed: 1, errors: 0 });
    expect(decryptToken((await db.q('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [c.id]))[0].meta_access_token)).toBe('EAAnew');
    expect(calls.map(kindOf)).toEqual(['exchange']);
    expect([m.mail, m.reports]).toEqual([[], []]);
  });

  it('sending, failing sends and the link work', async () => {
    const { shop, channel } = await db.ownShop();
    const sender = (await new ChannelResolver(m.service as any).resolveByBusinessId(shop.id))!.sender;
    await sender.sendText({ to: '+2348010000001', text: 'hi' });
    meta.send = () => metaError(131031);
    for (const to of ['+2348010000001', '+2348010000002', '+2348010000003']) {
      await expect(sender.sendText({ to, text: 'hi', noRetry: true })).rejects.toBeInstanceOf(MetaApiError);
    }
    expect(decodeURIComponent((await open(shop.code)).to ?? '')).toBe(expectedEntryLink(channel.phone_number, shop.code));
    expect(m.reports.filter(r => r.ctx.op === 'own_number_blocked')).toEqual([]);
  });
});
