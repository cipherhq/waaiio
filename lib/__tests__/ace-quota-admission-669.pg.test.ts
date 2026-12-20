/** M669 atomic monthly Ace admission, on the full migration-replayed PG17 catalog. */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.ACE_QUOTA_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname)
    || new URL(url).pathname !== '/waaiio_ace_quota_669_test') {
  throw new Error('Dedicated disposable PostgreSQL required for M669');
}
const pool = new pg.Pool({ connectionString: url });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const rpc = 'SELECT public.consume_ace_setup_request($1,$2) AS count';
const month = "to_char(now() AT TIME ZONE 'UTC','YYYY-MM')";
let serial = 0;

async function shop() {
  const id = randomUUID(), owner = randomUUID();
  await q('INSERT INTO auth.users (id,email) VALUES ($1,$2)', [owner, `${owner}@example.test`]);
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, country_code, address, city, neighborhood, phone, status)
    VALUES ($1,$2,'M669 shop',$3,'NG','Test','Test','Test',$4,'pending')`,
  [id, owner, `m669-${id}`, `+234669${Date.now().toString().slice(-5)}${String(serial++).padStart(3,'0')}`]);
  return { id, owner };
}

async function asRole(role: 'service_role' | 'anon' | 'authenticated', sql: string, args: unknown[]) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    const result = await client.query(sql, args);
    await client.query('COMMIT');
    return result.rows;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}
const consume = async (id: string, limit: number) => (await asRole('service_role', rpc, [id, limit]))[0].count;
const current = async (id: string) => (await q(`SELECT ace_setup_count, voice_transcription_count, translation_count, ai_fallback_count,
  intent_calls, translate_calls, detect_lang_calls, total_tokens FROM public.ai_usage WHERE business_id=$1 AND month_key=${month}`, [id]))[0];

async function seed(id: string, count: number | null) {
  await q(`INSERT INTO public.ai_usage (business_id,month_key,ace_setup_count,voice_transcription_count,translation_count,
      ai_fallback_count,intent_calls,translate_calls,detect_lang_calls,total_tokens)
    VALUES ($1,${month},$2,7,8,9,10,11,12,13)`, [id,count]);
}

beforeAll(async () => {
  // Historical hosted grants are excluded from the canonical oracle replay.
  // Both staging and production already grant service_role SELECT/INSERT/UPDATE
  // on ai_usage, verified read-only for all columns required by this RPC.
  // Reproduce that existing prerequisite on this disposable clone only. M669
  // changes no table ACL and the release preflight checks the live grants.
  await q('GRANT SELECT, INSERT, UPDATE ON public.ai_usage TO service_role');
});
afterAll(async () => { await pool.end(); });

describe('M669 atomic Ace setup admission', () => {
  it('is service-role only, security invoker, and pins the search path', async () => {
    const rows = await q(`SELECT prosecdef, proconfig, proowner::regrole::text AS owner,
      has_function_privilege('service_role',oid,'EXECUTE') AS service,
      has_function_privilege('anon',oid,'EXECUTE') AS anon,
      has_function_privilege('authenticated',oid,'EXECUTE') AS authenticated
      FROM pg_proc WHERE oid='public.consume_ace_setup_request(uuid,integer)'::regprocedure`);
    expect(rows).toEqual([{prosecdef:false,proconfig:['search_path=""'],owner:'postgres',service:true,anon:false,authenticated:false}]);
    const { id } = await shop();
    await expect(asRole('anon', rpc, [id,3])).rejects.toThrow(/permission denied/);
    await expect(asRole('authenticated', rpc, [id,3])).rejects.toThrow(/permission denied/);
    expect(await current(id)).toBeUndefined();
  });

  it('rejects invalid cap, null business, and missing business without writing rows', async () => {
    const { id } = await shop();
    for (const args of [[id,null],[id,0],[id,4],[id,-2],[null,3]]) {
      await expect(asRole('service_role',rpc,args)).rejects.toThrow(/Invalid Ace setup admission/);
    }
    await expect(consume(randomUUID(),3)).rejects.toThrow(/foreign key/);
    expect(await current(id)).toBeUndefined();
  });

  it('creates one current-month row on first admission and leaves other counters at defaults', async () => {
    const { id } = await shop();
    expect(await consume(id,3)).toBe(1);
    expect(await current(id)).toEqual({ace_setup_count:1,voice_transcription_count:0,translation_count:0,ai_fallback_count:0,intent_calls:0,translate_calls:0,detect_lang_calls:0,total_tokens:0});
  });

  it('six concurrent free attempts against the absent row admit exactly three', async () => {
    const { id } = await shop();
    const results = await Promise.all(Array.from({length:6},()=> consume(id,3)));
    expect(results.filter(n => n !== null).sort()).toEqual([1,2,3]);
    expect(results.filter(n => n === null)).toHaveLength(3);
    expect((await current(id)).ace_setup_count).toBe(3);
  });

  it('four concurrent growth attempts at 19 admit only the final slot', async () => {
    const { id } = await shop();
    await seed(id,19);
    const results = await Promise.all(Array.from({length:4},()=>consume(id,20)));
    expect(results.filter(n => n !== null)).toEqual([20]);
    expect(results.filter(n => n === null)).toHaveLength(3);
    expect((await current(id)).ace_setup_count).toBe(20);
    expect(await consume(id,20)).toBeNull();
  });

  it('unlimited concurrent requests all count even past the finite tier cap', async () => {
    const { id } = await shop();
    await seed(id,30);
    const results = await Promise.all(Array.from({length:5},()=>consume(id,-1)));
    expect(results.sort()).toEqual([31,32,33,34,35]);
    expect((await current(id)).ace_setup_count).toBe(35);
  });

  it('coalesces a nullable legacy counter without changing existing non-Ace counters', async () => {
    const { id } = await shop();
    await seed(id,null);
    expect(await consume(id,3)).toBe(1);
    expect(await current(id)).toEqual({ace_setup_count:1,voice_transcription_count:7,translation_count:8,ai_fallback_count:9,intent_calls:10,translate_calls:11,detect_lang_calls:12,total_tokens:13});
  });

  it('does not borrow the prior month allowance or modify its row', async () => {
    const { id } = await shop();
    await q(`INSERT INTO public.ai_usage (business_id,month_key,ace_setup_count)
      VALUES ($1,to_char((now() AT TIME ZONE 'UTC') - interval '1 month','YYYY-MM'),3)`, [id]);
    expect(await consume(id,3)).toBe(1);
    expect(await q('SELECT ace_setup_count FROM public.ai_usage WHERE business_id=$1 ORDER BY month_key',[id])).toEqual([{ace_setup_count:3},{ace_setup_count:1}]);
  });

  it('each business has independent capacity', async () => {
    const a = await shop(), b = await shop();
    await seed(a.id,3);
    expect(await consume(a.id,3)).toBeNull();
    expect(await consume(b.id,3)).toBe(1);
    expect((await current(a.id)).ace_setup_count).toBe(3);
    expect((await current(b.id)).ace_setup_count).toBe(1);
  });

  it('RLS denies direct browser mutation even with production-shaped table grants', async () => {
    const { id, owner } = await shop();
    await seed(id,2);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Simulate broader historical table grants inside this rolled-back test only.
      await client.query('GRANT SELECT, INSERT, UPDATE ON public.ai_usage TO authenticated, anon');
      await client.query('SET LOCAL ROLE authenticated');
      await client.query("SELECT set_config('request.jwt.claims',$1,true),set_config('request.jwt.claim.sub',$2,true)",
        [JSON.stringify({sub:owner,role:'authenticated',aal:'aal1'}),owner]);
      const updated = await client.query('UPDATE public.ai_usage SET ace_setup_count=0 WHERE business_id=$1',[id]);
      expect(updated.rowCount).toBe(0);
      await expect(client.query(`INSERT INTO public.ai_usage(business_id,month_key,ace_setup_count) VALUES ($1,'2000-01',0)`, [id])).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('GRANT SELECT, INSERT, UPDATE ON public.ai_usage TO anon');
      await client.query('SET LOCAL ROLE anon');
      await client.query('SAVEPOINT denied_update');
      try {
        const anonymousUpdate = await client.query('UPDATE public.ai_usage SET ace_setup_count=0 WHERE business_id=$1',[id]);
        expect(anonymousUpdate.rowCount).toBe(0);
      } catch (error) {
        // Historic RLS policy dependencies may independently deny anon sooner.
        expect(error).toMatchObject({ code: '42501' });
        await client.query('ROLLBACK TO SAVEPOINT denied_update');
      }
      await expect(client.query(`INSERT INTO public.ai_usage(business_id,month_key,ace_setup_count) VALUES ($1,'2000-01',0)`, [id])).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
    } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
    expect((await current(id)).ace_setup_count).toBe(2);
  });
});
