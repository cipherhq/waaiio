/**
 * Own number S7 (M596): leaving an own number (back to the shared number) and changing to a new one, the 30-day
 * block, the webhook lookup of a left number, the daily key erase and counter clean-up, and the support way out.
 * Also connecting again after leaving (Owner decision 2026-12-08).
 * The real functions on a real PostgreSQL with every migration applied, called as service_role the way the app
 * calls them. FAILS, never skips, without TEST_DATABASE_URL. Must not share a database.
 */
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const URL = process.env.TEST_DATABASE_URL;
// The change step calls promote_channel_candidate, whose body differs on staging (M430): it runs on both.
const URL_M430 = process.env.TEST_DATABASE_URL_M430;
if (!URL || !URL_M430) throw new Error('TEST_DATABASE_URL and TEST_DATABASE_URL_M430 are required for the M596 tests');

type Row = Record<string, any>;
const FILE = 'supabase/migrations/596_own_number_leave_change.sql';
const ROLLBACK = readFileSync('docs/ops/596-own-number-leave-change-rollback.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const DELTA = JSON.parse(readFileSync('supabase/catalog-deltas/596_own_number_leave_change.json', 'utf8'));
const APP_FUNCTIONS = [
  'public.own_number_leave(uuid,uuid,uuid,uuid,uuid)',
  'public.own_number_start_change(uuid,uuid,text,text,text,text,timestamptz,text,text)',
  'public.own_number_change(uuid,uuid,uuid,uuid,uuid)',
  'public.own_number_start_again(uuid,uuid,text,text,text,text,timestamptz,text,text)',
  'public.own_number_connect_again(uuid,uuid,uuid,uuid,uuid)',
  'public.own_number_retired_number(text)',
  'public.own_number_keys_to_erase(integer)',
  'public.own_number_erase_key(uuid,text)',
  'public.own_number_counters_clean()',
];
const OWNER_FUNCTIONS = [
  'private.own_number_shared_target(text)',
  'private.own_number_retire(uuid,uuid,text,text,boolean,uuid)',
  'private.own_number_way_out(uuid,text,text,text,boolean)',
  'private.own_number_again_refusal(uuid,uuid)',
];
const SALT = 'ab'.repeat(16);
const DAY = 864e5;

const pools = { production: new pg.Pool({ connectionString: URL, max: 30 }), staging: new pg.Pool({ connectionString: URL_M430, max: 30 }) };
let pool = pools.production;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T = string>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;
async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, role?: string, commit = true): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (role) await c.query(`SET LOCAL ROLE ${role}`);
    const out = await fn(c);
    await c.query(commit ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
/** As the app: one call as service_role. */
const app = <T>(sql: string, args: unknown[] = []) => tx(async c => Object.values((await c.query(sql, args)).rows[0] ?? {})[0] as T, 'service_role');
const refusal = async (p: Promise<unknown>) => { try { await p; return 'accepted'; } catch (e) { return (e as Error).message; } };

let serial = 0;
const SHARED: Record<string, string> = {};
const newDigits = () => `23481${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 15);
type Shop = { id: string; owner: string; email: string; session: string; digits: string; pid: string; waba: string; channel: string; country: string };

const insert = async (table: string, row: Row) =>
  (await q(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
    Object.values(row).map(v => (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) ? JSON.stringify(v) : v))))[0];
const sharedChannel = async (country: string) =>
  (await insert('whatsapp_channels', { country_code: country, channel_type: 'shared', provider: 'meta_cloud', phone_number: newDigits(),
    phone_number_id: `667${newDigits()}`, waba_id: '667001', connection_method: 'shared', connection_status: 'active', is_active: true })).id as string;

/** The shared number sign-up gives a shop of this country (M507 rule), read independently of M596. */
const signUpPick = (country: string) => one(`SELECT id FROM whatsapp_channels WHERE channel_type = 'shared' AND is_active
  AND connection_status = 'active' AND business_id IS NULL AND country_code::text = $1 AND provider='meta_cloud'
  AND phone_number_id ~ '^[1-9][0-9]*$' AND waba_id ~ '^[1-9][0-9]*$'
  ORDER BY shared_routing_priority, id LIMIT 1`, [country]);

async function makeShop(country = 'NG'): Promise<Shop> {
  const owner = randomUUID(), email = `${owner}@test.example`, id = randomUUID(), digits = newDigits();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, email]);
  await app(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [owner, email]);
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, assigned_channel_id)
    VALUES ($1,'S7 shop',$2,$3,$4,'1 Test','T','T','+1','active','shared',$5)`, [id, `s7-${id}`, owner, country, SHARED[country] ?? SHARED.NG]);
  const session = randomUUID();
  await q('INSERT INTO auth.sessions (id, user_id) VALUES ($1, $2)', [session, owner]);
  return { id, owner, email, session, digits, pid: `pid-${digits}`, waba: `waba-${id}`, channel: '', country };
}
/** A shop that connected its own number through the real M565 functions. */
async function connected(country = 'NG'): Promise<Shop> {
  const shop = await makeShop(country);
  const attempt = await app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,'enc:key',now() + interval '60 days','enc:pin','Shop')`,
    [shop.id, shop.owner, `+${shop.digits}`, shop.pid, shop.waba]);
  await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
  shop.channel = (await app<Row>('SELECT own_number_connect($1,$2,$3)', [attempt, shop.id, shop.owner])).channel_id;
  return shop;
}
/** A confirmed emailed code (M568), made with the real functions. */
async function code(shop: Shop, action: 'leave' | 'change' | 'connect_again', target: string) {
  const id = randomUUID();
  await app('SELECT own_number_step_up_start($1,$2,$3,$4,$5,$6,$7)', [id, shop.owner, shop.session, shop.id, action, target, 'ab'.repeat(32)]);
  expect(await app('SELECT own_number_step_up_sent($1,$2)', [id, shop.owner])).toBe(true);
  expect(await app('SELECT own_number_step_up_confirm($1,$2,$3,$4,$5,$6)', [id, shop.owner, shop.session, shop.id, 'ab'.repeat(32), SALT])).toBe(true);
  return id;
}
const LEAVE = 'SELECT own_number_leave($1,$2,$3,$4,$5)';
const leave = async (shop: Shop, o: { owner?: string; session?: string; channel?: string; stepUp?: string; shop?: string } = {}) =>
  app<Row>(LEAVE, [o.shop ?? shop.id, o.owner ?? shop.owner, o.session ?? shop.session, o.channel ?? shop.channel,
    o.stepUp ?? await code(shop, 'leave', shop.channel)]);
const pointers = async (id: string) => (await q('SELECT wa_method, assigned_channel_id, whatsapp_channel_id FROM businesses WHERE id = $1', [id]))[0];
const channelRow = async (id: string) => (await q(`SELECT is_active, connection_status, phone_number, phone_number_id, meta_access_token, business_id,
  channel_type, connection_method FROM whatsapp_channels WHERE id = $1`, [id]))[0];
const retirement = async (id: string) => (await q('SELECT * FROM own_number_retirements WHERE channel_id = $1', [id]))[0];
/** Everything the leave or change may touch for this shop, to prove a refusal changed nothing. */
async function snapshot(shop: Shop) {
  return {
    business: await pointers(shop.id),
    channels: await q('SELECT id, is_active, connection_status, phone_number, meta_access_token FROM whatsapp_channels WHERE business_id = $1 ORDER BY id', [shop.id]),
    retirements: await q('SELECT channel_id FROM own_number_retirements WHERE business_id = $1', [shop.id]),
    candidates: await q('SELECT id, status FROM whatsapp_channel_candidates WHERE business_id = $1 ORDER BY id', [shop.id]),
    codes: await q('SELECT id, consumed_at FROM own_number_step_ups WHERE business_id = $1 ORDER BY id', [shop.id]),
    sessions: await q('SELECT id, is_active FROM bot_sessions WHERE business_id = $1 ORDER BY id', [shop.id]),
    broadcasts: await q('SELECT id, status FROM business_broadcasts WHERE business_id = $1 ORDER BY id', [shop.id]),
  };
}

/** A change attempt through the real start function, with the inbound proof of M569 recorded. */
async function changeAttempt(shop: Shop, o: { proved?: boolean; digits?: string } = {}) {
  const digits = o.digits ?? newDigits();
  const attempt = await app<string>('SELECT own_number_start_change($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [shop.id, shop.owner, `+${digits}`, `pid-${digits}`, `waba-new-${shop.id}`, 'enc:newkey', new Date(Date.now() + 60 * DAY), 'enc:newpin', 'Shop']);
  await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
  if (o.proved !== false) await q('UPDATE own_number_attempts SET inbound_seen_at = clock_timestamp() WHERE attempt_id = $1', [attempt]);
  return { attempt, digits, pid: `pid-${digits}` };
}
const CHANGE = 'SELECT own_number_change($1,$2,$3,$4,$5)';
const change = async (shop: Shop, attempt: string, o: { owner?: string; stepUp?: string; shop?: string } = {}) =>
  app<Row>(CHANGE, [attempt, o.shop ?? shop.id, o.owner ?? shop.owner, shop.session, o.stepUp ?? await code(shop, 'change', attempt)]);

/** Things tied to the number that must end with it, and the same things on another number that must not. */
async function tiedTo(shop: Shop, channel: string) {
  const session = (await insert('bot_sessions', { whatsapp_number: `+${newDigits()}`, business_id: shop.id, is_active: true,
    session_data: { _inbound_channel_id: channel } })).id as string;
  const followup = (await insert('transaction_followups', { completion_key: `k-${randomUUID()}`, business_id: shop.id, phone: `+${newDigits()}`,
    channel_id: channel, kind: 'order', state: 'ready', claim_token: randomUUID(), claim_until: new Date(Date.now() + 60_000) })).id as string;
  await insert('bot_conversation_bindings', { whatsapp_number: `+${newDigits()}`, channel_id: channel, business_id: shop.id, session_id: session });
  return { session, followup };
}
async function broadcast(shop: Shop, status: string, phones: string[], o: Row = {}) {
  return (await insert('business_broadcasts', { business_id: shop.id, created_by: shop.owner, message: 'Sale', phones,
    recipient_count: phones.length, status, scheduled_at: new Date(Date.now() + DAY), ...o })).id as string;
}

beforeAll(async () => {
  await q('CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL)');
  await sharedChannel('NG');
  SHARED.NG = await signUpPick('NG');
});
beforeEach(async () => { await q(`SELECT private.own_number_set_mode('everyone','test','test')`); });
afterAll(async () => { await pools.production.end(); await pools.staging.end(); });

describe('migration and rights', () => {
  it('the catalog delta adds only these functions and matches the file', () => {
    expect(DELTA.migration_sha256).toBe(createHash('sha256').update(readFileSync(FILE)).digest('hex'));
    expect(DELTA.changes.map((c: Row) => `${c.operation} ${c.identity.replace(/\(.*/, '')}`).sort()).toEqual(
      [...APP_FUNCTIONS, ...OWNER_FUNCTIONS].map(f => `add function:${f.replace(/\(.*/, '')}`).sort());
  });
  it.each(APP_FUNCTIONS)('%s: definer, empty search_path, postgres, service_role only', async fn => {
    expect((await q('SELECT prosecdef, proconfig, proowner::regrole::text AS owner FROM pg_proc WHERE oid = $1::regprocedure', [fn]))[0])
      .toEqual({ prosecdef: true, proconfig: ['search_path=""'], owner: 'postgres' });
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect([role, await one<boolean>(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')`, [role, fn])]).toEqual([role, role === 'service_role']);
    }
    expect(await one<boolean>('SELECT coalesce(bool_or(a.grantee = 0), false) FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = $1::regprocedure', [fn])).toBe(false);
  });
  it.each(OWNER_FUNCTIONS)('%s: not definer, empty search_path, no app role', async fn => {
    expect((await q('SELECT prosecdef, proconfig FROM pg_proc WHERE oid = $1::regprocedure', [fn]))[0]).toEqual({ prosecdef: false, proconfig: ['search_path=""'] });
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect([role, await one<boolean>(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')`, [role, fn])]).toEqual([role, false]);
    }
  });
  it('the way out: only the database owner, and never service_role (r5 6.6)', async () => {
    const shop = await connected();
    expect(await refusal(tx(c => c.query(`SELECT private.own_number_way_out($1,'a','b','r')`, [shop.id]), 'service_role'))).toMatch(/permission denied/);
    expect(await one<number>(`SELECT count(*)::int FROM pg_proc p, aclexplode(p.proacl) a
      WHERE p.oid = 'private.own_number_way_out(uuid,text,text,text,boolean)'::regprocedure AND a.grantee <> p.proowner`)).toBe(0);
  });
  it('no app role can read or write the retirement records', async () => {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect([role, await one<boolean>(`SELECT has_table_privilege($1, 'own_number_retirements', 'SELECT, INSERT, UPDATE, DELETE')`, [role])]).toEqual([role, false]);
    }
  });
  it.each(['anon', 'authenticated'])('%s is really refused', async role => {
    const id = randomUUID();
    for (const sql of [`SELECT own_number_leave('${id}','${id}','${id}','${id}','${id}')`, `SELECT own_number_retired_number('x')`,
      `SELECT * FROM own_number_keys_to_erase(1)`, `SELECT own_number_erase_key('${id}','x')`, 'SELECT own_number_counters_clean()',
      `SELECT own_number_change('${id}','${id}','${id}','${id}','${id}')`, `SELECT own_number_connect_again('${id}','${id}','${id}','${id}','${id}')`,
      `SELECT own_number_start_again('${id}','${id}','1','p','w','k',now(),'p')`]) {
      expect(await refusal(tx(c => c.query(sql), role))).toMatch(/permission denied/);
    }
  });
  it('no existing function is restated and digest() is not used (DB-001, DB-002, DB-006)', () => {
    const sql = readFileSync(FILE, 'utf8').replace(/--.*$/gm, '');
    expect(sql).not.toMatch(/digest\(|CREATE OR REPLACE|ALTER TABLE|CREATE POLICY|initialize_terminal_effects|finalize_payment_confirmation/);
  });
  it('the rollback file removes everything of this migration', async () => {
    await tx(async c => {
      await c.query(ROLLBACK);
      for (const fn of [...APP_FUNCTIONS, ...OWNER_FUNCTIONS]) {
        expect((await c.query('SELECT to_regprocedure($1) AS f', [fn])).rows[0].f).toBeNull();
      }
    }, undefined, false);
  });
});

describe('leave', () => {
  it('goes back to the shared number as sign-up does, and keeps what the 30-day receipt pass needs', async () => {
    const shop = await connected();
    const before = await channelRow(shop.channel);
    // As text, so it keeps PostgreSQL's microseconds: a JS Date rounds to the millisecond and a connect audit row in that same
    // millisecond would then count as after the transfer.
    const transferMade = await one<string>('SELECT clock_timestamp()::text'); // after the connect, before the leave
    const out = await leave(shop);
    expect(out).toEqual({ ok: true, channel_id: shop.channel, shared_channel_id: SHARED.NG, sessions: 0, followups: 0, bindings: 0,
      attempts: 0, broadcasts: 0, recipients: 0 });
    expect(await pointers(shop.id)).toEqual({ wa_method: 'shared', assigned_channel_id: SHARED.NG, whatsapp_channel_id: null });
    // Inactive, digits cleared (so they may come back as a new row), and type, method, shop, phone id and key kept.
    expect(await channelRow(shop.channel)).toEqual({ ...before, is_active: false, connection_status: 'disconnected', phone_number: null });
    const r = await retirement(shop.channel);
    expect(r).toMatchObject({ business_id: shop.id, reason: 'own_number_leave', digits: shop.digits, phone_number_id: shop.pid, key_erased_at: null });
    expect(Math.round((r.usable_until - r.retired_at) / DAY)).toBe(30);
    expect(Math.round((r.quarantined_until - r.retired_at) / DAY)).toBe(30);
    expect(await app('SELECT svc_own_number_pass($1,$2)', [shop.channel, shop.id])).toBe('open');
    expect((await q(`SELECT action, actor, details FROM own_number_audit WHERE business_id = $1 AND action IN ('retire','leave') ORDER BY created_at, action DESC`, [shop.id])))
      .toEqual([
        { action: 'retire', actor: shop.owner, details: { reason: 'own_number_leave', sessions: 0, followups: 0, bindings: 0, attempts: 0, broadcasts: 0, recipients: 0 } },
        { action: 'leave', actor: shop.owner, details: { to_channel_id: SHARED.NG } },
      ]);
    // The 7-day transfer hold of M595 starts at the leave.
    expect(+new Date(await app<string>('SELECT svc_own_number_transfer_hold_until($1,$2)', [shop.id, transferMade])))
      .toBe(+new Date(r.retired_at) + 7 * DAY);
  });
  it('ends what was tied to that number, and nothing on another number or of another shop', async () => {
    const shop = await connected(), other = await connected();
    const mine = await tiedTo(shop, shop.channel), onShared = await tiedTo(shop, SHARED.NG), theirs = await tiedTo(other, other.channel);
    const attempt = await one(`INSERT INTO whatsapp_channel_candidates (business_id, connection_source, business_wa_method, phone_number, phone_number_normalized,
      phone_number_id, waba_id, country_code, status, meta_access_token, encrypted_registration_pin) VALUES ($1,'embedded_signup','transfer',$2,$2,$3,'w','NG','ready','enc:k','enc:p') RETURNING id`,
    [shop.id, newDigits(), `pid-${randomUUID()}`]);
    const scheduled = await broadcast(shop, 'scheduled', ['+2348000000001', '+2348000000002', '+2348000000003']);
    const sending = await broadcast(shop, 'sending', ['+2348000000001', '+2348000000002', '+2348000000003', '+2348000000004'], { sent_count: 1, failed_count: 1 });
    const sent = await broadcast(shop, 'sent', ['+2348000000001']);
    const theirsBroadcast = await broadcast(other, 'scheduled', ['+2348000000001']);
    const out = await leave(shop);
    expect(out).toMatchObject({ sessions: 1, followups: 1, bindings: 1, attempts: 1, broadcasts: 2, recipients: 5 });
    expect(await q('SELECT id, is_active FROM bot_sessions WHERE id = ANY($1) ORDER BY id', [[mine.session, onShared.session, theirs.session]]))
      .toEqual([{ id: mine.session, is_active: false }, { id: onShared.session, is_active: true }, { id: theirs.session, is_active: true }]
        .sort((a, b) => a.id.localeCompare(b.id)));
    expect(await q('SELECT state, claim_token FROM transaction_followups WHERE id = $1', [mine.followup])).toEqual([{ state: 'done', claim_token: null }]);
    expect(await one('SELECT state FROM transaction_followups WHERE id = $1', [onShared.followup])).toBe('ready');
    expect(await one('SELECT state FROM transaction_followups WHERE id = $1', [theirs.followup])).toBe('ready');
    expect(await one<number>('SELECT count(*)::int FROM bot_conversation_bindings WHERE channel_id = $1', [shop.channel])).toBe(0);
    expect(await one<number>('SELECT count(*)::int FROM bot_conversation_bindings WHERE channel_id = $1', [other.channel])).toBe(1);
    expect(await q('SELECT status, failure_reason, meta_access_token, encrypted_registration_pin FROM whatsapp_channel_candidates WHERE id = $1', [attempt]))
      .toEqual([{ status: 'failed', failure_reason: 'own_number_left', meta_access_token: null, encrypted_registration_pin: null }]);
    expect(await q('SELECT id, status, error_message FROM business_broadcasts WHERE id = ANY($1) ORDER BY id', [[scheduled, sending, sent, theirsBroadcast]]))
      .toEqual([
        { id: scheduled, status: 'cancelled', error_message: 'Stopped: the shop left its WhatsApp number' },
        { id: sending, status: 'cancelled', error_message: 'Stopped: the shop left its WhatsApp number' },
        { id: sent, status: 'sent', error_message: null },
        { id: theirsBroadcast, status: 'scheduled', error_message: null },
      ].sort((a, b) => a.id.localeCompare(b.id)));
    expect(await pointers(other.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: other.channel, whatsapp_channel_id: other.channel });
  });
  it('works with the switch off and for a shop that is paused or not active (amendment 13)', async () => {
    for (const set of [`status = 'suspended'`, 'messaging_suspended = true']) {
      const shop = await connected();
      const stepUp = await code(shop, 'leave', shop.channel);
      await q(`SELECT private.own_number_set_mode('off','test','test')`);
      await q(`UPDATE businesses SET ${set} WHERE id = $1`, [shop.id]);
      expect((await leave(shop, { stepUp })).ok).toBe(true);
      await q(`SELECT private.own_number_set_mode('everyone','test','test')`);
    }
  });
  it('Ghana falls back to a Nigerian shared number, as at sign-up', async () => {
    expect(await signUpPick('GH')).toBeUndefined();
    const shop = await connected('GH');
    expect((await leave(shop)).shared_channel_id).toBe(SHARED.NG);
    await sharedChannel('GH');
    const next = await connected('GH');
    expect((await leave(next)).shared_channel_id).toBe(await signUpPick('GH'));
  });
  it('no shared number for the country: refused, nothing changes and the code is not used', async () => {
    const shop = await connected('GB');
    const stepUp = await code(shop, 'leave', shop.channel);
    const before = await snapshot(shop);
    expect(await refusal(leave(shop, { stepUp }))).toBe('own_number:no_shared_number');
    expect(await snapshot(shop)).toEqual(before);
  });
  it('refusals change nothing: wrong owner, another shop, another shop\'s number, used code, wrong action, pointers moved', async () => {
    const shop = await connected(), other = await connected();
    const stepUp = await code(shop, 'leave', shop.channel);
    const before = await snapshot(shop), otherBefore = await snapshot(other);
    expect(await refusal(leave(shop, { stepUp, owner: other.owner }))).toBe('own_number:not_owner');
    expect(await refusal(leave(shop, { stepUp, shop: other.id }))).toBe('own_number:not_owner');
    // This owner's code, aimed at the other shop's number: the code is for this shop and this number only.
    expect(await refusal(leave(shop, { stepUp, channel: other.channel }))).toBe('own_number:not_connected');
    // The other shop's owner, with the other shop's own code, cannot leave this shop's number either.
    const theirs = await code(other, 'leave', other.channel);
    expect(await refusal(app(LEAVE, [other.id, other.owner, other.session, shop.channel, theirs]))).toBe('own_number:not_connected');
    expect(await refusal(app(LEAVE, [shop.id, other.owner, other.session, shop.channel, theirs]))).toBe('own_number:not_owner');
    expect(await snapshot(shop)).toEqual(before);
    expect(await snapshot(other)).toEqual({ ...otherBefore, codes: expect.any(Array) });
    // Pointers that are not this own number: support only.
    await q(`UPDATE businesses SET whatsapp_channel_id = NULL WHERE id = $1`, [shop.id]);
    expect(await refusal(leave(shop, { stepUp }))).toBe('own_number:support_only');
    await q(`UPDATE businesses SET whatsapp_channel_id = $2 WHERE id = $1`, [shop.id, shop.channel]);
    expect((await leave(shop, { stepUp })).ok).toBe(true);
    // The same code twice, and a second leave.
    expect(await refusal(leave(shop, { stepUp }))).toMatch(/own_number:(not_connected|step_up_invalid)/);
  });
  it('a code for a change cannot be used to leave', async () => {
    const shop = await connected();
    const { attempt } = await changeAttempt(shop);
    const stepUp = await code(shop, 'change', attempt);
    expect(await refusal(leave(shop, { stepUp }))).toBe('own_number:step_up_invalid');
    expect((await pointers(shop.id)).wa_method).toBe('transfer');
  });
  it('two leaves at once: one wins, the other is refused', async () => {
    const shop = await connected();
    const [a, b] = [await code(shop, 'leave', shop.channel), await code(shop, 'leave', shop.channel)];
    const results = await Promise.all([refusal(leave(shop, { stepUp: a })), refusal(leave(shop, { stepUp: b }))]);
    expect(results.filter(r => r === 'accepted')).toHaveLength(1);
    expect(await one<number>('SELECT count(*)::int FROM own_number_retirements WHERE business_id = $1', [shop.id])).toBe(1);
  });
});

describe('the 30-day block and the webhook lookup', () => {
  it('another shop cannot connect the left number for 30 days; after that it can, as a new row', async () => {
    const shop = await connected();
    await leave(shop);
    const thief = await makeShop();
    const start = () => app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,'w','enc:key',now() + interval '60 days','enc:pin','Shop')`,
      [thief.id, thief.owner, `+${shop.digits}`, shop.pid]);
    await q(`UPDATE own_number_retirements SET quarantined_until = clock_timestamp() + interval '1 day' WHERE channel_id = $1`, [shop.channel]); // day 29
    expect(await refusal(start())).toBe('own_number:number_quarantined');
    await q(`UPDATE own_number_retirements SET quarantined_until = clock_timestamp() - interval '1 day', usable_until = clock_timestamp() - interval '1 day'
      WHERE channel_id = $1`, [shop.channel]); // day 31
    expect(await refusal(start())).toBe('accepted');
  });
  it('the webhook may answer from a left number only while its window is open, and never for an active number', async () => {
    const shop = await connected();
    expect(await app('SELECT own_number_retired_number($1)', [shop.pid])).toBeNull(); // active: the normal path
    await leave(shop);
    expect(await app('SELECT own_number_retired_number($1)', [shop.pid])).toEqual({ channel_id: shop.channel, business_id: shop.id, window: 'open' });
    await q(`UPDATE own_number_retirements SET usable_until = clock_timestamp() WHERE channel_id = $1`, [shop.channel]);
    expect(await app('SELECT own_number_retired_number($1)', [shop.pid])).toEqual({ channel_id: shop.channel, business_id: shop.id, window: 'closed' });
    await q(`UPDATE own_number_retirements SET quarantined_until = clock_timestamp() WHERE channel_id = $1`, [shop.channel]);
    expect(await app('SELECT own_number_retired_number($1)', [shop.pid])).toBeNull();
    for (const blank of ['', '  ', null]) expect(await app('SELECT own_number_retired_number($1)', [blank])).toBeNull();
  });
  it('a number now active on another row is never treated as left', async () => {
    const shop = await connected();
    await leave(shop);
    await insert('whatsapp_channels', { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: newDigits(),
      phone_number_id: shop.pid, waba_id: 'w', connection_method: 'embedded_signup', connection_status: 'active', is_active: true });
    expect(await app('SELECT own_number_retired_number($1)', [shop.pid])).toBeNull();
  });
});

describe.each(['production', 'staging'] as const)('change (%s promote)', where => {
  const productionShared = () => SHARED.NG;
  let saved = '';
  beforeAll(async () => {
    saved = productionShared();
    pool = pools[where];
    if (where === 'staging') {
      // As the M565 suite: M430 applied, then staging's promote body (the release lock checks it there).
      expect(await one<boolean>(`SELECT to_regprocedure('public.transition_to_shared(uuid)') IS NOT NULL`)).toBe(true);
      await q(readFileSync('lib/__tests__/fixtures/staging-promote-channel-candidate.sql', 'utf8'));
      expect(await one<string>(`SELECT prosrc FROM pg_proc WHERE oid = 'public.promote_channel_candidate(uuid,uuid)'::regprocedure`)).toContain('cancelled_at');
      await q('CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL)');
      await sharedChannel('NG');
      SHARED.NG = await signUpPick('NG');
    }
  });
  beforeEach(async () => { await q(`SELECT private.own_number_set_mode('everyone','test','test')`); });
  afterAll(() => { pool = pools.production; SHARED.NG = saved; });

  it('retires the old number and promotes the new one in one step, never passing through shared', async () => {
    const shop = await connected();
    const tied = await tiedTo(shop, shop.channel);
    const { attempt, digits, pid } = await changeAttempt(shop);
    expect(await one('SELECT kind FROM own_number_attempts WHERE attempt_id = $1', [attempt])).toBe('change');
    const out = await change(shop, attempt);
    expect(out).toEqual({ ok: true, case: 'change', channel_id: expect.any(String), old_channel_id: shop.channel });
    expect(await pointers(shop.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: out.channel_id, whatsapp_channel_id: out.channel_id });
    expect(await channelRow(out.channel_id)).toMatchObject({ is_active: true, phone_number: digits, phone_number_id: pid, business_id: shop.id,
      channel_type: 'dedicated', connection_method: 'embedded_signup' });
    expect(await channelRow(shop.channel)).toMatchObject({ is_active: false, phone_number: null, phone_number_id: shop.pid, meta_access_token: expect.any(String) });
    expect(await retirement(shop.channel)).toMatchObject({ reason: 'own_number_change', digits: shop.digits });
    expect(await one<boolean>('SELECT is_active FROM bot_sessions WHERE id = $1', [tied.session])).toBe(false);
    expect(await one<number>('SELECT count(*)::int FROM whatsapp_channel_candidates WHERE id = $1', [attempt])).toBe(0);
    expect(await app('SELECT svc_own_number_pass($1,$2)', [shop.channel, shop.id])).toBe('open');
    expect((await q(`SELECT details FROM own_number_audit WHERE business_id = $1 AND action = 'connect' AND channel_id = $2`, [shop.id, out.channel_id]))[0].details)
      .toEqual({ case: 'change', attempt_id: attempt, from_channel_id: shop.channel });
    // The new number counts as connected: it can be left later with a new code.
    const next = { ...shop, channel: out.channel_id };
    expect((await leave(next)).ok).toBe(true);
  });
  it('refused before the new number has proved it receives messages (M569), with nothing changed', async () => {
    const shop = await connected();
    const { attempt } = await changeAttempt(shop, { proved: false });
    const stepUp = await code(shop, 'change', attempt);
    const before = await snapshot(shop);
    expect(await refusal(change(shop, attempt, { stepUp }))).toBe('own_number:attempt_not_ready');
    expect(await snapshot(shop)).toEqual(before);
  });
  it('refused when the Meta ids of the attempt were edited after it started (S8 note 4)', async () => {
    const shop = await connected();
    const { attempt } = await changeAttempt(shop);
    const stepUp = await code(shop, 'change', attempt);
    await q(`UPDATE whatsapp_channel_candidates SET phone_number_id = 'pid-edited' WHERE id = $1`, [attempt]);
    expect(await refusal(change(shop, attempt, { stepUp }))).toMatch(/own_number:(attempt_invalid|step_up_invalid)/);
    expect((await pointers(shop.id)).whatsapp_channel_id).toBe(shop.channel);
  });
  it('another shop\'s attempt, owner or code: refused, both shops unchanged', async () => {
    const shop = await connected(), other = await connected();
    const mine = await changeAttempt(shop), theirs = await changeAttempt(other);
    const stepUp = await code(shop, 'change', mine.attempt);
    const before = await snapshot(shop), otherBefore = await snapshot(other);
    expect(await refusal(change(shop, theirs.attempt, { stepUp }))).toBe('own_number:attempt_not_found');
    expect(await refusal(change(shop, mine.attempt, { stepUp, owner: other.owner }))).toBe('own_number:not_owner');
    expect(await refusal(change(shop, mine.attempt, { stepUp, shop: other.id }))).toMatch(/own_number:(not_owner|attempt_not_found)/);
    expect(await refusal(app(CHANGE, [mine.attempt, other.id, other.owner, other.session, await code(other, 'change', theirs.attempt)])))
      .toBe('own_number:attempt_not_found');
    expect(await snapshot(shop)).toEqual(before);
    expect(await snapshot(other)).toEqual({ ...otherBefore, codes: expect.any(Array) });
  });
  it('expired or switched off: refused', async () => {
    const shop = await connected();
    const { attempt } = await changeAttempt(shop);
    const stepUp = await code(shop, 'change', attempt);
    await q(`SELECT private.own_number_set_mode('off','test','test')`);
    expect(await refusal(change(shop, attempt, { stepUp }))).toBe('own_number:mode_off');
    await q(`SELECT private.own_number_set_mode('everyone','test','test')`);
    await q(`UPDATE own_number_attempts SET expires_at = clock_timestamp() WHERE attempt_id = $1`, [attempt]);
    expect(await refusal(change(shop, attempt, { stepUp }))).toBe('own_number:attempt_expired');
    expect((await pointers(shop.id)).whatsapp_channel_id).toBe(shop.channel);
  });
  it('if promote refuses, nothing is retired and the code is not used (r5 PRIVATE V6)', async () => {
    const shop = await connected();
    const { attempt } = await changeAttempt(shop);
    const stepUp = await code(shop, 'change', attempt);
    const before = await snapshot(shop);
    // In one transaction that is then undone, promote is made to refuse.
    await tx(async c => {
      const def = (await c.query(`SELECT pg_get_functiondef('public.promote_channel_candidate(uuid,uuid)'::regprocedure) AS d`)).rows[0].d as string;
      await c.query(def.replace(/AS \$function\$[\s\S]*\$function\$/, `AS $function$ BEGIN RETURN jsonb_build_object('ok', false, 'reason', 'test_refusal'); END $function$`));
      await c.query('SAVEPOINT s');
      await c.query('SET LOCAL ROLE service_role');
      expect(await refusal(c.query(CHANGE, [attempt, shop.id, shop.owner, shop.session, stepUp]))).toBe('own_number:promote_refused:test_refusal');
      await c.query('ROLLBACK TO SAVEPOINT s');
    }, undefined, false);
    expect(await snapshot(shop)).toEqual(before);
  });
  it('start_change refuses a shop without exactly one own number, another owner, and a number in use', async () => {
    const plain = await makeShop(), shop = await connected(), other = await connected();
    const start = (s: Shop, owner: string, digits: string, pid = `pid-${digits}`) => app('SELECT own_number_start_change($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [s.id, owner, `+${digits}`, pid, 'w', 'enc:k', new Date(Date.now() + DAY), 'enc:p', 'Shop']);
    expect(await refusal(start(plain, plain.owner, newDigits()))).toBe('own_number:not_connected');
    expect(await refusal(start(shop, other.owner, newDigits()))).toBe('own_number:not_owner');
    expect(await refusal(start(shop, shop.owner, other.digits))).toBe('own_number:number_in_use');
    expect(await refusal(start(shop, shop.owner, newDigits(), other.pid))).toBe('own_number:number_in_use');
    expect(await refusal(start(shop, shop.owner, '12'))).toBe('own_number:invalid_number');
    await q(`SELECT private.own_number_set_mode('off','test','test')`);
    expect(await refusal(start(shop, shop.owner, newDigits()))).toBe('own_number:mode_off');
  });

  // Connect again (Owner decision 2026-12-08): a shop that left connects an own number again by itself, with the code.
  const START_AGAIN = 'SELECT own_number_start_again($1,$2,$3,$4,$5,$6,$7,$8,$9)';
  async function againAttempt(shop: Shop, o: { digits?: string; pid?: string } = {}) {
    const digits = o.digits ?? newDigits(), pid = o.pid ?? `pid-${digits}`;
    const attempt = await app<string>(START_AGAIN, [shop.id, shop.owner, `+${digits}`, pid, `waba-again-${shop.id}`, 'enc:againkey',
      new Date(Date.now() + 60 * DAY), 'enc:againpin', 'Shop']);
    await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
    return { attempt, digits, pid };
  }
  const CONNECT_AGAIN = 'SELECT own_number_connect_again($1,$2,$3,$4,$5)';
  const connectAgain = async (shop: Shop, attempt: string, o: { owner?: string; stepUp?: string } = {}) =>
    app<Row>(CONNECT_AGAIN, [attempt, shop.id, o.owner ?? shop.owner, shop.session, o.stepUp ?? await code(shop, 'connect_again', attempt)]);

  it('connect again: a shop that left connects a new own number with the code; the left number keeps its own receipt pass', async () => {
    const shop = await connected();
    await leave(shop);
    expect(await refusal(app(`SELECT own_number_start_attempt($1,$2,$3,$4,'w','k',now(),'p')`, [shop.id, shop.owner, `+${newDigits()}`, `pid-${randomUUID()}`])))
      .toBe('own_number:step_up_required'); // the first-connect path stays closed to it
    const { attempt, pid } = await againAttempt(shop);
    const out = await connectAgain(shop, attempt);
    expect(out).toMatchObject({ ok: true, case: 'again' });
    expect(out.channel_id).not.toBe(shop.channel);
    expect(await pointers(shop.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: out.channel_id, whatsapp_channel_id: out.channel_id });
    expect(await channelRow(out.channel_id)).toMatchObject({ is_active: true, phone_number_id: pid, business_id: shop.id, channel_type: 'dedicated' });
    // The left number is still the left number: its own row, record and open pass; the new number has no pass.
    expect(await retirement(shop.channel)).toMatchObject({ business_id: shop.id, reason: 'own_number_leave', key_erased_at: null });
    expect(await channelRow(shop.channel)).toMatchObject({ is_active: false, phone_number_id: shop.pid, meta_access_token: 'enc:key' });
    expect(await app('SELECT svc_own_number_pass($1,$2)', [shop.channel, shop.id])).toBe('open');
    expect(await app('SELECT svc_own_number_pass($1,$2)', [out.channel_id, shop.id])).toBe('none');
    expect(await app('SELECT own_number_retired_number($1)', [shop.pid])).toEqual({ channel_id: shop.channel, business_id: shop.id, window: 'open' });
    expect(await app('SELECT own_number_retired_number($1)', [pid])).toBeNull();
    expect(await q(`SELECT details->>'case' AS c FROM own_number_audit WHERE channel_id = $1 AND action = 'connect'`, [out.channel_id])).toEqual([{ c: 'again' }]);
    // And it can leave the new number in turn, with its own code.
    expect(await leave({ ...shop, channel: out.channel_id })).toMatchObject({ ok: true, channel_id: out.channel_id });
  });
  it('connect again with the same number inside its 30 days: a new row; the old row keeps its pass and the webhook goes to the new one', async () => {
    const shop = await connected();
    await leave(shop);
    const { attempt } = await againAttempt(shop, { digits: shop.digits, pid: shop.pid });
    const out = await connectAgain(shop, attempt);
    expect(out.channel_id).not.toBe(shop.channel);
    expect(await channelRow(out.channel_id)).toMatchObject({ is_active: true, phone_number: shop.digits, phone_number_id: shop.pid });
    expect(await app('SELECT svc_own_number_pass($1,$2)', [shop.channel, shop.id])).toBe('open');
    expect(await app('SELECT svc_own_number_pass($1,$2)', [out.channel_id, shop.id])).toBe('none');
    expect(await app('SELECT own_number_retired_number($1)', [shop.pid])).toBeNull(); // the active row answers
    const other = await makeShop(); // another shop still cannot take the number
    expect(await refusal(app(`SELECT own_number_start_attempt($1,$2,$3,$4,'w','k',now(),'p')`, [other.id, other.owner, `+${shop.digits}`, shop.pid])))
      .toBe('own_number:number_in_use');
  });
  it('connect again is refused for a suspended or inactive shop, one needing support, a stolen number, a shop that never left, and with the switch off', async () => {
    const plain = await makeShop();
    expect(await refusal(againAttempt(plain))).toBe('own_number:not_left');
    const suspended = await connected();
    await leave(suspended);
    await q('UPDATE businesses SET messaging_suspended = true WHERE id = $1', [suspended.id]);
    expect(await refusal(againAttempt(suspended))).toBe('own_number:shop_suspended');
    const paused = await connected();
    await leave(paused);
    await q(`UPDATE businesses SET status = 'suspended' WHERE id = $1`, [paused.id]);
    expect(await refusal(againAttempt(paused))).toBe('own_number:shop_not_active');
    const moved = await connected();
    await leave(moved);
    await q(`UPDATE businesses SET wa_method = 'transfer' WHERE id = $1`, [moved.id]);
    expect(await refusal(againAttempt(moved))).toBe('own_number:support_required');
    const stolen = await connected();
    await q(`SELECT private.own_number_way_out($1,'Ann','Ben','number stolen',true)`, [stolen.id]);
    expect(await refusal(againAttempt(stolen))).toBe('own_number:support_only');
    const off = await connected();
    await leave(off);
    await q(`SELECT private.own_number_set_mode('off','test','test')`);
    expect(await refusal(againAttempt(off))).toBe('own_number:mode_off');
    for (const s of [plain, suspended, paused, moved, stolen, off]) {
      expect(await q(`SELECT c.id FROM whatsapp_channel_candidates c JOIN own_number_attempts a ON a.attempt_id = c.id
        WHERE c.business_id = $1 AND a.kind = 'again'`, [s.id])).toEqual([]);
    }
  });
  it('connect again needs this shop\'s code and attempt; anything else is refused and changes nothing', async () => {
    const shop = await connected(), other = await connected();
    await leave(shop);
    await leave(other);
    const { attempt } = await againAttempt(shop);
    const otherAttempt = (await againAttempt(other)).attempt;
    const otherCode = await code(other, 'connect_again', otherAttempt);
    const before = await snapshot(shop), otherBefore = await snapshot(other);
    expect(await refusal(connectAgain(shop, attempt, { stepUp: randomUUID() }))).toBe('own_number:step_up_invalid');
    expect(await refusal(connectAgain(shop, attempt, { owner: other.owner, stepUp: otherCode }))).toBe('own_number:not_owner');
    expect(await refusal(connectAgain(shop, otherAttempt, { stepUp: otherCode }))).toBe('own_number:attempt_not_found');
    expect(await refusal(connectAgain(shop, attempt, { stepUp: otherCode }))).toBe('own_number:step_up_invalid');
    // The first-connect function does not take an 'again' attempt.
    expect(await refusal(app('SELECT own_number_connect($1,$2,$3)', [attempt, shop.id, shop.owner]))).toBe('own_number:step_up_required');
    expect((await snapshot(shop)).business).toEqual(before.business);
    expect((await snapshot(shop)).channels).toEqual(before.channels);
    expect(await snapshot(other)).toEqual(otherBefore);
    await q(`UPDATE own_number_attempts SET expires_at = clock_timestamp() - interval '1 second' WHERE attempt_id = $1`, [attempt]);
    expect(await refusal(connectAgain(shop, attempt, { stepUp: randomUUID() }))).toBe('own_number:attempt_expired');
    expect((await snapshot(shop)).channels).toEqual(before.channels);
  });
});

describe('daily job: keys and counters', () => {
  it('lists only numbers whose 30 days ended, erases only the key it read, once', async () => {
    const shop = await connected(), fresh = await connected();
    await leave(shop); await leave(fresh);
    const list = async () => (await tx(c => c.query('SELECT * FROM own_number_keys_to_erase(100)'), 'service_role')).rows as Row[];
    expect((await list()).map(r => r.channel_id)).not.toContain(shop.channel);
    expect(await app('SELECT own_number_erase_key($1,$2)', [shop.channel, 'enc:key'])).toBe(false); // too early
    await q(`UPDATE own_number_retirements SET usable_until = clock_timestamp() - interval '1 second' WHERE channel_id = $1`, [shop.channel]);
    const row = (await list()).find(r => r.channel_id === shop.channel)!;
    expect(row).toMatchObject({ business_id: shop.id, waba_id: shop.waba, meta_access_token: 'enc:key', waba_in_use: false });
    expect((await list()).map(r => r.channel_id)).not.toContain(fresh.channel);
    expect(await app('SELECT own_number_erase_key($1,$2)', [shop.channel, 'enc:other'])).toBe(false); // a key it did not read
    expect(await one('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [shop.channel])).toBe('enc:key');
    expect(await app('SELECT own_number_erase_key($1,$2)', [shop.channel, 'enc:key'])).toBe(true);
    expect(await one('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [shop.channel])).toBeNull();
    expect((await retirement(shop.channel)).key_erased_at).not.toBeNull();
    expect(await app('SELECT svc_own_number_pass($1,$2)', [shop.channel, shop.id])).toBe('closed');
    expect(await app('SELECT own_number_erase_key($1,$2)', [shop.channel, 'enc:key'])).toBe(false); // once
    expect((await list()).map(r => r.channel_id)).not.toContain(shop.channel);
    expect(await one<number>(`SELECT count(*)::int FROM own_number_audit WHERE channel_id = $1 AND action = 'key_erased'`, [shop.channel])).toBe(1);
  });
  it('says when the Meta account is still used by another number, so the app is not unlinked', async () => {
    const shop = await connected(), sibling = await connected();
    await q('UPDATE whatsapp_channels SET waba_id = $2 WHERE id = $1', [sibling.channel, shop.waba]);
    await leave(shop);
    await q(`UPDATE own_number_retirements SET usable_until = clock_timestamp() - interval '1 second' WHERE channel_id = $1`, [shop.channel]);
    const row = (await tx(c => c.query('SELECT * FROM own_number_keys_to_erase(100)'), 'service_role')).rows.find((r: Row) => r.channel_id === shop.channel);
    expect(row.waba_in_use).toBe(true);
  });
  it('removes limit counters nobody touched for 31 days, and only those', async () => {
    const old = `s7-old-${randomUUID()}`, recent = `s7-new-${randomUUID()}`;
    await q(`INSERT INTO own_number_counters (key, updated_at) VALUES ($1, clock_timestamp() - interval '32 days'), ($2, clock_timestamp() - interval '30 days')`, [old, recent]);
    expect(await app<number>('SELECT own_number_counters_clean()')).toBeGreaterThanOrEqual(1);
    expect(await q('SELECT key FROM own_number_counters WHERE key = ANY($1)', [[old, recent]])).toEqual([{ key: recent }]);
  });
});

describe('support way out (database owner only)', () => {
  it('needs two different named people and a reason', async () => {
    const shop = await connected();
    for (const [op, ap, reason] of [['', 'b', 'r'], ['a', '', 'r'], ['a', 'b', ''], ['Sam', ' sam ', 'r']]) {
      expect(await refusal(q('SELECT private.own_number_way_out($1,$2,$3,$4)', [shop.id, op, ap, reason]))).toBe('own_number:operator_approver_and_reason_required');
    }
    expect((await pointers(shop.id)).wa_method).toBe('transfer');
  });
  it('moves the shop back to shared without a code; theft erases the key and closes the window at once', async () => {
    const shop = await connected(), stolen = await connected();
    expect(await one<Row>(`SELECT private.own_number_way_out($1,'Ann','Ben','owner lost access')`, [shop.id])).toMatchObject({ ok: true, channel_id: shop.channel });
    expect(await pointers(shop.id)).toEqual({ wa_method: 'shared', assigned_channel_id: SHARED.NG, whatsapp_channel_id: null });
    expect(await retirement(shop.channel)).toMatchObject({ reason: 'own_number_way_out', key_erased_at: null });
    await q(`SELECT private.own_number_way_out($1,'Ann','Ben','number stolen',true)`, [stolen.id]);
    const r = await retirement(stolen.channel);
    expect(r).toMatchObject({ reason: 'own_number_theft' });
    expect(r.key_erased_at).not.toBeNull();
    expect(+r.usable_until).toBe(+r.retired_at);
    expect(await one('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [stolen.channel])).toBeNull();
    expect(await app('SELECT svc_own_number_pass($1,$2)', [stolen.channel, stolen.id])).toBe('closed');
    expect(await refusal(q(`SELECT private.own_number_way_out($1,'Ann','Ben','again')`, [stolen.id]))).toBe('own_number:not_connected');
  });
});

// Both custody routes (docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md): a payment made on the own number, then the real
// leave. The money rows stay exactly as they were and equal those of a twin shop that never left; the receipt
// may still go out on the left number (M593) and a bank transfer made before the leave is held 7 days (M595).
const ROUTES = {
  merchant_stripe: { gateway: 'stripe', metadata: { payment_origin: 'connect', connect: true }, fee: 75, direct: true, payout: false },
  merchant_paystack: { gateway: 'paystack', metadata: { payment_origin: 'connect', connect: true }, fee: 75, direct: true, payout: false },
  waaiio_stripe: { gateway: 'stripe', metadata: { payment_origin: 'platform' }, fee: 75, direct: false, payout: true },
  waaiio_paystack: { gateway: 'paystack', metadata: { payment_origin: 'platform' }, fee: 75, direct: false, payout: true },
  direct_transfer: { gateway: 'direct', metadata: { payment_origin: 'direct_transfer' }, fee: 0, direct: true, payout: false },
  saved_card: { gateway: 'paystack', metadata: { payment_origin: 'platform', saved_method: true }, fee: 75, direct: false, payout: true },
} as const;
type Route = keyof typeof ROUTES;

async function paid(shop: Shop, route: Route) {
  const r = ROUTES[route];
  const booking = await insert('bookings', { business_id: shop.id, user_id: shop.owner, date: '2026-12-20', time: '10:00', party_size: 1,
    reference_code: `S7M-${randomUUID().slice(0, 8).toUpperCase()}`, guest_phone: '+2348099990001', status: 'confirmed', total_amount: 5000 });
  const payment = await insert('payments', { business_id: shop.id, booking_id: booking.id, amount: 5000, currency: 'NGN', gateway: r.gateway,
    gateway_reference: `s7m-${randomUUID()}`, gateway_status: 'success', status: 'success', paid_at: new Date(),
    metadata: { ...r.metadata, _inbound_channel_id: shop.channel, _confirmation_origin: 'whatsapp' } });
  await insert('platform_fees', { business_id: shop.id, payment_id: payment.id, booking_id: booking.id, transaction_amount: 5000,
    fee_percentage: r.fee ? 1.5 : 0, fee_flat: 0, fee_total: r.fee, tier: 'business', is_direct_transfer: r.direct });
  if (r.payout) {
    await insert('business_payouts', { business_id: shop.id, period_start: '2026-12-01', period_end: '2026-12-07', gross_amount: 5000,
      platform_fee: r.fee, net_amount: 5000 - r.fee });
  }
  const transfer = randomUUID();
  await q(`INSERT INTO pending_transfers (id, business_id, booking_id, customer_phone, expected_amount, currency, reference_code, status, created_at, expires_at)
    VALUES ($1, $2, $3, '+2348099990001', 5000, 'NGN', $4, 'pending', clock_timestamp(), clock_timestamp() + interval '1 day')`,
  [transfer, shop.id, booking.id, `S7T-${transfer.slice(0, 6)}`]);
  return { payment: payment.id as string, transfer };
}
/** The money rows, with ids and times taken out, as a twin's would read. */
async function money(shop: string, payment: string) {
  const clean = (rows: Row[]) => rows.map(row => Object.fromEntries(Object.entries(row)
    .filter(([k]) => !/^(id|business_id|booking_id|payment_id|gateway_reference|metadata)$|_at$|_id$/.test(k))));
  return {
    payments: clean(await q('SELECT * FROM payments WHERE id = $1', [payment])),
    platform_fees: clean(await q('SELECT * FROM platform_fees WHERE payment_id = $1', [payment])),
    business_payouts: clean(await q('SELECT * FROM business_payouts WHERE business_id = $1', [shop])),
    payout_adjustments: clean(await q('SELECT * FROM payout_adjustments WHERE business_id = $1', [shop])),
    pending_transfers: clean(await q('SELECT * FROM pending_transfers WHERE business_id = $1', [shop])).map(t => ({ ...t, reference_code: undefined })),
  };
}

describe('money on both custody routes', () => {
  it.each(Object.keys(ROUTES) as Route[])('%s: leaving changes no money row; the receipt pass is open and the transfer is held', async route => {
    const shop = await connected(), twin = await connected();
    const mine = await paid(shop, route), theirs = await paid(twin, route);
    const before = await money(shop.id, mine.payment);
    expect(before).toEqual(await money(twin.id, theirs.payment));
    await leave(shop);
    expect(await money(shop.id, mine.payment)).toEqual(before);
    expect(await money(shop.id, mine.payment)).toEqual(await money(twin.id, theirs.payment));
    expect(await app('SELECT svc_own_number_pass($1,$2)', [shop.channel, shop.id])).toBe('open');
    expect(await app('SELECT svc_own_number_pass($1,$2)', [twin.channel, twin.id])).toBe('none');
    const held = await tx(c => c.query('SELECT * FROM svc_own_number_held_transfers(NULL, $1::uuid[])', [[mine.transfer, theirs.transfer]]), 'service_role');
    expect(held.rows.map((h: Row) => h.transfer_id)).toEqual([mine.transfer]);
    // The twin, which never left, is untouched.
    expect(await pointers(twin.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: twin.channel, whatsapp_channel_id: twin.channel });
  });
});
