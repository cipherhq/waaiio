/** M639 — full migration-replayed disposable PostgreSQL 17 only. */
import { beforeAll, beforeEach, afterAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';

const url = process.env.VOICE_USAGE_TEST_DATABASE_URL;
if (!url) throw new Error('VOICE_USAGE_TEST_DATABASE_URL is required for M639');
const location = new URL(url);
if (!['127.0.0.1', 'localhost'].includes(location.hostname) || location.pathname !== '/waaiio_voice_usage_639_test') {
  throw new Error('Dedicated local waaiio_voice_usage_639_test database required');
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
const session = async (n: Note, step = 'select_capability') => (await one(`INSERT INTO bot_sessions(whatsapp_number,business_id,current_step,session_data,is_active,expires_at)
  VALUES($1,$2,$3,jsonb_build_object('_inbound_channel_id',$4::text),true,now()+interval '1 hour') RETURNING id`, [n.sender,n.shop.business,step,n.shop.channel])).id as string;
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

describe('M639 voice admission and usage (real PG17)', () => {
  it('browser roles cannot write or execute; only service wrappers and read-only ledger grants exist', async () => {
    for (const role of ['anon','authenticated']) {
      const acl = await one(`SELECT has_table_privilege($1,'public.voice_transcription_attempts','SELECT') t,
        has_table_privilege($1,'public.voice_audio_cleanup','INSERT') u,
        has_function_privilege($1,'public.reserve_voice_transcription(text,uuid,uuid,uuid,text,boolean)','EXECUTE') a,
        has_function_privilege($1,'public.begin_voice_transcription(text,uuid)','EXECUTE') b,
        has_function_privilege($1,'public.settle_voice_transcription(text,uuid,boolean)','EXECUTE') c,
        has_function_privilege($1,'public.claim_voice_audio_cleanup(integer)','EXECUTE') d`, [role]);
      expect(acl).toEqual({t:false,u:false,a:false,b:false,c:false,d:false});
    }
    const allowed = await one(`SELECT has_table_privilege('service_role','public.voice_transcription_attempts','INSERT') w,
      has_function_privilege('service_role','public.reserve_voice_transcription(text,uuid,uuid,uuid,text,boolean)','EXECUTE') r,
      has_function_privilege('service_role','public.voice_dedicated_authority(text,uuid,uuid,uuid)','EXECUTE') helper`);
    expect(allowed).toEqual({w:false,r:true,helper:false});
  });
  it('single WAMID admits and settles exactly once, including duplicate delivery after acceptance/crash', async () => {
    const s = await shop(); const note = await event(s);
    const reservations = await withOther(conn => Promise.all([reserve(note,true,db), reserve(note,true,conn)]));
    expect(reservations.map(x=>x.reason).sort()).toEqual(['duplicate','ok']);
    const begins = await withOther(conn => Promise.all([begin(note,db),begin(note,conn)]));
    expect(begins.sort()).toEqual([false,true]);
    const settlements = await withOther(conn => Promise.all([settle(note,true,db),settle(note,true,conn)]));
    expect(settlements.sort()).toEqual(['accepted','duplicate']);
    expect(await usage(s)).toBe(1);
    expect((await reserve(note)).reason).toBe('duplicate');
  });
  it.each(['REPEATABLE READ', 'SERIALIZABLE'] as const)('rejects %s across all three admission operations without changing state', async isolation => {
    const s = await shop('growth');
    const note = await event(s);
    await withOther(async conn => {
      const denied = async (sql: string, params: unknown[]) => {
        await conn.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        try {
          await conn.query('SET LOCAL ROLE service_role');
          await expect(conn.query(sql, params)).rejects.toMatchObject({ code: '25001' });
        } finally { await conn.query('ROLLBACK'); }
      };
      await denied('SELECT public.reserve_voice_transcription($1,$2,$3,$4,$5,$6)', [note.id,note.claim,s.channel,s.business,note.sender,true]);
      expect(await one('SELECT state FROM voice_transcription_attempts WHERE message_id=$1',[note.id])).toBeUndefined();
      expect((await reserve(note)).reason).toBe('ok');
      await denied('SELECT public.begin_voice_transcription($1,$2)', [note.id,note.claim]);
      expect((await one('SELECT state FROM voice_transcription_attempts WHERE message_id=$1',[note.id])).state).toBe('reserved');
      expect(await begin(note)).toBe(true);
      await denied('SELECT public.settle_voice_transcription($1,$2,$3)', [note.id,note.claim,true]);
      expect((await one('SELECT state FROM voice_transcription_attempts WHERE message_id=$1',[note.id])).state).toBe('dispatched');
      expect(await usage(s)).toBe(0);
      expect(await settle(note,true)).toBe('accepted');
      expect(await usage(s)).toBe(1);
    });
  });
  it('lost claim fencing cannot charge or dispatch again after stale takeover', async () => {
    const s = await shop(); const note = await event(s); await admitted(note);
    await rows("UPDATE processed_webhook_events SET last_attempted_at=now()-interval '2 minutes' WHERE event_id=$1", [`meta-${note.id}`]);
    const { r } = await one("SELECT public.claim_webhook_event($1,'meta_cloud','audio') r", [`meta-${note.id}`]);
    const takeover = {...note,claim:r.claim_token};
    expect(await settle(note,true)).toBe('stale');
    expect((await reserve(takeover)).reason).toBe('duplicate');
    expect(await begin(takeover)).toBe(false);
    expect(await usage(s)).toBe(0);
  });
  it('unaccepted provider work consumes reserved spend and never merchant quota', async () => {
    const s = await shop(); const note = await event(s); await admitted(note);
    expect(await settle(note,false)).toBe('fallback'); expect(await settle(note,true)).toBe('duplicate');
    expect(await usage(s)).toBe(0);
    expect((await one('SELECT reserved_cost_micro FROM voice_transcription_attempts WHERE message_id=$1',[note.id])).reserved_cost_micro).toBe(4500);
  });
  it('wrong merchant, wrong sender, unusable claim and shared transport all fail closed', async () => {
    const oneShop = await shop(), otherShop = await shop(); const note = await event(oneShop);
    expect((await reserve({...note, shop: {...note.shop,business:otherShop.business}})).reason).toBe('stale');
    expect((await reserve({...note,sender:phone()})).reason).toBe('stale');
    expect((await reserve({...note,claim:randomUUID()})).reason).toBe('stale');
    expect((await reserve(await event(await shop('business', null, 'shared')))).reason).toBe('stale');
    expect((await one('SELECT count(*) n FROM voice_transcription_attempts')).n).toBe('0');
  });
  it('Growth at 49 with two distinct concurrent notes admits one only', async () => {
    const s = await shop('growth');
    await rows("INSERT INTO ai_usage(business_id,month_key,voice_transcription_count) VALUES($1,to_char(now() AT TIME ZONE 'UTC','YYYY-MM'),49) ON CONFLICT(business_id,month_key) DO UPDATE SET voice_transcription_count=49", [s.business]);
    const a=await event(s), b=await event(s);
    const result = await withOther(conn => Promise.all([reserve(a,true,db), reserve(b,true,conn)]));
    expect(result.map(x=>x.reason).sort()).toEqual(['merchant_limit','ok']);
    const winner = result[0].reason === 'ok' ? a : b;
    expect(await begin(winner)).toBe(true); expect(await settle(winner,true)).toBe('accepted');
    expect(await usage(s)).toBe(50);
  });
  it('expired pending Growth reservation gives back the merchant slot without refunding spend', async () => {
    const s=await shop('growth');
    await rows("INSERT INTO ai_usage(business_id,month_key,voice_transcription_count) VALUES($1,to_char(now() AT TIME ZONE 'UTC','YYYY-MM'),49) ON CONFLICT(business_id,month_key) DO UPDATE SET voice_transcription_count=49",[s.business]);
    const a=await event(s); expect((await reserve(a)).reason).toBe('ok');
    await rows("UPDATE voice_transcription_attempts SET expires_at=now()-interval '1 second' WHERE message_id=$1",[a.id]);
    expect(await begin(a)).toBe(false); expect(await settle(a,true)).toBe('duplicate');
    const b=await event(s); await admitted(b); expect(await settle(b,true)).toBe('accepted');
    expect(await usage(s)).toBe(50);
    expect((await one('SELECT sum(reserved_cost_micro) n FROM voice_transcription_attempts')).n).toBe('9000');
  });
  it('free trial entitlement and missing provider behave with zero paid admission when ineligible', async () => {
    const free=await shop('free',new Date(Date.now()-86_400_000).toISOString()); const f=await event(free);
    expect((await reserve(f)).reason).toBe('free'); expect(await begin(f)).toBe(false); expect(await settle(f,false)).toBe('fallback');
    const trial=await shop('free',new Date(Date.now()+86_400_000).toISOString()); const t=await event(trial);
    await admitted(t); expect(await settle(t,true)).toBe('accepted'); expect(await usage(trial)).toBe(1);
    const unavailable=await event(await shop()); expect((await reserve(unavailable,false)).reason).toBe('unavailable');
    expect(await begin(unavailable)).toBe(false); expect(await settle(unavailable,false)).toBe('fallback');
    expect((await one('SELECT sum(reserved_cost_micro) n FROM voice_transcription_attempts')).n).toBe('4500');
  });
  it('shared sender burst control is global across dedicated businesses', async () => {
    const sender=phone();
    for(let i=0;i<3;i++){const n=await event(await shop(),sender);await admitted(n);expect(await settle(n,false)).toBe('fallback');}
    expect((await reserve(await event(await shop(),sender))).reason).toBe('rate_limit');
  });
  it('hourly sender cap and company-wide concurrency cap are independently enforced', async () => {
    const s=await shop(), sender=phone();
    for(let i=0;i<20;i++){
      const n=await event(s,sender); await admitted(n); await settle(n,false);
      await rows("UPDATE voice_transcription_attempts SET created_at=now()-interval '2 minutes' WHERE message_id=$1", [n.id]);
    }
    expect((await reserve(await event(s,sender))).reason).toBe('rate_limit');
    for(let i=0;i<10;i++)expect((await reserve(await event(s))).reason).toBe('ok');
    expect((await reserve(await event(s))).reason).toBe('busy');
  });
  it('daily spend never reserves above the $10 cap', async () => {
    const s=await shop();
    await rows(`INSERT INTO voice_transcription_attempts(message_id,business_id,channel_id,claim_token,month_key,budget_day,reserved_cost_micro,admission_reason,state,created_at,expires_at)
      SELECT 'fixture-spend-'||k,$1,$2,gen_random_uuid(),to_char(now() AT TIME ZONE 'UTC','YYYY-MM'),(now() AT TIME ZONE 'UTC')::date,4500,'ok','accepted',now()-interval '2 minutes',now()-interval '1 minute' FROM generate_series(1,2221) k`,[s.business,s.channel]);
    expect((await reserve(await event(s))).reason).toBe('ok');
    expect((await reserve(await event(s))).reason).toBe('budget');
    expect(Number((await one('SELECT sum(reserved_cost_micro) n FROM voice_transcription_attempts')).n)).toBeLessThanOrEqual(10000000);
  });
  it('current session PIN and switch/version checks reject processing or acceptance', async () => {
    const s=await shop(), pin=await event(s);await session(pin,'save_card_pin');
    expect((await reserve(pin)).reason).toBe('pin');expect(await begin(pin)).toBe(false);
    expect(await settle(pin,false)).toBe('fallback');
    const switched=await event(s); const sid=await session(switched);await admitted(switched);
    await rows('UPDATE bot_sessions SET version=version+1 WHERE id=$1',[sid]);
    expect(await settle(switched,true)).toBe('stale');expect(await usage(s)).toBe(0);
    const moved=await event(s);await admitted(moved);await rows('UPDATE whatsapp_channels SET is_active=false WHERE id=$1',[s.channel]);
    expect(await settle(moved,true)).toBe('stale');expect(await usage(s)).toBe(0);
  });
  it('accepted accounting uses the admission month even when settlement crosses a month boundary', async () => {
    const s=await shop(); const n=await event(s);await admitted(n);
    // Model an already admitted request spanning the UTC month boundary.
    await rows("UPDATE voice_transcription_attempts SET month_key=to_char((now() AT TIME ZONE 'UTC')-interval '1 month','YYYY-MM') WHERE message_id=$1",[n.id]);
    expect(await settle(n,true)).toBe('accepted');
    expect((await one("SELECT voice_transcription_count n FROM ai_usage WHERE business_id=$1 AND month_key=to_char((now() AT TIME ZONE 'UTC')-interval '1 month','YYYY-MM')",[s.business])).n).toBe(1);
  });
  it('expired private chat audio and abandoned dedicated audio are queued durably; recent chat and unrelated uploads stay', async () => {
    const s=await shop(); const legacy=`${s.business}/chat-audio/${randomUUID()}.ogg`;
    const recent=`${s.business}/chat-audio/${randomUUID()}.ogg`;
    const orphan=`${s.business}/chat-audio/voice-inbound-${randomUUID()}.ogg`;
    const unrelated=`${s.business}/chat-audio/${randomUUID()}.ogg`;
    const oldPhone=phone(), newPhone=phone();
    await rows(`INSERT INTO chat_messages(business_id,customer_phone,direction,message_text,media_url,media_type,created_at) VALUES
      ($1,$2,'inbound','old',$3,'audio',now()-interval '3 years'),($1,$4,'inbound','old recent chat',$5,'audio',now()-interval '3 years'),($1,$4,'inbound','new',NULL,NULL,now())`,[s.business,oldPhone,legacy,newPhone,recent]);
    for(const path of [legacy,recent,orphan,unrelated])await rows("INSERT INTO storage.objects(bucket_id,name,created_at,updated_at) VALUES('private-uploads',$1,now()-interval '2 hours',now()-interval '2 hours')",[path]);
    const claimed=await call<Array<{path:string}>>("SELECT jsonb_agg(to_jsonb(q)) r FROM public.claim_voice_audio_cleanup(200) q",[]);
    expect(claimed.map(x=>x.path).sort()).toEqual([legacy,orphan].sort());
    expect((await one('SELECT media_url FROM chat_messages WHERE business_id=$1 AND customer_phone=$2',[s.business,oldPhone])).media_url).toBeNull();
    expect((await one('SELECT count(*) n FROM chat_messages WHERE media_url=$1',[recent])).n).toBe('1');
    expect(await call<number>('SELECT public.complete_voice_audio_cleanup($1) r',[[legacy]])).toBe(1);
    expect((await one('SELECT count(*) n FROM voice_audio_cleanup WHERE path=$1',[orphan])).n).toBe('1');
  });
});
