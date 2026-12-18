/** M650 owner history and temporary bank-proof cleanup on isolated real PG17. Storage-provider absence is synthetic evidence. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.WEB_BANK_PROOF_MAINTENANCE_650_TEST_DATABASE_URL;
if (!url) throw new Error('WEB_BANK_PROOF_MAINTENANCE_650_TEST_DATABASE_URL required');
const u = new URL(url);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || u.pathname !== '/waaiio_web_bank_proof_maintenance_650_test') {
  throw new Error('Dedicated local full-schema M650 test database required');
}
const migration = readFileSync('supabase/migrations/650_web_bank_proof_maintenance.sql', 'utf8');
const rollback = readFileSync('docs/ops/650-web-bank-proof-maintenance-rollback.sql', 'utf8');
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

const m650=(name:string,args:unknown[],conn=db)=>val('SELECT public.svc_web_bank_'+name+'_650('+args.map((_,i)=>'$'+(i+1)).join(',')+') r',args,conn);
const history=(b:Managed,owner=b.s.owner,limit=20,at:string|null=null,id:string|null=null)=>role('service_role',()=>m650('late_funds_list',[b.s.business,b.order,b.offer,owner,limit,at,id]));
const cancel=(b:Managed)=>role('service_role',()=>svc('customer_decision',[b.s.business,b.order,b.rev,b.s.owner,b.secret,b.offer,'cancel',true]));
const late=(b:Managed,disposition:string,amount:number,ref:string,received:string|null=null,owner=b.s.owner)=>role('service_role',()=>svc('late_disposition',[b.s.business,b.order,b.offer,owner,randomUUID(),disposition,amount,ref,received]));
const claims=(lease:string,limit=20)=>role('service_role',()=>m650('proof_cleanup_claim',[lease,limit]));
const complete=(upload:string,lease:string,object:string|null,version:string|null,absent=true)=>role('service_role',()=>m650('proof_cleanup_complete',[upload,lease,object,version,absent]));
const remove=(path:string)=>role('service_role',()=>rows("DELETE FROM storage.objects WHERE bucket_id='web-bank-proof' AND name=$1",[path]));
async function upload(b:Managed,withObject=true){
 const req=randomUUID(),sender=digest(),obj=randomUUID(),version=randomUUID();
 const args=[b.s.business,b.order,b.rev,b.offer,b.s.owner,b.secret,req,sender,'image/png',1234];
 const up=await role('service_role',()=>m650('upload_admit',args));
 expect(up.upload_id).toBeTruthy();
 if(withObject)await rows("INSERT INTO storage.objects(id,bucket_id,name,version,metadata) VALUES($1,'web-bank-proof',$2,$3,$4)",[obj,up.path,version,JSON.stringify({size:1234,mimetype:'image/png'})]);
 return {up,obj:withObject?obj:null,version:withObject?version:null,args};
}
async function expire(uploadId:string,grantExpired=true){
 await rows("UPDATE private.web_bank_uploads_644 SET created_at=statement_timestamp()-interval '2 hours 10 minutes',expires_at=statement_timestamp()-interval '2 hours',validation_until=CASE WHEN validation_lease IS NULL THEN NULL ELSE statement_timestamp()-interval '2 hours' END WHERE id=$1",[uploadId]);
 if(grantExpired)await rows("UPDATE private.web_bank_upload_maintenance_650 SET provider_grant_until=clock_timestamp()-interval '6 minutes' WHERE upload_id=$1",[uploadId]);
}
const findClaim=(v:any[],id:string)=>v.find(c=>c.upload_id===id);
const catSql=readFileSync('scripts/release-v3/catalog-v3.sql','utf8');

describe('M650 Bank late history and proof maintenance (real PG17)',()=>{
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
 it('pristine rollback restores exact predecessor grants and guard, reapply stable catalog',async()=>{
  const before=await rows(catSql);
  await expect(db.query(readFileSync('docs/ops/647-web-bank-service-authority-rollback.sql','utf8'))).rejects.toThrow('M647 rollback refused: later dependent authority exists');await db.query('ROLLBACK');
  await db.query(rollback);
  expect(await val("SELECT has_function_privilege('service_role','public.svc_web_bank_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer)','EXECUTE') r")).toBe(true);
  expect(await val("SELECT to_regclass('private.web_bank_upload_maintenance_650') IS NULL r")).toBe(true);
  await db.query(migration);expect(await rows(catSql)).toEqual(before);await db.query(migration);expect(await rows(catSql)).toEqual(before);
  await enable();
 });
 it('exact service pairs, prior admit retired, no browser or maintenance table ACL',async()=>{
  const funcs=await rows("SELECT p.oid,p.oid::regprocedure::text AS signature,p.prosecdef,p.proconfig,n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE (n.nspname='private' AND p.proname LIKE 'web_bank_service_%_650') OR (n.nspname='public' AND p.proname LIKE 'svc_web_bank_%_650')");
  expect(funcs).toHaveLength(8);
  for(const f of funcs){expect(f.prosecdef).toBe(f.nspname==='private');expect(f.proconfig).toEqual(['search_path=""']);for(const r of ['anon','authenticated','service_role'])expect(await val("SELECT has_function_privilege($1,$2::oid,'EXECUTE') r",[r,f.oid])).toBe(r==='service_role');}
  for(const r of ['anon','authenticated','service_role'])expect(await val("SELECT has_table_privilege($1,'private.web_bank_upload_maintenance_650','SELECT,INSERT,UPDATE,DELETE') r",[r])).toBe(false);
  for(const sig of ['public.svc_web_bank_upload_admit_647','private.web_bank_service_upload_admit_647'])expect(await val("SELECT has_function_privilege('service_role',$1,'EXECUTE') r",[sig+'(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer)'])).toBe(false);
 });
 it('closed offer reload/partial returns and pagination reflect remaining without changing payment or stock',async()=>{
  const b=await managed();expect(await history(b)).toBeNull();expect(await cancel(b)).toMatchObject({cancelled:true});
  const id=await late(b,'received',20000,'RECEIVED');expect(id).toBeTruthy();
  const ret=await late(b,'returned',3000,'RETURN1',id);expect(ret).toBeTruthy();
  const page=await history(b,b.s.owner,1);expect(page.records).toHaveLength(1);expect(page.records[0]).toMatchObject({id,disposition:'received',amount_minor:20000,remaining_minor:17000,currency:'NGN'});expect(page.next_cursor).toEqual({created_at:page.records[0].created_at,id});
  const page2=await history(b,b.s.owner,1,page.next_cursor.created_at,page.next_cursor.id);expect(page2.records).toEqual([expect.objectContaining({id:ret,received_id:id,amount_minor:3000,remaining_minor:null})]);expect(page2.next_cursor).toBeNull();
  expect(await late(b,'returned',17001,'EXCESS',id)).toBeNull();expect(await late(b,'returned',17000,'RETURN2',id)).toBeTruthy();expect((await history(b)).records[0].remaining_minor).toBe(0);
  expect(await val('SELECT count(*)::int r FROM payments WHERE order_id=$1',[b.order])).toBe(0);expect(await val('SELECT stock_quantity r FROM products WHERE id=$1',[b.s.product])).toBe(10);
 });
 it('history denies prior owner, actor substitution across tenants, wrong offer and malformed cursor',async()=>{
  const b=await managed(),other=await shop();await cancel(b);const id=await late(b,'received',100,'REFERENCE');
  expect(await history(b,other.owner)).toBeNull();expect(await history(b,b.s.owner,0)).toBeNull();expect(await history(b,b.s.owner,1,new Date().toISOString(),null)).toBeNull();
  expect(await role('service_role',()=>m650('late_funds_list',[other.business,b.order,b.offer,other.owner,20,null,null]))).toBeNull();
  expect(await role('service_role',()=>m650('late_funds_list',[b.s.business,b.order,randomUUID(),b.s.owner,20,null,null]))).toBeNull();
  await rows('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.s.business,other.owner]);
  expect(await history(b)).toBeNull();expect((await history(b,other.owner)).records[0].id).toBe(id);
  expect(await late(b,'returned',100,'NEWOWNER',id,other.owner)).toBeTruthy();
 });
 it('pre-sign durable max envelope survives exact replay and fences older service capability',async()=>{
  const b=await managed(),x=await upload(b,false);
  const m=await one('SELECT * FROM private.web_bank_upload_maintenance_650 WHERE upload_id=$1',[x.up.upload_id]);
  expect(m.object_path).toBe(x.up.path);expect(m.provider_grant_until.toISOString()).toBe(new Date(x.up.provider_grant_until).toISOString());
  expect(new Date(x.up.provider_grant_until).getTime()-Date.now()).toBeGreaterThan(2*60*60*1000);
  const again=await role('service_role',()=>m650('upload_admit',x.args));expect(again.upload_id).toBe(x.up.upload_id);expect(new Date(again.provider_grant_until).getTime()).toBeGreaterThanOrEqual(new Date(x.up.provider_grant_until).getTime());
  await expect(role('service_role',()=>svc('upload_admit',x.args))).rejects.toThrow(/permission denied/);
 });
 it('unexpired original and provider-envelope grace deny claims, updates and deletes',async()=>{
  const b=await managed(),x=await upload(b),lease=randomUUID();
  expect(findClaim(await claims(lease),x.up.upload_id)).toBeUndefined();await expect(remove(x.up.path)).rejects.toThrow('web_bank_proof_storage_immutable');
  await expire(x.up.upload_id,false);expect(findClaim(await claims(lease),x.up.upload_id)).toBeUndefined();
  await rows("UPDATE private.web_bank_upload_maintenance_650 SET provider_grant_until=clock_timestamp()-interval '4 minutes' WHERE upload_id=$1",[x.up.upload_id]);expect(findClaim(await claims(lease),x.up.upload_id)).toBeUndefined();
  await expect(role('service_role',()=>rows("UPDATE storage.objects SET metadata='{}' WHERE name=$1",[x.up.path]))).rejects.toThrow('web_bank_proof_storage_immutable');
 });
 it('exact claimed file can delete by service identity, complete only with provider and metadata absence',async()=>{
  const b=await managed(),x=await upload(b),lease=randomUUID();await expire(x.up.upload_id);
  const c=findClaim(await claims(lease),x.up.upload_id);expect(c).toMatchObject({upload_id:x.up.upload_id,path:x.up.path,object_id:x.obj,version:x.version});
  expect(await complete(x.up.upload_id,lease,x.obj,x.version)).toBe(false);expect(await complete(x.up.upload_id,randomUUID(),x.obj,x.version)).toBe(false);
  await expect(rows("DELETE FROM storage.objects WHERE name=$1",[x.up.path])).rejects.toThrow('web_bank_proof_storage_immutable');
  await remove(x.up.path);expect(await complete(x.up.upload_id,lease,x.obj,x.version,false)).toBe(false);
  expect(await complete(x.up.upload_id,lease,randomUUID(),x.version)).toBe(false);expect(await complete(x.up.upload_id,lease,x.obj,'wrong')).toBe(false);
  expect(await complete(x.up.upload_id,lease,x.obj,x.version)).toBe(true);expect(await complete(x.up.upload_id,lease,x.obj,x.version)).toBe(true);
  expect(findClaim(await claims(randomUUID()),x.up.upload_id)).toBeUndefined();
 });
 it('lease expiry forbids removal and stale CAS; retry retains original identity after remove',async()=>{
  const b=await managed(),x=await upload(b),l1=randomUUID(),l2=randomUUID();await expire(x.up.upload_id);
  expect(findClaim(await claims(l1),x.up.upload_id)).toBeTruthy();expect(findClaim(await claims(l2),x.up.upload_id)).toBeUndefined();
  await rows("UPDATE private.web_bank_upload_maintenance_650 SET lease_until=clock_timestamp()-interval '1 second' WHERE upload_id=$1",[x.up.upload_id]);
  await expect(remove(x.up.path)).rejects.toThrow('web_bank_proof_storage_immutable');expect(await complete(x.up.upload_id,l1,x.obj,x.version)).toBe(false);
  expect(findClaim(await claims(l2),x.up.upload_id)).toMatchObject({object_id:x.obj,version:x.version});await remove(x.up.path);
  await rows("UPDATE private.web_bank_upload_maintenance_650 SET lease_until=clock_timestamp()-interval '1 second' WHERE upload_id=$1",[x.up.upload_id]);
  const l3=randomUUID();expect(findClaim(await claims(l3),x.up.upload_id)).toMatchObject({object_id:x.obj,version:x.version});expect(await complete(x.up.upload_id,l2,x.obj,x.version)).toBe(false);expect(await complete(x.up.upload_id,l3,x.obj,x.version)).toBe(true);
 });
 it('unissued absence candidate gives null identity; metadata and provider absence evidence both needed',async()=>{
  const b=await managed(),x=await upload(b,false),lease=randomUUID();await expire(x.up.upload_id);
  expect(findClaim(await claims(lease),x.up.upload_id)).toMatchObject({object_id:null,version:null,path:x.up.path});
  expect(await complete(x.up.upload_id,lease,null,null,false)).toBe(false);expect(await complete(x.up.upload_id,lease,randomUUID(),'wrong')).toBe(false);
  await expect(rows("INSERT INTO storage.objects(id,bucket_id,name,version,metadata) VALUES($1,'web-bank-proof',$2,'new','{}')",[randomUUID(),x.up.path])).rejects.toThrow('web_bank_proof_storage_not_admitted');
  expect(await complete(x.up.upload_id,lease,null,null,true)).toBe(true);
 });
 it('accepted file and even linked proof after artificial accepted_at divergence never enter cleanup',async()=>{
  const b=await managed(),x=await upload(b),validationLease=randomUUID();
  expect(await role('service_role',()=>svc('upload_lease',[b.s.business,b.order,b.rev,b.offer,b.s.owner,b.secret,x.up.upload_id,validationLease]))).toBeTruthy();
  const proof=await role('service_role',()=>svc('proof_accept',[b.s.business,b.order,b.rev,b.offer,b.s.owner,b.secret,randomUUID(),null,x.up.upload_id,validationLease,x.obj,x.version,digest(),'image/png',1234]));
  expect(proof.proof_id).toBeTruthy();await expire(x.up.upload_id);
  const l=randomUUID();expect(findClaim(await claims(l),x.up.upload_id)).toBeUndefined();await expect(remove(x.up.path)).rejects.toThrow('web_bank_proof_storage_immutable');
  await rows('UPDATE private.web_bank_uploads_644 SET accepted_at=NULL WHERE id=$1',[x.up.upload_id]);
  expect(findClaim(await claims(l),x.up.upload_id)).toBeUndefined();expect(await complete(x.up.upload_id,l,x.obj,x.version)).toBe(false);
  expect(await role('service_role',()=>svc('proof_view',[b.s.business,b.order,b.offer,proof.proof_id,b.s.owner]))).toMatchObject({path:x.up.path});
 });
 it('malformed object version is skipped and does not block later valid proof cleanup',async()=>{
  const b=await managed(),a=await upload(b,false),c=await upload(b);await rows("INSERT INTO storage.objects(id,bucket_id,name,metadata) VALUES($1,'web-bank-proof',$2,'{}')",[randomUUID(),a.up.path]);
  await expire(a.up.upload_id);await expire(c.up.upload_id);const lease=randomUUID();const list=await claims(lease);
  expect(findClaim(list,a.up.upload_id)).toBeUndefined();expect(findClaim(list,c.up.upload_id)).toBeTruthy();
 });
 it('concurrent claims skip locked upload, never give simultaneous authority',async()=>{
  const b=await managed(),x=await upload(b),l1=randomUUID(),l2=randomUUID();await expire(x.up.upload_id);
  const a=new Client({connectionString:url}),c=new Client({connectionString:url});await Promise.all([a.connect(),c.connect()]);
  try{
   await a.query('SET ROLE service_role');await c.query('SET ROLE service_role');await a.query('BEGIN');
   expect(findClaim(await m650('proof_cleanup_claim',[l1,20],a),x.up.upload_id)).toBeTruthy();
   expect(findClaim(await m650('proof_cleanup_claim',[l2,20],c),x.up.upload_id)).toBeUndefined();
   await a.query('COMMIT');expect(findClaim(await m650('proof_cleanup_claim',[l2,20],c),x.up.upload_id)).toBeUndefined();
   await remove(x.up.path);expect(await complete(x.up.upload_id,l1,x.obj,x.version)).toBe(true);
  }finally{await a.query('ROLLBACK').catch(()=>{});await Promise.all([a.end(),c.end()]);}
 });
 it('rollback refuses durable upload even after verified cleanup',async()=>{
  await expect(db.query(rollback)).rejects.toThrow('M650 rollback refused: durable upload authority or dependent function exists');await db.query('ROLLBACK');
  expect(await val("SELECT to_regclass('private.web_bank_upload_maintenance_650') IS NOT NULL r")).toBe(true);
 });
});
