/** Q23 reciprocal keyword exclusion on a full disposable PostgreSQL17 replay. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const databaseUrl = process.env.GENUINE_KEYWORD_652_TEST_DATABASE_URL;
if (!databaseUrl || !['localhost', '127.0.0.1'].includes(new URL(databaseUrl).hostname) ||
    new URL(databaseUrl).pathname !== '/waaiio_genuine_keyword_652_test') throw new Error('Dedicated disposable PG17 required');
const migration = readFileSync('supabase/migrations/652_genuine_verify_keyword_exclusion.sql', 'utf8');
const rollback = readFileSync('docs/ops/652-genuine-verify-keyword-exclusion-rollback.sql', 'utf8');
let db: Client;
const brands: { id: string; owner: string }[] = [];
const globalKeywords: string[] = [];
type Brand = { id: string; owner: string };
type Store = 'promo' | 'campaign' | 'flow' | 'bot';
const stores: Store[] = ['promo', 'campaign', 'flow', 'bot'];

async function brand(category = 'restaurant'): Promise<Brand> {
  const id = randomUUID(), owner = randomUUID();
  await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [owner, `${owner}@m652.test`]);
  await db.query(`INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,bot_code,category)
    VALUES($1,$2,'Verify M652',$1::uuid::text,'NG','Addr','City','15550000001','active',$3,$4)`, [id, owner, 'V' + id.replace(/-/g, '').slice(0, 18).toUpperCase(), category]);
  const result = { id, owner };
  brands.push(result);
  return result;
}
const grant = (b: Brand, c = db) => c.query("SELECT public.admin_grant_capability($1,'genuine_check',$2,'Q23 fixture')", [b.id, b.owner]);
const revoke = (b: Brand) => db.query("SELECT public.admin_revoke_capability($1,'genuine_check',$2,'Q23 fixture revoke')", [b.id, b.owner]);
const effective = async (b: Brand) => (await db.query('SELECT private.genuine_effective_keyword_652($1) AS r', [b.id])).rows[0].r;
async function keyword(store: Store, b: Brand, value = 'VERIFY', c = db) {
  const id = randomUUID();
  switch (store) {
    case 'promo':
      await c.query(`INSERT INTO public.promo_campaigns(id,business_id,name,status,code_entry_mode,accept_bare_codes,keyword,eligibility_mode)
        VALUES($1,$2,'Fixture','draft','keyword',false,$3,'none')`, [id, b.id, value]);
      break;
    case 'campaign':
      await c.query(`INSERT INTO public.keyword_campaigns(id,business_id,name,keyword,response_text,is_active)
        VALUES($1,$2,'Fixture',$3,'Reply',false)`, [id, b.id, value]);
      break;
    case 'flow':
      await c.query('INSERT INTO public.custom_flows(id,business_id,name,entry_keyword) VALUES($1,$2,$3,$4)', [id, b.id, 'Fixture', value]);
      break;
    case 'bot':
      await c.query(`INSERT INTO public.bot_keywords(id,business_id,keyword,scope,action_type,payload,is_active)
        VALUES($1,$2,$3,'business','reply','Reply',false)`, [id, b.id, value]);
      break;
  }
  return id;
}
async function scopedKeyword(scope: 'system' | 'category', category: string | null, value = 'VERIFY', c = db) {
  const id = randomUUID();
  await c.query('INSERT INTO public.bot_keywords(id,scope,category,keyword,action_type,payload,is_active) VALUES($1,$2,$3,$4,$5,$6,false)', [id, scope, category, value, 'reply', 'Reply']);
  globalKeywords.push(id);
  return id;
}
async function remove(store: Store, id: string) {
  const table = { promo: 'promo_campaigns', campaign: 'keyword_campaigns', flow: 'custom_flows', bot: 'bot_keywords' }[store];
  await db.query(`DELETE FROM public.${table} WHERE id=$1`, [id]);
}
async function roleQuery(role: 'service_role' | 'anon' | 'authenticated', sql: string, args: unknown[] = []) {
  await db.query('BEGIN');
  try { await db.query(`SET LOCAL ROLE ${role}`); const result = await db.query(sql, args); await db.query('COMMIT'); return result; }
  catch (error) { await db.query('ROLLBACK'); throw error; }
}
async function runSql(sql: string) {
  try { await db.query(sql); } catch (error) { await db.query('ROLLBACK'); throw error; }
}

beforeAll(async () => {
  db = new Client({ connectionString: databaseUrl }); await db.connect();
  expect((await db.query('SHOW server_version_num')).rows[0].server_version_num.startsWith('17')).toBe(true);
});
afterEach(async () => {
  for (const id of globalKeywords.splice(0)) await db.query('DELETE FROM public.bot_keywords WHERE id=$1', [id]);
  for (const b of brands.splice(0)) {
    await revoke(b);
    await db.query('DELETE FROM public.businesses WHERE id=$1', [b.id]);
    // Remove only the synthetic fixture's audit records in this disposable database.
    await db.query('DELETE FROM public.admin_audit_logs WHERE actor_id=$1', [b.owner]);
    await db.query('DELETE FROM auth.users WHERE id=$1', [b.owner]);
  }
});
afterAll(async () => { await db?.end(); });

describe('M652 exact reciprocal Verify keyword exclusion', () => {
  it.each(stores)('rejects effective grant while an existing %s keyword is present, then permits grant after removal', async (store) => {
    const b = await brand();
    const id = await keyword(store, b, store === 'flow' || store === 'promo' ? 'VERIFY' : 'vErIfY');
    await expect(grant(b)).rejects.toMatchObject({ code: '23514', message: 'verify_keyword_conflict' });
    expect(await effective(b)).toBe(false);
    expect((await db.query("SELECT count(*)::integer n FROM capability_overrides WHERE business_id=$1 AND capability='genuine_check'", [b.id])).rows[0].n).toBe(0);
    await remove(store, id);
    await grant(b);
    expect(await effective(b)).toBe(true);
  });

  it.each(stores)('refuses %s VERIFY keyword creation for a granted brand but preserves unrelated and other-tenant work', async (store) => {
    const b = await brand(), other = await brand(); await grant(b);
    await expect(keyword(store, b)).rejects.toMatchObject({ code: '23514' });
    await keyword(store, b, 'VERIFYING');
    await keyword(store, other);
    expect(await effective(b)).toBe(true);
    expect(await effective(other)).toBe(false);
  });

  it('guards system and category scopes in both directions and leaves nonmatching categories independent', async () => {
    const restaurant = await brand('restaurant'), salon = await brand('salon');
    await scopedKeyword('category', 'restaurant');
    await expect(grant(restaurant)).rejects.toMatchObject({ code: '23514' });
    await grant(salon);
    await expect(scopedKeyword('system', null)).rejects.toMatchObject({ code: '23514' });
    await expect(scopedKeyword('category', 'salon')).rejects.toMatchObject({ code: '23514' });
    await expect(db.query("UPDATE public.businesses SET category='restaurant' WHERE id=$1", [salon.id])).rejects.toMatchObject({ code: '23514' });
    await revoke(salon);
    await scopedKeyword('system', null, 'vErIfY');
    await expect(grant(salon)).rejects.toMatchObject({ code: '23514' });
  });

  it('guards both halves of direct configuration and override, including service writes', async () => {
    const b = await brand(), other = await brand(); await keyword('bot', b); await keyword('campaign', other);
    await roleQuery('service_role', "INSERT INTO public.business_capabilities(business_id,capability,is_enabled) VALUES($1,'genuine_check',true) ON CONFLICT(business_id,capability) DO UPDATE SET is_enabled=true", [b.id]);
    const overrideSql = "INSERT INTO public.capability_overrides(business_id,capability,granted_by) VALUES($1,'genuine_check',$2) ON CONFLICT(business_id,capability) DO UPDATE SET granted_by=EXCLUDED.granted_by";
    // The service role already lacks this raw table write; the new guard also
    // protects an otherwise authorized internal writer without widening grants.
    await expect(roleQuery('service_role', overrideSql, [b.id,b.owner])).rejects.toMatchObject({ code: '42501' });
    await expect(db.query(overrideSql, [b.id,b.owner])).rejects.toMatchObject({ code: '23514' });
    await db.query("INSERT INTO public.capability_overrides(business_id,capability,granted_by) VALUES($1,'genuine_check',$2) ON CONFLICT(business_id,capability) DO UPDATE SET granted_by=EXCLUDED.granted_by", [other.id,other.owner]);
    await expect(roleQuery('service_role', "INSERT INTO public.business_capabilities(business_id,capability,is_enabled) VALUES($1,'genuine_check',true) ON CONFLICT(business_id,capability) DO UPDATE SET is_enabled=true", [other.id])).rejects.toMatchObject({ code: '23514' });
    expect(await effective(b)).toBe(false); expect(await effective(other)).toBe(false);
  });

  it('guards updated keywords and moved scope and allows removal or revocation', async () => {
    const b = await brand(), other = await brand(); await grant(b);
    const campaign = await keyword('campaign', b, 'OTHER');
    await expect(db.query("UPDATE public.keyword_campaigns SET keyword='verify' WHERE id=$1", [campaign])).rejects.toMatchObject({ code: '23514' });
    const flow = await keyword('flow', other);
    await expect(db.query('UPDATE public.custom_flows SET business_id=$1 WHERE id=$2', [b.id, flow])).rejects.toMatchObject({ code: '23514' });
    const bot = await keyword('bot', other);
    await expect(db.query("UPDATE public.bot_keywords SET scope='system',business_id=NULL WHERE id=$1", [bot])).rejects.toMatchObject({ code: '23514' });
    await revoke(b);
    await db.query("UPDATE public.keyword_campaigns SET keyword='verify' WHERE id=$1", [campaign]);
    await expect(grant(b)).rejects.toMatchObject({ code: '23514' });
    await db.query("UPDATE public.keyword_campaigns SET keyword='OTHER' WHERE id=$1", [campaign]);
    await grant(b);
  });

  it.each(['grant-first', 'keyword-first'] as const)('serializes competing grant and keyword writes: %s', async (order) => {
    const b = await brand(); const c = new Client({ connectionString: databaseUrl }); await c.connect();
    try {
      await c.query('BEGIN');
      if (order === 'grant-first') {
        await grant(b,c);
        await expect(keyword('bot', b)).rejects.toMatchObject({ code: '40001' });
        await c.query('COMMIT');
        await expect(keyword('bot', b)).rejects.toMatchObject({ code: '23514' });
        expect(await effective(b)).toBe(true);
      } else {
        await keyword('bot', b, 'VERIFY', c);
        // The keyword's FK holds KEY SHARE on the brand. Grant first waits
        // on the existing brand lock, then sees the committed conflicting row.
        const waitingPid = (await db.query('SELECT pg_backend_pid() pid')).rows[0].pid;
        const rejection = expect(grant(b)).rejects.toMatchObject({ code: '23514' });
        const pid = (await c.query('SELECT pg_backend_pid() pid')).rows[0].pid;
        let blocked = false;
        for (let attempt=0; attempt<100 && !blocked; attempt++) {
          const result = await c.query('SELECT $1::integer=ANY(pg_blocking_pids($2::integer)) AS blocked', [pid, waitingPid]);
          blocked = result.rows[0].blocked;
          if (!blocked) await new Promise(resolve => setTimeout(resolve,10));
        }
        await c.query('COMMIT');
        await rejection;
        expect(blocked).toBe(true);
        expect(await effective(b)).toBe(false);
      }
    } finally { await c.query('ROLLBACK'); await c.end(); }
  });

  it('serializes a category transition against activation and a category keyword writer', async () => {
    const b = await brand('salon'); await scopedKeyword('category', 'restaurant');
    const c = new Client({ connectionString: databaseUrl }); await c.connect();
    try {
      await c.query('BEGIN');
      await c.query("UPDATE public.businesses SET category='restaurant' WHERE id=$1", [b.id]);
      // A different business write contends with the exact category-change gate.
      // Direct config avoids waiting on b's already locked business row.
      const other = await brand('salon');
      await expect(grant(other)).rejects.toMatchObject({ code: '40001' });
      await c.query('COMMIT');
      await expect(grant(b)).rejects.toMatchObject({ code: '23514' });
      await grant(other);
      expect(await effective(other)).toBe(true);
    } finally { await c.query('ROLLBACK'); await c.end(); }
  });

  it('locks only relevant keyword/capability changes, rejects nonfresh isolation, and exposes no trigger callable grants', async () => {
    const b = await brand();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      await keyword('bot', b, 'UNRELATED');
      await expect(keyword('bot', b)).rejects.toMatchObject({ code: '25001' });
    } finally { await db.query('ROLLBACK'); }
    const funcs = (await db.query(`SELECT p.oid::regprocedure::text signature, p.prosecdef,
      has_function_privilege('service_role',p.oid,'EXECUTE') svc, has_function_privilege('authenticated',p.oid,'EXECUTE') auth,
      has_function_privilege('anon',p.oid,'EXECUTE') anon FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='private' AND (p.proname LIKE 'genuine%keyword%652' OR p.proname LIKE 'trg_genuine_keyword_%652')`)).rows;
    expect(funcs).toHaveLength(9);
    for (const f of funcs) expect(f).toMatchObject({ prosecdef: true, svc: false, auth: false, anon: false });
    await expect(roleQuery('service_role', 'SELECT private.genuine_keyword_lock_652()')).rejects.toMatchObject({ code: '42501' });
  });

  it('rollback refuses an effective grant and restores the predecessor only when pristine', async () => {
    const b = await brand(); await grant(b);
    await expect(runSql(rollback)).rejects.toThrow('M652 rollback requires disabled and ungranted Verify');
    await revoke(b);
    await expect(runSql(readFileSync('docs/ops/649-genuine-rollout-maintenance-rollback.sql','utf8'))).rejects.toThrow('remove M652 first');
    await runSql(rollback);
    try {
      await keyword('bot', b); await grant(b);
      await expect(runSql(migration)).rejects.toThrow('Existing Verify keyword conflict requires review');
      await revoke(b);
      await db.query("DELETE FROM public.bot_keywords WHERE business_id=$1 AND upper(keyword)='VERIFY'", [b.id]);
      await runSql(migration);
      expect(await effective(b)).toBe(false);
    } catch (error) {
      // Preserve the isolated test schema for useful failure diagnostics.
      throw error;
    }
  });

  async function rolloutFixture() {
    const actor = randomUUID();
    await db.query("INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES($1,$2,'{\"role\":\"admin\"}'::jsonb)", [actor, `${actor}@m652.test`]);
    return actor;
  }
  const setRollout = (client: Client, enabled: boolean, actor: string) =>
    client.query('SELECT private.genuine_set_rollout_649($1,$2,$3) AS r', [enabled, actor, 'M652 disposable lifecycle race']);
  const enabled = async () => (await db.query('SELECT enabled FROM private.genuine_rollout_state_649 WHERE singleton')).rows[0].enabled;
  const installed = async () => (await db.query("SELECT to_regprocedure('private.genuine_keyword_lock_652()') IS NOT NULL AS installed")).rows[0].installed;
  async function waitBlocked(holder: Client, waitingPid: number, holderPid: number) {
    for (let i = 0; i < 200; i++) {
      if ((await holder.query('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [waitingPid, holderPid])).rows[0].blocked) return true;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return false;
  }
  async function restoreLifecycle(actor: string) {
    await db.query('ROLLBACK');
    await setRollout(db, false, actor);
    if (!(await installed())) await runSql(migration);
    await db.query('DELETE FROM auth.users WHERE id=$1', [actor]);
  }
  const lifecycles = [
    { operation: 'install', sql: migration, before: false, rejection: 'M652 requires disabled Verify rollout' },
    { operation: 'rollback', sql: rollback, before: true, rejection: 'M652 rollback requires disabled and ungranted Verify' },
  ];

  it('pending M649 setter wins, and both lifecycle operations wait then reject committed enablement', async () => {
    const actor = await rolloutFixture();
    const setter = new Client({ connectionString: databaseUrl }); await setter.connect();
    try {
      const setterPid = (await setter.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      const lifecyclePid = (await db.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      for (const lifecycle of lifecycles) {
        if (!lifecycle.before) await runSql(rollback);
        expect(await installed()).toBe(lifecycle.before);
        expect(await enabled()).toBe(false);
        await setter.query('BEGIN');
        expect((await setRollout(setter, true, actor)).rows[0].r.enabled).toBe(true);
        // The real lifecycle statement must wait on the pending singleton writer.
        const rejection = expect(runSql(lifecycle.sql)).rejects.toThrow(lifecycle.rejection);
        const blocked = await waitBlocked(setter, lifecyclePid, setterPid);
        const domainLocks = await setter.query(`SELECT count(*)::integer AS n FROM pg_locks WHERE pid=$1 AND granted
          AND mode='ShareRowExclusiveLock' AND relation=ANY(ARRAY['public.businesses'::regclass,'public.business_capabilities'::regclass,
            'public.capability_overrides'::regclass,'public.promo_campaigns'::regclass,'public.keyword_campaigns'::regclass,
            'public.custom_flows'::regclass,'public.bot_keywords'::regclass])`, [lifecyclePid]);
        await setter.query('COMMIT');
        await rejection;
        expect(blocked, lifecycle.operation).toBe(true);
        expect(domainLocks.rows[0].n, lifecycle.operation).toBe(0);
        expect(await installed(), lifecycle.operation).toBe(lifecycle.before);
        expect(await enabled()).toBe(true);
        await setRollout(db, false, actor);
        if (!lifecycle.before) await runSql(migration);
      }
    } finally {
      await setter.query('ROLLBACK'); await setter.end();
      await restoreLifecycle(actor);
    }
  });

  it('both lifecycle operations win their singleton lock and competing M649 setter waits through commit', async () => {
    const actor = await rolloutFixture();
    const lifecycleClient = new Client({ connectionString: databaseUrl }); await lifecycleClient.connect();
    try {
      const lifecyclePid = (await lifecycleClient.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      const setterPid = (await db.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      for (const lifecycle of lifecycles) {
        if (!lifecycle.before) await runSql(rollback);
        expect(await installed()).toBe(lifecycle.before);
        const held = lifecycle.sql.replace(/\nCOMMIT;\s*$/, '');
        expect(held).not.toBe(lifecycle.sql);
        await lifecycleClient.query(held);
        expect((await lifecycleClient.query("SELECT to_regprocedure('private.genuine_keyword_lock_652()') IS NOT NULL AS installed")).rows[0].installed).toBe(!lifecycle.before);
        const setting = setRollout(db, true, actor);
        const blocked = await waitBlocked(lifecycleClient, setterPid, lifecyclePid);
        await lifecycleClient.query('COMMIT');
        expect((await setting).rows[0].r.enabled).toBe(true);
        expect(blocked, lifecycle.operation).toBe(true);
        expect(await installed(), lifecycle.operation).toBe(!lifecycle.before);
        await setRollout(db, false, actor);
        if (lifecycle.before) await runSql(migration);
      }
    } finally {
      await lifecycleClient.query('ROLLBACK'); await lifecycleClient.end();
      await restoreLifecycle(actor);
    }
  });
});
