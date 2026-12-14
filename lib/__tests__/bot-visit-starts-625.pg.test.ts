/**
 * M625: bot_visit_starts and svc_claim_bot_visit_start (PR #1375, reviewers A and B P1).
 * Real PostgreSQL (the release oracle database, every migration applied). Runs against TEST_DATABASE_URL.
 * FAILS, never skips, without it.
 *
 *   bot path    the real signed webhook, channel lookup and bot on this database: a shop with a First Visit rule
 *               greets a new customer once; "Hi", restart and cancel + "Hi" (which deactivate, DELETE and re-insert
 *               the one bot_sessions row the unique index allows) send it no second time; 24 hours later it fires
 *               again; a shop without a visit trigger writes no record
 *   claim       first start true, a start within 24 hours false, after 24 hours true; per shop; digits only
 *   race        many concurrent claims for one customer and shop: exactly one true
 *   access      RLS on, no policy; anon/authenticated: no table right, no EXECUTE; service_role SELECT + DELETE only
 *   re-run      the exact file again changes nothing and keeps the rows
 *   rollback    docs/ops rollback removes the table and both functions; the file then re-applies cleanly
 */
import { createHmac, randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { NextRequest } from 'next/server';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const m = vi.hoisted(() => ({ service: null as unknown }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn(), setTag: vi.fn(), withScope: vi.fn() }));
vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));

const MIGRATION = readFileSync('supabase/migrations/625_bot_visit_starts.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/625-bot-visit-starts-rollback.sql', 'utf8');

const pool = new pg.Pool({ connectionString: URL_DB, max: 20 });
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;
const log: string[] = [];
const service = createPgSupabase(pool, log);
m.service = service;
const claim = async (business: string, phone: string) => {
  const { data, error } = await service.rpc('svc_claim_bot_visit_start', { p_business_id: business, p_customer_phone: phone });
  if (error) throw new Error(error.message);
  return data as boolean;
};

type Sent = { to: string; text: string; ids: string[] };
let sent: Sent[] = [];
vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { body?: string }) => {
  const body = JSON.parse(init?.body || '{}');
  if (!String(input).includes('/messages')) throw new Error(`unexpected request ${String(input)}`);
  if (body.status !== 'read') {
    const i = body.interactive;
    sent.push({ to: body.to, text: body.text?.body ?? i?.body?.text ?? '',
      ids: [...(i?.action?.buttons ?? []).map((b: { reply: { id: string } }) => b.reply.id),
        ...(i?.action?.sections ?? []).flatMap((s: { rows: { id: string }[] }) => s.rows.map(r => r.id))] });
  }
  return new Response(JSON.stringify({ messages: [{ id: `wamid.${randomUUID()}` }], success: true }), { status: 200 });
}));

let serial = 0;
const customer = () => `2348${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
const word = () => Array.from(randomUUID().replace(/-/g, '').slice(0, 11), c => 'bcdfghjklmnprstv'[parseInt(c, 16)]).join('');
type Channel = { id: string; pid: string; digits: string };
let SHARED: Channel;
async function makeChannel(): Promise<Channel> {
  const digits = `23481${String(Date.now()).slice(-6)}${String(serial++).padStart(3, '0')}`.slice(0, 14), pid = `pid${digits}`;
  const id = await one<string>(`INSERT INTO whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_status, meta_access_token)
    VALUES ('NG', 'shared', 'meta_cloud', $1, $2, 'waba', 'active', 'key') RETURNING id`, [digits, pid]);
  return { id, pid, digits };
}
type Shop = { id: string; code: string; name: string };
async function makeShop(): Promise<Shop> {
  const owner = randomUUID(), id = randomUUID(), name = `${word()} ${word()}`, code = `ZV${word().toUpperCase()}`;
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m625.test`]);
  await q(`INSERT INTO businesses (id, name, bot_code, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, assigned_channel_id)
    VALUES ($1, $2, $3, $4, $5, 'NG', '1 Test', 'T', 'T', '+1', 'active', 'shared', $6)`, [id, name, code, `m625-${id}`, owner, SHARED.id]);
  return { id, code, name };
}
const visitRules = (shop: Shop) => q(`INSERT INTO bot_rules (business_id, name, trigger_event, conditions, action_type, action_payload, priority, is_active) VALUES
  ($1, 'First', 'customer_first_visit', '[]', 'send_message', '{"message":"VISIT-FIRST {{business_name}}"}', 10, true),
  ($1, 'Return', 'customer_return_visit', '[]', 'send_message', '{"message":"VISIT-RETURN"}', 10, true)`, [shop.id]);

const { POST } = await import('@/app/api/webhook/meta-cloud/route');
async function deliver(from: string, message: Record<string, unknown>) {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: SHARED.pid, display_phone_number: SHARED.digits },
    contacts: [{ wa_id: from, profile: { name: 'Ada' } }],
    messages: [{ from, id: `wamid.${randomUUID()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }] });
  const res = await POST(new NextRequest('https://www.waaiio.com/api/webhook/meta-cloud', { method: 'POST', body, headers: {
    'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', 'app-secret').update(body).digest('hex')}` } }));
  expect(res.status).toBe(200);
}
const text = (from: string, t: string) => deliver(from, { type: 'text', text: { body: t } });
const tap = (from: string, id: string) => deliver(from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title: 'Tap' } } });
/** Visit messages this customer got. The visit work runs after the reply (after()), so let it finish. */
const visits = async (from: string) => {
  await new Promise(r => setTimeout(r, 1500));
  return sent.filter(s => s.to.replace(/\D/g, '') === from && s.text.startsWith('VISIT-')).map(s => s.text.split(' ')[0]);
};
const shopSessions = (from: string, shop: Shop) => q<{ id: string; is_active: boolean }>(
  'SELECT id, is_active FROM bot_sessions WHERE whatsapp_number = $1 AND business_id = $2', [from, shop.id]);
const marker = (shop: Shop, from: string) => q<{ last_session_at: Date }>(
  'SELECT last_session_at FROM bot_visit_starts WHERE business_id = $1 AND customer_phone = $2', [shop.id, from]);

beforeAll(async () => {
  vi.stubEnv('META_APP_SECRET', 'app-secret');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  // As own-number-shared-bot-db: the replay starts Supabase's default rights at migration 508; older tables
  // have them in production. Tables added since (with a committed delta) and M625's own table keep exactly
  // the rights their migrations gave.
  const added = new Set(readdirSync('supabase/catalog-deltas').flatMap(f => JSON.parse(readFileSync(`supabase/catalog-deltas/${f}`, 'utf8')).changes)
    .filter((c: { identity: string; operation: string }) => c.operation === 'add' && c.identity.startsWith('table:public.')).map((c: { identity: string }) => c.identity.slice(13)));
  added.add('bot_visit_starts');
  for (const { relname } of await q<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)) {
    if (!added.has(relname)) await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON public."${relname}" TO service_role`);
  }
  SHARED = await makeChannel();
}, 120_000);
beforeEach(() => { sent = []; log.length = 0; });
afterAll(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await pool.end(); });

describe('the bot fires First Visit once per conversation start (the real restart path)', () => {
  it('"Hi", restart and cancel + "Hi" re-create the one session row but send no second First Visit', async () => {
    const shop = await makeShop();
    await visitRules(shop);
    const from = customer();
    const ids = new Set<string>();
    const step = async (run: () => Promise<void>) => {
      await run();
      const rows = await shopSessions(from, shop);
      expect(rows.length).toBeLessThanOrEqual(1); // idx_bot_sessions_phone_business: never two rows
      rows.forEach(r => ids.add(r.id));
    };
    await step(() => text(from, shop.code));
    expect(await visits(from)).toEqual(['VISIT-FIRST']);
    expect(await marker(shop, from)).toHaveLength(1);
    await step(() => text(from, 'Hi'));
    await step(() => text(from, 'hello'));
    await step(() => text(from, 'restart'));
    await step(() => tap(from, 'restart_yes'));
    await step(() => text(from, 'cancel'));
    await step(() => text(from, 'Hi'));
    await step(() => text(from, shop.code));
    // The old row was deleted and a new one inserted along the way: the case the session lookup could never see.
    expect(ids.size).toBeGreaterThan(1);
    expect(await visits(from)).toEqual(['VISIT-FIRST']);
  }, 120_000);

  it('a new session more than 24 hours after the last start fires again', async () => {
    const shop = await makeShop();
    await visitRules(shop);
    const from = customer();
    await text(from, shop.code);
    expect(await visits(from)).toEqual(['VISIT-FIRST']);
    await q(`UPDATE bot_visit_starts SET last_session_at = now() - interval '25 hours' WHERE business_id = $1 AND customer_phone = $2`, [shop.id, from]);
    await q('UPDATE bot_sessions SET is_active = false WHERE whatsapp_number = $1', [from]);
    await text(from, shop.code);
    expect(await visits(from)).toEqual(['VISIT-FIRST', 'VISIT-FIRST']);
    const [row] = await marker(shop, from);
    expect(Date.now() - row.last_session_at.getTime()).toBeLessThan(60_000);
  }, 120_000);

  it('a shop without a visit trigger writes no record and sends no visit message', async () => {
    const shop = await makeShop();
    const from = customer();
    await text(from, shop.code);
    await text(from, 'Hi');
    expect(await visits(from)).toEqual([]);
    expect(await marker(shop, from)).toHaveLength(0);
    expect(log.filter(x => x === 'rpc:svc_claim_bot_visit_start')).toHaveLength(0);
  }, 120_000);
});

describe('svc_claim_bot_visit_start', () => {
  it('first start true; again within 24 hours false; after 24 hours true; each shop separately', async () => {
    const [a, b] = [await makeShop(), await makeShop()];
    const phone = customer();
    expect(await claim(a.id, phone)).toBe(true);
    expect(await claim(a.id, phone)).toBe(false);
    expect(await claim(b.id, phone)).toBe(true);
    await q(`UPDATE bot_visit_starts SET last_session_at = now() - interval '23 hours 59 minutes' WHERE business_id = $1`, [a.id]);
    expect(await claim(a.id, phone)).toBe(false); // and it refreshes the start
    await q(`UPDATE bot_visit_starts SET last_session_at = now() - interval '24 hours 1 minute' WHERE business_id = $1`, [a.id]);
    expect(await claim(a.id, phone)).toBe(true);
  });

  it('refuses anything but digits, and an unknown shop', async () => {
    const shop = await makeShop();
    for (const bad of ['+2348012345678', '0801 234 5678', '12345', '']) {
      const { error } = await service.rpc('svc_claim_bot_visit_start', { p_business_id: shop.id, p_customer_phone: bad });
      expect(error, bad).toBeTruthy();
    }
    const { error } = await service.rpc('svc_claim_bot_visit_start', { p_business_id: randomUUID(), p_customer_phone: customer() });
    expect(error).toBeTruthy(); // foreign key
  });

  it('concurrent claims for one customer and shop: exactly one true (first insert and later starts)', async () => {
    const shop = await makeShop();
    const phone = customer();
    const firstRound = await Promise.all(Array.from({ length: 8 }, () => claim(shop.id, phone)));
    expect(firstRound.filter(Boolean)).toHaveLength(1);
    await q(`UPDATE bot_visit_starts SET last_session_at = now() - interval '25 hours' WHERE business_id = $1`, [shop.id]);
    const laterRound = await Promise.all(Array.from({ length: 8 }, () => claim(shop.id, phone)));
    expect(laterRound.filter(Boolean)).toHaveLength(1);
  });
});

describe('access, re-run and rollback', () => {
  it('RLS on with no policy; client roles have no right; service_role reads and deletes only', async () => {
    const [t] = await q<{ rls: boolean; policies: number }>(`SELECT relrowsecurity AS rls,
      (SELECT count(*)::int FROM pg_policy WHERE polrelid = c.oid) AS policies FROM pg_class c WHERE oid = 'public.bot_visit_starts'::regclass`);
    expect(t).toEqual({ rls: true, policies: 0 });
    for (const role of ['anon', 'authenticated']) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        expect(await one<boolean>(`SELECT has_table_privilege($1, 'public.bot_visit_starts', $2)`, [role, priv]), `${role} ${priv}`).toBe(false);
      }
      for (const fn of ['public.svc_claim_bot_visit_start(uuid,text)', 'private.claim_bot_visit_start(uuid,text)']) {
        expect(await one<boolean>(`SELECT has_function_privilege($1, $2, 'EXECUTE')`, [role, fn]), `${role} ${fn}`).toBe(false);
      }
    }
    const svc = Object.fromEntries(await Promise.all(['SELECT', 'INSERT', 'UPDATE', 'DELETE'].map(async p =>
      [p, await one<boolean>(`SELECT has_table_privilege('service_role', 'public.bot_visit_starts', $1)`, [p])])));
    expect(svc).toEqual({ SELECT: true, INSERT: false, UPDATE: false, DELETE: true });
    // service_role cannot write the record directly; only the claim writes it.
    const shop = await makeShop();
    const { error } = await service.from('bot_visit_starts').insert({ business_id: shop.id, customer_phone: customer(), last_session_at: new Date().toISOString() });
    expect(error).toBeTruthy();
  });

  it('re-running the exact file changes nothing and keeps the rows; the rollback removes it and the file re-applies', async () => {
    const shop = await makeShop();
    const phone = customer();
    await claim(shop.id, phone);
    await q(MIGRATION);
    expect(await marker(shop, phone)).toHaveLength(1);
    expect(await claim(shop.id, phone)).toBe(false);
    await q(ROLLBACK);
    expect(await one<string | null>(`SELECT to_regclass('public.bot_visit_starts')::text`)).toBeNull();
    expect(await one<number>(`SELECT count(*)::int FROM pg_proc WHERE proname IN ('claim_bot_visit_start', 'svc_claim_bot_visit_start')`)).toBe(0);
    await q(MIGRATION);
    expect(await claim(shop.id, phone)).toBe(true);
  });
});
