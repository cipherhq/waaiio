/**
 * Own number S5: the hourly chat-timeout job (app/api/cron/chat-timeout) on a real PostgreSQL 17 with every
 * migration applied, through the real channel resolver, the real sender and the real M564 billing check
 * (gate ON). Meta is stubbed at fetch only; the app's client is a stand-in that runs each call as service_role.
 * FAILS, never skips, without its database. It must not share the database with another suite.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const URL_DB = process.env.TEST_DATABASE_URL || '';
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the S5 chat-timeout tests');

type Row = Record<string, any>;
const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { sql: [] as string[], before: null as null | ((sql: string) => Promise<void>), service: null as unknown };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: () => {} }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/circuit-breaker', () => ({ isCircuitOpen: () => false, recordSuccess: () => {}, recordFailure: () => {}, CircuitBreakerOpenError: class extends Error {} }));

const PLATFORM_KEY = 'EAAplatform';
vi.stubEnv('META_CLOUD_ACCESS_TOKEN', PLATFORM_KEY);
vi.stubEnv('CRON_SECRET', 'cron-secret');

import { GET as job, maxDuration } from '@/app/api/cron/chat-timeout/route';
import { encryptToken } from '@/lib/encryption';
import { getFlowCopy } from '@/lib/bot/flows/flow-localization';

pg.types.setTypeParser(1184, v => v.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));

const pool = new pg.Pool({ connectionString: URL_DB, max: 20, options: '-c timezone=UTC' });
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
    neq: (c: string, v: unknown) => { where.push(`${c} <> ${p(v)}`); return b; },
    gt: (c: string, v: unknown) => { where.push(`${c} > ${p(v)}`); return b; },
    gte: (c: string, v: unknown) => { where.push(`${c} >= ${p(v)}`); return b; },
    lt: (c: string, v: unknown) => { where.push(`${c} < ${p(v)}`); return b; },
    lte: (c: string, v: unknown) => { where.push(`${c} <= ${p(v)}`); return b; },
    in: (c: string, v: unknown[]) => { where.push(`${c} = ANY (${p(v)})`); return b; },
    is: (c: string, v: unknown) => { where.push(v === null ? `${c} IS NULL` : `${c} IS ${v ? 'TRUE' : 'FALSE'}`); return b; },
    not: (c: string) => { where.push(`${c} IS NOT NULL`); return b; },
    or: (text: string) => {
      where.push(`(${text.split(',').map(part => {
        const [c, op, ...rest] = part.split('.');
        const v = rest.join('.');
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
m.service = { from, rpc };

let serial = 0;
// 13 digits, unique per call: a random start for this run plus a counter (a time slice let same-millisecond chats share a phone).
const phoneBase = Math.floor(Math.random() * 1e8);
const digits = () => `23481${String((phoneBase + serial++) % 1e8).padStart(8, '0')}`;
const metaId = () => String(Math.floor(1e14 + Math.random() * 9e14));
const insert = async (table: string, row: Row) =>
  (await q(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, Object.values(row)))[0];

async function makeShop(over: Row = {}) {
  const id = randomUUID(), owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@test.example`]);
  await insert('businesses', { id, name: 'S5 shop', slug: `s5-${id}`, bot_code: `S5${id.slice(0, 8).toUpperCase()}`, owner_id: owner, country_code: 'NG',
    address: '1 Test', city: 'T', neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'transfer', ...over });
  await q(`INSERT INTO messaging_allowances (business_id, type, amount_minor, currency_code, remaining_minor, source_ref)
    VALUES ($1, 'purchased', 1000000, 'NGN', 1000000, $2)`, [id, `s5-${id}`]);
  return id;
}
const makeChannel = (over: Row = {}) => insert('whatsapp_channels', { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: digits(),
  phone_number_id: metaId(), waba_id: metaId(), connection_method: 'embedded_signup', connection_status: 'active', is_active: true,
  meta_access_token: encryptToken(`EAAown${serial++}`), ...over });
const point = (shop: string, channel: string) => q('UPDATE businesses SET assigned_channel_id = $2, whatsapp_channel_id = $2 WHERE id = $1', [shop, channel]);
async function ownShop(channelOver: Row = {}, shopOver: Row = {}) {
  const shop = await makeShop(shopOver);
  const channel = await makeChannel({ business_id: shop, ...channelOver });
  await point(shop, channel.id);
  return { shop, channel };
}
async function sharedShop(shopOver: Row = {}) {
  const shop = await makeShop({ wa_method: 'shared', ...shopOver });
  const channel = await makeChannel({ channel_type: 'shared', connection_method: 'shared', business_id: null, meta_access_token: null });
  await point(shop, channel.id);
  return { shop, channel };
}
const shopOf = (kind: 'shared' | 'own', shopOver: Row) => kind === 'shared' ? sharedShop(shopOver) : ownShop({}, shopOver);
/** An open chat idle for `hours`, and the customer's live bot session (optionally with a detected language). */
async function staleChat(shop: string, opts: { hours?: number; language?: string } = {}) {
  const phone = `+${digits()}`;
  const conv = await insert('chat_conversations', { business_id: shop, customer_phone: phone, status: 'open',
    last_message_at: new Date(Date.now() - (opts.hours ?? 5) * 3_600_000).toISOString() });
  const session = await insert('bot_sessions', { whatsapp_number: phone, business_id: shop, current_step: 'chat_handoff', is_active: true,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(), session_data: opts.language ? { _detected_language: opts.language } : {} });
  return { phone, conv, session };
}
const chat = async (id: string) => (await q('SELECT status, resolved_at FROM chat_conversations WHERE id = $1', [id]))[0];
const sessionActive = async (id: string) => (await q('SELECT is_active FROM bot_sessions WHERE id = $1', [id]))[0].is_active as boolean;
const attempts = (shop: string) => q('SELECT channel_id, phone_number_id, payer, financial_disposition, message_category FROM message_send_attempts WHERE business_id = $1', [shop]);

// ── Meta, stubbed at fetch ──
type Call = { path: string; auth: string; to: string; text: string };
let calls: Call[] = [];
let sendReply: () => Response = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }], contacts: [] });
beforeEach(() => {
  m.sql = []; m.before = null; calls = [];
  sendReply = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }], contacts: [] });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ path: u.pathname, auth: String((init?.headers as Row)?.Authorization ?? ''), to: body.to, text: body.text?.body });
    return u.pathname.endsWith('/messages') ? sendReply() : Response.json({});
  });
});
const sends = () => calls.filter(c => c.path.endsWith('/messages'));
const runJob = async (authorization: string | null = 'Bearer cron-secret') => {
  const res = await job(new NextRequest('https://waaiio.test/api/cron/chat-timeout', { headers: authorization ? { authorization } : {} }));
  return { status: res.status, body: await res.json() as Row };
};
const ENGLISH = getFlowCopy('en', 'handoff.session_closed');
const YORUBA = getFlowCopy('yo', 'handoff.session_closed');

beforeAll(async () => {
  // Gate ON with NG prices, so the billing check really decides who pays.
  await q(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
    VALUES ($1::jsonb, clock_timestamp(), NULL)`, [JSON.stringify({ messaging_financial_gate: true,
    messaging_pricing: { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: { marketing: 800, utility: 300, service: 0, '*': 500, sms_cost: 698 } } } } })]);
});
afterAll(() => pool.end());
beforeEach(async () => {
  // Each test sees only its own chats and numbers.
  await q(`UPDATE chat_conversations SET status = 'resolved' WHERE status = 'open'`);
  await q('UPDATE whatsapp_channels SET is_active = false');
});

describe('S5 chat-timeout job', () => {
  it('runs up to 300 seconds', () => { expect(maxDuration).toBe(300); });

  it.each([[null], ['Bearer wrong'], ['cron-secret']])('without the right login (%s): 401, nothing read or sent', async authorization => {
    const { shop } = await sharedShop();
    const { conv } = await staleChat(shop);
    const out = await runJob(authorization);
    expect(out.status).toBe(401);
    expect([m.sql, sends()]).toEqual([[], []]);
    expect((await chat(conv.id)).status).toBe('open');
  });

  it('a chat active in the last 4 hours is left alone', async () => {
    const { shop } = await sharedShop();
    const { conv, session } = await staleChat(shop, { hours: 3 });
    expect((await runJob()).body).toMatchObject({ ok: true, closed: 0, sent: 0 });
    expect((await chat(conv.id)).status).toBe('open');
    expect(await sessionActive(session.id)).toBe(true);
    expect(sends()).toHaveLength(0);
  });

  it('shared-number shop: closed, session ended, Resolve words in English on the shared number, charged as today', async () => {
    const { shop, channel } = await sharedShop();
    const { phone, conv, session } = await staleChat(shop);
    expect((await runJob()).body).toMatchObject({ ok: true, closed: 1, sent: 1, notSent: 0 });
    expect((await chat(conv.id)).status).toBe('resolved');
    expect(await sessionActive(session.id)).toBe(false);
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ auth: `Bearer ${PLATFORM_KEY}`, to: phone.slice(1), text: ENGLISH });
    expect(sends()[0].path).toMatch(new RegExp(`/${channel.phone_number_id}/messages$`));
    expect(await attempts(shop)).toEqual([{ channel_id: channel.id, phone_number_id: channel.phone_number_id, payer: null, financial_disposition: 'reserved', message_category: 'utility' }]);
  });

  it('own number: own phone id and own key, never Waaiio\'s; M564 payer merchant, nothing reserved', async () => {
    const { shop, channel } = await ownShop();
    const { phone, conv, session } = await staleChat(shop);
    expect((await runJob()).body).toMatchObject({ closed: 1, sent: 1 });
    expect((await chat(conv.id)).status).toBe('resolved');
    expect(await sessionActive(session.id)).toBe(false);
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ to: phone.slice(1), text: ENGLISH });
    expect(sends()[0].path).toContain(`/${channel.phone_number_id}/messages`);
    expect(sends()[0].auth).toMatch(/^Bearer EAAown\d+$/);
    expect(sends()[0].auth).not.toContain(PLATFORM_KEY);
    expect(await attempts(shop)).toEqual([{ channel_id: channel.id, phone_number_id: channel.phone_number_id, payer: 'merchant', financial_disposition: 'pending_authorization', message_category: 'utility' }]);
  });

  describe('customer\'s language (Owner 2026-12-07): the Resolve button\'s words, English when not allowed', () => {
    it.each(['shared', 'own'] as const)('%s number, Yoruba session on a Business plan: Yoruba', async kind => {
      const { shop } = await shopOf(kind, { subscription_tier: 'business' });
      await staleChat(shop, { language: 'yo' });
      await runJob();
      expect(sends().map(c => c.text)).toEqual([YORUBA]);
      expect(YORUBA).not.toBe(ENGLISH);
    });
    it.each(['shared', 'own'] as const)('%s number, Yoruba session on the free plan: English', async kind => {
      const { shop } = await shopOf(kind, { subscription_tier: 'free' });
      await staleChat(shop, { language: 'yo' });
      await runJob();
      expect(sends().map(c => c.text)).toEqual([ENGLISH]);
    });
    it('no language known: English', async () => {
      const { shop } = await ownShop({}, { subscription_tier: 'business' });
      await staleChat(shop);
      await runJob();
      expect(sends().map(c => c.text)).toEqual([ENGLISH]);
    });
  });

  describe('own number not usable: chat closed and session ended, no message, never shared or Waaiio\'s key', () => {
    it.each([
      ['no key', { meta_access_token: null }],
      ['blank key', { meta_access_token: '  ' }],
      ['key that cannot be read', { meta_access_token: 'aa:bb:cc' }],
      ['plain stored text', { meta_access_token: 'EAAplainstored' }],
      ['row switched off', { is_active: false }],
    ] as [string, Row][])('%s', async (_n, over) => {
      await sharedShop(); // a live shared number exists to fall back to
      const { shop } = await ownShop(over);
      const { conv, session } = await staleChat(shop);
      expect((await runJob()).body).toMatchObject({ closed: 1, sent: 0, notSent: 1 });
      expect((await chat(conv.id)).status).toBe('resolved');
      expect(await sessionActive(session.id)).toBe(false);
      expect(sends()).toHaveLength(0);
    });

    it('key erased after the number was chosen, before the send: refused at the send', async () => {
      await sharedShop();
      const { shop, channel } = await ownShop();
      await staleChat(shop);
      m.before = async sql => { if (sql.startsWith('INSERT INTO message_send_attempts')) await q('UPDATE whatsapp_channels SET meta_access_token = NULL WHERE id = $1', [channel.id]); };
      expect((await runJob()).body).toMatchObject({ closed: 1, sent: 0, notSent: 1 });
      expect(sends()).toHaveLength(0);
    });

    it('own-number shop with no own row: nothing, not a shared number', async () => {
      await sharedShop();
      const shop = await makeShop({ wa_method: 'transfer' });
      await staleChat(shop);
      expect((await runJob()).body).toMatchObject({ closed: 1, sent: 0, notSent: 1 });
      expect(sends()).toHaveLength(0);
    });

    it('pointer to another shop\'s own number: ignored, nothing sent', async () => {
      await sharedShop();
      const { channel: theirs } = await ownShop();
      const shop = await makeShop({ wa_method: 'transfer' });
      await point(shop, theirs.id);
      await staleChat(shop);
      expect((await runJob()).body).toMatchObject({ sent: 0, notSent: 1 });
      expect(sends()).toHaveLength(0);
    });
  });

  it('blocked own number: tried once on its own number with its own key; Meta refuses; no shared retry', async () => {
    await sharedShop();
    const { shop, channel } = await ownShop();
    await q(`INSERT INTO own_number_health (channel_id, business_id, status, reason_code) VALUES ($1, $2, 'blocked', 'access_lost')`, [channel.id, shop]);
    const { conv } = await staleChat(shop);
    sendReply = () => Response.json({ error: { message: 'x', code: 190 } }, { status: 401 });
    expect((await runJob()).body).toMatchObject({ closed: 1, sent: 0, notSent: 1 });
    expect((await chat(conv.id)).status).toBe('resolved');
    expect(sends()).toHaveLength(1);
    expect(sends()[0].path).toContain(`/${channel.phone_number_id}/messages`);
    expect(sends()[0].auth).not.toContain(PLATFORM_KEY);
  });

  it('shop with messaging paused: chat closed, nothing sent', async () => {
    const { shop } = await ownShop({}, { messaging_suspended: true });
    const { conv } = await staleChat(shop);
    expect((await runJob()).body).toMatchObject({ closed: 1, sent: 0, notSent: 1 });
    expect((await chat(conv.id)).status).toBe('resolved');
    expect(sends()).toHaveLength(0);
  });

  it('shared shop with no number allocated: chat closed, nothing sent', async () => {
    await sharedShop();
    const shop = await makeShop({ wa_method: 'shared' });
    await staleChat(shop);
    expect((await runJob()).body).toMatchObject({ closed: 1, sent: 0, notSent: 1 });
    expect(sends()).toHaveLength(0);
  });

  it('chat closed by someone else between the read and the claim: no message, session untouched', async () => {
    const { shop } = await ownShop();
    const { conv, session } = await staleChat(shop);
    m.before = async sql => { if (sql.startsWith('UPDATE chat_conversations')) await q(`UPDATE chat_conversations SET status = 'resolved' WHERE id = $1`, [conv.id]); };
    expect((await runJob()).body).toMatchObject({ closed: 0, sent: 0 });
    expect(await sessionActive(session.id)).toBe(true);
    expect(sends()).toHaveLength(0);
  });

  it('two runs at once: each chat closed and messaged once', async () => {
    const { shop } = await ownShop();
    await staleChat(shop);
    await staleChat(shop);
    const [a, b] = await Promise.all([runJob(), runJob()]);
    expect(a.body.closed + b.body.closed).toBe(2);
    expect(sends()).toHaveLength(2);
  });
});
