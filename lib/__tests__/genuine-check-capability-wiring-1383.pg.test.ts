/** #1383 PR5: existing M300/M301 authority, full-replayed disposable PostgreSQL17. */
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';

const url=process.env.VERIFY_CAPABILITY_WIRING_TEST_DATABASE_URL;
if(!url)throw new Error('VERIFY_CAPABILITY_WIRING_TEST_DATABASE_URL is required');
const parsed=new URL(url);
if(!['127.0.0.1','localhost'].includes(parsed.hostname)||parsed.pathname!=='/waaiio_verify_capability_wiring_test')throw new Error('Dedicated local full replay database required');
let db:Client;
const rows=async(sql:string,args:unknown[]=[],conn=db)=>(await conn.query(sql,args)).rows;
const one=async(sql:string,args:unknown[]=[],conn=db)=>(await rows(sql,args,conn))[0];
async function asRole<T>(conn:Client,role:'service_role'|'anon'|'authenticated',run:()=>Promise<T>):Promise<T>{
  await conn.query(`SET ROLE ${role}`);
  try{return await run();}finally{await conn.query('RESET ROLE');}
}
async function profile(){
  const id=randomUUID();await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[id,`${id}@verify-1383.test`]);
  await rows('INSERT INTO public.profiles(id,email) VALUES($1,$2) ON CONFLICT DO NOTHING',[id,`${id}@verify-1383.test`]);return id;
}
async function business(withPublic=false){
  const owner=await profile(),id=randomUUID(),actor=await profile();
  await rows("INSERT INTO businesses(id,owner_id,name,slug,address,city,phone,country_code,status,category,subscription_tier,timezone) VALUES($1,$2,'Verify fixture',$1::uuid::text,'Test Road','City','+2348011111111','NG','active','church','growth','Africa/Lagos')",[id,owner]);
  if(withPublic)await rows("INSERT INTO business_capabilities(business_id,capability,is_enabled,sort_order) VALUES($1,'chat',true,1)",[id]);
  return {id,actor};
}
const grantSql="SELECT public.admin_grant_capability($1,'genuine_check',$2,$3) r";
const revokeSql="SELECT public.admin_revoke_capability($1,'genuine_check',$2,$3) r";
const configSql="SELECT public.configure_business_capabilities($1,$2,$3,'growth',NULL,'active',$4,$5) r";
const grant=(shop:{id:string;actor:string},conn=db)=>asRole(conn,'service_role',()=>one(grantSql,[shop.id,shop.actor,'Brand rights checked in disposable fixture'],conn));
const revoke=(shop:{id:string;actor:string},conn=db)=>asRole(conn,'service_role',()=>one(revokeSql,[shop.id,shop.actor,'Contract ended in fixture'],conn));
const config=(id:string,desired:string[],sort:number[],selected:string[],overrides:string[],conn=db)=>asRole(conn,'service_role',()=>one(configSql,[id,desired,sort,selected,overrides],conn));
const state=async(id:string)=>({selected:await rows('SELECT capability::text AS capability,is_enabled,sort_order FROM business_capabilities WHERE business_id=$1 ORDER BY capability::text',[id]),overrides:await rows('SELECT capability::text AS capability,granted_by,reason FROM capability_overrides WHERE business_id=$1 ORDER BY capability::text',[id])});

describe('Verify managed capability SQL authority (#1383 PR5, full PG17 replay)',()=>{
  beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();const version=Number((await one('SHOW server_version_num')).server_version_num);expect(version).toBeGreaterThanOrEqual(170000);expect(version).toBeLessThan(180000);});
  afterAll(async()=>{await db?.end();});

  it('browser roles cannot execute grant/revoke/configure or mutate the capability authorities',async()=>{
    const s=await business(true);
    for(const role of ['anon','authenticated'] as const){
      await expect(asRole(db,role,()=>one(grantSql,[s.id,s.actor,'forbidden']))).rejects.toThrow(/permission denied/);
      await expect(asRole(db,role,()=>one(revokeSql,[s.id,s.actor,'forbidden']))).rejects.toThrow(/permission denied/);
      await expect(asRole(db,role,()=>one(configSql,[s.id,['genuine_check'],[0],['chat'],[]]))).rejects.toThrow(/permission denied/);
      await expect(asRole(db,role,()=>rows("INSERT INTO business_capabilities(business_id,capability,is_enabled) VALUES($1,'genuine_check',true)",[s.id]))).rejects.toThrow(/permission denied/);
      await expect(asRole(db,role,()=>rows("INSERT INTO capability_overrides(business_id,capability,granted_by) VALUES($1,'genuine_check',$2)",[s.id,s.actor]))).rejects.toThrow(/permission denied/);
    }
    await expect(asRole(db,'service_role',()=>rows("INSERT INTO capability_overrides(business_id,capability,granted_by) VALUES($1,'genuine_check',$2)",[s.id,s.actor]))).rejects.toThrow(/permission denied/);
    expect((await state(s.id)).selected).toEqual([{capability:'chat',is_enabled:true,sort_order:1}]);
  });

  it('existing service-only grant/revoke write row and override atomically with the real actor and reason',async()=>{
    const s=await business();const other=await business(true);
    expect(await state(s.id)).toEqual({selected:[],overrides:[]});const otherBefore=await state(other.id);
    expect((await grant(s)).r).toMatchObject({success:true,action:'grant',capability:'genuine_check'});
    const active=await state(s.id);
    expect(active.selected).toEqual([{capability:'genuine_check',is_enabled:true,sort_order:0}]);
    expect(active.overrides).toEqual([{capability:'genuine_check',granted_by:s.actor,reason:'Brand rights checked in disposable fixture'}]);
    expect((await revoke(s)).r).toMatchObject({success:true,action:'revoke',capability:'genuine_check'});
    expect(await state(s.id)).toEqual({selected:[{capability:'genuine_check',is_enabled:false,sort_order:0}],overrides:[]});
    expect(await state(other.id)).toEqual(otherBefore);
    const audit=await rows("SELECT action,actor_id,details FROM admin_audit_logs WHERE entity_id=$1 AND action IN ('grant_capability','revoke_capability') ORDER BY action",[s.id]);
    expect(audit).toEqual([{action:'grant_capability',actor_id:s.actor,details:{capability:'genuine_check',reason:'Brand rights checked in disposable fixture'}},{action:'revoke_capability',actor_id:s.actor,details:{capability:'genuine_check',reason:'Contract ended in fixture'}}]);
  });

  it('a full selected/override snapshot public configuration preserves a real managed grant and its order',async()=>{
    const s=await business(true);await grant(s);
    const before=await state(s.id);
    await config(s.id,['ordering','genuine_check'],[1,0],['chat','genuine_check'],['genuine_check']);
    const after=await state(s.id);
    expect(after.selected).toEqual([{capability:'chat',is_enabled:false,sort_order:1},{capability:'genuine_check',is_enabled:true,sort_order:0},{capability:'ordering',is_enabled:true,sort_order:1}]);
    expect(after.overrides).toEqual(before.overrides);
  });

  it.each(['grant','revoke'] as const)('a two-connection stale merchant configure cannot overwrite a concurrent admin %s',async action=>{
    const s=await business(true);if(action==='revoke')await grant(s);
    const selected=action==='grant'?['chat']:['chat','genuine_check'];const overrides=action==='grant'?[]:['genuine_check'];
    const desired=action==='grant'?['ordering']:['ordering','genuine_check'];const sort=action==='grant'?[0]:[1,0];
    const peer=new Client({connectionString:url});await peer.connect();
    try{
      await db.query('BEGIN; SET LOCAL ROLE service_role');
      await db.query(action==='grant'?grantSql:revokeSql,[s.id,s.actor,'Concurrent admin fixture']);
      await db.query('RESET ROLE');
      const { pid }=await one('SELECT pg_backend_pid() pid',[],peer);
      await peer.query('SET ROLE service_role');
      const pending=peer.query(configSql,[s.id,desired,sort,selected,overrides]).then(result=>({result}),error=>({error}));
      let blocked=false;
      for(let attempt=0;attempt<100;attempt++){
        await db.query('SELECT pg_stat_clear_snapshot()');
        const wait=await one('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[pid]);
        if(wait?.wait_event_type==='Lock'){blocked=true;break;}
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      expect(blocked).toBe(true);
      await db.query('COMMIT');const outcome=await pending;
      await peer.query('RESET ROLE');
      expect(outcome).toHaveProperty('error');expect(String((outcome as {error:unknown}).error)).toMatch(/configuration_conflict/);
      const after=await state(s.id);
      expect(after.selected.some(row=>row.capability==='chat'&&row.is_enabled)).toBe(true);
      expect(after.selected.find(row=>row.capability==='genuine_check')?.is_enabled).toBe(action==='grant');
      expect(after.overrides).toHaveLength(action==='grant'?1:0);
      const freshSelected=action==='grant'?['chat','genuine_check']:['chat'];
      await config(s.id,action==='grant'?['ordering','genuine_check']:['ordering'],action==='grant'?[1,0]:[0],freshSelected,action==='grant'?['genuine_check']:[]);
      const final=await state(s.id);
      expect(final.selected.find(row=>row.capability==='genuine_check')?.is_enabled).toBe(action==='grant');
      expect(final.selected.some(row=>row.capability==='ordering'&&row.is_enabled)).toBe(true);
    }finally{await db.query('ROLLBACK');await peer.end();}
  });
});
