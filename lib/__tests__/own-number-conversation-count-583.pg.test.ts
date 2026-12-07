/**
 * M583 own-number conversation count on real PostgreSQL 17 (a clone of the catalog oracle's database:
 * every migration replayed). Own-number S4 part C, acceptance AC6.
 *
 *   final state   column integer NOT NULL DEFAULT 0; increment_message_usage is the only overload,
 *                 SECURITY DEFINER, search_path '', returns void, EXECUTE for service_role only
 *                 private.own_number_in_use (DEFINER, search_path '') and public.svc_own_number_in_use
 *                 (INVOKER wrapper) are STABLE and EXECUTE for service_role only
 *   counting      the database decides "own number" at counting time from the shop's live row:
 *                 own counts; shared, waaiio_hosted, null method, no key, blank key, another shop's row,
 *                 inactive row and retired row do not; a shop that leaves mid-month keeps its own count.
 *                 svc_own_number_in_use (the limit check's question) gives the counter's answer in every case
 *   old app       the calls and reads the app made before part C work unchanged on the new schema
 *   convergence   the file applies again with the same result; the drift guard accepts the M081 + M193
 *                 definition and refuses any other; the rollback file restores M081 + M193
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M583 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/583_own_number_conversation_count.sql'), 'utf8');
const ROLLBACK = readFileSync(join(process.cwd(), 'docs/ops/583-own-number-conversation-count-rollback.sql'), 'utf8')
  .replace(/^(BEGIN|COMMIT);$/gm, '');
const MIGRATION_IN_TX = MIGRATION.replace(/^(BEGIN|COMMIT);$/gm, '');
const FN = 'public.increment_message_usage(uuid, text, boolean)';
const RULE = 'private.own_number_in_use(uuid)';
const SVC = 'public.svc_own_number_in_use(uuid)';
// The M081 function exactly as M081 wrote it, then M193's ALTER: the definition the drift guard must accept.
const M081 = readFileSync(join(process.cwd(), 'supabase/migrations/081_conversation_usage.sql'), 'utf8');
const M081_FN = M081.slice(M081.indexOf('CREATE OR REPLACE FUNCTION increment_message_usage('),
  M081.indexOf('$$ LANGUAGE plpgsql SECURITY DEFINER;') + '$$ LANGUAGE plpgsql SECURITY DEFINER;'.length)
  + `\nALTER FUNCTION public.increment_message_usage(uuid, text, boolean) SET search_path = public;`;

let pool: pg.Pool;
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = [], c: pg.Pool | pg.PoolClient = pool) =>
  (await c.query(sql, args)).rows as T[];

let serial = 0;
const digits = () => `23490${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`;

/** Count as the app does: service_role, named arguments (PostgREST rpc). */
async function count(shop: string, isNew = true, direction = 'inbound') {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    await c.query('SELECT public.increment_message_usage(p_business_id => $1, p_direction => $2, p_is_new_conversation => $3)', [shop, direction, isNew]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
/** The limit check's question, asked as the app asks it: service_role, svc_own_number_in_use. */
async function inUse(shop: string): Promise<boolean> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query('SELECT public.svc_own_number_in_use(p_business_id => $1) AS v', [shop]);
    await c.query('COMMIT');
    return rows[0].v;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
async function usage(shop: string) {
  const [row] = await q<{ total: number; own: number; inbound: number; outbound: number; template: number }>(
    `SELECT conversation_count AS total, own_number_conversation_count AS own, inbound_count AS inbound,
            outbound_count AS outbound, template_count AS template
       FROM public.conversation_usage WHERE business_id = $1 AND month_key = to_char(now(), 'YYYY-MM')`, [shop]);
  return row ?? null;
}

let SHARED = '';
async function channel(over: Record<string, unknown> = {}): Promise<string> {
  const d = digits();
  const row: Record<string, unknown> = { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: d,
    phone_number_id: `pid-${d}`, waba_id: 'waba', connection_method: 'embedded_signup', meta_access_token: 'enc:own-key', ...over };
  const keys = Object.keys(row);
  const [{ id }] = await q<{ id: string }>(`INSERT INTO public.whatsapp_channels (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
  return id;
}
async function shop(over: Record<string, unknown> = {}): Promise<string> {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m583.test`]);
  const row: Record<string, unknown> = { id, name: 'm583', slug: `m583-${id}`, owner_id: owner, country_code: 'NG', address: '1 Test',
    city: 'T', neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'shared', assigned_channel_id: SHARED, ...over };
  const keys = Object.keys(row);
  await q(`INSERT INTO public.businesses (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  return id;
}
/** A shop pointed at its own row; `channelOver` changes that row, `shopOver` the shop. */
async function ownShop(channelOver: Record<string, unknown> = {}, shopOver: Record<string, unknown> = {}) {
  const id = await shop({ wa_method: 'transfer', assigned_channel_id: null });
  const ch = await channel({ business_id: id, ...channelOver });
  await q('UPDATE public.businesses SET assigned_channel_id = $2, whatsapp_channel_id = $2 WHERE id = $1', [id, ch]);
  if (Object.keys(shopOver).length) {
    const keys = Object.keys(shopOver);
    await q(`UPDATE public.businesses SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...Object.values(shopOver)]);
  }
  return { id, ch };
}

async function functionState() {
  const [fn] = await q<{ definer: boolean; config: string[] | null; result: string; overloads: number; acl: string }>(
    `SELECT p.prosecdef AS definer, p.proconfig AS config, pg_get_function_result(p.oid) AS result,
            (SELECT count(*)::int FROM pg_proc x JOIN pg_namespace n ON n.oid = x.pronamespace
              WHERE n.nspname = 'public' AND x.proname = 'increment_message_usage') AS overloads,
            (SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type, ' '
                      ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END COLLATE "C")
               FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS acl
       FROM pg_proc p WHERE p.oid = $1::regprocedure`, [FN]);
  return fn;
}
async function ruleState(sig: string) {
  const [fn] = await q<{ definer: boolean; config: string[] | null; volatility: string; result: string; acl: string }>(
    `SELECT p.prosecdef AS definer, p.proconfig AS config, p.provolatile::text AS volatility, pg_get_function_result(p.oid) AS result,
            (SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type, ' '
                      ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END COLLATE "C")
               FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS acl
       FROM pg_proc p WHERE p.oid = $1::regprocedure`, [sig]);
  return fn;
}
async function columnState() {
  const [col] = await q<{ type: string; notnull: boolean; dflt: string | null }>(
    `SELECT format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull, pg_get_expr(d.adbin, d.adrelid) AS dflt
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'public.conversation_usage'::regclass AND a.attname = 'own_number_conversation_count' AND NOT a.attisdropped`);
  return col ?? null;
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 4 });
  SHARED = await channel({ channel_type: 'shared', connection_method: 'shared', meta_access_token: null });
});
afterAll(async () => { await pool?.end(); });

describe('M583 final state', () => {
  it('own_number_conversation_count is integer NOT NULL DEFAULT 0', async () => {
    expect(await columnState()).toEqual({ type: 'integer', notnull: true, dflt: '0' });
  });

  it('increment_message_usage: one overload, SECURITY DEFINER, search_path \'\', void, EXECUTE for service_role only', async () => {
    expect(await functionState()).toEqual({ definer: true, config: ['search_path=""'], result: 'void', overloads: 1, acl: 'service_role:EXECUTE' });
  });

  it('private.own_number_in_use: STABLE, SECURITY DEFINER, search_path \'\', boolean, EXECUTE for service_role only', async () => {
    expect(await ruleState(RULE)).toEqual({ definer: true, config: ['search_path=""'], volatility: 's', result: 'boolean', acl: 'service_role:EXECUTE' });
  });

  it('public.svc_own_number_in_use: STABLE, SECURITY INVOKER, search_path public, pg_temp, EXECUTE for service_role only', async () => {
    expect(await ruleState(SVC)).toEqual({ definer: false, config: ['search_path=public, pg_temp'], volatility: 's', result: 'boolean', acl: 'service_role:EXECUTE' });
  });

  it('anon and authenticated cannot ask the own-number rule, directly or through the wrapper', async () => {
    const { id } = await ownShop();
    for (const role of ['anon', 'authenticated']) {
      for (const sql of ['SELECT public.svc_own_number_in_use($1)', 'SELECT private.own_number_in_use($1)']) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SET LOCAL ROLE ${role}`);
          await expect(c.query(sql, [id])).rejects.toMatchObject({ code: '42501' });
        } finally { await c.query('ROLLBACK'); c.release(); }
      }
    }
    expect(await inUse(id)).toBe(true);
  });

  it('anon and authenticated cannot call it; service_role can', async () => {
    const id = await shop();
    for (const role of ['anon', 'authenticated']) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE ${role}`);
        await expect(c.query('SELECT public.increment_message_usage($1, \'inbound\', true)', [id])).rejects.toMatchObject({ code: '42501' });
      } finally { await c.query('ROLLBACK'); c.release(); }
    }
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 1, own: 0 });
  });
});

describe('M583 counting: decided from the shop\'s live row', () => {
  it('own number (dedicated, embedded_signup, own key, same shop, phone id): total and own both count', async () => {
    const { id } = await ownShop();
    await count(id);
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 2, own: 2, inbound: 2 });
    expect(await inUse(id)).toBe(true);
  });

  it('own number through whatsapp_channel_id alone (assigned pointer empty): own counts', async () => {
    const { id } = await ownShop({}, { assigned_channel_id: null });
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 1, own: 1 });
    expect(await inUse(id)).toBe(true);
  });

  it('a message that is not a new conversation changes no conversation count', async () => {
    const { id } = await ownShop();
    await count(id, false, 'outbound');
    await count(id, false, 'template');
    expect(await usage(id)).toMatchObject({ total: 0, own: 0, outbound: 1, template: 1 });
  });

  it('shared shop: total counts, own does not', async () => {
    const id = await shop();
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 1, own: 0 });
    expect(await inUse(id)).toBe(false);
  });

  const notOwn: Array<[string, Record<string, unknown>, Record<string, unknown>?]> = [
    ['waaiio_hosted row', { connection_method: 'waaiio_hosted' }],
    ['null method row', { connection_method: null }],
    ['transfer method row', { connection_method: 'transfer' }],
    ['own row without a key', { meta_access_token: null }],
    ['own row with a blank key', { meta_access_token: '   ' }],
    ['own row without a phone id', { phone_number_id: null }],
    ['inactive own row', { is_active: false }],
  ];
  it.each(notOwn)('not own: %s', async (_name, channelOver) => {
    const { id } = await ownShop(channelOver);
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 1, own: 0 });
    expect(await inUse(id)).toBe(false);
  });

  it('not own: the pointer names another shop\'s own row', async () => {
    const other = await ownShop();
    const id = await shop({ wa_method: 'transfer', assigned_channel_id: other.ch, whatsapp_channel_id: other.ch });
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 1, own: 0 });
    expect(await inUse(id)).toBe(false);
    await count(other.id);
    expect(await usage(other.id)).toMatchObject({ total: 1, own: 1 });
    expect(await inUse(other.id)).toBe(true);
  });

  it('not own: a retired own row, even while the pointer, key and active flag remain', async () => {
    const { id, ch } = await ownShop();
    await q(`INSERT INTO public.own_number_retirements (channel_id, business_id, reason, digits, phone_number_id)
             SELECT id, business_id, 'own_number_leave', phone_number, phone_number_id FROM public.whatsapp_channels WHERE id = $1`, [ch]);
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 1, own: 0 });
  });

  it('active own row with a retirement record: the limit check gets "no" (blocked), and the counter agrees', async () => {
    const { id, ch } = await ownShop();
    expect(await inUse(id)).toBe(true);
    await q(`INSERT INTO public.own_number_retirements (channel_id, business_id, reason, digits, phone_number_id)
             SELECT id, business_id, 'own_number_leave', phone_number, phone_number_id FROM public.whatsapp_channels WHERE id = $1`, [ch]);
    const [row] = await q<{ is_active: boolean; pointer: string }>(
      `SELECT c.is_active, b.assigned_channel_id AS pointer FROM public.whatsapp_channels c JOIN public.businesses b ON b.id = c.business_id WHERE c.id = $1`, [ch]);
    expect(row).toEqual({ is_active: true, pointer: ch });
    expect(await inUse(id)).toBe(false);
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 1, own: 0 });
  });

  it('wa_method alone does not decide: transfer shop pointed at a shared row is not own', async () => {
    const id = await shop({ wa_method: 'transfer', assigned_channel_id: SHARED });
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 1, own: 0 });
    expect(await inUse(id)).toBe(false);
  });

  it('a shop that leaves mid-month keeps its own count, and only later conversations count toward the limit', async () => {
    const { id, ch } = await ownShop();
    await count(id); await count(id); await count(id);
    expect(await usage(id)).toMatchObject({ total: 3, own: 3 });
    // Leave (r5 6.3): the row is retired, the shop goes back to the shared number.
    await q(`INSERT INTO public.own_number_retirements (channel_id, business_id, reason, digits, phone_number_id)
             SELECT id, business_id, 'own_number_leave', phone_number, phone_number_id FROM public.whatsapp_channels WHERE id = $1`, [ch]);
    await q(`UPDATE public.businesses SET wa_method = 'shared', assigned_channel_id = $2, whatsapp_channel_id = NULL WHERE id = $1`, [id, SHARED]);
    await count(id); await count(id);
    expect(await inUse(id)).toBe(false);
    const u = await usage(id);
    expect(u).toMatchObject({ total: 5, own: 3 });
    expect(u!.total - u!.own).toBe(2);
  });

  it('a shop that connects mid-month: earlier shared conversations stay counted toward the limit', async () => {
    const id = await shop();
    await count(id);
    const ch = await channel({ business_id: id });
    await q(`UPDATE public.businesses SET wa_method = 'transfer', assigned_channel_id = $2, whatsapp_channel_id = $2 WHERE id = $1`, [id, ch]);
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 2, own: 1 });
  });
});

describe('M583 and the app from before part C', () => {
  it('the old positional call with the default argument still works', async () => {
    const id = await shop();
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE service_role');
      await c.query(`SELECT public.increment_message_usage($1, 'inbound')`, [id]);
      await c.query(`SELECT public.increment_message_usage($1::uuid, 'outbound'::text, true)`, [id]);
      await c.query('COMMIT');
    } finally { c.release(); }
    expect(await usage(id)).toMatchObject({ total: 1, own: 0, inbound: 1, outbound: 1 });
  });

  it('the old reads (guard, billing, usage and admin pages) return the same columns as before', async () => {
    const id = await shop();
    await count(id);
    const rows = await q(`SELECT conversation_count FROM public.conversation_usage WHERE business_id = $1`, [id]);
    expect(rows).toEqual([{ conversation_count: 1 }]);
    const wide = await q(`SELECT month_key, conversation_count, inbound_count, outbound_count, template_count, last_message_at
                            FROM public.conversation_usage WHERE business_id = $1`, [id]);
    expect(wide[0]).toMatchObject({ conversation_count: 1, inbound_count: 1, outbound_count: 0, template_count: 0 });
  });

  it('an insert that does not name the new column gets 0', async () => {
    const id = await shop();
    await q(`INSERT INTO public.conversation_usage (business_id, month_key, conversation_count) VALUES ($1, '2001-01', 7)`, [id]);
    const [row] = await q(`SELECT own_number_conversation_count AS own FROM public.conversation_usage WHERE business_id = $1 AND month_key = '2001-01'`, [id]);
    expect(row).toEqual({ own: 0 });
  });
});

describe('M583 convergence and rollback', () => {
  it('applying the file again changes nothing and keeps the counts', async () => {
    const { id } = await ownShop();
    await count(id);
    const state = async () => ({ fn: await functionState(), rule: await ruleState(RULE), svc: await ruleState(SVC), col: await columnState(), usage: await usage(id) });
    const before = await state();
    await q(MIGRATION);
    await q(MIGRATION);
    expect(await state()).toEqual(before);
    await count(id);
    expect(await usage(id)).toMatchObject({ total: 2, own: 2 });
  });

  it('drift guard: accepts the M081 + M193 definition and replaces it', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(M081_FN);
      const [before] = (await c.query(`SELECT proconfig AS config, prosrc LIKE '%M583%' AS m583 FROM pg_proc WHERE oid = $1::regprocedure`, [FN])).rows;
      expect(before).toEqual({ config: ['search_path=public'], m583: false });
      await c.query(MIGRATION_IN_TX);
      const [after] = (await c.query(`SELECT proconfig AS config, prosrc LIKE '%M583 begin%' AS m583 FROM pg_proc WHERE oid = $1::regprocedure`, [FN])).rows;
      expect(after).toEqual({ config: ['search_path=""'], m583: true });
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('drift guard: any other definition stops the file with "source drift" and changes nothing', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`CREATE OR REPLACE FUNCTION public.increment_message_usage(p_business_id uuid, p_direction text, p_is_new_conversation boolean DEFAULT false)
                     RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$ BEGIN NULL; END $f$`);
      await expect(c.query(MIGRATION_IN_TX)).rejects.toThrow(/M583 increment_message_usage source drift/);
    } finally { await c.query('ROLLBACK'); c.release(); }
    expect(await functionState()).toMatchObject({ config: ['search_path=""'] });
  });

  it('the rollback file restores the M081 body with search_path public and the same ACL, and drops the column', async () => {
    const id = await shop();
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(ROLLBACK);
      const [fn] = (await c.query(`SELECT prosecdef AS definer, proconfig AS config, prosrc LIKE '%M583%' AS m583 FROM pg_proc WHERE oid = $1::regprocedure`, [FN])).rows;
      expect(fn).toEqual({ definer: true, config: ['search_path=public'], m583: false });
      const { rows: col } = await c.query(`SELECT 1 FROM pg_attribute WHERE attrelid = 'public.conversation_usage'::regclass AND attname = 'own_number_conversation_count' AND NOT attisdropped`);
      expect(col).toEqual([]);
      const { rows: rule } = await c.query(`SELECT to_regprocedure($1) AS rule, to_regprocedure($2) AS svc`, [RULE, SVC]);
      expect(rule).toEqual([{ rule: null, svc: null }]);
      await c.query('SET LOCAL ROLE service_role');
      await c.query(`SELECT public.increment_message_usage($1, 'inbound', true)`, [id]);
      await c.query('RESET ROLE'); // service_role has no table read; check the row as the owner
      const { rows } = await c.query(`SELECT conversation_count FROM public.conversation_usage WHERE business_id = $1`, [id]);
      expect(rows).toEqual([{ conversation_count: 1 }]);
    } finally { await c.query('ROLLBACK'); c.release(); }
    expect(await functionState()).toMatchObject({ config: ['search_path=""'] });
    expect(await ruleState(SVC)).toMatchObject({ acl: 'service_role:EXECUTE' });
  });
});
