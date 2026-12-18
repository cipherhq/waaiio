/** M647 exact service-role paths on isolated full replay PG17. Provider responses are disposable fixtures. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.WEB_BANK_SERVICE_647_TEST_DATABASE_URL;
if (!url) throw new Error('WEB_BANK_SERVICE_647_TEST_DATABASE_URL required');
const u = new URL(url);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || u.pathname !== '/waaiio_web_bank_service_647_test') {
  throw new Error('Dedicated local full-schema M647 test database required');
}
const migration = readFileSync('supabase/migrations/647_web_bank_service_authority.sql', 'utf8');
const rollback = readFileSync('docs/ops/647-web-bank-service-authority-rollback.sql', 'utf8');
let db: Client;
const rows = async (sql: string, args: unknown[] = [], conn = db) => (await conn.query(sql, args)).rows;
const one = async (sql: string, args: unknown[] = [], conn = db) => (await rows(sql, args, conn))[0];
const val = async (sql: string, args: unknown[] = [], conn = db) => (await one(sql, args, conn)).r;
async function role<T>(name: 'anon' | 'authenticated' | 'service_role', fn: () => Promise<T>) {
  await db.query('SET ROLE ' + name);
  try { return await fn(); } finally { await db.query('RESET ROLE'); }
}
async function transaction<T>(fn: (conn: Client) => Promise<T>, conn = db) {
  await conn.query('BEGIN');
  try { const result = await fn(conn); await conn.query('COMMIT'); return result; }
  catch (err) { await conn.query('ROLLBACK'); throw err; }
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
const stock=async(s:Shop)=>Number((await one('SELECT stock_quantity FROM products WHERE id=$1',[s.product])).stock_quantity);
const svc=(name:string,args:unknown[],conn=db)=>val('SELECT public.svc_web_bank_'+name+'_647('+args.map((_,i)=>'$'+(i+1)).join(',')+') r',args,conn);
type Managed={s:Shop;order:string;rev:number;offer:string|null;token:string;secret:string};
const tender=(id:string)=>one('SELECT * FROM web_order_tenders WHERE order_id=$1',[id]);
const attempt=(id:string)=>one('SELECT * FROM web_order_card_attempts WHERE id=$1',[id]);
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
const status=(b:Managed,secret=b.secret,customer=b.s.owner)=>role('service_role',()=>svc('status',[b.s.business,b.order,customer,secret]));
const bookReceipt=(b:Managed,secret=b.secret,customer=b.s.owner)=>role('service_role',()=>svc('receipt',[b.s.business,b.order,customer,secret,b.offer]));
const decision=(b:Managed,action:string,attest:boolean|null=null,rev=b.rev,offer=b.offer,secret=b.secret)=>
 role('service_role',()=>svc('customer_decision',[b.s.business,b.order,rev,b.s.owner,secret,offer,action,attest]));
const proof=(b:Managed,request=randomUUID(),reference='BANK-REF',conn=db)=>
 svc('proof_accept',[b.s.business,b.order,b.rev,b.offer,b.s.owner,b.secret,request,reference,null,null,null,null,null,null,null],conn);
const resolve=(b:Managed,proofId:string,approve=true,owner=b.s.owner,request=randomUUID(),action='confirm',reason:string|null=null)=>
 role('service_role',()=>svc('resolve',[b.s.business,b.order,b.rev,b.offer,proofId,owner,request,action,action==='confirm'?approve:null,reason]));
const fulfill=(b:Managed,proofId:string,action:string,reason:string|null=null,owner=b.s.owner,request=randomUUID())=>
 role('service_role',()=>svc('fulfill',[b.s.business,b.order,b.offer,proofId,owner,request,action,reason]));
const prep=(b:Managed,request=randomUUID(),account='test-platform-account',conn=db)=>
 svc('card_prepare',[b.s.business,b.order,b.rev,b.s.owner,b.secret,request,account],conn);
const dispatch=(b:Managed,id:string,conn=db)=>svc('card_dispatch',[b.s.business,b.order,b.rev,id,b.s.owner,b.secret],conn);
const response=(b:Managed,x:any,ref:string,url:string,account=x.route.account_identity,access:string|null=null)=>
 role('service_role',()=>svc('card_response',[b.s.business,b.order,b.rev,x.attempt_id,x.payment_id,x.gateway,account,x.intent_reference,ref,url,access]));
const terminal=(b:Managed,x:any,reference:string,e: {id:string;when:Date;hash:string},result='failed',account=x.route.account_identity,amount=x.amount)=>
 role('service_role',()=>svc('card_terminal',[b.s.business,b.order,b.rev,x.attempt_id,x.payment_id,x.gateway,account,x.intent_reference,reference,amount,x.currency,e.id,result,e.when,e.hash]));
const evidence=async()=>({id:randomUUID(),when:(await one('SELECT clock_timestamp() AS t')).t,hash:digest()});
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

describe('M647 inert service facade exact full PG17',()=>{
 beforeAll(async()=>{
  db=new Client({connectionString:url});await db.connect();
  expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeGreaterThanOrEqual(170000);
  expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeLessThan(180000);
  await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
  await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone text');
  await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_confirmed_at timestamptz');
  await rows('ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS version text');
  await rows('ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS metadata jsonb');
  await rows("INSERT INTO platform_settings(key,value) VALUES('minimum_bank_transfer','{\"NG\":1,\"GH\":1}'::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
 });
 afterAll(async()=>{await db?.end();});
 it('empty rollback and exact full catalog reapply, activation stays off',async()=>{
  const before=await rows(catSql);
  const priorRollback=readFileSync('docs/ops/644-web-bank-proof-authority-rollback.sql','utf8');
  await expect(db.query(priorRollback)).rejects.toThrow('M644 rollback refused: later dependent function exists');
  await db.query('ROLLBACK');
  await db.query(rollback);
  expect(await val("SELECT to_regclass('private.web_bank_admission_647') IS NULL r")).toBe(true);
  await db.query(migration);expect(await rows(catSql)).toEqual(before);
  await db.query(migration);expect(await rows(catSql)).toEqual(before);
  expect(await val("SELECT enabled r FROM private.web_bank_admission_647")).toBe(false);
 });
 it('exact 28 service invoker/definer pairs, no browser, raw helper or table grants',async()=>{
  const f=await rows("SELECT p.oid::regprocedure::text id,p.proname,p.prosecdef,p.proconfig,n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE (n.nspname='private' AND p.proname LIKE 'web_bank_%_647') OR (n.nspname='public' AND p.proname LIKE 'svc_web_bank_%_647')");
  expect(f).toHaveLength(64);
  expect(f.filter(x=>x.nspname==='public')).toHaveLength(28);
  expect(f.filter(x=>x.proname.includes('_service_'))).toHaveLength(28);
  for(const fn of f){
   expect(fn.prosecdef).toBe(fn.nspname==='private');expect(fn.proconfig).toEqual(['search_path=""']);
   for(const r of ['anon','authenticated','service_role'])
    expect(await val("SELECT has_function_privilege($1,$2,'EXECUTE') r",[r,fn.id])).toBe(r==='service_role'&&(fn.nspname==='public'||fn.proname.includes('_service_')));
  }
  const tables=await rows("SELECT c.oid::regclass::text id,c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='private' AND c.relkind='r' AND c.relname LIKE 'web_bank_%_647'");
  expect(tables).toHaveLength(5);
  for(const t of tables) {
   expect(t.relrowsecurity).toBe(true);
   for(const r of ['anon','authenticated','service_role'])
    expect(await val("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') r",[r,t.id])).toBe(false);
  }
  await expect(role('service_role',()=>rows('UPDATE private.web_bank_admission_647 SET enabled=true'))).rejects.toThrow();
 });
 it('default admission denies placement without consuming token or stock, owner fixture enables subsequent tests',async()=>{
  const s=await shop(),t=await token(s);
  expect(await role('service_role',()=>svc('place',[t,s.business,s.owner,JSON.stringify(body(s)),'bank_transfer',digest()])))
    .toEqual({error:'managed_admission_disabled'});
  expect(await stock(s)).toBe(10);
  expect(await val('SELECT used_at IS NULL r FROM web_checkout_tokens WHERE id=$1',[t])).toBe(true);
  await enable();
 });
 it('place and receipt are atomic, exact replay and old token isolation',async()=>{
  const b=await managed(),before=await status(b);
  expect(before).toMatchObject({method:'bank_transfer',revision:1,state:'open',offer_id:b.offer});
  expect(await bookReceipt(b)).toMatchObject({offer_id:b.offer,amount_minor:20000,account_number:'1234567890'});
  expect(await bookReceipt(b,digest())).toBeNull();expect(await status(b,b.secret,randomUUID())).toBeNull();
  expect(await val('SELECT used_at IS NOT NULL AND order_id IS NULL r FROM web_checkout_tokens WHERE id=$1',[b.token])).toBe(true);
  expect(await role('service_role',()=>svc('place',[b.token,b.s.business,b.s.owner,JSON.stringify(body(b.s)),'card',b.secret])))
    .toMatchObject({replay:true,order_id:b.order,method:'bank_transfer'});
  expect(await role('service_role',()=>svc('place',[b.token,b.s.business,b.s.owner,JSON.stringify(body(b.s)),'card',digest()])))
    .toEqual({error:'token_already_used'});
  expect(await role('service_role',()=>val('SELECT public.svc_web_checkout_place_order($1,$2,$3,$4) r',[b.token,b.s.business,b.s.owner,JSON.stringify(body(b.s))])))
    .toEqual({error:'token_already_used'});
  expect(await stock(b.s)).toBe(8);
 });
 it('digest collision rolls back the entire placement and stock',async()=>{
  const a=await managed(),s=await shop(),t=await token(s);
  await expect(role('service_role',()=>svc('place',[t,s.business,s.owner,JSON.stringify(body(s)),'bank_transfer',a.secret]))).rejects.toThrow();
  expect(await stock(s)).toBe(10);expect(await val('SELECT used_at IS NULL r FROM web_checkout_tokens WHERE id=$1',[t])).toBe(true);
  expect(await val('SELECT count(*)::int r FROM orders WHERE business_id=$1',[s.business])).toBe(0);
 });
 it('historical recovery stays available despite disabled admission/market; fresh exact OTP rotates receipt and cannot create new checkout',async()=>{
  const b=await managed(),other=await shop(),code=digest(),expires=new Date(Date.now()+240000),next=digest();
  // Close the original order first so the legacy unpaid-order cap cannot mask
  // the exact purpose-bound token guard.
  expect(await decision(b,'cancel',true)).toMatchObject({cancelled:true});
  await enable(false);
  try {
  await rows("UPDATE businesses SET metadata=jsonb_set(metadata,'{bank_transfer_enabled}','false') WHERE id=$1",[b.s.business]);
  expect(await role('service_role',()=>svc('recovery_issue',[other.business,b.order,b.s.phone,code,expires]))).toBeNull();
  expect(await role('service_role',()=>svc('recovery_issue',[b.s.business,b.order,other.phone,code,expires]))).toBeNull();
  const r=await role('service_role',()=>svc('recovery_issue',[b.s.business,b.order,b.s.phone,code,expires]));
  expect(r.token_id).toBeTruthy();
  const wrong=await role('service_role',()=>svc('recovery_verify',[b.s.business,b.order,r.token_id,b.s.phone,digest(),next]));
  expect(wrong.verified).toBe(false);
  // Deliberately use the existing generic verifier first. The recovery token
  // still cannot attach to a new order or bypass the exact recovery code.
  expect(await role('service_role',()=>val('SELECT public.svc_web_checkout_verify($1,$2,$3) r',[r.token_id,b.s.phone,code]))).toMatchObject({verified:true});
  await expect(role('service_role',()=>val('SELECT public.svc_web_checkout_place_order($1,$2,$3,$4) r',[r.token_id,b.s.business,b.s.owner,JSON.stringify(body(b.s))]))).rejects.toThrow('web_bank_recovery_token_isolation');
  expect(await role('service_role',()=>svc('recovery_verify',[b.s.business,b.order,r.token_id,b.s.phone,digest(),next]))).toBeNull();
  expect(await role('service_role',()=>svc('recovery_verify',[b.s.business,b.order,r.token_id,b.s.phone,code,next]))).toMatchObject({verified:true,customer_id:b.s.owner});
  expect(await status(b)).toBeNull();expect(await bookReceipt(b,next)).toMatchObject({offer_id:b.offer});
  expect(await role('service_role',()=>svc('recovery_verify',[b.s.business,b.order,r.token_id,b.s.phone,code,next]))).toMatchObject({verified:true,replay:true});
  expect(await val('SELECT used_at IS NOT NULL AND order_id IS NULL r FROM web_checkout_tokens WHERE id=$1',[r.token_id])).toBe(true);
  expect(await stock(b.s)).toBe(10);
  } finally { await enable(); }
 });
 it('bank switching preserves the original cap and requires exact no-funds statement; old receipt remains historical',async()=>{
  const b=await managed(),initial=await status(b);
  expect(await decision(b,'switch_to_card',false)).toEqual({error:'no_funds_sent_confirmation_required'});
  const switched=await decision(b,'switch_to_card',true);expect(switched).toMatchObject({switched:true,revision:2});
  expect(Date.parse(switched.card_deadline)).toBeLessThanOrEqual(Date.parse(initial.bank_deadline));
  expect(await decision(b,'switch_to_card',true)).toMatchObject({replay:true,revision:2,card_deadline:switched.card_deadline});
  expect(await bookReceipt(b)).toMatchObject({state:'switched'});
  const again=await decision(b,'switch_to_bank',null,2,null);
  expect(again).toMatchObject({revision:3,offer_id:expect.any(String)});
  expect((await status(b)).bank_deadline).toBe(initial.bank_deadline);
 });
 it('service proof, current owner resolution, exact verified contact and pre-proof cancel fence',async()=>{
  const b=await managed(),request=randomUUID();
  expect(await role('service_role',()=>svc('proof_accept',[b.s.business,b.order,b.rev,b.offer,b.s.owner,digest(),request,'REF',null,null,null,null,null,null,null]))).toBeNull();
  const p=await role('service_role',()=>proof(b,request,'REF'));
  expect(p.proof_id).toBeTruthy();
  expect(await role('service_role',()=>proof(b,request,'REF'))).toEqual(p);
  expect(await decision(b,'cancel',true)).toEqual({error:'merchant_resolution_required'});
  expect(await resolve(b,p.proof_id,true,randomUUID())).toBeNull();
  expect(await role('service_role',()=>svc('proof_view',[b.s.business,b.order,b.offer,p.proof_id,b.s.owner]))).toMatchObject({reference:'REF'});
  const done=await resolve(b,p.proof_id,true);
  expect(done).toMatchObject({resolution:'confirm'});
  expect(await role('service_role',()=>svc('receipt_contact',[b.s.business,b.order,done.payment_id]))).toEqual({name_first:'Ada',name_last:'Obi',verified_email:b.s.email});
  expect(await role('service_role',()=>svc('receipt_contact',[randomUUID(),b.order,done.payment_id]))).toBeNull();
  expect(await role('service_role',()=>svc('receipt_contact',[b.s.business,b.order,randomUUID()]))).toBeNull();
 });
 it('file proof uses exact admitted storage path and lease, service owner-view remains scoped',async()=>{
  const b=await managed(),req=randomUUID(),lease=randomUUID(),obj=randomUUID(),version=randomUUID(),hash=digest();
  const up=await role('service_role',()=>svc('upload_admit',[b.s.business,b.order,b.rev,b.offer,b.s.owner,b.secret,req,digest(),'image/heic',1234]));
  expect(up.upload_id).toBeTruthy();
  await rows("INSERT INTO storage.objects(id,bucket_id,name,version,metadata) VALUES($1,'web-bank-proof',$2,$3,$4)",[obj,up.path,version,JSON.stringify({size:1234,mimetype:'image/heic'})]);
  expect(await role('service_role',()=>svc('upload_lease',[b.s.business,b.order,b.rev,b.offer,b.s.owner,b.secret,up.upload_id,lease]))).toMatchObject({path:up.path});
  const proofReq=randomUUID();
  const accepted=await role('service_role',()=>svc('proof_accept',[b.s.business,b.order,b.rev,b.offer,b.s.owner,b.secret,proofReq,null,up.upload_id,lease,obj,version,hash,'image/heic',1234]));
  expect(accepted.proof_id).toBeTruthy();
  expect(await role('service_role',()=>svc('proof_view',[b.s.business,b.order,b.offer,accepted.proof_id,randomUUID()]))).toBeNull();
  expect(await role('service_role',()=>svc('proof_view',[b.s.business,b.order,b.offer,accepted.proof_id,b.s.owner]))).toMatchObject({path:up.path,content_digest:hash});
 });
 it('late direct disposition is owner-only and does not resurrect cancelled order',async()=>{
  const b=await managed(),req=randomUUID();expect(await decision(b,'cancel',true)).toMatchObject({cancelled:true});
  expect(await role('service_role',()=>svc('late_disposition',[b.s.business,b.order,b.offer,randomUUID(),req,'received',20000,'EXTERNAL',null]))).toBeNull();
  const id=await role('service_role',()=>svc('late_disposition',[b.s.business,b.order,b.offer,b.s.owner,req,'received',20000,'EXTERNAL',null]));
  expect(id).toBeTruthy();expect(await role('service_role',()=>svc('late_disposition',[b.s.business,b.order,b.offer,b.s.owner,req,'received',20000,'EXTERNAL',null]))).toBe(id);
  expect(await stock(b.s)).toBe(10);expect((await tender(b.order)).state).toBe('cancelled');
 });
 it('V1 card prepare derives fee and route, atomically reserves pending payment; provider response and exact reuse',async()=>{
  await feeConfig(true);const b=await managed('card'),req=randomUUID(),account='platform-merchant-account';
  const first=await role('service_role',()=>prep(b,req,account));expect(first).toMatchObject({state:'pre_dispatch',fee_total:5});
  const p=await one('SELECT * FROM payments WHERE id=$1',[first.payment_id]);
  expect(p).toMatchObject({status:'pending',provider_init_state:'pre_dispatch',fee_policy_version:1,transaction_category:'ordering',
    fee_basis:{payment_routing:'platform',tier:'growth'}});
  expect(p.metadata).toMatchObject({source:'web_shop',channel:'web',payment_origin:'platform',order_id:b.order});
  expect(await role('service_role',()=>prep(b,req,account))).toMatchObject({replay:true,payment_id:first.payment_id});
  expect(await role('service_role',()=>prep(b,randomUUID(),account))).toMatchObject({error:'card_attempt_unresolved'});
  expect(await val('SELECT count(*)::int r FROM private.web_tender_write_marks_640')).toBe(0);
  const dispatchResult=await role('service_role',()=>dispatch(b,first.attempt_id));expect(dispatchResult).toMatchObject({attempt_id:first.attempt_id,payment_id:first.payment_id,fee_total:5,route:{locator_kind:'none',payment_origin:'platform'}});
  expect(await role('service_role',()=>dispatch(b,first.attempt_id))).toBeNull();
  expect(await response(b,dispatchResult,dispatchResult.intent_reference,'https://example.test/checkout')).toBe(false);
  expect(await response(b,dispatchResult,dispatchResult.intent_reference,'https://checkout.paystack.com/fixture','wrong-account')).toBe(false);
  expect(await response(b,dispatchResult,dispatchResult.intent_reference,'https://checkout.paystack.com/fixture',account,'fixture')).toBe(true);
  expect(await response(b,dispatchResult,dispatchResult.intent_reference,'https://checkout.paystack.com/fixture',account,'fixture')).toBe(true);
  expect((await status(b)).checkout_url).toBe('https://checkout.paystack.com/fixture');
  expect(await response(b,dispatchResult,dispatchResult.intent_reference,'https://checkout.paystack.com/different',account,'fixture')).toBe(false);
 });
 it('legacy v0 still prepares a pending row before provider, preserves configured cents',async()=>{
  await feeConfig(false);const b=await managed('card');
  const first=await role('service_role',()=>prep(b));
  expect(first.state).toBe('pre_dispatch');
  const p=await one('SELECT fee_policy_version,fee_basis,metadata,provider_init_state FROM payments WHERE id=$1',[first.payment_id]);
  expect(p).toMatchObject({fee_policy_version:0,fee_basis:null,provider_init_state:'pre_dispatch'});
  // growth default 1.5% of 200, flat 50 exceeds 10% and is waived.
  expect(first.fee_total).toBe(3);
 });
 it('legacy payout-account locator is preserved exactly for Paystack split and Stripe destination',async()=>{
  for(const [country,gateway,destination] of [['NG','paystack','ACCT_fixture'],['US','stripe','acct_fixture']]){
   const s=await shop({country}),locator=randomUUID();
   await rows("UPDATE businesses SET payout_mode='direct_split' WHERE id=$1",[s.business]);
   await rows("INSERT INTO payout_accounts(id,business_id,gateway,subaccount_code,stripe_account_id,is_active) VALUES($1,$2,$3,$4,$5,true)",[locator,s.business,gateway,gateway==='paystack'?destination:null,gateway==='stripe'?destination:null]);
   const b=await managed('card',false,s),first=await role('service_role',()=>prep(b));
   const payment=await one('SELECT metadata FROM payments WHERE id=$1',[first.payment_id]);
   expect(payment.metadata).toMatchObject({payment_origin:'platform',provider_connection_id:locator,provider_account_id:destination});
   if(gateway==='paystack')expect(payment.metadata.provider_split).toBe('paystack_subaccount');
   const route=await role('service_role',()=>dispatch(b,first.attempt_id));
   expect(route.route).toMatchObject({locator_kind:'payout_account',locator_id:locator,payout_destination:destination,payment_origin:'platform'});
  }
 });
 it('Connect exact business credential and revocation fail closed; verified bound Stripe session reference',async()=>{
  const s=await shop({country:'US'}),id=randomUUID(),acct='acct_connected_fixture';
  await rows("INSERT INTO business_payment_credentials(id,business_id,gateway,connect_account_id,is_active,connection_type,verified_at) VALUES($1,$2,'stripe',$3,true,'connect',now())",[id,s.business,acct]);
  const b=await managed('card',false,s);
  expect(await role('service_role',()=>prep(b,randomUUID(),'wrong'))).toEqual({error:'route_not_available'});
  const r=await role('service_role',()=>prep(b,randomUUID(),acct));
  await rows('UPDATE business_payment_credentials SET is_active=false WHERE id=$1',[id]);
  expect(await role('service_role',()=>dispatch(b,r.attempt_id))).toBeNull();
  await rows('UPDATE business_payment_credentials SET is_active=true WHERE id=$1',[id]);
  const x=await role('service_role',()=>dispatch(b,r.attempt_id));expect(x.route).toMatchObject({locator_kind:'credential',locator_id:id,payment_origin:'connect'});
  expect(await response(b,x,'cs_test_fixture','https://checkout.stripe.com/c/pay/fixture',acct)).toBe(true);
  expect(await response(b,x,'cs_test_other','https://checkout.stripe.com/c/pay/other',acct)).toBe(false);
 });
 it('Paystack BYO and platform subaccount preserve distinct typed route metadata without exposing key material',async()=>{
  for(const mode of ['byo','platform_subaccount']){
   const s=await shop(),id=randomUUID(),destination='ACCT_fixture';
   await rows("INSERT INTO business_payment_credentials(id,business_id,gateway,secret_key,platform_subaccount_code,connect_account_id,connection_type,verified_at,is_active) VALUES($1,$2,'paystack',$3,$4,$5,'connect',now(),true)",
    [id,s.business,mode==='byo'?'fixture-encrypted-not-real':null,destination,mode==='platform_subaccount'?destination:null]);
   const b=await managed('card',false,s),r=await role('service_role',()=>prep(b));
   await rows('UPDATE business_payment_credentials SET platform_subaccount_code=$2 WHERE id=$1',[id,'ACCT_rotated']);
   expect(await role('service_role',()=>dispatch(b,r.attempt_id))).toBeNull();
   await rows('UPDATE business_payment_credentials SET platform_subaccount_code=$2 WHERE id=$1',[id,destination]);
   const x=await role('service_role',()=>dispatch(b,r.attempt_id));
   expect(x.route).toMatchObject({locator_kind:'credential',locator_id:id,payment_origin:mode==='byo'?'byo':'platform'});
   expect(JSON.stringify(x)).not.toContain('fixture-encrypted-not-real');
   const p=await one('SELECT metadata FROM payments WHERE id=$1',[r.payment_id]);
   if(mode==='byo')expect(p.metadata).toMatchObject({payment_origin:'byo',byo:true,provider_connection_id:id,byo_business_id:s.business});
   else expect(p.metadata).toMatchObject({payment_origin:'platform',provider_account_id:destination,provider_split:'paystack_subaccount'});
  }
 });
 it('authenticated reference recovery binds an expired session without issuing checkout URL or lifting terminal fence',async()=>{
  const b=await managed('card',false,await shop({country:'US'}));
  const r=await role('service_role',()=>prep(b)),x=await role('service_role',()=>dispatch(b,r.attempt_id));
  const recover=(reference:string,account=x.route.account_identity)=>role('service_role',()=>svc('card_recover_reference',
    [b.s.business,b.order,b.rev,x.attempt_id,x.payment_id,x.gateway,account,x.intent_reference,reference]));
  const ref='cs_recovered_fixture';
  expect(await recover(ref,'wrong')).toBe(false);
  expect(await recover(ref)).toBe(true);
  expect(await recover(ref)).toBe(true);
  expect(await recover('cs_different_fixture')).toBe(false);
  expect(await one('SELECT status,provider_init_state,gateway_reference,metadata FROM payments WHERE id=$1',[x.payment_id])).toMatchObject({status:'pending',provider_init_state:'dispatched',gateway_reference:ref});
  expect(await rows('SELECT * FROM private.web_bank_checkout_artifacts_647 WHERE attempt_id=$1',[x.attempt_id])).toEqual([]);
  expect(await role('service_role',()=>svc('card_release',[b.s.business,b.order,b.rev,x.attempt_id,b.s.owner,b.secret,false]))).toBe(false);
  expect(await terminal(b,x,ref,await evidence(),'expired')).toBe(true);
 });
 it('failed or ambiguous terminal status cannot release; exact terminal observation is bound and permits bank switch',async()=>{
  const b=await managed('card'),r=await role('service_role',()=>prep(b)),x=await role('service_role',()=>dispatch(b,r.attempt_id));
  expect(await response(b,x,x.intent_reference,'https://checkout.paystack.com/fixture')).toBe(true);
  const e=await evidence();
  expect(await terminal(b,x,x.intent_reference,e,'processing')).toBe(false);
  expect(await terminal(b,x,x.intent_reference,e,'failed','wrong')).toBe(false);
  expect(await terminal(b,x,x.intent_reference,e,'failed',x.route.account_identity,x.amount+1)).toBe(false);
  expect(await decision(b,'switch_to_bank',null,b.rev,null)).toMatchObject({error:'competing_payment'});
  expect(await terminal(b,x,x.intent_reference,e)).toBe(true);
  expect(await terminal(b,x,x.intent_reference,e)).toBe(true);
  expect(await decision(b,'switch_to_bank',null,b.rev,null)).toMatchObject({revision:2});
 });
 it('taxed card uses canonical allocation and exact terminal release without new provider payment',async()=>{
  await feeConfig(true);const b=await managed('card',true),r=await role('service_role',()=>prep(b)),x=await role('service_role',()=>dispatch(b,r.attempt_id));
  const p=await one('SELECT tax_allocation,tax_fee_basis FROM payments WHERE id=$1',[r.payment_id]);
  expect(p.tax_allocation.grossAmount).toBe(21500);expect(r.fee_total).toBe(p.tax_fee_basis.feeTotal);
  expect(await response(b,x,x.intent_reference,'https://checkout.paystack.com/fixture')).toBe(true);
  expect(await terminal(b,x,x.intent_reference,await evidence())).toBe(true);
  expect(await val("SELECT released_at IS NOT NULL AND release_reason='provider_declined' r FROM merchant_tax_payment_ledger WHERE payment_id=$1",[r.payment_id])).toBe(true);
 });
 it('exact concurrent prepare and dispatch permit only one provider launch',async()=>{
  const b=await managed('card'),req=randomUUID(),account='platform-test';
  const [a,c]=await concurrent(conn=>prep(b,req,account,conn),conn=>prep(b,req,account,conn));
  expect(a.payment_id).toBe(c.payment_id);expect(c.replay).toBe(true);
  const [x,y]=await concurrent(conn=>dispatch(b,a.attempt_id,conn),conn=>dispatch(b,a.attempt_id,conn));
  expect(x.attempt_id).toBe(a.attempt_id);expect(y).toBeNull();
  expect(await val('SELECT count(*)::int r FROM payments WHERE order_id=$1',[b.order])).toBe(1);
 });
 it('fault after binding rolls back attempt, payment, fee, and private mark',async()=>{
  const b=await managed('card',true),req=randomUUID();
  await rows("CREATE FUNCTION private.m647_test_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'm647 injected fault'; END $$");
  try{
   await rows('CREATE TRIGGER m647_fault BEFORE INSERT ON private.web_bank_card_routes_647 FOR EACH ROW EXECUTE FUNCTION private.m647_test_abort()');
   await expect(role('service_role',()=>prep(b,req))).rejects.toThrow('m647 injected fault');
   expect(await val('SELECT count(*)::int r FROM payments WHERE order_id=$1',[b.order])).toBe(0);
   expect(await val('SELECT count(*)::int r FROM web_order_card_attempts WHERE order_id=$1',[b.order])).toBe(0);
   expect(await val('SELECT count(*)::int r FROM merchant_tax_payment_ledger WHERE entity_id=$1',[b.order])).toBe(0);
   expect(await val('SELECT count(*)::int r FROM private.web_tender_write_marks_640')).toBe(0);
  }finally{await rows('DROP TRIGGER m647_fault ON private.web_bank_card_routes_647');await rows('DROP FUNCTION private.m647_test_abort()');}
  expect(await role('service_role',()=>prep(b,req))).toMatchObject({state:'pre_dispatch'});
 });
 it('pre-dispatch release requires exact receipt or elapsed expiry and never releases dispatched attempt',async()=>{
  const b=await managed('card'),r=await role('service_role',()=>prep(b));
  expect(await role('service_role',()=>svc('card_release',[b.s.business,b.order,b.rev,r.attempt_id,null,null,true]))).toBe(false);
  expect(await role('service_role',()=>svc('card_release',[b.s.business,b.order,b.rev,r.attempt_id,b.s.owner,digest(),false]))).toBe(false);
  expect(await role('service_role',()=>svc('card_release',[b.s.business,b.order,b.rev,r.attempt_id,b.s.owner,b.secret,false]))).toBe(true);
  expect((await attempt(r.attempt_id)).state).toBe('terminal');
  const r2=await role('service_role',()=>prep(b));await role('service_role',()=>dispatch(b,r2.attempt_id));
  expect(await role('service_role',()=>svc('card_release',[b.s.business,b.order,b.rev,r2.attempt_id,b.s.owner,b.secret,false]))).toBe(false);
 });
 it('managed direct provider refund reservation rejects both actor roles; canonical taxed and untaxed owner obligation still works',async()=>{
  for(const tax of [false,true]){
   const b=await managed('bank_transfer',tax),p=await role('service_role',()=>proof(b)),confirmed=await resolve(b,p.proof_id,false);
   expect(await role('service_role',()=>svc('refund_mode',[b.s.business,confirmed.payment_id]))).toBe(true);
   const pay=await one('SELECT amount FROM payments WHERE id=$1',[confirmed.payment_id]);
   if(tax){
    for(const actor of ['business','admin'])await expect(role('service_role',()=>val("SELECT public.reserve_merchant_tax_refund_980($1,$2,$3,'{\"mode\":\"full\"}'::jsonb,$4,'external',$5,$6) r",[confirmed.payment_id,b.s.business,pay.amount,randomUUID(),b.s.owner,actor]))).rejects.toThrow('managed_direct_refund_requires_merchant_obligation');
    expect(await val('SELECT count(*)::int r FROM merchant_tax_refund_ledger WHERE payment_id=$1',[confirmed.payment_id])).toBe(0);
   }else{
    await expect(rows("INSERT INTO refunds(payment_id,business_id,amount,status,gateway,refund_type,initiated_by,initiated_by_role) VALUES($1,$2,$3,'pending','direct','full',$4,'business')",[confirmed.payment_id,b.s.business,pay.amount,b.s.owner])).rejects.toThrow('managed_direct_refund_requires_merchant_obligation');
   }
   expect(await val('SELECT count(*)::int r FROM refunds WHERE payment_id=$1',[confirmed.payment_id])).toBe(0);
   const f=await fulfill(b,p.proof_id,'reject','not fulfilled');
   expect(f).toMatchObject({action:'reject',payment_id:confirmed.payment_id});
   expect(await one('SELECT status,gateway,is_direct_split,dispatched_at FROM refunds WHERE id=$1',[f.refund_id])).toEqual({status:'merchant_obligation',gateway:'direct',is_direct_split:false,dispatched_at:null});
  }
 });
 it('one notification lease and acknowledgement per proof, no raw proof content',async()=>{
  const b=await managed(),p=await role('service_role',()=>proof(b)),lease=randomUUID();
  const claimed=await role('service_role',()=>svc('notification_claim',[lease,20]));
  expect(claimed.some((x:any)=>x.proof_id===p.proof_id)).toBe(true);
  expect(claimed.find((x:any)=>x.proof_id===p.proof_id)).toEqual({proof_id:p.proof_id,business_id:b.s.business,order_id:b.order,offer_id:b.offer});
  expect((await role('service_role',()=>svc('notification_claim',[randomUUID(),20]))).some((x:any)=>x.proof_id===p.proof_id)).toBe(false);
  expect(await role('service_role',()=>svc('notification_complete',[p.proof_id,randomUUID()]))).toBe(false);
  expect(await role('service_role',()=>svc('notification_complete',[p.proof_id,lease]))).toBe(true);
  expect(await role('service_role',()=>svc('notification_complete',[p.proof_id,lease]))).toBe(true);
 });
 it('managed service cannot claim provider winner, existing canonical stock application establishes exact winner',async()=>{
  const b=await managed('card'),r=await role('service_role',()=>prep(b)),x=await role('service_role',()=>dispatch(b,r.attempt_id));
  expect(await response(b,x,x.intent_reference,'https://checkout.paystack.com/fixture')).toBe(true);
  expect(await role('service_role',()=>svc('receipt_contact',[b.s.business,b.order,r.payment_id]))).toBeNull();
  // Provider success fixture only; the service facade has no paid mutation.
  await rows("UPDATE payments SET status='success' WHERE id=$1",[r.payment_id]);
  expect(await role('service_role',()=>val('SELECT public.apply_order_stock_once($1,$2) r',[b.order,r.payment_id]))).toMatchObject({applied:true});
  expect((await tender(b.order)).winner_payment_id).toBe(r.payment_id);
  expect(await role('service_role',()=>svc('receipt_contact',[b.s.business,b.order,r.payment_id]))).toMatchObject({verified_email:b.s.email});
 });
 it('instant cleanup excludes managed bank orders before LIMIT and exact card deadline expires without provider',async()=>{
  // Older bank orders must not starve the single instant candidate.
  const bankOrders:Managed[]=[];
  for(let i=0;i<21;i++){
   const b=await managed();bankOrders.push(b);
   await rows("UPDATE orders SET created_at=now()-interval '2 hours' WHERE id=$1",[b.order]);
  }
  const card=await managed('card');
  await transaction(async conn=>{
   const deadline=(await one("SELECT clock_timestamp()-interval '1 second' AS t",[],conn)).t;
   await rows("UPDATE orders SET created_at=now()-interval '45 minutes' WHERE id=$1",[card.order],conn);
   await rows('UPDATE web_order_tenders SET card_deadline=$2 WHERE order_id=$1',[card.order,deadline],conn);
   await rows("INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),$1,'offer')",[card.order],conn);
   await rows('UPDATE order_stock_applications SET expires_at=$2 WHERE order_id=$1',[card.order,deadline],conn);
   await rows("DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=$1 AND purpose='offer'",[card.order],conn);
  });
  const batch=await role('service_role',()=>svc('cleanup_candidates',[1]));
  expect(batch).toEqual([expect.objectContaining({order_id:card.order,business_id:card.s.business,revision:1,managed:true})]);
  expect(await role('service_role',()=>svc('expire',[card.s.business,card.order,card.rev,null]))).toMatchObject({cancelled:true});
  expect(await stock(card.s)).toBe(10);
  expect((await role('service_role',()=>svc('cleanup_candidates',[20]))).some((x:any)=>bankOrders.some(b=>b.order===x.order_id))).toBe(false);
 });
 async function changeMarker(b:Managed,deadline:Date|string,cardDeadline=false){
  await transaction(async conn=>{
   if(cardDeadline)await rows('UPDATE web_order_tenders SET card_deadline=$2 WHERE order_id=$1',[b.order,deadline],conn);
   await rows("INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),$1,'offer')",[b.order],conn);
   await rows('UPDATE order_stock_applications SET expires_at=$2 WHERE order_id=$1',[b.order,deadline],conn);
   await rows("DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=$1 AND purpose='offer'",[b.order],conn);
  });
 }
 const reconcileCandidates=(limit:number,afterDeadline:string|null=null,afterOrder:string|null=null)=>
  role('service_role',()=>svc('expiry_reconciliation_candidates',[limit,afterDeadline,afterOrder]));
 it('safe card closure cannot starve behind older ambiguous attempts or legacy web orders; reconciliation pages without releasing uncertainty',async()=>{
  const blocked: {b:Managed;attemptId:string;paymentId:string;state:string}[]=[];
  // A single identical microsecond timestamp exercises the UUID tiebreaker.
  const older=(await one("SELECT (clock_timestamp()-interval '2 hours')::text deadline")).deadline;
  for(let i=0;i<21;i++){
   const b=await managed('card'),r=await role('service_role',()=>prep(b));
   const state=i===20?'pre_dispatch':'dispatched';
   if(state==='dispatched')expect(await role('service_role',()=>dispatch(b,r.attempt_id))).toBeTruthy();
   await changeMarker(b,older,true);
   blocked.push({b,attemptId:r.attempt_id,paymentId:r.payment_id,state});
  }
  async function legacy(withPayment:boolean){
   const s=await shop(),t=await token(s);
   const placed=await role('service_role',()=>val('SELECT public.svc_web_checkout_place_order($1,$2,$3,$4) r',[t,s.business,s.owner,JSON.stringify(body(s))]));
   expect(placed.order_id).toBeTruthy();
   await rows("UPDATE orders SET created_at=$2::timestamptz-interval '30 minutes' WHERE id=$1",[placed.order_id,older]);
   const paymentId=withPayment?(await one("INSERT INTO payments(business_id,order_id,user_id,amount,currency,gateway,gateway_reference,status) VALUES($1,$2,$3,200,'NGN','paystack',$4,'pending') RETURNING id",[s.business,placed.order_id,s.owner,'fixture-'+randomUUID()])).id:null;
   return {order:placed.order_id,s,paymentId};
  }
  const ordinary=await legacy(false),uncertain=await legacy(true),clean=await managed('card');
  const cleanDeadline=(await one("SELECT clock_timestamp()-interval '1 minute' t")).t;
  await changeMarker(clean,cleanDeadline,true);
  for(let i=0;i<2;i++){
   const batch=await role('service_role',()=>svc('cleanup_candidates',[20]));
   expect(batch.map((x:any)=>x.order_id)).toContain(clean.order);
   expect(batch.some((x:any)=>blocked.some(y=>y.b.order===x.order_id)||x.order_id===ordinary.order||x.order_id===uncertain.order)).toBe(false);
  }
  const page1=await reconcileCandidates(200),tail=page1.at(-1);
  expect(page1).toHaveLength(20);
  expect(await reconcileCandidates(20)).toEqual(page1);
  expect(await reconcileCandidates(20,tail.deadline,null)).toEqual([]);
  expect(await reconcileCandidates(20,null,tail.order_id)).toEqual([]);
  const page2=await reconcileCandidates(20,tail.deadline,tail.order_id);
  const seen=[...page1,...page2];
  expect(new Set(seen.map(x=>x.order_id)).size).toBe(seen.length);
  for(const x of blocked)expect(seen).toContainEqual(expect.objectContaining({order_id:x.b.order,action:'managed_review',attempt_id:x.attemptId,payment_id:x.paymentId,attempt_state:x.state}));
  for(const x of [ordinary,uncertain])expect(seen).toContainEqual(expect.objectContaining({order_id:x.order,action:'legacy_check',attempt_id:null}));
  const last=page2.at(-1);expect(await reconcileCandidates(20,last.deadline,last.order_id)).toEqual([]);
  expect(await reconcileCandidates(20)).toEqual(page1);
  expect(await role('service_role',()=>svc('expire',[clean.s.business,clean.order,clean.rev+1,null]))).toEqual({error:'not_current_tender'});
  // Selection is advisory. A changed current marker after a read cannot close.
  await changeMarker(clean,(await one("SELECT clock_timestamp()+interval '1 hour' t")).t);
  expect(await role('service_role',()=>svc('expire',[clean.s.business,clean.order,clean.rev,null]))).toEqual({error:'reservation_not_current'});
  expect(await stock(clean.s)).toBe(8);
  await changeMarker(clean,cleanDeadline);
  expect(await role('service_role',()=>svc('expire',[clean.s.business,clean.order,clean.rev,null]))).toMatchObject({cancelled:true});
  expect(await stock(clean.s)).toBe(10);
  const dispatched=blocked[0],pre=blocked.at(-1)!;
  expect(await role('service_role',()=>svc('card_release',[dispatched.b.s.business,dispatched.b.order,dispatched.b.rev,dispatched.attemptId,null,null,true]))).toBe(false);
  expect(await role('service_role',()=>svc('expire',[dispatched.b.s.business,dispatched.b.order,dispatched.b.rev,null]))).toEqual({error:'competing_payment'});
  expect(await role('service_role',()=>svc('card_release',[pre.b.s.business,pre.b.order,pre.b.rev,pre.attemptId,null,null,true]))).toBe(true);
  expect((await role('service_role',()=>svc('cleanup_candidates',[20]))).some((x:any)=>x.order_id===pre.b.order)).toBe(true);
  // The terminal attempt alone is not enough if a competing finalization is
  // present. Exercise that independent payment fence on disposable rows.
  await rows('UPDATE payments SET finalization_processing_at=clock_timestamp() WHERE id=$1',[pre.paymentId]);
  expect((await role('service_role',()=>svc('cleanup_candidates',[20]))).some((x:any)=>x.order_id===pre.b.order)).toBe(false);
  expect(await role('service_role',()=>svc('expire',[pre.b.s.business,pre.b.order,pre.b.rev,null]))).toEqual({error:'competing_payment'});
  expect(await stock(pre.b.s)).toBe(8);
  await rows('UPDATE payments SET finalization_processing_at=NULL WHERE id=$1',[pre.paymentId]);
  expect(await role('service_role',()=>svc('expire',[pre.b.s.business,pre.b.order,pre.b.rev,null]))).toMatchObject({cancelled:true});
  for(const x of blocked.filter(x=>x.state==='dispatched')){
   expect((await attempt(x.attemptId)).state).toBe('dispatched');
   expect(await val('SELECT status r FROM payments WHERE id=$1',[x.paymentId])).toBe('pending');
   expect(await stock(x.b.s)).toBe(8);
  }
  // The existing ordinary web cancellation endpoint can still call canonical
  // close after its provider check; a reconciliation row itself does nothing.
  expect(await role('service_role',()=>val("SELECT public.cancel_order_immediate($1,'auto_cancel') r",[ordinary.order]))).toMatchObject({cancelled:true});
  expect(await stock(ordinary.s)).toBe(10);
  expect(await val('SELECT status r FROM payments WHERE id=$1',[uncertain.paymentId])).toBe('pending');
  expect(await stock(uncertain.s)).toBe(8);
 });
 async function agedBank(delta:string){
  const b=await managed('card');
  return transaction(async conn=>{
   const now=(await one("SELECT clock_timestamp()+($1::interval)-interval '24 hours' AS start", [delta],conn)).start;
   const deadline=(await one("SELECT $1::timestamptz+interval '24 hours' AS deadline",[now],conn)).deadline;
   const ref='WB-'+randomUUID().replaceAll('-','').slice(0,16).toUpperCase();
   await rows("UPDATE web_order_tenders SET method='bank_transfer',bank_window_started_at=$2,bank_deadline=$3 WHERE order_id=$1",[b.order,now,deadline],conn);
   await rows("INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),$1,'offer')",[b.order],conn);
   const transfer=(await one("INSERT INTO pending_transfers(business_id,order_id,customer_phone,customer_name,expected_amount,currency,reference_code,status,created_at,expires_at,metadata) VALUES($1,$2,$3,'Ada Obi',20000,'NGN',$4,'pending',$5,$6,$7) RETURNING id",[b.s.business,b.order,b.s.phone,ref,now,deadline,JSON.stringify({_confirmation_origin:'web',source:'web_shop'})],conn)).id;
   const offer=(await one("INSERT INTO web_order_bank_offers(business_id,order_id,revision,transfer_id,reference_code,expected_amount,currency,bank_account_id,bank_name,account_number,account_name,created_at,expires_at) VALUES($1,$2,1,$3,$4,20000,'NGN',$5,'Bank A','1234567890','Merchant A',$6,$7) RETURNING id",[b.s.business,b.order,transfer,ref,b.s.account,now,deadline],conn)).id;
   await rows("UPDATE order_stock_applications SET reservation_class='bank_transfer',expires_at=$2 WHERE order_id=$1",[b.order,deadline],conn);
   await rows("DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=$1 AND purpose='offer'",[b.order],conn);
   return {...b,offer};
  });
 }
 it('bank expiry selects only expired unproved offer, protects timely accepted proof across deadline',async()=>{
  const stale=await agedBank('-1 second'),protectedBank=await agedBank('2 seconds');
  const p=await role('service_role',()=>proof(protectedBank));expect(p.proof_id).toBeTruthy();
  await rows('SELECT pg_sleep(2.1)');
  const candidates=await role('service_role',()=>svc('bank_expiry_candidates',[20]));
  expect(candidates.some((x:any)=>x.order_id===stale.order)).toBe(true);
  expect(candidates.some((x:any)=>x.order_id===protectedBank.order)).toBe(false);
  expect(await role('service_role',()=>svc('expire',[protectedBank.s.business,protectedBank.order,protectedBank.rev,protectedBank.offer]))).toEqual({error:'merchant_resolution_required'});
  expect(await role('service_role',()=>svc('expire',[stale.s.business,stale.order,stale.rev,stale.offer]))).toMatchObject({cancelled:true});
  expect(await stock(stale.s)).toBe(10);expect(await stock(protectedBank.s)).toBe(8);
 });
 it('bank expiry skips older inconsistent reservations before LIMIT and keeps them reachable for bounded review',async()=>{
  const blocked:Managed[]=[];
  for(let i=0;i<21;i++){
   const b=await agedBank('-2 hours');blocked.push(b);
   await changeMarker(b,(await one("SELECT clock_timestamp()-interval '1 hour' t")).t);
  }
  const safe=await agedBank('-1 minute');
  const protectedBank=await agedBank('2 seconds');
  expect((await role('service_role',()=>proof(protectedBank))).proof_id).toBeTruthy();
  await rows('SELECT pg_sleep(2.1)');
  for(let i=0;i<2;i++){
   const batch=await role('service_role',()=>svc('bank_expiry_candidates',[20]));
   expect(batch.some((x:any)=>x.order_id===safe.order)).toBe(true);
   expect(batch.some((x:any)=>blocked.some(b=>b.order===x.order_id)||x.order_id===protectedBank.order)).toBe(false);
  }
  let page=await reconcileCandidates(20),seen=[...page];
  while(page.length){ const last=page.at(-1);page=await reconcileCandidates(20,last.deadline,last.order_id);seen.push(...page); }
  expect(new Set(seen.map(x=>x.order_id)).size).toBe(seen.length);
  for(const b of blocked)expect(seen).toContainEqual(expect.objectContaining({order_id:b.order,offer_id:b.offer,action:'managed_review'}));
  expect(seen.some(x=>x.order_id===protectedBank.order||x.order_id===safe.order)).toBe(false);
  expect(await role('service_role',()=>svc('expire',[blocked[0].s.business,blocked[0].order,blocked[0].rev,blocked[0].offer]))).toEqual({error:'reservation_not_current'});
  expect(await role('service_role',()=>svc('expire',[protectedBank.s.business,protectedBank.order,protectedBank.rev,protectedBank.offer]))).toEqual({error:'merchant_resolution_required'});
  expect(await role('service_role',()=>svc('expire',[safe.s.business,safe.order,safe.rev,safe.offer]))).toMatchObject({cancelled:true});
  expect(await stock(safe.s)).toBe(10);expect(await stock(protectedBank.s)).toBe(8);
 });
 it('rollback refuses durable managed state even when admission is disabled',async()=>{
  await enable(false);await expect(db.query(rollback)).rejects.toThrow('M647 rollback refused');await db.query('ROLLBACK');
 });
});
