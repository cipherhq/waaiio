/** M643 — full migration-replayed disposable PostgreSQL 17 only. */
import { beforeAll, beforeEach, afterAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.VOICE_SHARED_643_TEST_DATABASE_URL;
if (!url) throw new Error('VOICE_SHARED_643_TEST_DATABASE_URL is required for M643');
const location = new URL(url);
if (!['127.0.0.1', 'localhost'].includes(location.hostname) || location.pathname !== '/waaiio_voice_shared_643_test') {
  throw new Error('Dedicated local waaiio_voice_shared_643_test database required');
}
let db: Client;
const rows = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
const one = async (sql: string, values: unknown[] = []) => (await rows(sql, values))[0];
let serial = 0;
const phone = () => `23480${String(++serial).padStart(8, '0')}`;
interface Shop { business: string; channel: string; }
interface Note { shop: Shop; id: string; sender: string; claim: string; }

async function shop(tier = 'business', trial: string | null = null, channelType = 'dedicated'): Promise<Shop> {
  const owner = randomUUID(), business = randomUUID(), channel = randomUUID();
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)', [owner, `${owner}@example.test`]);
  await rows(`INSERT INTO businesses(id,owner_id,name,slug,address,city,phone,country_code,status,category,subscription_tier)
    VALUES($1,$2,'Voice test',$1::uuid::text,'Test','City',$3,'NG','active','restaurant',$4::subscription_tier)`, [business, owner, phone(), tier]);
  await rows('UPDATE businesses SET feature_trial_ends_at=$2 WHERE id=$1', [business, trial]);
  await rows(`INSERT INTO whatsapp_channels(id,country_code,channel_type,business_id,provider,phone_number,phone_number_id,connection_method,meta_access_token)
    VALUES($1,'NG',$2,$3,'meta_cloud',$4,$5,$6,'fixture-key')`, [channel, channelType, channelType === 'shared' ? null : business, phone(), `pn-${channel}`, channelType === 'shared' ? 'shared' : 'coexist']);
  if (channelType === 'shared') {
    await rows("UPDATE whatsapp_channels SET connection_status='active',is_active=true WHERE id=$1", [channel]);
    await rows("UPDATE businesses SET wa_method='shared',assigned_channel_id=$2 WHERE id=$1",[business,channel]);
  }
  return { business, channel };
}
async function event(s: Shop, sender = phone()): Promise<Note> {
  const id = `wamid.${randomUUID()}`;
  await rows('INSERT INTO whatsapp_inbound_receipts(channel_id,message_id,sender_phone,provider_timestamp) VALUES($1,$2,$3,clock_timestamp())', [s.channel, id, sender]);
  const { r } = await one("SELECT public.claim_webhook_event($1,'meta_cloud','audio') r", [`meta-${id}`]);
  return { shop: s, id, sender, claim: r.claim_token };
}
async function call<T>(sql: string, params: unknown[], connection = db): Promise<T> {
  await connection.query('SET ROLE service_role');
  try { return (await connection.query(sql, params)).rows[0].r as T; }
  finally { await connection.query('RESET ROLE'); }
}
const reserve = (n: Note, provider = true, conn = db) => call<{ reason: string }>(
  'SELECT public.reserve_voice_transcription($1,$2,$3,$4,$5,$6) r', [n.id, n.claim, n.shop.channel, n.shop.business, n.sender, provider], conn);
const begin = (n: Note, conn = db) => call<boolean>('SELECT public.begin_voice_transcription($1,$2) r', [n.id,n.claim], conn);
const settle = (n: Note, accepted: boolean, conn = db) => call<string>('SELECT public.settle_voice_transcription($1,$2,$3) r', [n.id,n.claim,accepted], conn);
const usage = async (s: Shop) => Number((await one('SELECT COALESCE(SUM(voice_transcription_count),0) n FROM ai_usage WHERE business_id=$1', [s.business])).n);
const admitted = async (n: Note) => {
  expect((await reserve(n)).reason).toBe('ok'); expect(await begin(n)).toBe(true);
};
const session = async (n: Note, step = 'select_capability', ageHours = 0) => (await one(`INSERT INTO bot_sessions(whatsapp_number,business_id,current_step,session_data,is_active,expires_at,updated_at)
  VALUES($1,$2,$3,jsonb_build_object('_inbound_channel_id',$4::text),true,now()+interval '1 hour',now()-make_interval(hours=>$5)) RETURNING id`, [n.sender,n.shop.business,step,n.shop.channel,ageHours])).id as string;
async function withOther<T>(fn: (conn: Client) => Promise<T>): Promise<T> {
  const other = new Client({ connectionString: url }); await other.connect();
  try { return await fn(other); } finally { await other.end(); }
}

beforeAll(async () => {
  db = new Client({ connectionString: url }); await db.connect();
  expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeGreaterThanOrEqual(170000);
  expect((await one("SELECT to_regclass('public.voice_transcription_attempts') IS NOT NULL ok")).ok).toBe(true);
});
beforeEach(async () => { await rows('TRUNCATE public.voice_transcription_attempts, public.voice_audio_cleanup'); });
afterAll(async () => { await db?.end(); });

interface SharedNote extends Note { sessionId: string; sessionVersion: number; bindingVersion: number; }
async function select(n: Note, sessionId: string, version: number) {
  return call<boolean>('SELECT public.select_shared_conversation($1,$2,$3,$4) r',[n.sender,n.shop.channel,sessionId,version]);
}
async function sharedNote(s = undefined as Shop | undefined, sender?: string, step = 'select_capability'): Promise<SharedNote> {
  const n = await event(s ?? await shop('business',null,'shared'), sender);
  const sessionId = await session(n,step);
  expect(await select(n,sessionId,0)).toBe(true);
  const version = Number((await one('SELECT version FROM bot_sessions WHERE id=$1',[sessionId])).version);
  return {...n,sessionId,sessionVersion:version,bindingVersion:1};
}
const sharedReserve = (n: SharedNote, provider=true, connection=db) => call<{reason:string;session_id?:string}>(
  'SELECT public.reserve_shared_voice_transcription($1,$2,$3,$4,$5,$6,$7,$8,$9) r',
  [n.id,n.claim,n.shop.channel,n.shop.business,n.sender,provider,n.sessionId,n.sessionVersion,n.bindingVersion],connection);
const dispatch = (n: SharedNote,beforeDownload=false,version=n.sessionVersion) => call<boolean>(
  'SELECT public.check_shared_voice_dispatch($1,$2,$3,$4) r',[n.id,n.claim,version,beforeDownload]);
const freshShared = async (n: SharedNote): Promise<SharedNote> => ({...n,...await event(n.shop,n.sender)});
const setAside = async (id:string) => rows("UPDATE bot_sessions SET session_data=session_data||'{\"_pin_set_aside\":true}'::jsonb WHERE id=$1",[id]);
const otherShop = async (n: SharedNote): Promise<Shop> => {
  const s=await shop();
  await rows("UPDATE businesses SET wa_method='shared',assigned_channel_id=$2 WHERE id=$1",[s.business,n.shop.channel]);
  return {business:s.business,channel:n.shop.channel};
};
const rollback = readFileSync('docs/ops/643-voice-shared-admission-rollback.sql','utf8');
const migration = readFileSync('supabase/migrations/643_voice_shared_admission.sql','utf8');
async function rejectedRollback(sql:string) {
  try { await expect(db.query(sql)).rejects.toThrow(/rollback|Roll back/); }
  finally { await rows('ROLLBACK'); }
}

describe('M643 shared voice admission (real PG17)', () => {
  it('unused rollback restores M639 definitions and preserves dedicated ledger history', async () => {
    const note=await event(await shop()); await admitted(note); expect(await settle(note,true)).toBe('accepted');
    await rejectedRollback(readFileSync('docs/ops/639-voice-transcription-rollback.sql','utf8'));
    await db.query(rollback);
    expect(await one("SELECT to_regclass('private.voice_shared_643_used') r")).toEqual({r:null});
    expect(await usage(note.shop)).toBe(1);
    expect((await one('SELECT state FROM voice_transcription_attempts WHERE message_id=$1',[note.id])).state).toBe('accepted');
    await db.query(migration);
    expect((await one('SELECT shared_binding_version v FROM voice_transcription_attempts WHERE message_id=$1',[note.id])).v).toBeNull();
  });
  it('client and service roles cannot alter the private marker or execute internal helpers', async () => {
    for (const role of ['anon','authenticated','service_role']) {
      const p=await one(`SELECT has_table_privilege($1,'private.voice_shared_643_used','INSERT') marker,
        has_table_privilege($1,'private.voice_shared_643_used','DELETE') marker_delete,
        has_function_privilege($1,'private.voice_shared_authority_643(text,uuid,uuid,uuid,uuid,bigint,bigint)','EXECUTE') auth,
        has_function_privilege($1,'private.reserve_voice_common_643(text,uuid,uuid,uuid,text,boolean,uuid,bigint,bigint)','EXECUTE') common,
        has_function_privilege($1,'public.reserve_shared_voice_transcription(text,uuid,uuid,uuid,text,boolean,uuid,bigint,bigint)','EXECUTE') reserve,
        has_function_privilege($1,'public.check_shared_voice_dispatch(text,uuid,bigint,boolean)','EXECUTE') dispatch,
        has_function_privilege($1,'public.escalate_shared_voice(text,uuid,uuid,bigint,uuid,text,text,jsonb,text)','EXECUTE') escalate`,[role]);
      expect(p).toEqual({marker:false,marker_delete:false,auth:false,common:false,reserve:role==='service_role',dispatch:role==='service_role',escalate:role==='service_role'});
    }
  });
  it('unbound and wrong-tenant/session/channel/claim/sender/version requests make no ledger or marker',async()=>{
    const n=await sharedNote();
    for(const attempt of [
      {...n,sessionId:randomUUID()},{...n,bindingVersion:2},{...n,sessionVersion:n.sessionVersion+1},
      {...n,sender:phone()},{...n,claim:randomUUID()},{...n,shop:await otherShop(n)},
      {...n,shop:{...n.shop,channel:randomUUID()}},
    ]) expect((await sharedReserve(attempt)).reason).toBe('stale');
    expect((await sharedReserve({...n,shop:{...n.shop,business:randomUUID()}})).reason).toBe('blocked');
    const unbound=await event(n.shop);
    expect((await sharedReserve({...n,...unbound})).reason).toBe('stale');
    expect((await reserve(n)).reason).toBe('stale');
    expect(await one('SELECT count(*) n FROM voice_transcription_attempts')).toEqual({n:'0'});
    expect(await one('SELECT count(*) n FROM private.voice_shared_643_used')).toEqual({n:'0'});
  });
  it('a pending STOP picker with a valid earlier binding yields typed selection without creating any durable use marker',async()=>{
    const n=await sharedNote();
    const {id}=await one(`INSERT INTO bot_sessions(whatsapp_number,current_step,session_data,is_active,expires_at)
      VALUES($1,'select_business_suggestion',$2,true,now()+interval '1 hour') RETURNING id`,
      [n.sender,JSON.stringify({_pending_stop_choice:{channelId:n.shop.channel}})]);
    expect((await sharedReserve(n)).reason).toBe('selection_required');
    expect(await dispatch(n,true)).toBe(false);expect(await begin(n)).toBe(false);
    expect(await one('SELECT count(*) n FROM voice_transcription_attempts')).toEqual({n:'0'});
    expect(await one('SELECT count(*) n FROM private.voice_shared_643_used')).toEqual({n:'0'});
    expect(await one('SELECT is_active FROM bot_sessions WHERE id=$1',[id])).toEqual({is_active:true});
  });
  it('malformed higher-priority STOP picker channels fall through to typed selection without a use marker',async()=>{
    for(const fields of [
      {_pending_stop_channel_id:17, _pending_stop_choice:{channelId:{legacy:true}}},
      {_pending_stop_channel_id:{legacy:true}, _pending_stop_choice:{channelId:17}},
      {_pending_stop_channel_id:'', _pending_stop_choice:{channelId:false}},
      {_pending_stop_channel_id:false, _pending_stop_choice:{channelId:0},_inbound_channel_id:{legacy:true}},
      {_pending_stop_channel_id:null, _pending_stop_choice:{channelId:null},_inbound_channel_id:''},
    ]){
      const n=await sharedNote();
      await rows(`INSERT INTO bot_sessions(whatsapp_number,current_step,session_data,is_active,expires_at)
        VALUES($1,'select_business_suggestion',$2,true,now()+interval '1 hour')`,
        [n.sender,JSON.stringify({_inbound_channel_id:n.shop.channel,...fields})]);
      expect((await sharedReserve(n)).reason).toBe('selection_required');
      expect(await dispatch(n,true)).toBe(false);expect(await begin(n)).toBe(false);
      expect(await one('SELECT count(*) n FROM voice_transcription_attempts')).toEqual({n:'0'});
      expect(await one('SELECT count(*) n FROM private.voice_shared_643_used')).toEqual({n:'0'});
      expect(await one('SELECT is_active FROM bot_sessions WHERE whatsapp_number=$1 AND business_id IS NULL',[n.sender])).toEqual({is_active:true});
    }
  });
  it('exact bound note reserves, rechecks before media, admits, settles once, and dispatches only its tenant',async()=>{
    const n=await sharedNote();
    expect((await sharedReserve(n))).toMatchObject({reason:'ok',session_id:n.sessionId});
    expect(await dispatch(n,true)).toBe(true);expect(await dispatch(n)).toBe(false);
    expect(await begin(n)).toBe(true);expect(await settle(n,true)).toBe('accepted');
    expect(await dispatch(n)).toBe(true);expect(await dispatch({...n,claim:randomUUID()})).toBe(false);
    expect(await usage(n.shop)).toBe(1);expect((await sharedReserve(n)).reason).toBe('duplicate');
    expect(await one('SELECT shared_binding_version v FROM voice_transcription_attempts WHERE message_id=$1',[n.id])).toEqual({v:'1'});
  });
  it('a valid explicit other-channel STOP picker retains precedence over inbound metadata and allows selected voice',async()=>{
    const other=await shop('business',null,'shared');
    for(const fields of [
      {_pending_stop_channel_id:other.channel,_pending_stop_choice:{channelId:{old:true}}},
      {_pending_stop_channel_id:{old:true},_pending_stop_choice:{channelId:other.channel}},
    ]){
      const n=await sharedNote();
      await rows(`INSERT INTO bot_sessions(whatsapp_number,current_step,session_data,is_active,expires_at)
        VALUES($1,'select_business_suggestion',$2,true,now()+interval '1 hour')`,
        [n.sender,JSON.stringify({...fields,_inbound_channel_id:n.shop.channel})]);
      expect((await sharedReserve(n)).reason).toBe('ok');
      expect(await dispatch(n,true)).toBe(true);expect(await begin(n)).toBe(true);
      expect(await settle(n,true)).toBe('accepted');expect(await usage(n.shop)).toBe(1);
    }
  });
  it('any shared fallback makes unused rollback refuse even after all attempt markers are pruned',async()=>{
    const n=await sharedNote(await shop('free',null,'shared'));
    expect((await sharedReserve(n)).reason).toBe('free');
    expect(await begin(n)).toBe(false);
    expect(await settle(n,false)).toBe('fallback');expect(await dispatch(n)).toBe(true);
    expect(await usage(n.shop)).toBe(0);
    await rows('DELETE FROM voice_transcription_attempts');
    await rejectedRollback(rollback);
    expect(await one('SELECT used FROM private.voice_shared_643_used')).toEqual({used:true});
  });
  it.each(['directory_search','directory_results','select_business_suggestion','greeting','stop-choice'])('pending %s refuses previous merchant before download',async kind=>{
    const n=await sharedNote();
    const data=kind==='stop-choice'?{_pending_stop_choice:{channelId:n.shop.channel}}:{_conversation_version:n.bindingVersion,_inbound_channel_id:n.shop.channel};
    await rows(`INSERT INTO bot_sessions(whatsapp_number,current_step,session_data,is_active,expires_at)
      VALUES($1,$2,$3,true,now()+interval '1 hour')`,[n.sender,kind==='stop-choice'?'select_business_suggestion':kind,JSON.stringify(data)]);
    expect((await sharedReserve(n)).reason).toBe(kind==='stop-choice'?'selection_required':'stale');
    expect(await one('SELECT count(*) n FROM voice_transcription_attempts WHERE message_id=$1',[n.id])).toEqual({n:'0'});
    expect(await one('SELECT is_active FROM bot_sessions WHERE whatsapp_number=$1 AND business_id IS NULL',[n.sender])).toEqual({is_active:true});
  });
  it('PIN on another merchant, including a legacy unscoped +digits row outside the first ten, has priority',async()=>{
    const n=await sharedNote();
    const other={...n,shop:await otherShop(n),sender:'+'+n.sender};
    const pin=await session(other,'verify_card_pin');
    await rows("UPDATE bot_sessions SET session_data='{}'::jsonb,updated_at=now()-interval '2 hours' WHERE id=$1",[pin]);
    for(let i=0;i<11;i++){
      const ignored=await session({...other,shop:await otherShop(n)},'save_card_pin');
      await setAside(ignored);
    }
    expect((await sharedReserve(n)).reason).toBe('pin');expect(await dispatch(n,true)).toBe(false);
    expect(await begin(n)).toBe(false);expect(await settle(n,false)).toBe('fallback');expect(await dispatch(n)).toBe(true);
    await setAside(pin);
    expect((await sharedReserve(await freshShared(n))).reason).toBe('ok');
  });
  it('current PIN stays protected even if set aside, and another-channel or older PIN does not block',async()=>{
    const pin=await sharedNote(undefined,undefined,'save_card_pin'); await setAside(pin.sessionId);
    expect((await sharedReserve(pin)).reason).toBe('pin');
    const n=await sharedNote();
    const pending=await session({...n,shop:await shop()},'verify_card_pin');
    const old=await session({...n,shop:await otherShop(n)},'verify_card_pin',25);
    expect(await one("SELECT updated_at < now()-interval '24 hours' old FROM bot_sessions WHERE id=$1",[old])).toEqual({old:true});
    expect((await sharedReserve(n)).reason).toBe('ok');expect(pending).toBeTruthy();
  });
  it('another active merchant awaiting a saved-card PIN at a payment step denies media and provider admission',async()=>{
    const n=await sharedNote();
    const pin=await session({...n,shop:await otherShop(n)},'await_order_payment');
    await rows("UPDATE bot_sessions SET session_data=session_data||'{\"_awaiting_card_pin\":true}'::jsonb WHERE id=$1",[pin]);
    expect((await sharedReserve(n)).reason).toBe('pin');expect(await dispatch(n,true)).toBe(false);
    expect(await begin(n)).toBe(false);expect(await settle(n,false)).toBe('fallback');expect(await usage(n.shop)).toBe(0);
    await setAside(pin);
    expect((await sharedReserve(await freshShared(n))).reason).toBe('ok');
  });
  it('non-string legacy inbound channel metadata on another PIN blocks reservation and media',async()=>{
    for(const value of [false,42,{legacy:true},['old-channel']]){
      const n=await sharedNote();
      const pin=await session({...n,shop:await otherShop(n)},'verify_card_pin');
      await rows('UPDATE bot_sessions SET session_data=jsonb_build_object(\'_inbound_channel_id\',$2::jsonb) WHERE id=$1',[pin,JSON.stringify(value)]);
      expect((await sharedReserve(n)).reason).toBe('pin');expect(await dispatch(n,true)).toBe(false);
      expect(await begin(n)).toBe(false);expect(await settle(n,false)).toBe('fallback');
      expect(await usage(n.shop)).toBe(0);
      expect(await one('SELECT reserved_cost_micro cost,state FROM voice_transcription_attempts WHERE message_id=$1',[n.id])).toEqual({cost:0,state:'fallback'});
    }
  });
  it('a malformed legacy same-channel PIN inserted after reservation prevents download and provider begin',async()=>{
    const n=await sharedNote();
    expect((await sharedReserve(n)).reason).toBe('ok');
    const pin=await session({...n,shop:await otherShop(n)},'verify_card_pin');
    await rows("UPDATE bot_sessions SET session_data=jsonb_build_object('_inbound_channel_id',false) WHERE id=$1",[pin]);
    expect(await dispatch(n,true)).toBe(false);expect(await begin(n)).toBe(false);
    expect(await settle(n,true)).toBe('duplicate');expect(await usage(n.shop)).toBe(0);
    expect(await one('SELECT state FROM voice_transcription_attempts WHERE message_id=$1',[n.id])).toEqual({state:'failed'});
  });
  it('A→B→A revision defeats the old claimed note at begin and final dispatch',async()=>{
    const n=await sharedNote();const b=await otherShop(n);const bs=await session({...n,shop:b});
    expect((await sharedReserve(n)).reason).toBe('ok');
    expect(await select(n,bs,1)).toBe(true);expect(await select(n,n.sessionId,2)).toBe(true);
    expect(await dispatch(n,true)).toBe(false);expect(await begin(n)).toBe(false);expect(await usage(n.shop)).toBe(0);
    const next={...await freshShared(n),bindingVersion:3};
    expect((await sharedReserve(next)).reason).toBe('ok');expect(await begin(next)).toBe(true);
    expect(await settle(next,true)).toBe('accepted');
    expect(await select(n,bs,3)).toBe(true);expect(await select(n,n.sessionId,4)).toBe(true);
    expect(await dispatch(next)).toBe(false);
  });
  it('a selection switch during provider work prevents acceptance and usage',async()=>{
    const n=await sharedNote();const b=await otherShop(n);const bs=await session({...n,shop:b});
    expect((await sharedReserve(n)).reason).toBe('ok');expect(await begin(n)).toBe(true);
    expect(await select(n,bs,1)).toBe(true);
    expect(await settle(n,true)).toBe('stale');expect(await usage(n.shop)).toBe(0);expect(await usage(b)).toBe(0);
  });
  it('a new same-channel unanswered PIN or picker after reservation invalidates final provider acceptance',async()=>{
    const n=await sharedNote();expect((await sharedReserve(n)).reason).toBe('ok');expect(await begin(n)).toBe(true);
    await session({...n,shop:await otherShop(n)},'save_card_pin');
    expect(await settle(n,true)).toBe('stale');expect(await usage(n.shop)).toBe(0);
  });
  it('session CAS version must match and only the same binding can continue after an intentional CAS',async()=>{
    const n=await sharedNote();expect((await sharedReserve(n)).reason).toBe('ok');expect(await begin(n)).toBe(true);
    expect(await settle(n,true)).toBe('accepted');
    await rows('UPDATE bot_sessions SET version=version+1 WHERE id=$1',[n.sessionId]);
    expect(await dispatch(n)).toBe(false);expect(await dispatch(n,false,n.sessionVersion+1)).toBe(true);
    expect(await dispatch(n,false,n.sessionVersion+2)).toBe(false);
  });
  it('shared and dedicated concurrent reservations share the same sender budget and cannot double charge',async()=>{
    const n=await sharedNote();const d=await event(await shop(),n.sender);
    const d2=await event(d.shop,n.sender), n2=await freshShared(n);
    expect((await reserve(d)).reason).toBe('ok');
    expect((await sharedReserve(n)).reason).toBe('ok');
    const result=await withOther(c=>Promise.all([reserve(d2,true,db),sharedReserve(n2,true,c)]));
    expect(result.map(r=>r.reason).sort()).toEqual(['ok','rate_limit']);
    expect((await reserve(n)).reason).toBe('duplicate');
  });
  it('a Growth merchant consumes one shared usage slot; free trial and later tier revocation are rechecked',async()=>{
    const n=await sharedNote(await shop('growth',null,'shared'));
    await rows("INSERT INTO ai_usage(business_id,month_key,voice_transcription_count) VALUES($1,to_char(now() AT TIME ZONE 'UTC','YYYY-MM'),49)",[n.shop.business]);
    const n2=await freshShared(n);
    const result=await withOther(c=>Promise.all([sharedReserve(n,true,db),sharedReserve(n2,true,c)]));
    expect(result.map(r=>r.reason).sort()).toEqual(['merchant_limit','ok']);
    const winner=result[0].reason==='ok'?n:n2;
    expect(await begin(winner)).toBe(true);expect(await settle(winner,true)).toBe('accepted');expect(await usage(n.shop)).toBe(50);
    const trial=await sharedNote(await shop('free',new Date(Date.now()+86400000).toISOString(),'shared'));
    expect((await sharedReserve(trial)).reason).toBe('ok');
    await rows("UPDATE businesses SET feature_trial_ends_at=now()-interval '1 day' WHERE id=$1",[trial.shop.business]);
    expect(await dispatch(trial,true)).toBe(false);expect(await begin(trial)).toBe(false);
  });
  it('accepted shared human escalation atomically opens only the selected merchant conversation and returns its new version',async()=>{
    const n=await sharedNote();
    expect((await sharedReserve(n)).reason).toBe('ok');expect(await begin(n)).toBe(true);expect(await settle(n,true)).toBe('accepted');
    const data=(await one('SELECT session_data FROM bot_sessions WHERE id=$1',[n.sessionId])).session_data;
    const result=await call<{success:boolean;session_version:number;outcome:string}>(
      'SELECT public.escalate_shared_voice($1,$2,$3,$4,$5,$6,$7,$8,$9) r',
      [n.id,n.claim,n.sessionId,n.sessionVersion,n.shop.business,n.sender,'Synthetic customer',data,'select_capability']);
    expect(result).toMatchObject({success:true,outcome:'created',session_version:n.sessionVersion+1});
    expect(await one('SELECT current_step,handed_off FROM bot_sessions WHERE id=$1',[n.sessionId])).toEqual({current_step:'chat_handoff',handed_off:true});
    expect(await one('SELECT count(*) n FROM chat_conversations WHERE business_id=$1 AND customer_phone=$2',[n.shop.business,n.sender])).toEqual({n:'1'});
    expect(await dispatch(n,false,result.session_version)).toBe(true);
  });
  it('A→B→A during localization or wrong session/business prevents atomic shared escalation and inbox creation',async()=>{
    const n=await sharedNote();
    expect((await sharedReserve(n)).reason).toBe('ok');expect(await begin(n)).toBe(true);expect(await settle(n,true)).toBe('accepted');
    const b=await otherShop(n);const bs=await session({...n,shop:b});
    const data=(await one('SELECT session_data FROM bot_sessions WHERE id=$1',[n.sessionId])).session_data;
    const escalate=(id:string,biz:string,version:number)=>call<{success:boolean;reason:string}>(
      'SELECT public.escalate_shared_voice($1,$2,$3,$4,$5,$6,$7,$8,$9) r',
      [n.id,n.claim,id,version,biz,n.sender,null,data,'select_capability']);
    expect(await escalate(bs,b.business,n.sessionVersion)).toEqual({success:false,reason:'stale_voice'});
    expect(await escalate(n.sessionId,n.shop.business,n.sessionVersion+1)).toEqual({success:false,reason:'stale_voice'});
    expect(await select(n,bs,1)).toBe(true);expect(await select(n,n.sessionId,2)).toBe(true);
    expect(await escalate(n.sessionId,n.shop.business,n.sessionVersion)).toEqual({success:false,reason:'stale_voice'});
    expect(await one('SELECT current_step FROM bot_sessions WHERE id=$1',[n.sessionId])).toEqual({current_step:'select_capability'});
    expect(await one('SELECT count(*) n FROM chat_conversations WHERE customer_phone=$1',[n.sender])).toEqual({n:'0'});
  });
  it('M567 pre-connect continuation works for the bound session and ends strictly at 24 hours',async()=>{
    const n=await sharedNote();
    await rows("UPDATE bot_sessions SET created_at=now()-interval '1 hour' WHERE id=$1",[n.sessionId]);
    await rows("UPDATE businesses SET wa_method='transfer' WHERE id=$1",[n.shop.business]);
    await rows("INSERT INTO own_number_audit(action,business_id,actor,details) VALUES('connect',$1,'test',jsonb_build_object('from_channel_id',$2::text))",[n.shop.business,n.shop.channel]);
    expect((await sharedReserve(n,false)).reason).toBe('unavailable');
    expect(await settle(n,false)).toBe('fallback');expect(await dispatch(n)).toBe(true);
    await rows("UPDATE own_number_audit SET created_at=now()-interval '24 hours' WHERE business_id=$1",[n.shop.business]);
    expect(await dispatch(n)).toBe(false);
    expect((await sharedReserve(await freshShared(n))).reason).toBe('stale');
  });
  it('READ COMMITTED is mandatory for shared admission and application dispatch',async()=>{
    const n=await sharedNote();
    await withOther(async c=>{
      for(const sql of [
        ['SELECT public.reserve_shared_voice_transcription($1,$2,$3,$4,$5,$6,$7,$8,$9)',[n.id,n.claim,n.shop.channel,n.shop.business,n.sender,true,n.sessionId,n.sessionVersion,n.bindingVersion]],
        ['SELECT public.check_shared_voice_dispatch($1,$2,$3,$4)',[n.id,n.claim,n.sessionVersion,false]],
      ] as const) {
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        try {await c.query('SET LOCAL ROLE service_role');await expect(c.query(sql[0],[...sql[1]])).rejects.toMatchObject({code:'25001'});}
        finally{await c.query('ROLLBACK');}
      }
    });
  });
});
