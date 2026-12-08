/**
 * Own number S7 (M596), the app side on a real PostgreSQL with every migration applied: the daily job that
 * unlinks Waaiio's app and erases the key of a left number once its 30 days end, and cleans old limit counters;
 * and STOP or START sent to a left number, recorded for the shop that left it.
 * The service client is a real service_role client on the database; only Meta (fetch) is a stand-in.
 * FAILS, never skips, without TEST_DATABASE_URL. Must not share a database.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the S7 app tests');

type Row = Record<string, any>;
const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { service: null as unknown, failures: [] as unknown[][] };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: (...a: unknown[]) => { m.failures.push(a); } }));

import { eraseLeftNumberKeys } from '@/lib/channels/own-number-erase';
import { recordLeftNumberConsent } from '@/lib/channels/own-number-left-inbound';
import { encryptToken } from '@/lib/encryption';

const pool = new pg.Pool({ connectionString: URL_DB, max: 20 });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T = unknown>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;
m.service = createPgSupabase(pool);
async function app<T>(sql: string, args: unknown[] = []): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
    const out = Object.values((await c.query(sql, args)).rows[0] ?? {})[0] as T;
    await c.query('COMMIT');
    return out;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

let serial = 0, SHARED = '';
const newDigits = () => `23482${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 15);
type Shop = { id: string; owner: string; session: string; channel: string; waba: string; key: string; pid: string };

/** A shop that connected its own number and left it, through the real functions. */
async function leftShop(o: { waba?: string } = {}): Promise<Shop> {
  const owner = randomUUID(), email = `${owner}@test.example`, id = randomUUID(), digits = newDigits(), session = randomUUID();
  const waba = o.waba ?? `waba-${id}`, key = encryptToken(`EAAown-${id}`);
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, email]);
  await q('INSERT INTO auth.sessions (id, user_id) VALUES ($1, $2)', [session, owner]);
  await app(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [owner, email]);
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, assigned_channel_id)
    VALUES ($1,'S7 shop',$2,$3,'NG','1 Test','T','T','+1','active','shared',$4)`, [id, `s7a-${id}`, owner, SHARED]);
  const attempt = await app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,$6,now() + interval '60 days','enc:pin','Shop')`,
    [id, owner, `+${digits}`, `pid-${digits}`, waba, key]);
  await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
  const channel = (await app<Row>('SELECT own_number_connect($1,$2,$3)', [attempt, id, owner])).channel_id as string;
  const stepUp = randomUUID();
  await app('SELECT own_number_step_up_start($1,$2,$3,$4,$5,$6,$7)', [stepUp, owner, session, id, 'leave', channel, 'ab'.repeat(32)]);
  await app('SELECT own_number_step_up_sent($1,$2)', [stepUp, owner]);
  await app('SELECT own_number_step_up_confirm($1,$2,$3,$4,$5,$6)', [stepUp, owner, session, id, 'ab'.repeat(32), 'ab'.repeat(16)]);
  await app('SELECT own_number_leave($1,$2,$3,$4,$5)', [id, owner, session, channel, stepUp]);
  return { id, owner, session, channel, waba, key, pid: `pid-${digits}` };
}
const ended = (s: Shop) => q(`UPDATE own_number_retirements SET usable_until = clock_timestamp() - interval '1 second' WHERE channel_id = $1`, [s.channel]);
const keyOf = (s: Shop) => one<string | null>('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [s.channel]);

let meta: { method: string; path: string; auth: string }[] = [];
let metaAnswer: () => Response = () => Response.json({ success: true });

beforeAll(async () => {
  await q('CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL)');
  SHARED = await one<string>(`INSERT INTO whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method, connection_status, is_active)
    VALUES ('NG','shared','meta_cloud',$1,$2,'waba-shared','shared','active',true) RETURNING id`, [newDigits(), `pid-shared-${randomUUID()}`]);
});
beforeEach(async () => {
  await q(`SELECT private.own_number_set_mode('everyone','test','test')`);
  meta = []; m.failures = []; metaAnswer = () => Response.json({ success: true });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    meta.push({ method: init?.method ?? 'GET', path: new URL(url).pathname, auth: String((init?.headers as Row)?.Authorization ?? '') });
    return metaAnswer();
  });
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });

describe('daily job: a left number whose 30 days ended', () => {
  it('unlinks Waaiio\'s app from the shop\'s Meta account with the shop\'s own key, then erases the key, once', async () => {
    const shop = await leftShop(), fresh = await leftShop();
    await ended(shop);
    const out = await eraseLeftNumberKeys();
    expect(out).toMatchObject({ complete: true });
    expect(out.erased).toBeGreaterThanOrEqual(1);
    expect(meta).toContainEqual({ method: 'DELETE', path: `/v22.0/${shop.waba}/subscribed_apps`, auth: `Bearer EAAown-${shop.id}` });
    expect(meta.map(c => c.path)).not.toContain(`/v22.0/${fresh.waba}/subscribed_apps`);
    expect(await keyOf(shop)).toBeNull();
    expect(await keyOf(fresh)).toBe(fresh.key); // still inside its 30 days
    expect(await app('SELECT svc_own_number_pass($1,$2)', [shop.channel, shop.id])).toBe('closed');
    meta = [];
    await eraseLeftNumberKeys();
    expect(meta.map(c => c.path)).not.toContain(`/v22.0/${shop.waba}/subscribed_apps`); // once
    expect(await one<number>(`SELECT count(*)::int FROM own_number_audit WHERE channel_id = $1 AND action = 'key_erased'`, [shop.channel])).toBe(1);
  });
  it('does not unlink a Meta account another number of Waaiio still uses, but still erases the key', async () => {
    const shop = await leftShop();
    const sibling = await leftShop({ waba: shop.waba }); // still inside its 30 days on the same Meta account
    await ended(shop);
    await eraseLeftNumberKeys();
    expect(meta.map(c => c.path)).not.toContain(`/v22.0/${shop.waba}/subscribed_apps`);
    expect(await keyOf(shop)).toBeNull();
    expect(await keyOf(sibling)).toBe(sibling.key);
  });
  it('Meta refusing the unlink is reported and the key is erased anyway', async () => {
    const shop = await leftShop();
    await ended(shop);
    metaAnswer = () => Response.json({ error: { message: 'no' } }, { status: 400 });
    await eraseLeftNumberKeys();
    expect(await keyOf(shop)).toBeNull();
    expect(m.failures.map(f => (f[1] as Row).op)).toContain('own_number_unlink');
  });
  it('a key changed after it was read is left alone and tried again the next day', async () => {
    const shop = await leftShop();
    await ended(shop);
    expect(await app('SELECT own_number_erase_key($1,$2)', [shop.channel, 'enc:not-the-key'])).toBe(false);
    expect(await keyOf(shop)).toBe(shop.key);
    await eraseLeftNumberKeys();
    expect(await keyOf(shop)).toBeNull();
  });
  it('removes limit counters untouched for 31 days', async () => {
    const old = `s7a-${randomUUID()}`, recent = `s7a-${randomUUID()}`;
    await q(`INSERT INTO own_number_counters (key, updated_at) VALUES ($1, clock_timestamp() - interval '40 days'), ($2, clock_timestamp())`, [old, recent]);
    const out = await eraseLeftNumberKeys();
    expect(out.counters).toBeGreaterThanOrEqual(1);
    expect((await q('SELECT key FROM own_number_counters WHERE key = ANY($1)', [[old, recent]])).map(r => r.key)).toEqual([recent]);
  });
  it('a read error is reported and nothing is erased', async () => {
    const shop = await leftShop();
    await ended(shop);
    const real = m.service as Row;
    m.service = { ...real, rpc: async () => ({ data: null, error: { message: 'unavailable' } }) };
    try {
      expect(await eraseLeftNumberKeys()).toMatchObject({ complete: false, erased: 0 });
    } finally { m.service = real; }
    expect(await keyOf(shop)).toBe(shop.key);
    expect(m.failures.map(f => (f[1] as Row).op)).toContain('own_number_erase_keys');
  });
});

describe('webhook: STOP and START sent to a left number', () => {
  const text = (from: string, body: string) => ({ from, type: 'text', text: { body } });
  const optOuts = (phone: string, shop: string) =>
    q('SELECT business_id, resubscribed_at FROM messaging_opt_outs WHERE phone = $1 AND business_id = $2', [phone, shop]);
  const customer = () => `23480${String(serial++).padStart(9, '0')}`;

  it('records STOP for the shop that left the number, once even when Meta sends it twice, and START reopens it', async () => {
    const shop = await leftShop(), other = await leftShop(), who = customer();
    await recordLeftNumberConsent(m.service as never, shop.pid, [text(who, ' STOP ')]);
    await recordLeftNumberConsent(m.service as never, shop.pid, [text(who, 'stop')]);
    expect(await optOuts(`+${who}`, shop.id)).toEqual([{ business_id: shop.id, resubscribed_at: null }]);
    expect(await optOuts(`+${who}`, other.id)).toEqual([]); // never another shop
    await recordLeftNumberConsent(m.service as never, shop.pid, [text(who, 'start')]);
    expect((await optOuts(`+${who}`, shop.id))[0].resubscribed_at).not.toBeNull();
  });
  it('records nothing for other text, an unknown number, an active number, or once the 30-day block ended', async () => {
    const shop = await leftShop(), who = customer();
    await recordLeftNumberConsent(m.service as never, shop.pid, [text(who, 'hello stop')]);
    await recordLeftNumberConsent(m.service as never, `pid-unknown-${randomUUID()}`, [text(who, 'stop')]);
    const active = await one<string>('SELECT phone_number_id FROM whatsapp_channels WHERE id = $1', [SHARED]);
    await recordLeftNumberConsent(m.service as never, active, [text(who, 'stop')]);
    await q(`UPDATE own_number_retirements SET quarantined_until = clock_timestamp() - interval '1 second' WHERE channel_id = $1`, [shop.channel]);
    await recordLeftNumberConsent(m.service as never, shop.pid, [text(who, 'stop')]);
    expect(await one<number>('SELECT count(*)::int FROM messaging_opt_outs WHERE phone = $1', [`+${who}`])).toBe(0);
  });
  it('a lookup error records nothing and does not throw', async () => {
    const shop = await leftShop(), who = customer();
    const failing = { rpc: async () => ({ data: null, error: { message: 'unavailable' } }) };
    await expect(recordLeftNumberConsent(failing as never, shop.pid, [text(who, 'stop')])).resolves.toBeUndefined();
    expect(await one<number>('SELECT count(*)::int FROM messaging_opt_outs WHERE phone = $1', [`+${who}`])).toBe(0);
  });
});
