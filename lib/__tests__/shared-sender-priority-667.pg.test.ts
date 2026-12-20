/** M667 ranked assignment and leave on fully migrated disposable PostgreSQL. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.SHARED_PRIORITY_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname)
    || new URL(url).pathname !== '/waaiio_shared_priority_667_test') {
  throw new Error('Dedicated disposable PostgreSQL required for M667');
}
const pool = new pg.Pool({ connectionString: url });
const MIGRATION = readFileSync('supabase/migrations/667_shared_sender_priority.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const ROLLBACK = readFileSync('docs/ops/667-shared-sender-priority-rollback.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const signatures = ['public.assign_first_shared_channel(uuid)', 'private.own_number_shared_target(text)'];
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
async function asRole(role: 'service_role' | 'anon' | 'authenticated', sql: string, args: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    const result = await c.query(sql, args);
    await c.query('COMMIT');
    return result.rows;
  } catch (error) { await c.query('ROLLBACK'); throw error; } finally { c.release(); }
}
const service = (sql: string, args: unknown[] = []) => asRole('service_role', sql, args);
const assign = async (id: string) => (await service('SELECT public.assign_first_shared_channel($1) result', [id]))[0].result;
const target = async (country: string) => (await q('SELECT private.own_number_shared_target($1) id', [country]))[0].id;
const pointer = async (id: string) => (await q('SELECT assigned_channel_id,whatsapp_channel_id,wa_method FROM businesses WHERE id=$1', [id]))[0];
let serial = 0;
const digits = () => `23466${String(Date.now()).slice(-6)}${String(serial++).padStart(3,'0')}`;
async function channel(country = 'NG', extra: Record<string, unknown> = {}) {
  const fields = { id: randomUUID(), country_code: country, channel_type: 'shared', provider: 'meta_cloud',
    phone_number: `+${digits()}`, phone_number_id: `667${digits()}`, waba_id: '66701', connection_method: 'shared',
    connection_status: 'active', is_active: true, ...extra };
  const keys = Object.keys(fields);
  await q(`INSERT INTO whatsapp_channels (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i+1}`).join(',')})`, Object.values(fields));
  return fields.id;
}
async function shop(country = 'NG', extra: Record<string, unknown> = {}) {
  const id = randomUUID(), owner = randomUUID(), email = `${owner}@example.test`, session = randomUUID();
  await q('INSERT INTO auth.users (id,email) VALUES ($1,$2)', [owner,email]);
  await q('INSERT INTO auth.sessions (id,user_id) VALUES ($1,$2)', [session,owner]);
  const fields = { id, owner_id: owner, name: 'M667 shop', slug: `m667-${id}`, country_code: country,
    address: 'Test', city: 'Test', neighborhood: 'Test', phone: `+${digits()}`, status: 'active', wa_method: 'shared', ...extra };
  const keys = Object.keys(fields);
  await q(`INSERT INTO businesses (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i+1}`).join(',')})`, Object.values(fields));
  return { id, owner, email, session };
}
async function ranked() {
  // Legacy was created first and has the smaller UUID. Priority, not either, wins.
  const legacy = await channel('NG',{ id:`00000000-0000-4000-8000-${digits().slice(-12)}`, created_at:'2020-01-01' });
  const primary = await channel('NG',{ id:`ffffffff-ffff-4fff-8fff-${digits().slice(-12)}`, created_at:'2025-01-01',shared_routing_priority:0 });
  return { legacy, primary };
}
function functionState(c: pg.Pool | pg.PoolClient) {
  return c.query(`SELECT oid::regprocedure::text signature, encode(sha256(convert_to(prosrc,'UTF8')),'hex') body,
    md5(pg_get_functiondef(oid)) definition, proowner::regrole::text owner, proconfig, prosecdef, proacl::text acl, provolatile
    FROM pg_proc WHERE oid IN ($1::regprocedure,$2::regprocedure) ORDER BY oid::regprocedure::text`,signatures).then(r=>r.rows);
}
beforeAll(async () => {
  await q('CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY,user_id uuid NOT NULL)');
});
beforeEach(async () => {
  // Dedicated disposable database only. Keep all existing pointers and rows; retire test choices between cases.
  await q("UPDATE public.whatsapp_channels SET is_active=false WHERE channel_type='shared'");
});
afterAll(async () => { await pool.end(); });

describe('M667 schema and exact authority', () => {
  it('preserves M449 access, default rank, current exact contract, and absence of production M430 functions', async () => {
    expect((await q(`SELECT data_type,is_nullable,column_default FROM information_schema.columns
      WHERE table_schema='public' AND table_name='whatsapp_channels' AND column_name='shared_routing_priority'`))[0])
      .toEqual({ data_type:'smallint', is_nullable:'NO', column_default:'100' });
    const actual = await functionState(pool);
    expect(actual).toEqual([
      {signature:'assign_first_shared_channel(uuid)',body:'7e2c07cc4a6b2146d73a43a3e635e1ad725064c4f2243da647bbcb11c0b75f13',definition:'cf9fcd39899121ac85f6255ac9f2a08a',owner:'postgres',proconfig:['search_path=public, pg_temp'],prosecdef:true,acl:'{postgres=X/postgres,service_role=X/postgres}',provolatile:'v'},
      {signature:'private.own_number_shared_target(text)',body:'f8b5a24da851690a680ca603fd964fb7249ab52bc03db75c555f0a7b8d0ccfe6',definition:'4b9d9afb06c1411c64e9d694028bff60',owner:'postgres',proconfig:['search_path=""'],prosecdef:false,acl:'{postgres=X/postgres}',provolatile:'v'},
    ]);
    const rows=await q(`SELECT rolname,has_column_privilege(rolname,'public.whatsapp_channels','shared_routing_priority','SELECT') can_read,
      has_column_privilege(rolname,'public.whatsapp_channels','shared_routing_priority','INSERT') can_insert,
      has_column_privilege(rolname,'public.whatsapp_channels','shared_routing_priority','UPDATE') can_write,
      has_function_privilege(rolname,$1,'EXECUTE') assign,has_function_privilege(rolname,$2,'EXECUTE') target
      FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') ORDER BY rolname`,signatures);
    expect(rows).toEqual([
      {rolname:'anon',can_read:false,can_insert:false,can_write:false,assign:false,target:false},
      {rolname:'authenticated',can_read:false,can_insert:false,can_write:false,assign:false,target:false},
      {rolname:'service_role',can_read:true,can_insert:true,can_write:true,assign:true,target:false},
    ]);
    expect(await q(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname IN ('allocate_shared_channel','reassign_shared_channel')`)).toEqual([]);
    const defaultId = await channel();
    expect((await q('SELECT shared_routing_priority FROM whatsapp_channels WHERE id=$1',[defaultId]))[0].shared_routing_priority).toBe(100);
    await expect(q('UPDATE whatsapp_channels SET shared_routing_priority=-1 WHERE id=$1',[defaultId])).rejects.toThrow(/shared_routing_priority_nonnegative_667/);
    await expect(asRole('authenticated','UPDATE whatsapp_channels SET shared_routing_priority=0 WHERE id=$1',[defaultId])).rejects.toThrow(/permission denied/);
    await expect(service('SELECT private.own_number_shared_target($1)',['NG'])).rejects.toThrow(/permission denied/);
  });
  it('rollback and reapply exactly restore both authorities and metadata before rank configuration', async () => {
    const c=await pool.connect();
    try {
      await c.query('BEGIN');
      const before=await functionState(c);
      await c.query(ROLLBACK);
      expect((await functionState(c)).map(r=>r.body)).toEqual(['8165bc587e2330a66a02886b6022b8c82d4877f9c3a3f40b4f1fede994f6d2da','4b1e91379ba7a236b7f058c406e14c5b87a06722512173ad750d3d8d6d8ae957']);
      expect((await c.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='whatsapp_channels' AND column_name='shared_routing_priority'`)).rows).toEqual([]);
      await c.query(MIGRATION);
      expect(await functionState(c)).toEqual(before);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
  it('refuses rollback after configured rank is present', async () => {
    await channel('NG',{shared_routing_priority:0});
    const c=await pool.connect();
    try { await c.query('BEGIN'); await expect(c.query(ROLLBACK)).rejects.toThrow(/requires unconfigured shared priorities/); }
    finally { await c.query('ROLLBACK'); c.release(); }
  });
});

describe('ranked assignment and leave target', () => {
  it('selects lower rank despite larger UUID and later creation, leaves existing assignment unchanged', async () => {
    const { primary, legacy }=await ranked();
    const unbound=await shop(), existing=await shop('NG',{assigned_channel_id:legacy});
    expect(await assign(unbound.id)).toEqual({allocated:true,idempotent:false,channel_id:primary,channel_country:'NG',fallback_used:false});
    expect(await assign(existing.id)).toEqual({allocated:true,idempotent:true,channel_id:legacy});
    expect((await pointer(existing.id)).assigned_channel_id).toBe(legacy);
    expect(await target('NG')).toBe(primary);
  });
  it('keeps UUID tie-break for equal ranks even when creation order is reversed', async () => {
    const larger=await channel('NG',{ id:`ffffffff-ffff-4fff-8fff-${digits().slice(-12)}`, created_at:'2020-01-01' });
    const smaller=await channel('NG',{ id:`00000000-0000-4000-8000-${digits().slice(-12)}`, created_at:'2025-01-01' });
    expect(larger>smaller).toBe(true);
    expect((await assign((await shop()).id)).channel_id).toBe(smaller);
    expect(await target('NG')).toBe(smaller);
  });
  it.each([
    ['inactive',{is_active:false}], ['pending',{connection_status:'pending'}], ['wrong provider (necessarily inactive)',{provider:'gupshup',is_active:false}],
    ['missing phone ID',{phone_number_id:null}], ['malformed phone ID',{phone_number_id:'bad-id'}],
    ['invalid WABA',{waba_id:'0'}], ['malformed phone',{phone_number:'+123'}],
  ])('falls back to legacy when the primary is %s', async (_why, fields) => {
    const legacy=await channel();
    if (_why === 'wrong provider (necessarily inactive)') {
      await expect(channel('NG',{shared_routing_priority:0,provider:'gupshup'})).rejects.toThrow(/chk_active_provider_meta/);
    }
    await channel('NG',{shared_routing_priority:0,...fields});
    expect((await assign((await shop()).id)).channel_id).toBe(legacy);
    expect(await target('NG')).toBe(legacy);
  });
  it('fails closed when neither shared number is usable and does not substitute another country or dedicated number', async () => {
    await channel('NG',{is_active:false}); await channel('NG',{connection_status:'pending',shared_routing_priority:0});
    await channel('US',{shared_routing_priority:0}); const owner=await shop();
    await channel('NG',{channel_type:'dedicated',business_id:owner.id,connection_method:'transfer',shared_routing_priority:0});
    const unbound=await shop();
    expect(await assign(unbound.id)).toEqual({allocated:false,reason:'no_shared_channel_for_country'});
    expect(await target('NG')).toBeNull();
    expect((await pointer(unbound.id)).assigned_channel_id).toBeNull();
  });
  it('keeps exact Ghana country priority ahead of all NG ranks, otherwise uses primary then legacy', async () => {
    const { primary, legacy }=await ranked(); const gh=await channel('GH');
    expect((await assign((await shop('GH')).id)).channel_id).toBe(gh); expect(await target('GH')).toBe(gh);
    await q('UPDATE whatsapp_channels SET is_active=false WHERE id=$1',[gh]);
    expect(await assign((await shop('GH')).id)).toMatchObject({channel_id:primary,channel_country:'NG',fallback_used:true}); expect(await target('GH')).toBe(primary);
    await q('UPDATE whatsapp_channels SET is_active=false WHERE id=$1',[primary]);
    expect((await assign((await shop('GH')).id)).channel_id).toBe(legacy); expect(await target('GH')).toBe(legacy);
  });
  it('preserves dedicated and non-shared admission and serializes simultaneous repeated assignment', async () => {
    const {primary}=await ranked(); const transfer=await shop('NG',{wa_method:'transfer'}), owned=await shop();
    await channel('NG',{channel_type:'dedicated',business_id:owned.id,connection_method:'transfer'});
    expect(await assign(transfer.id)).toEqual({allocated:false,reason:'not_shared_method'});
    expect(await assign(owned.id)).toEqual({allocated:false,reason:'has_dedicated_channel'});
    const unbound=await shop(); const results=await Promise.all([assign(unbound.id),assign(unbound.id)]);
    expect(results.map(r=>r.channel_id)).toEqual([primary,primary]); expect(results.map(r=>r.idempotent).sort()).toEqual([false,true]);
    expect(await assign(unbound.id)).toEqual({allocated:true,idempotent:true,channel_id:primary});
  });
  it('runs real authorized M596 leave to the ranked primary while invalid consent cannot retire the own number', async () => {
    const {primary,legacy}=await ranked(); const b=await shop('NG',{assigned_channel_id:legacy});
    await q("SELECT private.own_number_set_mode('everyone','m667','m667')");
    await service('SELECT own_number_notice_prove($1,$2,\'code\',gen_random_uuid())',[b.owner,b.email]);
    const phone=digits(); const [a]=await service("SELECT own_number_start_attempt($1,$2,$3,$4,$5,'enc:key',now()+interval '60 days','enc:pin','Shop') id",[b.id,b.owner,`+${phone}`,`667${digits()}`,'66799']);
    await q("UPDATE whatsapp_channel_candidates SET status='ready' WHERE id=$1",[a.id]);
    const [c]=await service('SELECT own_number_connect($1,$2,$3) result',[a.id,b.id,b.owner]); const own=c.result.channel_id;
    const step=randomUUID();
    await expect(service('SELECT own_number_leave($1,$2,$3,$4,$5)',[b.id,b.owner,b.session,own,step])).rejects.toThrow(/own_number:/);
    expect((await pointer(b.id)).whatsapp_channel_id).toBe(own);
    expect((await q('SELECT is_active FROM whatsapp_channels WHERE id=$1',[own]))[0].is_active).toBe(true);
    const valid=randomUUID(); const hash='ab'.repeat(32);
    await service('SELECT own_number_step_up_start($1,$2,$3,$4,$5,$6,$7)',[valid,b.owner,b.session,b.id,'leave',own,hash]);
    await service('SELECT own_number_step_up_sent($1,$2)',[valid,b.owner]);
    await service('SELECT own_number_step_up_confirm($1,$2,$3,$4,$5,$6)',[valid,b.owner,b.session,b.id,hash,'ab'.repeat(16)]);
    const [left]=await service('SELECT own_number_leave($1,$2,$3,$4,$5) result',[b.id,b.owner,b.session,own,valid]);
    expect(left.result).toMatchObject({ok:true,shared_channel_id:primary});
    expect(await pointer(b.id)).toMatchObject({assigned_channel_id:primary,whatsapp_channel_id:null,wa_method:'shared'});
    expect((await q('SELECT is_active FROM whatsapp_channels WHERE id=$1',[own]))[0].is_active).toBe(false);
    expect(await q('SELECT channel_id FROM own_number_retirements WHERE channel_id=$1',[own])).toEqual([{channel_id:own}]);
  });
});
