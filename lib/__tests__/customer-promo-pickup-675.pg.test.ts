import { randomUUID } from 'crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const url = process.env.PROMO_PICKUP_675_TEST_DATABASE_URL;
if (!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname !== '/waaiio_customer_promo_pickup_675_test') {
  throw new Error('Dedicated disposable M675 PG17 is required');
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const phone = '2348012345678';
const ref = 'WAA-AB12-CD34-EF56-AB78';
const hmac = 'a'.repeat(64);
const pid = '990000000000075';
const waba = '990000000000076';

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function fixture(dedicated = false) {
  const id = randomUUID, owner=id(), biz=id(), channel=id(), session=id(), campaign=id(), prize=id(), batch=id(), code=id(), redemption=id();
  const reference = `WAA-${redemption.replaceAll('-','').slice(0,16).toUpperCase().match(/.{4}/g)!.join('-')}`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [owner, `${owner}@test.example`]);
    await client.query(`INSERT INTO businesses(id,name,slug,owner_id,address,city,neighborhood,phone,status,country_code,wa_method)
      VALUES($1,'Synthetic pickup',$2,$3,'1 Test','Test','Test','+1','active','NG','shared')`, [biz, `pickup-${biz}`, owner]);
    const unique = String(BigInt('990000000000000') + BigInt('0x' + channel.replaceAll('-', '').slice(0,9)));
    await client.query(`INSERT INTO whatsapp_channels(id,country_code,channel_type,business_id,provider,phone_number,phone_number_id,waba_id,connection_status,is_active)
      VALUES($1,'NG',$2,$3,'meta_cloud',$4,$5,$6,'active',true)`, [channel,dedicated?'dedicated':'shared',dedicated?biz:null,unique,pid+unique,waba]);
    await client.query(`UPDATE businesses SET assigned_channel_id=$2::uuid,whatsapp_channel_id=NULL,
      wa_method=CASE WHEN $3 THEN 'transfer' ELSE 'shared' END WHERE id=$1`, [biz,channel,dedicated]);
    await client.query(`INSERT INTO bot_sessions(id,business_id,whatsapp_number,user_id,current_step,is_active,expires_at,session_data)
      VALUES($1,$2,$3,$4,'select_capability',true,clock_timestamp()+interval '1 hour',$5)`, [session,biz,phone,owner,
      { _inbound_channel_id:channel,biz_resolution:dedicated?'dedicated_number':'pre_resolved' }]);
    if (!dedicated) await client.query(`INSERT INTO bot_conversation_bindings(whatsapp_number,channel_id,business_id,session_id,version) VALUES($1,$2,$3,$4,1)`, [phone,channel,biz,session]);
    await client.query(`INSERT INTO promo_campaigns(id,business_id,name,status,code_entry_mode,accept_bare_codes,eligibility_mode)
      VALUES($1,$2,'Synthetic campaign','active','bare_code',true,'none')`,[campaign,biz]);
    await client.query(`INSERT INTO promo_prizes(id,campaign_id,name,prize_type,quantity,allocated_count) VALUES($1,$2,'Synthetic prize','product',10,1)`,[prize,campaign]);
    await client.query(`INSERT INTO promo_code_batches(id,campaign_id,requested_count,generated_count,status,failed_count) VALUES($1,$2,1,1,'completed',0)`,[batch,campaign]);
    await client.query(`INSERT INTO promo_campaign_codes(id,business_id,campaign_id,batch_id,normalized_code_hash,encrypted_code,display_suffix,outcome,prize_id,status)
      VALUES($1,$2,$3,$4,$5,'fixture','6750','winner',$6,'claimed')`,[code,biz,campaign,batch,code,prize]);
    await client.query(`INSERT INTO promo_redemptions(id,business_id,campaign_id,promo_code_id,phone_e164,outcome,claim_reference,fulfillment_status,verification_mode,verification_status)
      VALUES($1,$2,$3,$4,$5,'winner',$6,'pending','secure_pickup','phone_verified')`,[redemption,biz,campaign,code,`+${phone}`,reference]);
    const version = (await client.query('SELECT version FROM bot_sessions WHERE id=$1',[session])).rows[0].version;
    await client.query('COMMIT');
    return {owner,biz,channel,session,campaign,redemption,version,reference,binding:dedicated?null:1,phoneNumberId:pid+unique};
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}

async function inbound(f: Fixture, timestamp = new Date()) {
  const message = `wamid.${randomUUID()}`, token=randomUUID();
  await pool.query(`INSERT INTO whatsapp_inbound_receipts(channel_id,message_id,sender_phone,provider_timestamp) VALUES($1,$2,$3,$4)`,[f.channel,message,phone,timestamp]);
  await pool.query(`INSERT INTO processed_webhook_events(event_id,gateway,event_type,status,attempts,claim_token,first_received_at,last_attempted_at)
    VALUES($1,'meta_cloud','text','processing',1,$2,clock_timestamp(),clock_timestamp())`,[`meta-${message}`,token]);
  return {message,token,timestamp};
}
type Receipt = Awaited<ReturnType<typeof inbound>>;
const issueArgs = (f: Fixture,r: Receipt) => [f.biz,f.redemption,f.campaign,f.reference,`+${phone}`,phone,f.session,f.version,f.channel,f.phoneNumberId,waba,`PICKUP ${f.reference}`,r.message,r.timestamp,r.token,f.binding,hmac];
async function asService<T>(sql:string, args:unknown[] = []):Promise<T> {
  const client=await pool.connect();
  try { await client.query('BEGIN'); await client.query('SET LOCAL ROLE service_role'); const result=await client.query(sql,args); await client.query('COMMIT'); return result.rows[0]?.result as T; }
  catch(err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
}
type Result = {success:boolean;reason?:string;verification_id?:string;expires_at?:string};
const issue = (f:Fixture,r:Receipt,override?: {index:number;value:unknown}) => {
  const args:unknown[]=issueArgs(f,r); if(override)args[override.index]=override.value;
  return asService<Result>('SELECT public.issue_customer_promo_pickup($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) result',args);
};
const marker = async(f:Fixture,r:Receipt) => (await pool.query('SELECT promo_pickup_claimed_at, promo_pickup_verification_id FROM whatsapp_inbound_receipts WHERE channel_id=$1 AND message_id=$2',[f.channel,r.message])).rows[0];
const finalize = (f:Fixture,r:Receipt,verification:string,attempt:string|null,wamid:string|null,outcome:string) => asService<Result>(
  'SELECT public.finalize_customer_promo_pickup($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) result',
  [f.biz,f.redemption,f.campaign,f.reference,`+${phone}`,phone,verification,hmac,f.channel,f.phoneNumberId,waba,r.message,attempt,wamid,outcome]);
async function acceptedAttempt(f:Fixture,verification:string,wamid:string,recipient=phone) {
  const attempt=randomUUID();
  await pool.query(`INSERT INTO message_send_attempts(id,business_id,channel_id,phone_number_id,recipient_phone,message_category,transaction_ref,status,meta_message_id,meta_accepted_at)
    VALUES($1,$2,$3,$4,$5,'service',$6,'accepted',$7,clock_timestamp())`,[attempt,f.biz,f.channel,f.phoneNumberId,recipient,`promo_pickup:${verification}`,wamid]);
  return attempt;
}

describe('M675 exact customer pickup authority on full replay',()=>{
  afterAll(()=>pool.end());
  it('issues once on current shared scope, with exact durable receipt marker',async()=>{
    const f=await fixture(),r=await inbound(f); const first=await issue(f,r);
    expect(first.success).toBe(true);expect(first.verification_id).toBeTruthy();
    expect((await marker(f,r)).promo_pickup_verification_id).toBe(first.verification_id);
    expect(await issue(f,r)).toEqual({success:false,reason:'replayed'});
  });
  it('accepts exact dedicated current session',async()=>{
    const f=await fixture(true),r=await inbound(f); expect((await issue(f,r)).success).toBe(true);
  });
  it.each([[0,randomUUID()],[2,randomUUID()],[3,'WAA-ABCD00'],[4,'+2348012345679'],[7,99999],[10,'111'],[11,'CLAIM '+ref],[14,randomUUID()],[15,99]])('denies wrong scoped argument %s with no consumption',async(index,value)=>{
    const f=await fixture(),r=await inbound(f); expect((await issue(f,r,{index:index as number,value})).success).toBe(false);
    expect((await marker(f,r)).promo_pickup_claimed_at).toBeNull();
  });
  it('deduplicates concurrent same-message calls',async()=>{
    const f=await fixture(),r=await inbound(f); const results=await Promise.all([issue(f,r),issue(f,r)]);
    expect(results.filter(x=>x.success)).toHaveLength(1);expect(results.filter(x=>x.reason==='replayed')).toHaveLength(1);
  });
  it('cooldown denial consumes only that receipt even after the cooldown',async()=>{
    const f=await fixture(),first=await inbound(f); const issued=await issue(f,first); expect(issued.success).toBe(true);
    const second=await inbound(f);expect((await issue(f,second)).reason).toBe('cooldown');
    const consumed=await marker(f,second);expect(consumed.promo_pickup_claimed_at).not.toBeNull();expect(consumed.promo_pickup_verification_id).toBeNull();
    await pool.query("UPDATE promo_pickup_verifications SET last_sent_at=clock_timestamp()-interval '2 minutes' WHERE id=$1",[issued.verification_id]);
    expect((await issue(f,second)).reason).toBe('replayed');
    expect((await issue(f,await inbound(f))).success).toBe(true);
  });
  it('rejects stale / reclaimed global event and old receipt',async()=>{
    const f=await fixture(),r=await inbound(f);await pool.query("UPDATE processed_webhook_events SET attempts=2 WHERE event_id=$1",[`meta-${r.message}`]);
    expect((await issue(f,r)).success).toBe(false);expect((await marker(f,r)).promo_pickup_claimed_at).toBeNull();
    const old=await inbound(f,new Date(Date.now()-25*3600_000));expect((await issue(f,old)).success).toBe(false);
  });
  it('retiring a channel and re-creating receipt cannot revive a globally claimed inbound message',async()=>{
    const first=await fixture(),r=await inbound(first);expect((await issue(first,r)).success).toBe(true);
    await pool.query('UPDATE businesses SET assigned_channel_id=NULL,whatsapp_channel_id=NULL WHERE id=$1',[first.biz]);
    await pool.query('DELETE FROM whatsapp_channels WHERE id=$1',[first.channel]);
    expect(await marker(first,r)).toBeUndefined();
    const next=await fixture();
    await pool.query('INSERT INTO whatsapp_inbound_receipts(channel_id,message_id,sender_phone,provider_timestamp) VALUES($1,$2,$3,$4)',[next.channel,r.message,phone,r.timestamp]);
    await pool.query("UPDATE processed_webhook_events SET last_attempted_at=clock_timestamp()-interval '2 minutes' WHERE event_id=$1",[`meta-${r.message}`]);
    const reclaimed=await asService<{claimed:boolean;claim_token:string}>('SELECT public.claim_webhook_event($1,$2,$3) result',[`meta-${r.message}`,'meta_cloud','text']);
    expect(reclaimed.claimed).toBe(true);
    const replay={...r,token:reclaimed.claim_token as `${string}-${string}-${string}-${string}-${string}`};
    expect((await issue(next,replay)).success).toBe(false);expect((await marker(next,replay)).promo_pickup_claimed_at).toBeNull();
  });
  it('rechecks first event lease after waiting on canonical redemption lock',async()=>{
    const f=await fixture(),r=await inbound(f),lock=await pool.connect();
    try {
      await pool.query("UPDATE processed_webhook_events SET last_attempted_at=clock_timestamp()-interval '89.9 seconds' WHERE event_id=$1",[`meta-${r.message}`]);
      await lock.query('BEGIN');await lock.query('SELECT id FROM promo_redemptions WHERE id=$1 FOR UPDATE',[f.redemption]);
      const pending=issue(f,r);
      await new Promise(resolve=>setTimeout(resolve,250));await lock.query('COMMIT');
      expect((await pending).success).toBe(false);expect((await marker(f,r)).promo_pickup_claimed_at).toBeNull();
    } finally { await lock.query('ROLLBACK');lock.release(); }
  });
  it('rejects changed merchant binding, expired session and terminal winner',async()=>{
    const f=await fixture(),r=await inbound(f);
    await pool.query('UPDATE bot_conversation_bindings SET version=version+1 WHERE channel_id=$1',[f.channel]);
    expect((await issue(f,r)).success).toBe(false);
    f.binding=2;await pool.query("UPDATE bot_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.session]);
    expect((await issue(f,r)).success).toBe(false);
    await pool.query("UPDATE bot_sessions SET expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1",[f.session]);
    await pool.query("UPDATE promo_redemptions SET fulfillment_status='fulfilled' WHERE id=$1",[f.redemption]);
    expect((await issue(f,r)).success).toBe(false);expect((await marker(f,r)).promo_pickup_claimed_at).toBeNull();
  });
  it('binds finalization to positive exact accepted provider evidence, never another recipient',async()=>{
    const f=await fixture(),r=await inbound(f),issued=await issue(f,r),verification=issued.verification_id!;
    expect(issued.success).toBe(true);const wamid=`wamid.${randomUUID()}`;
    const wrongWamid=`wamid.${randomUUID()}`;
    const wrong=await acceptedAttempt(f,verification,wrongWamid,'2348012345679');expect((await finalize(f,r,verification,wrong,wrongWamid,'sent')).success).toBe(false);
    const attempt=await acceptedAttempt(f,verification,wamid);expect((await finalize(f,r,verification,attempt,'wamid.','sent')).success).toBe(false);
    expect((await finalize(f,r,verification,attempt,wamid,'sent')).success).toBe(true);
    expect((await finalize(f,r,verification,attempt,wamid,'sent')).success).toBe(false);
    expect((await pool.query('SELECT delivery_status FROM promo_pickup_verifications WHERE id=$1',[verification])).rows[0].delivery_status).toBe('sent');
  });
  it('will not revive a superseded verification on late accepted response',async()=>{
    const f=await fixture(),r=await inbound(f),issued=await issue(f,r),verification=issued.verification_id!; expect(issued.success).toBe(true);
    await pool.query("UPDATE promo_pickup_verifications SET last_sent_at=clock_timestamp()-interval '2 minutes' WHERE id=$1",[verification]);
    expect((await issue(f,await inbound(f))).success).toBe(true);
    const wamid=`wamid.${randomUUID()}`,attempt=await acceptedAttempt(f,verification,wamid);
    expect((await finalize(f,r,verification,attempt,wamid,'sent')).success).toBe(false);
  });
  it('unknown attempt evidence cannot be finalized as a definite no-send',async()=>{
    const f=await fixture(),r=await inbound(f),issued=await issue(f,r),verification=issued.verification_id!;
    const attempt=randomUUID();await pool.query(`INSERT INTO message_send_attempts(id,business_id,channel_id,phone_number_id,recipient_phone,message_category,transaction_ref,status)
      VALUES($1,$2,$3,$4,$5,'service',$6,'ambiguous')`,[attempt,f.biz,f.channel,f.phoneNumberId,phone,`promo_pickup:${verification}`]);
    expect((await finalize(f,r,verification,null,null,'failed')).success).toBe(false);
    expect((await finalize(f,r,verification,attempt,null,'failed')).success).toBe(false);
    expect((await pool.query('SELECT delivery_status FROM promo_pickup_verifications WHERE id=$1',[verification])).rows[0].delivery_status).toBe('pending');
  });
  it('normal receipt creation remains permitted, but markers cannot be forged directly',async()=>{
    const f=await fixture(),r=await inbound(f);
    await expect(asService('UPDATE whatsapp_inbound_receipts SET promo_pickup_claimed_at=clock_timestamp() WHERE channel_id=$1 AND message_id=$2',[f.channel,r.message])).rejects.toThrow();
    await expect(asService('INSERT INTO whatsapp_inbound_receipts(channel_id,message_id,sender_phone,provider_timestamp,promo_pickup_claimed_at) VALUES($1,$2,$3,clock_timestamp(),clock_timestamp())',[f.channel,`wamid.${randomUUID()}`,phone])).rejects.toThrow();
    await asService('UPDATE whatsapp_inbound_receipts SET native_form_send_claimed_at=clock_timestamp() WHERE channel_id=$1 AND message_id=$2',[f.channel,r.message]);
    expect((await marker(f,r)).promo_pickup_claimed_at).toBeNull();
  });
  it('new issuance/finalization RPCs are executable only by scoped service role',async()=>{
    const acl=await pool.query(`SELECT oid::regprocedure::text AS identity, has_function_privilege('anon',oid,'EXECUTE') anon,
      has_function_privilege('authenticated',oid,'EXECUTE') authenticated,has_function_privilege('service_role',oid,'EXECUTE') service
      FROM pg_proc WHERE proname IN ('issue_customer_promo_pickup','finalize_customer_promo_pickup')`);
    expect(acl.rows).toHaveLength(2);expect(acl.rows.every(r=>!r.anon&&!r.authenticated&&r.service)).toBe(true);
  });
});
