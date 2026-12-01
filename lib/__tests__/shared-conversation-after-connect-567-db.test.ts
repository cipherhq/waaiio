/**
 * M567 get_shared_conversation after a shop connects its own number — real PostgreSQL (own-number plan
 * r5 section 4 item 1, slice S2b). The shop connects with the real own_number_connect.
 *
 * The whole suite runs twice, on two databases with every migration applied:
 *   TEST_DATABASE_URL       like production (no M430)
 *   TEST_DATABASE_URL_M430  like staging (M430 applied)
 * It FAILS, never skips, without both, and must not share a database with another suite.
 */
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const URLS = { production: process.env.TEST_DATABASE_URL || '', staging: process.env.TEST_DATABASE_URL_M430 || '' };
if (!URLS.production || !URLS.staging) throw new Error('TEST_DATABASE_URL and TEST_DATABASE_URL_M430 are required for the M567 tests');

const MIGRATION = readFileSync('supabase/migrations/567_shared_conversation_after_connect.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/567-shared-conversation-after-connect-rollback.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const DELTA = JSON.parse(readFileSync('supabase/catalog-deltas/567_shared_conversation_after_connect.json', 'utf8'));
const CATALOG_QUERY = readFileSync('scripts/release-v3/catalog-v3.sql', 'utf8').replace(/;\s*$/, '');
const M493 = readFileSync('supabase/migrations/493_shared_conversation_binding.sql', 'utf8');
const from493 = M493.indexOf('CREATE FUNCTION public.get_shared_conversation');
const OLD_FUNCTION = M493.slice(from493, M493.indexOf('END $$;', from493) + 7);
const IDENTITY = 'function:public.get_shared_conversation(p_phone text, p_channel_id uuid)';

let serial = 0;
const digitsOf = () => `23481${String(Date.now()).slice(-7)}${String(serial++).padStart(3, '0')}`.slice(0, 15);

describe.each(['production', 'staging'] as const)('M567 on a %s-like database', env => {
  const pool = new pg.Pool({ connectionString: URLS[env], max: 12 });
  const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = [], c: pg.Pool | pg.PoolClient = pool) =>
    (await c.query(sql, args)).rows as T[];
  const one = async <T>(sql: string, args: unknown[] = [], c: pg.Pool | pg.PoolClient = pool) => Object.values((await q(sql, args, c))[0] ?? {})[0] as T;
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
  const app = <T>(sql: string, args: unknown[] = []) => tx(async c => Object.values((await c.query(sql, args)).rows[0])[0] as T, 'service_role');

  type Read = { version: number; business_id?: string; moved?: boolean; session?: { id: string; business_id: string | null } | null };
  let CH = '', OTHER = '';
  const read = (phone: string, channel = CH) => app<Read>('SELECT get_shared_conversation($1,$2)', [phone, channel]);
  const select = (phone: string, session: string, version = 0, channel = CH) =>
    app<boolean>('SELECT select_shared_conversation($1,$2,$3,$4)', [phone, channel, session, version]);
  async function makeChannel(over: Record<string, unknown> = {}): Promise<string> {
    const digits = digitsOf();
    const row: Record<string, unknown> = { country_code: 'NG', channel_type: 'shared', provider: 'meta_cloud', phone_number: digits,
      phone_number_id: `pid-${digits}`, waba_id: 'waba', connection_status: 'active', ...over };
    const keys = Object.keys(row);
    return one(`INSERT INTO whatsapp_channels (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
  }
  type Shop = { id: string; owner: string };
  async function makeShop(over: Record<string, unknown> = {}): Promise<Shop> {
    const owner = randomUUID(), id = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@test.example`]);
    const row: Record<string, unknown> = { id, name: 'm567', slug: `m567-${id}`, owner_id: owner, country_code: 'NG', address: '1 Test',
      city: 'T', neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'shared', assigned_channel_id: CH, ...over };
    const keys = Object.keys(row);
    await q(`INSERT INTO businesses (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
    await app('SELECT own_number_notice_prove($1,$2,$3,$4)', [owner, `${owner}@test.example`, 'code', randomUUID()]);
    return { id, owner };
  }
  /** The real connect. */
  async function connect(shop: Shop): Promise<string> {
    const digits = digitsOf();
    const attempt = await app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,'waba','enc:key',now() + interval '60 days','enc:pin','Shop')`,
      [shop.id, shop.owner, `+${digits}`, `pid-${digits}`]);
    await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
    return (await app<{ channel_id: string }>('SELECT own_number_connect($1,$2,$3)', [attempt, shop.id, shop.owner])).channel_id;
  }
  async function makeSession(phone: string, business: string | null, over: Record<string, unknown> = {}): Promise<string> {
    const row: Record<string, unknown> = { whatsapp_number: phone, business_id: business, is_active: true, current_step: 'select_date',
      expires_at: new Date(Date.now() + 20 * 3600_000), session_data: JSON.stringify({ _inbound_channel_id: CH }), ...over };
    const keys = Object.keys(row);
    return one(`INSERT INTO bot_sessions (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
  }
  /** A customer mid-chat with this shop on the shared number, then the shop connects. */
  async function moved(): Promise<{ shop: Shop; phone: string; session: string; own: string }> {
    const shop = await makeShop(), phone = digitsOf();
    const session = await makeSession(phone, shop.id);
    expect(await select(phone, session)).toBe(true);
    expect((await read(phone)).session?.id).toBe(session);
    return { shop, phone, session, own: await connect(shop) };
  }
  const ageConnect = (shop: Shop, by: string) =>
    q(`UPDATE own_number_audit SET created_at = created_at - $2::interval WHERE business_id = $1 AND action = 'connect'`, [shop.id, by]);
  const ageSession = (session: string, by: string) => q('UPDATE bot_sessions SET created_at = created_at - $2::interval WHERE id = $1', [session, by]);

  beforeAll(async () => { await q(`SELECT private.own_number_set_mode('everyone', 'test', 'test')`); });
  beforeEach(async () => {
    [CH, OTHER] = [await makeChannel(), await makeChannel()];
  });
  afterAll(async () => { await pool.end(); });

  describe('database', () => {
    it('has M430 exactly where it should', async () => {
      expect(await one(`SELECT to_regprocedure('public.transition_to_shared(uuid)') IS NOT NULL`)).toBe(env === 'staging');
    });
    it('the catalog delta is this one function, for this file, and matches this database', async () => {
      expect(DELTA.changes.map((c: { identity: string; operation: string }) => [c.identity, c.operation])).toEqual([[IDENTITY, 'modify']]);
      expect(DELTA.migration_sha256).toBe(createHash('sha256').update(MIGRATION).digest('hex'));
      expect(await one('SELECT digest FROM (' + CATALOG_QUERY + ') x WHERE identity = $1', [IDENTITY])).toBe(DELTA.changes[0].after_sha256);
    });
    it('only the body changed: owner, rights, security, search_path, volatility and the rest equal M493 in the release lock', async () => {
      const after = DELTA.changes[0].after;
      // M493, put back in this database, gives exactly the function the lock recorded.
      await tx(async c => {
        await c.query(ROLLBACK);
        const lock = JSON.parse(readFileSync(`scripts/release-v3/lock-catalog-${env}.json`, 'utf8')).objects;
        const [row] = await q<{ digest: string; value: Record<string, unknown> }>('SELECT digest, value FROM (' + CATALOG_QUERY + ') x WHERE identity = $1', [IDENTITY], c);
        expect(row.digest).toBe(lock[IDENTITY]);
        expect({ ...after, body_sha256: '' }).toEqual({ ...row.value, body_sha256: '' });
        expect(after.body_sha256).not.toBe(row.value.body_sha256);
      }, undefined, false);
    });
    it('every other function is untouched by the migration', async () => {
      const all = async (c: pg.PoolClient) => JSON.stringify(await q('SELECT identity, digest FROM (' + CATALOG_QUERY + ') x WHERE identity <> $1 ORDER BY 1', [IDENTITY], c));
      await tx(async c => {
        await c.query(ROLLBACK);
        const before = await all(c);
        await c.query(MIGRATION.replace(/^(BEGIN|COMMIT);$/gm, ''));
        expect(await all(c)).toBe(before);
      }, undefined, false);
    });
    it('refuses to run without M565', async () => {
      await tx(async c => {
        await c.query('ALTER TABLE own_number_audit RENAME TO own_number_audit_gone');
        await expect(c.query(MIGRATION.replace(/^(BEGIN|COMMIT);$/gm, ''))).rejects.toThrow(/M567 needs M565/);
      }, undefined, false);
    });
    it.each([
      ['anon can run it', 'GRANT EXECUTE ON FUNCTION public.get_shared_conversation(text,uuid) TO anon'],
      ['PUBLIC can run it', 'GRANT EXECUTE ON FUNCTION public.get_shared_conversation(text,uuid) TO PUBLIC'],
      ['service_role cannot run it', 'REVOKE EXECUTE ON FUNCTION public.get_shared_conversation(text,uuid) FROM service_role'],
    ])('its check stops the migration when %s', async (_n, change) => {
      await tx(async c => {
        await c.query(change);
        await expect(c.query(MIGRATION.replace(/^(BEGIN|COMMIT);$/gm, ''))).rejects.toThrow(/M567: EXECUTE/);
      }, undefined, false);
    });
    it.each(['anon', 'authenticated'])('%s cannot call it', async role => {
      await expect(tx(c => c.query('SELECT get_shared_conversation($1,$2)', ['x', CH]), role, false)).rejects.toThrow(/permission denied/);
    });
  });

  describe('a shop that never connected: the answer is M493 plus moved:false', () => {
    const cases: [string, (shop: Shop, phone: string, session: string) => Promise<unknown>][] = [
      ['bound chat', (_s, p, x) => select(p, x)],
      ['no binding', async () => undefined],
      ['ended session', async (_s, p, x) => { await select(p, x); await q('UPDATE bot_sessions SET is_active = false WHERE id = $1', [x]); }],
      ['expired session', async (_s, p, x) => { await select(p, x); await q(`UPDATE bot_sessions SET expires_at = now() - interval '1 minute' WHERE id = $1`, [x]); }],
      ['deleted session', async (_s, p, x) => { await select(p, x); await q('DELETE FROM bot_sessions WHERE id = $1', [x]); }],
      ['other number in the session', async (_s, p, x) => { await select(p, x); await q(`UPDATE bot_sessions SET session_data = $2 WHERE id = $1`, [x, JSON.stringify({ _inbound_channel_id: OTHER })]); }],
      ['shop not active', async (s, p, x) => { await select(p, x); await q(`UPDATE businesses SET status = 'suspended' WHERE id = $1`, [s.id]); }],
      ['shop on another shared number', async (s, p, x) => { await select(p, x); await q('UPDATE businesses SET assigned_channel_id = $2 WHERE id = $1', [s.id, OTHER]); }],
      ['open picker', async (_s, p, x) => { await select(p, x); await makeSession(p, null, { current_step: 'select_business_suggestion', session_data: JSON.stringify({ _inbound_channel_id: CH, _conversation_version: 1, suggestions: [] }) }); }],
      ['open STOP question', async (_s, p, x) => { await select(p, x); await makeSession(p, null, { current_step: 'select_business_suggestion', session_data: JSON.stringify({ _inbound_channel_id: CH, _conversation_version: 1, _pending_stop: true }) }); }],
      ['number not active', async (_s, p, x) => { await select(p, x); await q(`UPDATE whatsapp_channels SET connection_status = 'disconnected' WHERE id = $1`, [CH]); }],
    ];
    it.each(cases)('%s', async (_n, prepare) => {
      const shop = await makeShop(), phone = digitsOf(), session = await makeSession(phone, shop.id);
      await prepare(shop, phone, session);
      const now = await read(phone);
      const before = await tx(async c => {
        await c.query(OLD_FUNCTION.replace('public.get_shared_conversation', 'public.get_shared_conversation_493'));
        return one<Read>('SELECT get_shared_conversation_493($1,$2)', [phone, CH], c);
      }, undefined, false);
      expect(now.moved ?? false).toBe(false);
      expect({ ...now, moved: undefined }).toEqual({ ...before, moved: undefined });
    });
    it('a legacy shop off the shared number, with no connect record, gets no chat back', async () => {
      const shop = await makeShop(), phone = digitsOf(), session = await makeSession(phone, shop.id);
      await select(phone, session);
      await q(`UPDATE businesses SET wa_method = 'transfer' WHERE id = $1`, [shop.id]);
      expect(await read(phone)).toMatchObject({ session: null, moved: true, business_id: shop.id, version: 1 });
    });
  });

  it('a shop with no method recorded does not read as moved', async () => {
    const shop = await makeShop(), phone = digitsOf(), session = await makeSession(phone, shop.id);
    await select(phone, session);
    await q('UPDATE businesses SET wa_method = NULL, assigned_channel_id = NULL WHERE id = $1', [shop.id]);
    expect(await read(phone)).toMatchObject({ session: null, moved: false });
  });

  describe('after a connect', () => {
    it('the chat that was going on can finish', async () => {
      const { shop, phone, session } = await moved();
      expect(await read(phone)).toMatchObject({ session: { id: session, business_id: shop.id }, business_id: shop.id, version: 1, moved: true });
    });
    it('it stops 24 hours after the connect, to the second', async () => {
      const { shop, phone, session } = await moved();
      await ageSession(session, '25 hours');
      await ageConnect(shop, '23 hours 59 minutes 50 seconds');
      expect((await read(phone)).session?.id).toBe(session);
      await ageConnect(shop, '11 seconds');
      expect(await read(phone)).toMatchObject({ session: null, moved: true });
    });
    it('a longer session does not get more than 24 hours', async () => {
      const { shop, phone, session } = await moved();
      await q(`UPDATE bot_sessions SET expires_at = now() + interval '30 days' WHERE id = $1`, [session]);
      await ageSession(session, '2 days');
      await ageConnect(shop, '25 hours');
      expect((await read(phone)).session).toBeNull();
    });
    it('a session from after the connect is not returned, even if it is bound', async () => {
      const { shop, phone, session } = await moved();
      await q(`UPDATE bot_sessions SET created_at = (SELECT created_at FROM own_number_audit WHERE business_id = $2 AND action = 'connect') WHERE id = $1`, [session, shop.id]);
      expect((await read(phone)).session).toBeNull();
    });
    it('a session dated in the future is not returned', async () => {
      const { phone, session } = await moved();
      await q(`UPDATE bot_sessions SET created_at = 'infinity' WHERE id = $1`, [session]);
      expect((await read(phone)).session).toBeNull();
    });
    it('no new chat can be bound', async () => {
      const { shop, phone, session } = await moved();
      expect(await select(phone, session, 1)).toBe(false);
      const stranger = digitsOf();
      expect(await select(stranger, await makeSession(stranger, shop.id))).toBe(false);
      expect((await read(stranger)).session ?? null).toBeNull();
    });
    it('an unbound old session of the same customer and shop is not returned', async () => {
      const { phone } = await moved();
      await q('UPDATE bot_conversation_bindings SET session_id = NULL WHERE whatsapp_number = $1', [phone]);
      expect((await read(phone)).session).toBeNull();
    });
    it('another sender, and another shared number, get nothing', async () => {
      const { phone } = await moved();
      expect((await read(digitsOf())).session ?? null).toBeNull();
      expect((await read(phone, OTHER)).session ?? null).toBeNull();
    });
    it('a binding copied to another shared number gets nothing: the connect was made from this one', async () => {
      const { phone, session, shop } = await moved();
      await q('INSERT INTO bot_conversation_bindings VALUES ($1,$2,$3,$4,1)', [phone, OTHER, shop.id, session]);
      await q('UPDATE bot_sessions SET session_data = $2 WHERE id = $1', [session, JSON.stringify({ _inbound_channel_id: OTHER })]);
      expect((await read(phone, OTHER)).session).toBeNull();
      expect((await read(phone)).session).toBeNull(); // the session now belongs to the other number
    });
    it('a session moved to another shop is not returned', async () => {
      const { phone, session } = await moved();
      const other = await makeShop();
      await q('UPDATE bot_sessions SET business_id = $2 WHERE id = $1', [session, other.id]);
      expect((await read(phone)).session).toBeNull();
    });
    it('a session moved to another shop that connected too is not returned', async () => {
      const { phone, session } = await moved(), other = await moved();
      await q('UPDATE bot_sessions SET business_id = $2 WHERE id = $1', [session, other.shop.id]);
      expect((await read(phone)).session).toBeNull();
    });
    it('a bound session that belongs to another sender is not returned', async () => {
      const { phone } = await moved(), other = await moved();
      await q('UPDATE bot_conversation_bindings SET session_id = $2, business_id = $3 WHERE whatsapp_number = $1', [phone, other.session, other.shop.id]);
      expect((await read(phone)).session).toBeNull();
    });
    it('another shop\'s connect does not help: the binding shop must have connected', async () => {
      const { phone, session } = await moved();
      const other = await makeShop();
      await q('UPDATE bot_sessions SET business_id = $2 WHERE id = $1', [session, other.id]);
      await q('UPDATE bot_conversation_bindings SET business_id = $2 WHERE whatsapp_number = $1', [phone, other.id]);
      await q(`UPDATE businesses SET wa_method = 'transfer' WHERE id = $1`, [other.id]);
      expect(await read(phone)).toMatchObject({ session: null, moved: true });
    });
    it.each([
      ['ended', 'UPDATE bot_sessions SET is_active = false WHERE id = $1'],
      ['expired', `UPDATE bot_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`],
      ['with another number', `UPDATE bot_sessions SET session_data = '{"_inbound_channel_id":"00000000-0000-0000-0000-000000000001"}' WHERE id = $1`],
      ['with no number', `UPDATE bot_sessions SET session_data = '{}' WHERE id = $1`],
    ])('a session %s is not returned', async (_n, sql) => {
      const { phone, session } = await moved();
      await q(sql, [session]);
      expect((await read(phone)).session).toBeNull();
    });
    it.each([
      ['the shop is not active', `UPDATE businesses SET status = 'suspended' WHERE id = $1`],
      ['the shop uses another method', `UPDATE businesses SET wa_method = 'coexist' WHERE id = $1`],
      ['the connect record is another action', `UPDATE own_number_audit SET action = 'refresh' WHERE business_id = $1`],
      ['the connect record has no number', `UPDATE own_number_audit SET details = '{}' WHERE business_id = $1`],
    ])('nothing is returned when %s', async (_n, sql) => {
      const { shop, phone } = await moved();
      await q(sql, [shop.id]);
      expect((await read(phone)).session).toBeNull();
    });
    it.each(['is_active = false', `connection_status = 'disconnected'`])('nothing is returned when the shared number has %s', async change => {
      const { phone } = await moved();
      await q(`UPDATE whatsapp_channels SET ${change} WHERE id = $1`, [CH]);
      expect((await read(phone)).session ?? null).toBeNull();
    });
    it('the latest connect counts: an older one does not keep a later chat, a later one covers it', async () => {
      const { shop, phone, session } = await moved();
      // Connected two days ago from here, then again just now from the other shared number.
      await ageConnect(shop, '2 days');
      await ageSession(session, '3 days');
      expect((await read(phone)).session).toBeNull();
      const again = (from: string) => q(`INSERT INTO own_number_audit (action, business_id, actor, details) VALUES ('connect', $1, 'test', $2)`, [shop.id, JSON.stringify({ from_channel_id: from })]);
      await again(OTHER);
      expect((await read(phone)).session).toBeNull();
      await again(CH);
      expect((await read(phone)).session?.id).toBe(session);
    });
    it('back on the shared number, today\'s rule applies again', async () => {
      const { shop, phone, session } = await moved();
      await ageConnect(shop, '2 days');
      await q(`UPDATE businesses SET wa_method = 'shared', assigned_channel_id = $2, whatsapp_channel_id = NULL WHERE id = $1`, [shop.id, CH]);
      expect(await read(phone)).toMatchObject({ session: { id: session }, moved: false });
    });
    it('a customer who picked another shop since is in that chat', async () => {
      const { phone } = await moved();
      const other = await makeShop(), session = await makeSession(phone, other.id);
      expect(await select(phone, session, 1)).toBe(true);
      expect(await read(phone)).toMatchObject({ session: { id: session }, moved: false, version: 2 });
    });
    it('an open picker still comes first, and says the last shop has moved', async () => {
      const { phone } = await moved();
      const picker = await makeSession(phone, null, { current_step: 'directory_results', session_data: JSON.stringify({ _inbound_channel_id: CH, _conversation_version: 1 }) });
      expect(await read(phone)).toMatchObject({ session: { id: picker }, moved: true });
    });
    it('reading changes nothing', async () => {
      const { phone, shop } = await moved();
      const state = () => q(`SELECT (SELECT jsonb_agg(to_jsonb(s)) FROM bot_sessions s WHERE whatsapp_number = $1) a,
        (SELECT jsonb_agg(to_jsonb(b)) FROM bot_conversation_bindings b WHERE whatsapp_number = $1) b,
        (SELECT count(*) FROM own_number_audit WHERE business_id = $2) c`, [phone, shop.id]);
      const before = JSON.stringify(await state());
      await read(phone); await read(phone, OTHER);
      expect(JSON.stringify(await state())).toBe(before);
    });
  });

  it('rollback: the M493 answer comes back, and grants stay', async () => {
    const { phone } = await moved();
    await tx(async c => {
      await c.query(ROLLBACK);
      const row = await one<Read>('SELECT get_shared_conversation($1,$2)', [phone, CH], c);
      expect(row.session).toBeNull();
      expect('moved' in row).toBe(false);
      for (const [role, may] of [['anon', false], ['authenticated', false], ['service_role', true]] as const) {
        expect(await one(`SELECT has_function_privilege($1, 'public.get_shared_conversation(text,uuid)', 'EXECUTE')`, [role], c)).toBe(may);
      }
    }, undefined, false);
  });
});
