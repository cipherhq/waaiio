/**
 * M620 — notifications.read_at, the merchant's read state on the dashboard Notifications page.
 * Real PostgreSQL (the release oracle database, every migration applied). Runs against TEST_DATABASE_URL.
 *
 *   column      nullable timestamptz, no default; a new row is unread (NULL) whatever its delivery status
 *   status      the delivery enum is unchanged: 'read' was never a value (the old page's write failed)
 *   access      no new grant, column privilege, policy or trigger; owners still cannot UPDATE a row
 *               (marking read goes through the owner-checked route), and see only their own rows
 *   re-run      the exact file again adds nothing; rows already read keep read_at
 *   rollback    docs/ops rollback removes the column; the file then re-applies cleanly
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/620_notifications_read_at.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/620-notifications-read-at-rollback.sql', 'utf8');

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const errorOf = async (sql: string, args: unknown[] = []) => {
  try { await q(sql, args); } catch (e) { return (e as { code?: string }); }
  return null;
};

async function shop() {
  const owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m620.test`]);
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
    VALUES ($1, 'Mama Put', $2, $3, 'NG', '1 Test Road', 'T', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m620-${id}`, owner]);
  const [n] = await q(`INSERT INTO public.notifications (business_id, type, channel, status, body)
    VALUES ($1, 'payment', 'whatsapp', 'delivered', 'Payment received') RETURNING id`, [id]);
  return { id, owner, notificationId: n.id as string };
}

/** Runs `sql` as the signed-in owner (role authenticated, auth.uid() = owner), as the dashboard's browser client does. */
async function asOwner(owner: string, sql: string, args: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: owner, role: 'authenticated' })]);
    await c.query('SET LOCAL ROLE authenticated');
    const r = await c.query(sql, args);
    await c.query('COMMIT');
    return r;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

const shape = async () => q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'read_at'`);
const access = async () => (await q(`
  SELECT c.relacl::text AS acl, c.relrowsecurity AS rls,
    (SELECT json_agg(polname::text ORDER BY polname) FROM pg_policy WHERE polrelid = c.oid) AS policies,
    (SELECT json_agg(polname::text ORDER BY polname) FROM pg_policy WHERE polrelid = c.oid AND polcmd IN ('w', '*')) AS update_policies,
    (SELECT count(*)::int FROM pg_trigger WHERE tgrelid = c.oid AND NOT tgisinternal) AS triggers,
    (SELECT json_agg(attname::text) FROM pg_attribute WHERE attrelid = c.oid AND attacl IS NOT NULL) AS column_acls
  FROM pg_class c WHERE c.oid = 'public.notifications'::regclass`))[0];

let accessAfter: Record<string, unknown>;
beforeAll(async () => {
  // The oracle has the hosted RLS policies but not Supabase's default table grants (M415 gave service_role only);
  // give authenticated the ordinary hosted table grant when it has none (never a column grant), so RLS decides.
  const [r] = await q(`SELECT has_table_privilege('authenticated', 'public.notifications', 'UPDATE') AS has`);
  if (!r.has) await q('GRANT SELECT, INSERT, UPDATE, DELETE ON public.notifications TO authenticated');
  accessAfter = await access();
}, 60_000);
afterAll(async () => { await pool.end(); });

describe('M620 column', () => {
  it('read_at is a nullable timestamptz with no default', async () => {
    expect(await shape()).toEqual([{ column_name: 'read_at', data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null }]);
  });

  it('a new delivered notification is unread (read_at NULL); status keeps its delivery meaning', async () => {
    const s = await shop();
    expect(await q('SELECT status::text, read_at FROM public.notifications WHERE id = $1', [s.notificationId]))
      .toEqual([{ status: 'delivered', read_at: null }]);
  });

  it("the delivery enum has no 'read' value, so the old page's status = 'read' write could never land", async () => {
    const s = await shop();
    expect((await errorOf(`UPDATE public.notifications SET status = 'read' WHERE id = $1`, [s.notificationId]))?.code).toBe('22P02');
    expect((await q(`SELECT enum_range(NULL::notification_status)::text AS r`))[0].r).toBe('{queued,sent,delivered,failed}');
  });

  it('the route update (service role, scoped to the business, unread only) marks one row and keeps the first read_at', async () => {
    const a = await shop(), b = await shop();
    const mark = (biz: string, ids: string[]) => q(`UPDATE public.notifications SET read_at = now()
      WHERE business_id = $1 AND read_at IS NULL AND id = ANY($2::uuid[]) RETURNING id`, [biz, ids]);
    expect(await mark(a.id, [a.notificationId, b.notificationId])).toEqual([{ id: a.notificationId }]);
    const [first] = await q('SELECT read_at FROM public.notifications WHERE id = $1', [a.notificationId]);
    expect(first.read_at).not.toBeNull();
    expect(await mark(a.id, [a.notificationId])).toEqual([]);
    expect(await q('SELECT read_at FROM public.notifications WHERE id = $1', [a.notificationId])).toEqual([first]);
    expect(await q('SELECT read_at FROM public.notifications WHERE id = $1', [b.notificationId])).toEqual([{ read_at: null }]);
  });
});

describe('M620 access', () => {
  it('no column privilege; RLS on; no UPDATE policy; the owner and admin read policies are unchanged', () => {
    expect(accessAfter.column_acls).toBeNull();
    expect(accessAfter.rls).toBe(true);
    expect(accessAfter.update_policies).toBeNull();
    expect(accessAfter.policies).toEqual(expect.arrayContaining(['Owners view business notifications', 'admin_select_notifications']));
  });

  it("an owner reads read_at on their own rows only, and cannot set it directly on any row", async () => {
    const a = await shop(), b = await shop();
    const seen = await asOwner(a.owner, 'SELECT id, read_at FROM public.notifications WHERE id = ANY($1::uuid[])', [[a.notificationId, b.notificationId]]);
    expect(seen.rows).toEqual([{ id: a.notificationId, read_at: null }]);
    for (const id of [a.notificationId, b.notificationId]) {
      expect((await asOwner(a.owner, 'UPDATE public.notifications SET read_at = now() WHERE id = $1', [id])).rowCount).toBe(0);
    }
    expect(await q('SELECT read_at FROM public.notifications WHERE id = ANY($1::uuid[])', [[a.notificationId, b.notificationId]]))
      .toEqual([{ read_at: null }, { read_at: null }]);
  });
});

describe('M620 re-run and rollback', () => {
  it('the exact file again changes nothing; read_at already set is kept', async () => {
    const s = await shop();
    await q(`UPDATE public.notifications SET read_at = '2026-12-14T10:00:00Z' WHERE id = $1`, [s.notificationId]);
    const before = { shape: await shape(), access: await access() };
    await q(MIGRATION);
    expect({ shape: await shape(), access: await access() }).toEqual(before);
    expect((await q('SELECT read_at FROM public.notifications WHERE id = $1', [s.notificationId]))[0].read_at.toISOString())
      .toBe('2026-12-14T10:00:00.000Z');
  });

  it('the rollback removes the column; the file then re-applies to the same shape', async () => {
    const before = { shape: await shape(), access: await access() };
    await q(ROLLBACK);
    expect(await shape()).toEqual([]);
    await q(MIGRATION);
    expect({ shape: await shape(), access: await access() }).toEqual(before);
  });
});
