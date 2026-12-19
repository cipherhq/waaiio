/** M651 exact managed card credential-revision and route fencing on disposable PostgreSQL17. Provider observations are fixtures only. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.WEB_BANK_PROVIDER_CREDENTIAL_FENCE_651_TEST_DATABASE_URL;
if (!url) throw new Error('WEB_BANK_PROVIDER_CREDENTIAL_FENCE_651_TEST_DATABASE_URL required');
const u = new URL(url);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || u.pathname !== '/waaiio_web_bank_provider_credential_fence_651_test') {
  throw new Error('Dedicated local full-schema M651 test database required');
}
const migration = readFileSync('supabase/migrations/651_web_bank_provider_credential_fence.sql', 'utf8');
const rollback = readFileSync('docs/ops/651-web-bank-provider-credential-fence-rollback.sql', 'utf8');
let db: Client;
const rows = async (sql: string, args: unknown[] = [], conn = db) => (await conn.query(sql, args)).rows;
const one = async (sql: string, args: unknown[] = [], conn = db) => (await rows(sql, args, conn))[0];
const val = async (sql: string, args: unknown[] = [], conn = db) => (await one(sql, args, conn)).r;
async function role<T>(name: 'anon' | 'authenticated' | 'service_role', fn: () => Promise<T>) {
  await db.query('SET ROLE ' + name);
  try { return await fn(); } finally { await db.query('RESET ROLE'); }
}
type Shop = { business: string; owner: string; product: string; account: string; phone: string; email: string };
async function shop(opts: { tax?: boolean; price?: number; tier?: string; enabled?: boolean; country?: string; account?: boolean; legacyOrdering?: boolean; category?: string } = {}): Promise<Shop> {
  const [business, owner, product, account] = Array.from({ length: 4 }, () => randomUUID());
  const phone = '+234801' + String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
  const email=owner+'@example.test';
  await rows('INSERT INTO auth.users(id,email,email_confirmed_at,phone,phone_confirmed_at) VALUES($1,$2,now(),$3,now())',[owner,email,phone.slice(1)]);
  await rows("INSERT INTO businesses(id,owner_id,name,slug,address,city,phone,country_code,status,category,subscription_tier,metadata,bot_code) VALUES($1,$2,'Web tender',$1::uuid::text,'Address','City',$3,$4,'active',$5,$6,$7,$8)", [business, owner, phone, opts.country ?? 'NG', opts.category ?? 'restaurant', opts.tier ?? 'growth', JSON.stringify({ bank_transfer_enabled: opts.enabled ?? true }), 'T'+business.replace(/-/g,'').slice(0,16).toUpperCase()]);
  if (opts.legacyOrdering) await rows('DELETE FROM business_capabilities WHERE business_id=$1',[business]);
  else await rows("INSERT INTO business_capabilities(business_id,capability,is_enabled) VALUES($1,'ordering',true) ON CONFLICT(business_id,capability) DO UPDATE SET is_enabled=true",[business]);
  await rows("INSERT INTO products(id,business_id,name,price,is_active,track_inventory,stock_quantity) VALUES($1,$2,'Meal',$3,true,true,10)", [product,business,opts.price ?? 100]);
  if (opts.account !== false) await rows("INSERT INTO business_bank_accounts(id,business_id,bank_name,account_number,account_name) VALUES($1,$2,'Bank A','1234567890','Merchant A')", [account,business]);
  if (opts.tax) await rows("INSERT INTO merchant_tax_settings(business_id,enabled,label,rate_bps,price_mode) VALUES($1,true,'Tax',750,'exclusive')", [business]);
  return { business, owner, product, account, phone, email };
}
async function token(s: Shop, opts: { verified?: boolean; email?: string | null; emailVerified?: boolean; expires?: string } = {}) {
  return (await one("INSERT INTO web_checkout_tokens(business_id,phone_e164,phone_verified,name_first,name_last,email,email_verified,code_hash,email_code_hash,expires_at) VALUES($1,$2,$3,'Ada','Obi',$4,$5,'phone-hash','email-hash',now()+($6)::interval) RETURNING id", [s.business,s.phone,opts.verified ?? true,opts.email === undefined ? s.email : opts.email,opts.emailVerified ?? true,opts.expires ?? '10 minutes'])).id as string;
}
const body = (s: Shop, qty=2, price=100) => ({ total_amount: qty*price, items: [{product_id:s.product,quantity:qty,unit_price:price}] });
const digest=()=>randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','');
const svc=(name:string,args:unknown[],conn=db)=>val('SELECT public.svc_web_bank_'+name+'_647('+args.map((_,i)=>'$'+(i+1)).join(',')+') r',args,conn);
type Managed={s:Shop;order:string;rev:number;offer:string|null;token:string;secret:string};
const enable=(on=true)=>rows('UPDATE private.web_bank_admission_647 SET enabled=$1',[on]);
async function quote(s:Shop,quantity=2) {
 const items=[{product_id:s.product,quantity,unit_price:100}];
 const q=await val("SELECT public.create_order_atomic(p_bot_session_id:=NULL,p_business_id:=$1,p_user_id:=$2,p_items:=$3,p_validate_products:=true,p_preview:=true,p_channel:='web') r",[s.business,s.owner,JSON.stringify(items)]);
 return {total_amount:q.server_total,discount_amount:q.server_discount,volume_discount_amount:q.server_volume_discount,tax_snapshot:q.tax_snapshot,items};
}
async function managed(method='bank_transfer',tax=false,s?:Shop):Promise<Managed>{
 s=s??await shop({tax});
 const t=await token(s),secret=digest(),payload=tax?await quote(s):body(s);
 const p=await role('service_role',()=>svc('place',[t,s!.business,s!.owner,JSON.stringify(payload),method,secret]));
 expect(p).toMatchObject({created:true,method,revision:1});
 return {s,order:p.order_id,rev:p.revision,offer:p.offer_id??null,token:t,secret};
}
async function feeConfig(on:boolean){
 const config={fee_policy_enabled:on,pricing_tiers:{growth:{feePercentage:2.5,feeFlat:0},business:{feePercentage:2,feeFlat:0},free:{feePercentage:3,feeFlat:0}},
   category_fee_rates:{ordering:{feePercentage:2.5}}};
 await rows('INSERT INTO platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify(config)]);
}
async function waitBlocked(waiterPid:number,blockerPid:number) {
 const end=Date.now()+5000;
 while(Date.now()<end) {
  if((await one('SELECT $1::integer=ANY(pg_blocking_pids($2::integer)) blocked',[blockerPid,waiterPid])).blocked)return;
  await new Promise(resolve=>setTimeout(resolve,10));
 }
 throw Error('Expected the actual PostgreSQL blocking lock');
}
async function concurrent<A,B>(first:(c:Client)=>Promise<A>,second:(c:Client)=>Promise<B>):Promise<[A,B]> {
 const a=new Client({connectionString:url}),b=new Client({connectionString:url});
 await Promise.all([a.connect(),b.connect()]);
 try{
  await a.query('SET ROLE service_role');await b.query('SET ROLE service_role');await a.query('BEGIN');
  const r=await first(a);
  const apid=(await one('SELECT pg_backend_pid() pid',[],a)).pid,bpid=(await one('SELECT pg_backend_pid() pid',[],b)).pid;
  const pending=second(b);
  await waitBlocked(bpid,apid);await a.query('COMMIT');return [r,await pending];
 }finally{await a.query('ROLLBACK').catch(()=>{});await Promise.all([a.end(),b.end()]);}
}
const catSql=readFileSync('scripts/release-v3/catalog-v3.sql','utf8');


const m651=(name:string,args:unknown[],conn=db)=>val('SELECT public.svc_web_bank_'+name+'_651('+args.map((_,i)=>'$'+(i+1)).join(',')+') r',args,conn);
type Route= {locator_kind:'none'|'credential'|'payout_account';locator_id:string|null;provider_connection_id:string|null;payment_origin:'platform'|'byo'|'connect';payout_destination:string|null;byo_platform_subaccount:string|null;account_identity:string};
const platform=(account='fixture-platform'):Route=>({locator_kind:'none',locator_id:null,provider_connection_id:null,payment_origin:'platform',payout_destination:null,byo_platform_subaccount:null,account_identity:account});
const currentRev=async(id:string)=>val('SELECT web_bank_revision_651 r FROM business_payment_credentials WHERE id=$1',[id]);
async function addCredential(s:Shop,mode:'byo'|'connect'|'platform'='byo',key='opaque-encrypted-fixture'){
 const id=randomUUID(),gateway=s.phone&&mode==='connect'?'stripe':'paystack',account='acct_connected_fixture',destination='ACCT_platform_fixture';
 await rows('INSERT INTO business_payment_credentials(id,business_id,gateway,secret_key,platform_subaccount_code,connect_account_id,is_active,verified_at,connection_type) VALUES($1,$2,$3,$4,$5,$6,true,clock_timestamp(),$7)',[id,s.business,gateway,mode==='byo'?key:null,mode==='connect'?null:destination,mode==='connect'?account:null,mode==='connect'?'connect':'manual']);
 const route:Route={...platform(mode==='connect'?account:mode==='byo'?'fixture-byo-account':'fixture-platform'),locator_kind:'credential',locator_id:id,provider_connection_id:mode==='platform'?null:id,payment_origin:mode==='platform'?'platform':mode,payout_destination:mode==='connect'?account:mode==='platform'?destination:null,byo_platform_subaccount:mode==='byo'?destination:null};
 return {id,revision:await currentRev(id),route};
}
const prep=(b:Managed,r:Route,rev:string|null,req=randomUUID(),conn=db)=>m651('card_prepare',[b.s.business,b.order,b.rev,b.s.owner,b.secret,req,r.account_identity,JSON.stringify(r),rev],conn);
const dispatch=(b:Managed,id:string,r:Route,rev:string|null,conn=db)=>m651('card_dispatch',[b.s.business,b.order,b.rev,id,b.s.owner,b.secret,JSON.stringify(r),rev],conn);
const context=(b:Managed,id:string,pay:string)=>role('service_role',()=>m651('card_context',[b.s.business,b.order,id,pay]));
const payment=(b:Managed)=>rows('SELECT * FROM payments WHERE order_id=$1',[b.order]);
const release=(b:Managed,id:string)=>role('service_role',()=>svc('card_release',[b.s.business,b.order,b.rev,id,b.s.owner,b.secret,false]));

describe('M651 exact card route and credential fence (real PG17)',()=>{
 beforeAll(async()=>{
  db=new Client({connectionString:url});await db.connect();const v=Number((await one('SHOW server_version_num')).server_version_num);expect(v).toBeGreaterThanOrEqual(170000);expect(v).toBeLessThan(180000);
  await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone text');await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_confirmed_at timestamptz');
  await rows("INSERT INTO platform_settings(key,value) VALUES('minimum_bank_transfer','{\"NG\":1,\"GH\":1}'::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
 });
 afterAll(async()=>{await db?.end();});
 it('pristine rollback restores exact prior grant and reapply unchanged catalog',async()=>{
  const before=await rows(catSql);
  await expect(db.query(readFileSync('docs/ops/647-web-bank-service-authority-rollback.sql','utf8'))).rejects.toThrow('M647 rollback refused: later dependent authority exists');await db.query('ROLLBACK');
  await db.query(rollback);expect(await val("SELECT to_regclass('private.web_bank_card_credential_fences_651') IS NULL r")).toBe(true);
  expect(await val("SELECT has_function_privilege('service_role','public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text)','EXECUTE') r")).toBe(true);
  await db.query(migration);expect(await rows(catSql)).toEqual(before);await db.query(migration);expect(await rows(catSql)).toEqual(before);
  expect(await val('SELECT enabled r FROM private.web_bank_admission_647')).toBe(false);await enable();await feeConfig(true);
 });
 it('exact three service pairs and no browser, raw helper or fence table grant; old pairs retired',async()=>{
  const fs=await rows("SELECT p.oid,p.prosecdef,p.proconfig,p.proname,n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE (n.nspname='private' AND p.proname LIKE 'web_bank_service_card_%_651') OR (n.nspname='public' AND p.proname LIKE 'svc_web_bank_card_%_651')");expect(fs).toHaveLength(6);
  for(const f of fs){expect(f.prosecdef).toBe(f.nspname==='private');expect(f.proconfig).toEqual(['search_path=""']);for(const r of ['anon','authenticated','service_role'])expect(await val("SELECT has_function_privilege($1,$2::oid,'EXECUTE') r",[r,f.oid])).toBe(r==='service_role');}
  for(const r of ['anon','authenticated','service_role'])expect(await val("SELECT has_table_privilege($1,'private.web_bank_card_credential_fences_651','SELECT,INSERT,UPDATE,DELETE') r",[r])).toBe(false);
  for(const r of ['anon','authenticated'])expect(await val("SELECT has_column_privilege($1,'public.business_payment_credentials','web_bank_revision_651','UPDATE') r",[r])).toBe(false);
  for(const p of ['public.svc_web_bank','private.web_bank_service'])for(const sig of ['card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text)','card_dispatch_647(uuid,uuid,integer,uuid,uuid,text)','card_context_647(uuid,uuid,uuid,uuid)'])expect(await val("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[p+'_'+sig])).toBe(false);
  for(const n of ['private.web_bank_attested_route_651(uuid,text,text,jsonb,uuid)','private.web_bank_frozen_route_651(uuid)','private.web_bank_credential_revision_651()'])expect(await val("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[n])).toBe(false);
 });
 it('new credential UUID before prepare invalidates already-attested prior identity with no payment effects',async()=>{
  const b=await managed('card'),old=await addCredential(b.s);await rows('UPDATE business_payment_credentials SET is_active=false WHERE id=$1',[old.id]);const current=await addCredential(b.s,'byo','second-fixture');
  expect(await role('service_role',()=>prep(b,old.route,old.revision))).toBeNull();expect(await payment(b)).toEqual([]);
  expect(await role('service_role',()=>prep(b,current.route,current.revision))).toMatchObject({state:'pre_dispatch'});
 });
 it('same UUID key change and caller-provided revision override cannot revive stale attestation',async()=>{
  const b=await managed('card'),c=await addCredential(b.s);await role('service_role',()=>rows('UPDATE business_payment_credentials SET secret_key=$2,web_bank_revision_651=$3 WHERE id=$1',[c.id,'new-opaque-fixture',c.revision]));
  const next=await currentRev(c.id);expect(next).not.toBe(c.revision);expect(await role('service_role',()=>prep(b,c.route,c.revision))).toBeNull();expect(await payment(b)).toEqual([]);
  const p=await role('service_role',()=>prep(b,c.route,next));expect(p).toMatchObject({state:'pre_dispatch'});
 });
 it('same UUID change after preparation rejects both old and new revision dispatch; stale attempt remains safely releasable',async()=>{
  const b=await managed('card'),c=await addCredential(b.s),p=await role('service_role',()=>prep(b,c.route,c.revision));expect(p.state).toBe('pre_dispatch');
  await rows('UPDATE business_payment_credentials SET secret_key=$2 WHERE id=$1',[c.id,'rotation']);const current=await currentRev(c.id);
  expect(await role('service_role',()=>dispatch(b,p.attempt_id,c.route,c.revision))).toBeNull();expect(await role('service_role',()=>dispatch(b,p.attempt_id,c.route,current))).toBeNull();
  expect((await payment(b))[0].provider_init_state).toBe('pre_dispatch');expect(await release(b,p.attempt_id)).toBe(true);
  const p2=await role('service_role',()=>prep(b,c.route,current));expect(p2.state).toBe('pre_dispatch');expect(await role('service_role',()=>dispatch(b,p2.attempt_id,c.route,current))).toMatchObject({attempt_id:p2.attempt_id});
 });
 it('normal replacement after prepare and exact route mismatch do not dispatch old attempt',async()=>{
  const b=await managed('card'),c=await addCredential(b.s),p=await role('service_role',()=>prep(b,c.route,c.revision));
  expect(await role('service_role',()=>dispatch(b,p.attempt_id,{...c.route,byo_platform_subaccount:'other'},c.revision))).toBeNull();
  await rows('UPDATE business_payment_credentials SET is_active=false WHERE id=$1',[c.id]);const current=await addCredential(b.s,'byo','new');
  expect(await role('service_role',()=>dispatch(b,p.attempt_id,c.route,c.revision))).toBeNull();expect(await role('service_role',()=>dispatch(b,p.attempt_id,current.route,current.revision))).toBeNull();
  expect((await payment(b))[0].provider_init_state).toBe('pre_dispatch');
 });
 it('unchanged route prepares/replays and dispatches once with frozen fee and opaque revision; private key never appears',async()=>{
  const b=await managed('card'),c=await addCredential(b.s),req=randomUUID(),p=await role('service_role',()=>prep(b,c.route,c.revision,req));expect(p).toMatchObject({state:'pre_dispatch',fee_total:5});
  expect(await role('service_role',()=>prep(b,c.route,c.revision,req))).toMatchObject({replay:true,payment_id:p.payment_id});
  expect(await role('service_role',()=>prep(b,c.route,randomUUID(),req))).toBeNull();expect(await context(b,p.attempt_id,p.payment_id)).toMatchObject({fee_total:5,credential_revision:c.revision,account_identity:c.route.account_identity});
  const d=await role('service_role',()=>dispatch(b,p.attempt_id,c.route,c.revision));expect(d).toMatchObject({route:c.route,fee_total:5});expect(JSON.stringify(d)).not.toContain('opaque-encrypted-fixture');expect(await role('service_role',()=>dispatch(b,p.attempt_id,c.route,c.revision))).toBeNull();
  expect((await payment(b))[0].metadata).toMatchObject({payment_origin:'byo',byo:true,provider_connection_id:c.id,byo_business_id:b.s.business});
  expect(await role('service_role',()=>m651('card_context',[randomUUID(),b.order,p.attempt_id,p.payment_id]))).toBeNull();
 });
 it('same account authenticated recovery survives credential replacement, wrong-account evidence cannot retarget custody',async()=>{
  const b=await managed('card'),c=await addCredential(b.s),p=await role('service_role',()=>prep(b,c.route,c.revision)),d=await role('service_role',()=>dispatch(b,p.attempt_id,c.route,c.revision));
  await rows('UPDATE business_payment_credentials SET is_active=false WHERE id=$1',[c.id]);await addCredential(b.s,'byo','replacement');
  const recover=(acct:string)=>role('service_role',()=>svc('card_recover_reference',[b.s.business,b.order,b.rev,p.attempt_id,p.payment_id,'paystack',acct,d.intent_reference,d.intent_reference]));
  expect(await recover('other-provider-account')).toBe(false);expect(await recover(c.route.account_identity)).toBe(true);expect(await recover(c.route.account_identity)).toBe(true);
  expect(await context(b,p.attempt_id,p.payment_id)).toMatchObject({locator_id:c.id,account_identity:c.route.account_identity,credential_revision:c.revision,fee_total:5});
  expect(await role('service_role',()=>svc('card_terminal',[b.s.business,b.order,b.rev,p.attempt_id,p.payment_id,'paystack',c.route.account_identity,d.intent_reference,d.intent_reference,d.amount,d.currency,randomUUID(),'failed',new Date(),digest()]))).toBe(true);
 });
 it('platform-held route has no credential revision; exact legacy split destination is fenced before prep and dispatch',async()=>{
  const b=await managed('card'),r=platform();expect(await role('service_role',()=>prep(b,r,randomUUID()))).toBeNull();const p=await role('service_role',()=>prep(b,r,null));expect(p.state).toBe('pre_dispatch');
  expect(await role('service_role',()=>dispatch(b,p.attempt_id,r,null))).toMatchObject({route:r});expect((await payment(b))[0].metadata).toMatchObject({payment_origin:'platform'});
  const s=await shop(),id=randomUUID();await rows("UPDATE businesses SET payout_mode='direct_split' WHERE id=$1",[s.business]);await rows("INSERT INTO payout_accounts(id,business_id,gateway,subaccount_code,is_active) VALUES($1,$2,'paystack','ACCT_first',true)",[id,s.business]);
  const split=await managed('card',false,s),r1:Route={...platform(),locator_kind:'payout_account',locator_id:id,provider_connection_id:id,payout_destination:'ACCT_first'};
  await rows("UPDATE payout_accounts SET subaccount_code='ACCT_second' WHERE id=$1",[id]);expect(await role('service_role',()=>prep(split,r1,null))).toBeNull();const r2={...r1,payout_destination:'ACCT_second'},p2=await role('service_role',()=>prep(split,r2,null));expect(p2.state).toBe('pre_dispatch');
  expect(await role('service_role',()=>dispatch(split,p2.attempt_id,r2,null))).toMatchObject({route:r2});expect((await payment(split))[0].metadata).toMatchObject({payment_origin:'platform',provider_connection_id:id,provider_account_id:'ACCT_second',provider_split:'paystack_subaccount'});
 });
 it('connected Stripe exact account, typed locator and unchanged revision preserve provider split',async()=>{
  const b=await managed('card',false,await shop({country:'US'})),c=await addCredential(b.s,'connect');
  expect(await role('service_role',()=>prep(b,{...c.route,account_identity:'acct_other'},c.revision))).toBeNull();const p=await role('service_role',()=>prep(b,c.route,c.revision));expect(p.state).toBe('pre_dispatch');
  const d=await role('service_role',()=>dispatch(b,p.attempt_id,c.route,c.revision));expect(d).toMatchObject({gateway:'stripe',route:c.route});expect((await payment(b))[0].metadata).toMatchObject({payment_origin:'connect',provider_connection_id:c.id,connect_account_id:c.route.account_identity});
 });
 it('two concurrent preparations and dispatches retain one payment and one dispatch',async()=>{
  const b=await managed('card'),c=await addCredential(b.s),req=randomUUID();const [p,p2]=await concurrent(a=>prep(b,c.route,c.revision,req,a),a=>prep(b,c.route,c.revision,req,a));expect(p2).toMatchObject({replay:true,payment_id:p.payment_id});
  const [d,d2]=await concurrent(a=>dispatch(b,p.attempt_id,c.route,c.revision,a),a=>dispatch(b,p.attempt_id,c.route,c.revision,a));expect(d.attempt_id).toBe(p.attempt_id);expect(d2).toBeNull();
 });
 it('a concurrent in-place key rotation waits for the prepared credential snapshot; later stale dispatch refuses',async()=>{
  const b=await managed('card'),c=await addCredential(b.s),a=new Client({connectionString:url}),other=new Client({connectionString:url});await Promise.all([a.connect(),other.connect()]);
  try{
    await a.query('SET ROLE service_role');await other.query('SET ROLE service_role');await a.query('BEGIN');
    const p=await prep(b,c.route,c.revision,randomUUID(),a);expect(p.state).toBe('pre_dispatch');
    const apid=(await one('SELECT pg_backend_pid() pid',[],a)).pid,opid=(await one('SELECT pg_backend_pid() pid',[],other)).pid;
    const pending=other.query('UPDATE business_payment_credentials SET secret_key=$2 WHERE id=$1',[c.id,'new-encrypted-fixture']);await waitBlocked(opid,apid);
    await a.query('COMMIT');await pending;expect(await currentRev(c.id)).not.toBe(c.revision);expect(await role('service_role',()=>dispatch(b,p.attempt_id,c.route,c.revision))).toBeNull();
    expect((await payment(b))[0].provider_init_state).toBe('pre_dispatch');
  }finally{await a.query('ROLLBACK').catch(()=>{});await Promise.all([a.end(),other.end()]);}
 });
 it('a concurrent fresh credential FK insert waits for platform snapshot; changed typed route cannot dispatch',async()=>{
  const b=await managed('card'),r=platform(),a=new Client({connectionString:url}),other=new Client({connectionString:url});await Promise.all([a.connect(),other.connect()]);
  try{
    await a.query('SET ROLE service_role');await other.query('SET ROLE service_role');await a.query('BEGIN');
    const p=await prep(b,r,null,randomUUID(),a);expect(p.state).toBe('pre_dispatch');
    const apid=(await one('SELECT pg_backend_pid() pid',[],a)).pid,opid=(await one('SELECT pg_backend_pid() pid',[],other)).pid;
    const pending=other.query("INSERT INTO business_payment_credentials(id,business_id,gateway,secret_key,platform_subaccount_code,is_active,verified_at,connection_type) VALUES($1,$2,'paystack','fixture','ACCT_platform_fixture',true,clock_timestamp(),'manual')",[randomUUID(),b.s.business]);await waitBlocked(opid,apid);
    await a.query('COMMIT');await pending;expect(await role('service_role',()=>dispatch(b,p.attempt_id,r,null))).toBeNull();expect((await payment(b))[0].provider_init_state).toBe('pre_dispatch');
  }finally{await a.query('ROLLBACK').catch(()=>{});await Promise.all([a.end(),other.end()]);}
 });
 it('rollback refuses durable attestation',async()=>{await expect(db.query(rollback)).rejects.toThrow('M651 rollback refused: durable card attestation or dependent authority exists');await db.query('ROLLBACK');});
});
