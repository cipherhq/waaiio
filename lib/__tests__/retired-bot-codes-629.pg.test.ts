/**
 * M629: Retired bot-code store and every-role trigger (requirements #1383 r7: S9, Q7 A, C4).
 * Real PostgreSQL (the release oracle database, every migration applied). Runs against TEST_DATABASE_URL.
 * FAILS, never skips, without it.
 *
 *   table        retired_bot_codes exists, RLS on, no policy
 *   C4           batch INSERT retires the current bot_code (idempotent)
 *   lock         bot_code cannot change when genuine_item_codes exist (every role, including service_role)
 *   retired      INSERT/UPDATE of businesses.bot_code to a retired code is blocked
 *   delete       retirement survives business deletion (ON DELETE SET NULL)
 *   re-run       the exact file again changes nothing
 */
import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/629_retired_bot_codes.sql', 'utf8');

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
afterAll(() => pool.end());

type Row = Record<string, unknown>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0])[0] as T;

async function as<T = Row>(role: string, sql: string, args: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    const r = await c.query(sql, args);
    await c.query('COMMIT');
    return r.rows as T[];
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
const svc = <T = Row>(sql: string, args: unknown[] = []) => as<T>('service_role', sql, args);

const outcome = async (p: Promise<unknown>) => {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
};

const hex = () => randomBytes(32).toString('hex');
const code = () => `M629-${randomUUID().slice(0, 8)}`.toUpperCase();

const created: string[] = [];

async function business(botCode: string) {
  const owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m629.test`]);
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, bot_code, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
    VALUES ($1, 'Test Shop', $2, $3, $4, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m629-${id}`, botCode, owner]);
  created.push(id);
  return id;
}
async function line(biz: string) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_product_lines (business_id, product_name, code_placement, flag_threshold)
    VALUES ($1, 'Sample Lager 60cl', 'hidden', 2) RETURNING id`, [biz]);
  return r.id;
}
async function batch(biz: string, lineId: string) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_upload_batches
    (business_id, product_line_id, source, status, total_rows, inserted_rows, cursor_row, completed_at)
    VALUES ($1, $2, 'generated', 'completed', 10, 10, 10, now()) RETURNING id`, [biz, lineId]);
  return r.id;
}
async function itemCode(biz: string, lineId: string, batchId: string) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_item_codes
    (business_id, product_line_id, batch_id, normalized_code_hash, encrypted_code, display_suffix)
    VALUES ($1, $2, $3, $4, 'v1:iv:tag:ciphertext', 'N2WF') RETURNING id`, [biz, lineId, batchId, hex()]);
  return r.id;
}

describe('M629 retired bot-code store (S9, C4)', () => {
  it('table exists, RLS on, no policy', async () => {
    const [c] = await q<{ rls: boolean; policies: number }>(`SELECT relrowsecurity AS rls,
      (SELECT count(*)::int FROM pg_policy WHERE polrelid = c.oid) AS policies
      FROM pg_class c WHERE oid = 'public.retired_bot_codes'::regclass`);
    expect(c.rls).toBe(true);
    expect(c.policies).toBe(0);
  });

  it('ON DELETE SET NULL foreign key', async () => {
    const [fk] = await q<{ ondelete: string }>(`SELECT confdeltype AS ondelete FROM pg_constraint
      WHERE conrelid = 'public.retired_bot_codes'::regclass AND contype = 'f'`);
    expect(fk.ondelete).toBe('n'); // 'n' = SET NULL
  });

  it('C4: batch INSERT retires the current bot_code (idempotent)', async () => {
    const c = code();
    const biz = await business(c);
    const lineId = await line(biz);

    const before = await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes WHERE bot_code = $1`, [c]);
    expect(before).toBe(0);

    await batch(biz, lineId);
    expect(await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes WHERE bot_code = $1`, [c])).toBe(1);

    // second batch: ON CONFLICT DO NOTHING
    await batch(biz, lineId);
    expect(await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes WHERE bot_code = $1`, [c])).toBe(1);
  });

  it('guard blocks bot_code change when item codes exist', async () => {
    const c = code();
    const biz = await business(c);
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    await itemCode(biz, lineId, batchId);

    const r = await outcome(q(`UPDATE public.businesses SET bot_code = $1 WHERE id = $2`, [`${c}-NEW`, biz]));
    expect(r).toBe('23514');
  });

  it('guard applies to service_role (unlike 508)', async () => {
    const c = code();
    const biz = await business(c);
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    await itemCode(biz, lineId, batchId);

    const r = await outcome(svc(`UPDATE public.businesses SET bot_code = $1 WHERE id = $2`, [`${c}-SVC`, biz]));
    expect(r).toBe('23514');
  });

  it('guard allows bot_code change when NO item codes exist', async () => {
    const c = code();
    const newC = code();
    const biz = await business(c);

    const r = await outcome(q(`UPDATE public.businesses SET bot_code = $1 WHERE id = $2`, [newC, biz]));
    expect(r).toBe('ok');
    expect(await one<string>(`SELECT bot_code FROM public.businesses WHERE id = $1`, [biz])).toBe(newC);
  });

  it('guard blocks INSERT of a retired bot_code', async () => {
    const c = code();
    await q(`INSERT INTO public.retired_bot_codes (bot_code) VALUES ($1) ON CONFLICT DO NOTHING`, [c]);

    const owner = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m629.test`]);
    const id = randomUUID();
    const r = await outcome(q(`INSERT INTO public.businesses (id, name, slug, bot_code, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
      VALUES ($1, 'New Shop', $2, $3, $4, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m629-${id}`, c, owner]));
    expect(r).toBe('23514');
  });

  it('guard blocks UPDATE to a retired bot_code', async () => {
    const c1 = code();
    const c2 = code();
    const biz = await business(c1);
    await q(`INSERT INTO public.retired_bot_codes (bot_code) VALUES ($1) ON CONFLICT DO NOTHING`, [c2]);

    const r = await outcome(q(`UPDATE public.businesses SET bot_code = $1 WHERE id = $2`, [c2, biz]));
    expect(r).toBe('23514');
  });

  it('retirement survives business deletion (ON DELETE SET NULL)', async () => {
    const c = code();
    const biz = await business(c);
    const lineId = await line(biz);
    await batch(biz, lineId);

    const [before] = await q<{ business_id: string | null }>(`SELECT business_id FROM public.retired_bot_codes WHERE bot_code = $1`, [c]);
    expect(before.business_id).toBe(biz);

    await q(`DELETE FROM public.businesses WHERE id = $1`, [biz]);
    created.splice(created.indexOf(biz), 1);

    const [after] = await q<{ business_id: string | null }>(`SELECT business_id FROM public.retired_bot_codes WHERE bot_code = $1`, [c]);
    expect(after.business_id).toBeNull();

    // new business cannot use the deleted business's code
    const owner = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m629.test`]);
    const id = randomUUID();
    const r = await outcome(q(`INSERT INTO public.businesses (id, name, slug, bot_code, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
      VALUES ($1, 'New Shop', $2, $3, $4, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m629-${id}`, c, owner]));
    expect(r).toBe('23514');
  });

  it('re-run: the migration file again changes nothing', async () => {
    const countBefore = await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes`);
    await q(MIGRATION);
    const countAfter = await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes`);
    expect(countAfter).toBe(countBefore);
  });
});
