/** M640 on a dedicated clone of the full migration-replayed PG17 catalog.
 * Private calls run as the migration owner solely for disposable proof. Service
 * and browser roles cannot call these authorities in this migration.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.WEB_BANK_TENDER_640_TEST_DATABASE_URL;
if (!url) throw new Error('WEB_BANK_TENDER_640_TEST_DATABASE_URL required');
const u = new URL(url);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || u.pathname !== '/waaiio_web_bank_tender_640_test') {
  throw new Error('Dedicated local full-schema M640 test database required');
}
const migration = readFileSync('supabase/migrations/640_web_bank_tender_authority.sql', 'utf8');
const rollback = readFileSync('docs/ops/640-web-bank-tender-authority-rollback.sql', 'utf8');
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
const place = (s: Shop, t: string, method='card', payload: unknown=body(s), conn=db) =>
  val('SELECT private.web_tender_place_640($1,$2,$3,$4,$5) r', [t,s.business,s.owner,JSON.stringify(payload),method],conn);
const oldPlace = (s: Shop,t:string,conn=db) => val('SELECT public.svc_web_checkout_place_order($1,$2,$3,$4) r',[t,s.business,s.owner,JSON.stringify(body(s))],conn);
const tender = (id:string) => one('SELECT * FROM public.web_order_tenders WHERE order_id=$1',[id]);
const offer = (id:string) => one('SELECT * FROM public.web_order_bank_offers WHERE id=$1',[id]);
const openOffer = (s:Shop,id:string,revision=1,conn=db) => val('SELECT private.web_tender_open_offer_640($1,$2,$3) r',[s.business,id,revision],conn);
const close = (s:Shop,id:string,revision:number,offerId:string|null,action:string,attested:boolean|null,actor:string|null=s.owner,conn=db) =>
  val('SELECT private.web_tender_close_640($1,$2,$3,$4,$5,$6,$7) r',[s.business,id,revision,offerId,actor,action,attested],conn);
const claim = (s:Shop,id:string,reference=randomUUID(),revision=1,conn=db) =>
  val("SELECT private.web_tender_claim_card_640($1,$2,$3,'paystack',$4,'NGN') r",[s.business,id,revision,reference],conn);
const terminal = (s:Shop,id:string,attemptId:string,revision=1) => val('SELECT private.web_tender_terminal_card_640($1,$2,$3,$4) r',[s.business,id,revision,attemptId]);
const dispatch = (s:Shop,id:string,attemptId:string,revision=1,conn=db) => val('SELECT private.web_tender_dispatch_card_640($1,$2,$3,$4) r',[s.business,id,revision,attemptId],conn);
const stock = async(s:Shop) => Number((await one('SELECT stock_quantity FROM public.products WHERE id=$1',[s.product])).stock_quantity);
const stats = (s:Shop,t:string) => one("SELECT (SELECT count(*)::int FROM orders WHERE business_id=$1) orders,(SELECT stock_quantity FROM products WHERE id=$2) stock,(SELECT used_at IS NULL AND order_id IS NULL FROM web_checkout_tokens WHERE id=$3) unused,(SELECT count(*)::int FROM web_order_tenders WHERE business_id=$1) tenders",[s.business,s.product,t]);
const oldBindings = (t:string,conn=db) => one('SELECT used_at,order_id FROM web_checkout_tokens WHERE id=$1',[t],conn);

async function payment(s:Shop,id:string,attemptId:string,tax=false,revision=1) {
  return transaction(async conn=>{
    expect(await val('SELECT private.web_tender_permit_card_row_640($1,$2,$3,$4) r',[s.business,id,revision,attemptId],conn)).toBe(true);
    const attempt=await one('SELECT * FROM web_order_card_attempts WHERE id=$1',[attemptId],conn);
    let paymentId: string;
    if(tax){
      const result=await val('SELECT public.reserve_merchant_tax_payment_980($1) r',[JSON.stringify({
        business_id:s.business,order_id:id,user_id:s.owner,amount:Number(attempt.amount),currency:attempt.currency,
        gateway:attempt.gateway,gateway_reference:attempt.intent_reference,fee_policy_version:0,transaction_category:'ordering',
        metadata:{order_id:id,source:'web_shop',channel:'web',_confirmation_origin:'web',payment_origin:'platform'}
      })],conn);
      expect(result.taxable).toBe(true);
      paymentId=result.payment.id;
    } else {
      paymentId=(await one("INSERT INTO payments(business_id,order_id,user_id,amount,currency,gateway,gateway_reference,status,payment_authority_version,fee_policy_version,provider_init_state,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,'pending',1,0,'pre_dispatch',$8) RETURNING id",[s.business,id,s.owner,attempt.amount,attempt.currency,attempt.gateway,attempt.intent_reference,JSON.stringify({order_id:id,source:'web_shop',channel:'web',_confirmation_origin:'web',payment_origin:'platform'})],conn)).id;
    }
    expect(await val('SELECT private.web_tender_bind_card_640($1,$2,$3,$4,$5) r',[s.business,id,revision,attemptId,paymentId],conn)).toBe(true);
    if(tax){
      // The canonical fee authority updates the already-bound payment before
      // provider dispatch, exactly as required by the existing M532 guard.
      const fee=await val('SELECT public.bind_merchant_tax_fee_980($1) r',[paymentId],conn);
      expect(fee).toMatchObject({version:1,currency:attempt.currency,grossAmount:Number(attempt.amount)*100});
      expect((await one('SELECT tax_fee_basis FROM payments WHERE id=$1',[paymentId],conn)).tax_fee_basis).toEqual(fee);
      expect((await one('SELECT fee_basis FROM merchant_tax_payment_ledger WHERE payment_id=$1',[paymentId],conn)).fee_basis).toEqual(fee);
    }
    return paymentId;
  });
}
async function webTaxOrder(s:Shop){
  const items=[{product_id:s.product,quantity:1,unit_price:100},{product_id:s.product,quantity:2,unit_price:100}];
  const quote=await val("SELECT public.create_order_atomic(p_bot_session_id:=NULL,p_business_id:=$1,p_user_id:=$2,p_items:=$3,p_validate_products:=true,p_preview:=true,p_channel:='web') r",[s.business,s.owner,JSON.stringify(items)]);
  const payload={total_amount:quote.server_total,discount_amount:quote.server_discount,volume_discount_amount:quote.server_volume_discount,tax_snapshot:quote.tax_snapshot,items};
  const t=await token(s);
  const placed=await place(s,t,'card',payload);
  expect(placed.tax_snapshot).toEqual(quote.tax_snapshot);
  return {t,placed,quote};
}
async function waitBlocked(waiterPid:number, blockerPid:number) {
  const deadline=Date.now()+5000;
  while(Date.now()<deadline){
    const found=await one('SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) blocked',[blockerPid,waiterPid]);
    if(found.blocked)return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw new Error('Expected the actual PostgreSQL competing row/advisory lock');
}
const catalog=()=>rows("SELECT n.nspname||'.'||p.oid::regprocedure::text AS id,pg_get_functiondef(p.oid) AS body,p.proacl::text AS acl FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.proname IN ('submit_transfer_proof','confirm_order_transfer_atomic','reject_order_transfer_atomic','cancel_stale_order_atomic','cancel_order_immediate','apply_order_stock_once') OR (n.nspname='private' AND p.proname LIKE 'web_tender_%_640') ORDER BY 1");

/** Test-only controlled state representing a previously created offer near or
 * past its hard deadline. The real private close/reopen authority runs unchanged;
 * only fixture timestamps are historic. Existing guarded transfer/marker writes
 * are performed using the same private transaction permission and cleared.
 */
async function agedOffer(s:Shop,delta:string){
  const placed=await place(s,await token(s));
  return transaction(async conn=>{
    const id=placed.order_id;
    const times=await one("SELECT clock_timestamp()+($1::interval)-interval '24 hours' AS start,clock_timestamp()+($1::interval) AS deadline",[delta],conn);
    // Derive both times from exactly the same database timestamp for the constraint.
    const start=times.start;
    const deadline=(await one("SELECT $1::timestamptz+interval '24 hours' AS deadline",[start],conn)).deadline;
    const ref='WB-'+randomUUID().replace(/-/g,'').slice(0,16).toUpperCase();
    await rows("UPDATE web_order_tenders SET method='bank_transfer',bank_window_started_at=$2,bank_deadline=$3 WHERE order_id=$1",[id,start,deadline],conn);
    await rows("INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),$1,'offer')",[id],conn);
    const transfer=(await one("INSERT INTO pending_transfers(business_id,order_id,customer_phone,customer_name,expected_amount,currency,reference_code,status,created_at,expires_at,metadata) VALUES($1,$2,$3,'Ada Obi',20000,'NGN',$4,'pending',$5,$6,$7) RETURNING id",[s.business,id,s.phone,ref,start,deadline,JSON.stringify({_confirmation_origin:'web',source:'web_shop'})],conn)).id;
    const offered=(await one("INSERT INTO web_order_bank_offers(business_id,order_id,revision,transfer_id,reference_code,expected_amount,currency,bank_account_id,bank_name,account_number,account_name,created_at,expires_at) VALUES($1,$2,1,$3,$4,20000,'NGN',$5,'Bank A','1234567890','Merchant A',$6,$7) RETURNING id",[s.business,id,transfer,ref,s.account,start,deadline],conn)).id;
    await rows("UPDATE order_stock_applications SET reservation_class='bank_transfer',expires_at=$2 WHERE order_id=$1",[id,deadline],conn);
    await rows("DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=$1",[id],conn);
    return {order_id:id,offer_id:offered,transfer,deadline};
  });
}

describe('M640 inert managed web tender (real PG17)',()=>{
  beforeAll(async()=>{
    db=new Client({connectionString:url});await db.connect();
    expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeGreaterThanOrEqual(170000);
    expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeLessThan(180000);
    // Supabase's auth.users has these identity fields. The disposable oracle's
    // reduced auth stub omits them; as in the rider authority PG tests, extend
    // the clone only so the real auth identity branch is exercised.
    await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
    await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone text');
    await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_confirmed_at timestamptz');
    await rows("INSERT INTO platform_settings(key,value) VALUES('minimum_bank_transfer','{\"NG\":1,\"GH\":1}'::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
  });
  afterAll(async()=>{await db?.end();});

  it('empty rollback restores exact predecessor and reapply is exact and inert',async()=>{
    const before=await catalog();
    expect(before.filter(x=>x.id.includes('web_tender_')).length).toBe(20);
    await db.query(rollback);
    expect((await one("SELECT to_regclass('public.web_order_tenders') IS NULL gone")).gone).toBe(true);
    expect((await catalog()).filter(x=>x.id.includes('web_tender_'))).toHaveLength(0);
    await db.query(migration);
    expect(await catalog()).toEqual(before);
    await db.query(migration);
    expect(await catalog()).toEqual(before);
  });

  it('no public admissions, owner-only functions and service read-only tables with RLS',async()=>{
    const f=await rows("SELECT p.oid::regprocedure::text id,p.proname,p.prosecdef,p.proconfig,pg_get_userbyid(p.proowner) owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private' AND p.proname LIKE 'web_tender_%_640'");
    expect(f).toHaveLength(20);
    expect(f.filter(fn=>fn.proname==='web_tender_open_offer_640')).toHaveLength(1);
    for(const fn of f){
      const searchPath=fn.proname==='web_tender_open_offer_640'?'search_path=pg_catalog, extensions':'search_path=""';
      expect(fn).toMatchObject({prosecdef:true,proconfig:[searchPath],owner:'postgres'});
      for(const r of ['anon','authenticated','service_role']) expect(await val("SELECT has_function_privilege($1,$2,'EXECUTE') r",[r,fn.id])).toBe(false);
    }
    for(const r of ['anon','authenticated','service_role']) expect(await val("SELECT has_schema_privilege($1,'extensions','CREATE') r",[r])).toBe(false);
    expect(await val("SELECT EXISTS(SELECT 1 FROM pg_namespace n,LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) a WHERE n.nspname='extensions' AND a.grantee=0 AND a.privilege_type='CREATE') r")).toBe(false);
    for(const table of ['web_order_tenders','web_order_bank_offers','web_order_card_attempts','web_order_tender_events']){
      expect(await val("SELECT relrowsecurity r FROM pg_class WHERE oid=$1::regclass",['public.'+table])).toBe(true);
      for(const r of ['anon','authenticated','service_role']){
        expect(await val("SELECT has_table_privilege($1,$2,'SELECT') r",[r,'public.'+table])).toBe(r==='service_role');
        for(const access of ['INSERT','UPDATE','DELETE','TRUNCATE']) expect(await val("SELECT has_table_privilege($1,$2,$3) r",[r,'public.'+table,access])).toBe(false);
      }
    }
    const s=await shop(),t=await token(s);
    await expect(role('service_role',()=>place(s,t))).rejects.toThrow(/permission denied/);
    expect(await stats(s,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
  });

  it('old ordinary web card placement and replay still use the original link and cancellation',async()=>{
    const s=await shop(),t=await token(s);
    const p=await role('service_role',()=>oldPlace(s,t));
    expect(p.created).toBe(true);
    expect((await oldBindings(t)).order_id).toBe(p.order_id);
    expect(await role('service_role',()=>oldPlace(s,t))).toMatchObject({replay:true,order_id:p.order_id});
    expect(await tender(p.order_id)).toBeUndefined();
    expect(await role('service_role',()=>val("SELECT public.cancel_order_immediate($1,'customer_cancel') r",[p.order_id]))).toMatchObject({cancelled:true,stock_restored:true});
    expect(await stock(s)).toBe(10);
    expect(await place(s,t)).toEqual({error:'token_already_used'});
  });

  it('ordinary WhatsApp creates and confirms a channel-bound transfer through its unchanged authority',async()=>{
    const s=await shop(),session=randomUUID(),channel=randomUUID();
    const digits='23481'+String(Math.floor(Math.random()*1_000_000_000)).padStart(9,'0');
    await rows("INSERT INTO whatsapp_channels(id,country_code,channel_type,provider,phone_number,phone_number_id,waba_id,connection_status,meta_access_token) VALUES($1,'NG','shared','meta_cloud',$2,$3,'waba','active','test-key')",[channel,digits,'pid'+digits]);
    await rows('INSERT INTO bot_sessions(id,business_id,user_id,whatsapp_number,session_data) VALUES($1,$2,$3,$4,$5)',[session,s.business,s.owner,s.phone,JSON.stringify({_inbound_channel_id:channel})]);
    const created=await role('service_role',()=>val("SELECT public.create_order_atomic(p_bot_session_id:=$1,p_business_id:=$2,p_user_id:=$3,p_items:=$4,p_validate_products:=true,p_total_amount:=200,p_expected_total:=200,p_channel:='whatsapp') r",[session,s.business,s.owner,JSON.stringify(body(s).items)]));
    const offered=await role('service_role',()=>val("SELECT public.create_transfer_with_reservation($1,$2,$3,'Ada Obi','NG',24) r",[created.order_id,s.business,s.phone]));
    expect(offered).toMatchObject({expected_amount:20000,inbound_channel_id:channel});
    expect(await role('service_role',()=>val("SELECT public.submit_transfer_proof($1,$2,'reference',NULL,'ref',NULL,false) r",[offered.transfer_id,s.business]))).toMatchObject({submitted:true});
    expect(await role('service_role',()=>val('SELECT public.confirm_order_transfer_atomic($1,$2,$3,$4,true) r',[offered.transfer_id,created.order_id,s.business,s.owner]))).toMatchObject({confirmed:true});
    expect(await tender(created.order_id)).toBeUndefined();
    expect(await stock(s)).toBe(8);
  });

  it('managed placement isolates the legacy token and retains the verified contact and single use',async()=>{
    const s=await shop(),t=await token(s),p=await place(s,t);
    expect(p).toMatchObject({created:true,revision:1,method:'card'});
    const bound=await oldBindings(t);
    expect(bound.used_at).toBeInstanceOf(Date);expect(bound.order_id).toBeNull();
    expect(await tender(p.order_id)).toMatchObject({business_id:s.business,original_token_id:t,customer_user_id:s.owner,
       verified_phone:s.phone,verified_email:s.email,name_first:'Ada',name_last:'Obi',consumed_at:bound.used_at});
    expect(await place(s,t,'bank_transfer')).toMatchObject({replay:true,order_id:p.order_id,revision:1,method:'card'});
    expect(await role('service_role',()=>oldPlace(s,t))).toEqual({error:'token_already_used'});
    expect(await role('service_role',()=>val('SELECT public.svc_web_checkout_verify($1,$2,$3) r',[t,s.phone,'phone-hash']))).toEqual({error:'token_already_used'});
    expect(await role('service_role',()=>val('SELECT public.svc_web_checkout_verify_email($1,$2) r',[t,'email-hash']))).toEqual({error:'token_already_used'});
    const fresh=await token(s);
    expect(await role('service_role',()=>oldPlace(s,fresh))).toEqual({error:'unpaid_order_exists',order_id:p.order_id});
    expect((await oldBindings(fresh)).used_at).toBeNull();
    expect(await stock(s)).toBe(8);
  });

  it('wrong business, unverified and expired tokens fail without writes; unverified email is not stored',async()=>{
    const a=await shop(),b=await shop(),unverified=await token(a,{verified:false}),expired=await token(a,{expires:'-1 minute'});
    expect(await place(b,unverified)).toEqual({error:'token_not_found'});
    expect(await place(a,unverified)).toEqual({error:'not_verified'});
    expect(await place(a,expired)).toEqual({error:'token_expired'});
    expect(await stats(a,unverified)).toEqual({orders:0,stock:10,unused:true,tenders:0});
    const t=await token(a,{emailVerified:false}),p=await place(a,t);
    expect((await tender(p.order_id)).verified_email).toBeNull();
    expect(await val('SELECT private.web_tender_place_640($1,$2,$3,$4,$5) r',[t,a.business,b.owner,JSON.stringify(body(a)),'card'])).toEqual({error:'token_already_used'});
  });

  it('fresh managed identity requires the verified auth user, with verified email taking precedence',async()=>{
    const s=await shop(),wrong=await token(s,{email:'different@example.test',emailVerified:true});
    expect(await place(s,wrong)).toEqual({error:'identity_mismatch'});
    expect(await stats(s,wrong)).toEqual({orders:0,stock:10,unused:true,tenders:0});
    const outsider=randomUUID();
    await rows('INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,NULL)',[outsider,'DIFFERENT@example.test']);
    expect(await val('SELECT private.web_tender_place_640($1,$2,$3,$4,$5) r',[wrong,s.business,outsider,JSON.stringify(body(s)),'card'])).toEqual({error:'identity_mismatch'});
    await rows('UPDATE auth.users SET email_confirmed_at=now() WHERE id=$1',[outsider]);
    const result=await val('SELECT private.web_tender_place_640($1,$2,$3,$4,$5) r',[wrong,s.business,outsider,JSON.stringify(body(s)),'card']);
    expect(result.created).toBe(true);
    expect((await tender(result.order_id)).customer_user_id).toBe(outsider);
    expect((await tender(result.order_id)).verified_email).toBe('different@example.test');
    const phoneShop=await shop(),t=await token(phoneShop,{email:'unverified@example.test',emailVerified:false});
    await rows('UPDATE auth.users SET phone_confirmed_at=NULL WHERE id=$1',[phoneShop.owner]);
    expect(await place(phoneShop,t)).toEqual({error:'identity_mismatch'});
    expect(await stats(phoneShop,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
    await rows('UPDATE auth.users SET phone_confirmed_at=now(),phone=$2 WHERE id=$1',[phoneShop.owner,phoneShop.phone.slice(1)]);
    const byPhone=await place(phoneShop,t);
    expect(byPhone.created).toBe(true);expect((await tender(byPhone.order_id)).verified_email).toBeNull();
  });

  it('managed gate uses current shop settings and explicit ordering or the active legacy category template',async()=>{
    const legacy=await shop({legacyOrdering:true,category:'shop'}),legacyToken=await token(legacy);
    expect((await one("SELECT default_capabilities ? 'ordering' ordering FROM category_templates WHERE key='shop' AND is_active")).ordering).toBe(true);
    expect(await place(legacy,legacyToken)).toMatchObject({created:true});
    // Historical restaurant template is different from the app's static cache
    // fallback. Keep new managed activation closed until compatibility is proved.
    const restaurant=await shop({legacyOrdering:true}),restaurantToken=await token(restaurant);
    expect((await one("SELECT default_capabilities ? 'ordering' ordering FROM category_templates WHERE key='restaurant' AND is_active")).ordering).toBe(false);
    expect(await place(restaurant,restaurantToken)).toEqual({error:'web_checkout_not_available'});
    expect(await stats(restaurant,restaurantToken)).toEqual({orders:0,stock:10,unused:true,tenders:0});
    const disabled=await shop(),t=await token(disabled);
    await rows("UPDATE business_capabilities SET is_enabled=false WHERE business_id=$1 AND capability='ordering'",[disabled.business]);
    expect(await place(disabled,t)).toEqual({error:'web_checkout_not_available'});
    expect(await stats(disabled,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
    for(const update of [
      "UPDATE businesses SET bot_code=NULL WHERE id=$1",
      "UPDATE businesses SET metadata=metadata||'{\"web_shop_enabled\":false}'::jsonb WHERE id=$1",
      "UPDATE businesses SET metadata=metadata||'{\"custom_order_mode\":true}'::jsonb WHERE id=$1",
      "UPDATE businesses SET metadata=metadata||'{\"logistics_mode\":true}'::jsonb WHERE id=$1",
    ]){
      const s=await shop(),tokenId=await token(s);
      await rows(update,[s.business]);
      expect(await place(s,tokenId)).toEqual({error:'web_checkout_not_available'});
      expect(await stats(s,tokenId)).toEqual({orders:0,stock:10,unused:true,tenders:0});
    }
  });

  it('Verify admin-managed rows preserve the legacy public ordering fallback, but explicit disabled ordering denies',async()=>{
    for(const enabled of [true,false]){
      const s=await shop({legacyOrdering:true,category:'shop'}),t=await token(s);
      // Disposable database fixtures represent enabled and revoked managed rows;
      // neither is a configured public capability and neither is a Verify activation.
      await rows("INSERT INTO business_capabilities(business_id,capability,is_enabled) VALUES($1,'genuine_check',$2)",[s.business,enabled]);
      expect(await place(s,t)).toMatchObject({created:true});
    }
    const s=await shop(),t=await token(s);
    await rows("INSERT INTO business_capabilities(business_id,capability,is_enabled) VALUES($1,'genuine_check',true) ON CONFLICT(business_id,capability) DO UPDATE SET is_enabled=true",[s.business]);
    await rows("UPDATE business_capabilities SET is_enabled=false WHERE business_id=$1 AND capability='ordering'",[s.business]);
    expect(await place(s,t)).toEqual({error:'web_checkout_not_available'});
    expect(await stats(s,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
  });

  it('Ghana offers neither managed web checkout method even with an active merchant bank account',async()=>{
    const s=await shop({country:'GH'}),t=await token(s);
    expect(await place(s,t,'card')).toEqual({error:'web_checkout_not_available'});
    expect(await place(s,t,'bank_transfer')).toEqual({error:'web_checkout_not_available'});
    expect(await stats(s,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
  });

  it('authoritative active country route admits only exact Stripe or Paystack and current currency',async()=>{
    const ng=await shop(),ngOrder=await place(ng,await token(ng));
    for(const [gateway,currency] of [['flutterwave','NGN'],['square','NGN'],['paypal','NGN'],['stripe','NGN'],['paystack','USD']]){
      expect(await val('SELECT private.web_tender_claim_card_640($1,$2,1,$3,$4,$5) r',[ng.business,ngOrder.order_id,gateway,randomUUID(),currency])).toEqual({error:'card_not_available'});
    }
    expect((await one('SELECT count(*)::int n FROM web_order_card_attempts WHERE order_id=$1',[ngOrder.order_id])).n).toBe(0);
    expect(await claim(ng,ngOrder.order_id)).toMatchObject({state:'pre_dispatch'});
    const us=await shop({country:'US'}),usOrder=await place(us,await token(us));
    expect(await val('SELECT private.web_tender_claim_card_640($1,$2,1,$3,$4,$5) r',[us.business,usOrder.order_id,'paystack',randomUUID(),'USD'])).toEqual({error:'card_not_available'});
    expect(await val('SELECT private.web_tender_claim_card_640($1,$2,1,$3,$4,$5) r',[us.business,usOrder.order_id,'stripe',randomUUID(),'USD'])).toMatchObject({state:'pre_dispatch'});
  });

  it('inactive and unsupported active country routes fail closed before managed placement',async()=>{
    const s=await shop({country:'US'}),t=await token(s);
    await db.query('BEGIN');
    try{
      await rows("UPDATE countries SET is_active=false WHERE code='US'");
      expect(await place(s,t)).toEqual({error:'web_checkout_not_available'});
      expect(await stats(s,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
    }finally{await db.query('ROLLBACK');}
    await db.query('BEGIN');
    try{
      // The fresh replay does not contain live commercial messaging settings.
      // Seed a complete transaction-scoped fixture before the actual M378
      // activation guard, including the currently active USD/US market.
      const markets: {code:string;currency_code:string}[]=await rows('SELECT code,currency_code FROM countries WHERE is_active ORDER BY code');
      const pricing: Record<string,{rates:Record<string,{'*':number}>;default_spend_cap_minor:number}>={};
      const trial: Record<string,number>={};
      const growth: Record<string,number>={};
      const business: Record<string,number>={};
      for(const market of markets){
        pricing[market.currency_code]??={rates:{},default_spend_cap_minor:5000000};
        pricing[market.currency_code].rates[market.code]={'*':400};
        trial[market.currency_code]=50000;
        growth[market.currency_code]=100000;
        business[market.currency_code]=200000;
      }
      expect(pricing.USD.rates.US).toBeDefined();
      const bundle={messaging_pricing:pricing,trial_credit_minor_by_currency:trial,subscription_included_minor_by_tier_currency:{growth,business}};
      await rows(`INSERT INTO platform_config_versions(config_snapshot,effective_from)
        SELECT config_snapshot||$1::jsonb,clock_timestamp() FROM platform_config_versions
        WHERE effective_from<=clock_timestamp() ORDER BY effective_from DESC LIMIT 1`,[JSON.stringify(bundle)]);
      // Same test-only transaction-scoped country/provider config authority used
      // by the repository's provider-neutral migration tests; no external provider.
      await rows("SELECT set_config('waaiio.gateway_switch_auth','true',true),set_config('waaiio.provider_ref_auth','true',true)");
      await rows("UPDATE countries SET payment_gateway='flutterwave',pricing=jsonb_set(jsonb_set(pricing,'{growth,provider_plan_refs}',COALESCE(pricing->'growth'->'provider_plan_refs','{}'::jsonb)||'{\"flutterwave\":\"fixture-growth\"}'::jsonb),'{business,provider_plan_refs}',COALESCE(pricing->'business'->'provider_plan_refs','{}'::jsonb)||'{\"flutterwave\":\"fixture-business\"}'::jsonb) WHERE code='US'");
      expect(await one("SELECT is_active,payment_gateway FROM countries WHERE code='US'")).toEqual({is_active:true,payment_gateway:'flutterwave'});
      expect(await place(s,t)).toEqual({error:'web_checkout_not_available'});
      expect(await stats(s,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
    }finally{await db.query('ROLLBACK');}
  });

  it('market availability is checked again before permit and dispatch; safe pre-dispatch release stays possible',async()=>{
    const s=await shop(),p=await place(s,await token(s)),a=await claim(s,p.order_id);
    await db.query('BEGIN');
    try{
      await rows("UPDATE countries SET is_active=false WHERE code='NG'");
      expect(await val('SELECT private.web_tender_permit_card_row_640($1,$2,1,$3) r',[s.business,p.order_id,a.attempt_id])).toBe(false);
      expect(await openOffer(s,p.order_id)).toEqual({error:'bank_not_available'});
      expect((await one('SELECT count(*)::int n FROM payments WHERE order_id=$1',[p.order_id])).n).toBe(0);
    }finally{await db.query('ROLLBACK');}
    const pay=await payment(s,p.order_id,a.attempt_id);
    await db.query('BEGIN');
    try{
      await rows("UPDATE countries SET is_active=false WHERE code='NG'");
      expect(await dispatch(s,p.order_id,a.attempt_id)).toBe(false);
      expect((await one('SELECT provider_init_state FROM payments WHERE id=$1',[pay])).provider_init_state).toBe('pre_dispatch');
      expect(await terminal(s,p.order_id,a.attempt_id)).toBe(true);
      expect(await one('SELECT status,gateway_status FROM payments WHERE id=$1',[pay])).toEqual({status:'failed',gateway_status:'not_dispatched'});
    }finally{await db.query('ROLLBACK');}
    expect(await dispatch(s,p.order_id,a.attempt_id)).toBe(true);
  });

  it('preserves exact M638 repeated-line quote, tax snapshot and inventory reservation',async()=>{
    const s=await shop({tax:true}),{placed,quote}=await webTaxOrder(s);
    const row=await one('SELECT tax_snapshot,total_amount FROM orders WHERE id=$1',[placed.order_id]);
    expect(row.tax_snapshot).toEqual(quote.tax_snapshot);
    expect(Number(row.total_amount)).toBe(quote.server_total);
    expect(new Set(quote.tax_snapshot.lines.map((line:{id:string})=>line.id)).size).toBe(quote.tax_snapshot.lines.length);
    expect(await stock(s)).toBe(7);
    expect((await one('SELECT count(*)::int n FROM order_items WHERE order_id=$1',[placed.order_id])).n).toBe(2);
  });

  it('bank ineligible cases roll back token, order, stock and audit atomically',async()=>{
    for(const opts of [{tier:'free'},{enabled:false},{country:'US'},{account:false}]){
      const s=await shop(opts),t=await token(s);
      await expect(place(s,t,'bank_transfer')).rejects.toThrow(/managed_web_bank_offer_refused:bank_not_available/);
      expect(await stats(s,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
    }
    // Products are integer major units. Use the real exclusive-tax quote to
    // reach a fractional total and exercise the whole-unit bank boundary.
    const s=await shop({tax:true,price:100}),t=await token(s);
    const items=[{product_id:s.product,quantity:1,unit_price:100}];
    const quote=await val("SELECT public.create_order_atomic(p_bot_session_id:=NULL,p_business_id:=$1,p_user_id:=$2,p_items:=$3,p_validate_products:=true,p_preview:=true,p_channel:='web') r",[s.business,s.owner,JSON.stringify(items)]);
    expect(quote.server_total).toBe(107.5);
    expect(quote.tax_snapshot).toMatchObject({netAmount:10000,taxAmount:750,grossAmount:10750});
    const payload={total_amount:quote.server_total,discount_amount:quote.server_discount,volume_discount_amount:quote.server_volume_discount,tax_snapshot:quote.tax_snapshot,items};
    await expect(place(s,t,'bank_transfer',payload)).rejects.toThrow(/managed_web_bank_offer_refused:bank_not_available/);
    expect(await stats(s,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
  });

  it('bank placement commits identical 24h hard/transfer/stock deadlines and immutable account instructions',async()=>{
    const s=await shop(),t=await token(s),p=await place(s,t,'bank_transfer'),o=await offer(p.offer_id),td=await tender(p.order_id);
    expect(o).toMatchObject({order_id:p.order_id,business_id:s.business,revision:1,state:'open',expected_amount:20000,currency:'NGN',
      bank_account_id:s.account,bank_name:'Bank A',account_number:'1234567890',account_name:'Merchant A',accepted_proof_id:null});
    expect(o.expires_at.getTime()-o.created_at.getTime()).toBe(24*60*60*1000);
    expect(td.bank_deadline).toEqual(o.expires_at);
    expect(td.bank_window_started_at).toEqual(o.created_at);
    const pt=await one('SELECT * FROM pending_transfers WHERE id=$1',[o.transfer_id]);
    expect(pt).toMatchObject({expires_at:o.expires_at,expected_amount:20000,currency:'NGN',metadata:{_confirmation_origin:'web',source:'web_shop'}});
    expect(await one('SELECT reservation_class,expires_at FROM order_stock_applications WHERE order_id=$1',[p.order_id])).toEqual({reservation_class:'bank_transfer',expires_at:o.expires_at});
    await rows("UPDATE business_bank_accounts SET account_number='9999999999' WHERE id=$1",[s.account]);
    expect(await openOffer(s,p.order_id)).toEqual({offer_id:o.id,replay:true,revision:1});
    expect(await place(s,t,'bank_transfer')).toMatchObject({replay:true,offer_id:o.id,revision:1});
    expect(await offer(o.id)).toEqual(o);
    expect((await oldBindings(t)).order_id).toBeNull();
  });

  it('legacy proof/confirm/reject/cancel/stale and stock paths cannot mutate managed bank orders',async()=>{
    const s=await shop(),p=await place(s,await token(s),'bank_transfer'),o=await offer(p.offer_id);
    expect(await role('service_role',()=>val("SELECT public.submit_transfer_proof($1,$2,'reference',NULL,'ref',NULL,false) r",[o.transfer_id,s.business]))).toEqual({submitted:false,reason:'managed_web_authority_required'});
    expect(await role('service_role',()=>val('SELECT public.confirm_order_transfer_atomic($1,$2,$3,$4,true) r',[o.transfer_id,p.order_id,s.business,s.owner]))).toEqual({confirmed:false,reason:'managed_web_authority_required'});
    expect(await role('service_role',()=>val('SELECT public.reject_order_transfer_atomic($1,$2,$3,$4) r',[o.transfer_id,p.order_id,s.business,'merchant_rejected']))).toEqual({rejected:false,reason:'managed_web_authority_required'});
    expect(await role('service_role',()=>val('SELECT public.cancel_stale_order_atomic($1) r',[p.order_id]))).toEqual({cancelled:false,reason:'managed_web_authority_required'});
    expect(await role('service_role',()=>val("SELECT public.cancel_order_immediate($1,'customer_cancel') r",[p.order_id]))).toEqual({cancelled:false,reason:'managed_web_authority_required'});
    expect(await role('service_role',()=>val('SELECT public.apply_order_stock_once($1,NULL,false) r',[p.order_id]))).toEqual({applied:false,reason:'managed_web_authority_required'});
    expect(await one('SELECT status,proof_submitted_at,proof_protected FROM pending_transfers WHERE id=$1',[o.transfer_id])).toEqual({status:'pending',proof_submitted_at:null,proof_protected:false});
    expect(await stock(s)).toBe(8);
  });

  it('raw transfer, stock, order and payment writes are rejected even by the migration owner without authority',async()=>{
    const s=await shop(),p=await place(s,await token(s),'bank_transfer'),o=await offer(p.offer_id);
    await expect(rows("UPDATE pending_transfers SET proof_text='ref' WHERE id=$1",[o.transfer_id])).rejects.toThrow(/managed_web_transfer_requires_authority/);
    await expect(rows("UPDATE order_stock_applications SET expires_at=now() WHERE order_id=$1",[p.order_id])).rejects.toThrow(/managed_web_stock_requires_authority/);
    await expect(rows("UPDATE orders SET status='cancelled' WHERE id=$1",[p.order_id])).rejects.toThrow(/managed_web_order_requires_authority/);
    await expect(rows("INSERT INTO payments(business_id,order_id,amount,currency,gateway,gateway_reference,status) VALUES($1,$2,200,'NGN','direct',$3,'success')",[s.business,p.order_id,randomUUID()])).rejects.toThrow(/managed_web_payment_requires_attempt/);
    expect(await stock(s)).toBe(8);
  });

  it('customer cancel requires current exact offer/revision/actor and affirmative no-funds-sent, restores stock once',async()=>{
    const s=await shop(),p=await place(s,await token(s),'bank_transfer');
    expect(await close(s,p.order_id,1,p.offer_id,'cancel',false)).toEqual({error:'no_funds_sent_confirmation_required'});
    expect(await close(s,p.order_id,1,p.offer_id,'cancel',true,randomUUID())).toEqual({error:'wrong_customer'});
    expect(await close(s,p.order_id,2,p.offer_id,'cancel',true)).toEqual({error:'not_current_tender'});
    expect(await close(s,p.order_id,1,randomUUID(),'cancel',true)).toEqual({error:'not_current_offer'});
    expect(await close(s,p.order_id,1,p.offer_id,'cancel',true)).toMatchObject({cancelled:true,stock_restored:true});
    expect(await stock(s)).toBe(10);
    expect((await offer(p.offer_id)).state).toBe('cancelled');
    expect((await tender(p.order_id)).state).toBe('cancelled');
    expect(await close(s,p.order_id,1,p.offer_id,'cancel',true)).toEqual({error:'not_current_tender'});
    expect(await stock(s)).toBe(10);
    expect(await one("SELECT no_funds_sent,customer_user_id,offer_id FROM web_order_tender_events WHERE order_id=$1 AND event_type='customer_cancelled'",[p.order_id])).toEqual({no_funds_sent:true,customer_user_id:s.owner,offer_id:p.offer_id});
  });

  it('bank-to-card switch gets a bounded immutable card deadline; new bank offer retains first hard deadline',async()=>{
    const s=await shop(),p=await place(s,await token(s),'bank_transfer'),original=await offer(p.offer_id);
    expect(await close(s,p.order_id,1,p.offer_id,'switch_to_card',false)).toEqual({error:'no_funds_sent_confirmation_required'});
    const switched=await close(s,p.order_id,1,p.offer_id,'switch_to_card',true);
    expect(switched).toMatchObject({switched:true,revision:2});
    const td=await tender(p.order_id);
    expect(td.card_deadline.getTime()).toBeLessThanOrEqual(Date.now()+31*60_000);
    expect(td.bank_deadline).toEqual(original.expires_at);
    expect(await close(s,p.order_id,1,p.offer_id,'switch_to_card',true)).toEqual({...switched,replay:true});
    expect((await tender(p.order_id)).card_deadline).toEqual(td.card_deadline);
    const reopened=await openOffer(s,p.order_id,2);
    expect(reopened).toMatchObject({revision:3});
    expect(reopened.offer_id).not.toBe(p.offer_id);
    expect(await openOffer(s,p.order_id,2)).toEqual({...reopened,replay:true});
    expect(await close(s,p.order_id,1,p.offer_id,'switch_to_card',true)).toEqual({error:'not_current_tender'});
    expect((await offer(reopened.offer_id)).expires_at).toEqual(original.expires_at);
    expect((await offer(p.offer_id)).state).toBe('switched');
    expect((await tender(p.order_id)).bank_deadline).toEqual(original.expires_at);
    expect(await stock(s)).toBe(8);
  });

  it('near hard cutoff card window is capped and expired offer cannot switch or extend',async()=>{
    const s=await shop(),p=await agedOffer(s,'5 minutes');
    expect(await close(s,p.order_id,1,p.offer_id,'switch_to_card',true)).toMatchObject({switched:true,revision:2});
    expect((await tender(p.order_id)).card_deadline).toEqual(p.deadline);
    const reopened=await openOffer(s,p.order_id,2);
    expect((await offer(reopened.offer_id)).expires_at).toEqual(p.deadline);
    const e=await shop(),expired=await agedOffer(e,'-1 minute');
    expect(await close(e,expired.order_id,1,expired.offer_id,'switch_to_card',true)).toEqual({error:'bank_window_expired'});
    expect(await close(e,expired.order_id,1,expired.offer_id,'expire',null,null)).toMatchObject({cancelled:true});
    expect(await stock(e)).toBe(10);
    expect((await offer(expired.offer_id)).state).toBe('expired');
  });

  it('bank expires at its own deadline, not the 30-minute web sweep or the WA own-number hold',async()=>{
    const s=await shop(),p=await place(s,await token(s),'bank_transfer');
    expect(await close(s,p.order_id,1,p.offer_id,'expire',null,null)).toEqual({error:'within_hold'});
    expect(await close(s,p.order_id,1,p.offer_id,'expire',null,s.owner)).toEqual({error:'invalid_expiry_actor'});
    expect(await role('service_role',()=>val('SELECT public.cancel_stale_order_atomic($1) r',[p.order_id]))).toEqual({cancelled:false,reason:'managed_web_authority_required'});
    expect(await stock(s)).toBe(8);
  });

  it('pre-dispatch claim fences bank/cancel until conclusively released without creating a payment',async()=>{
    const s=await shop(),p=await place(s,await token(s)),reference=randomUUID(),a=await claim(s,p.order_id,reference);
    expect(a.state).toBe('pre_dispatch');
    expect(await claim(s,p.order_id,reference)).toEqual({attempt_id:a.attempt_id,replay:true,state:'pre_dispatch'});
    expect(await claim(s,p.order_id)).toEqual({error:'card_attempt_unresolved'});
    expect(await dispatch(s,p.order_id,a.attempt_id)).toBe(false);
    expect(await openOffer(s,p.order_id)).toEqual({error:'competing_payment'});
    expect(await close(s,p.order_id,1,null,'cancel',null)).toEqual({error:'competing_payment'});
    expect(await terminal(s,p.order_id,a.attempt_id)).toBe(true);
    expect((await one('SELECT count(*)::int n FROM payments WHERE order_id=$1',[p.order_id])).n).toBe(0);
    expect(await openOffer(s,p.order_id)).toMatchObject({revision:2});
  });

  it('unbound or uncleared private card preparation cannot commit',async()=>{
    const s=await shop(),p=await place(s,await token(s)),a=await claim(s,p.order_id);
    await expect(transaction(async conn=>{
      expect(await val('SELECT private.web_tender_permit_card_row_640($1,$2,1,$3) r',[s.business,p.order_id,a.attempt_id],conn)).toBe(true);
    })).rejects.toThrow(/managed_web_unclosed_transaction_mark/);
    expect((await one('SELECT count(*)::int n FROM private.web_tender_write_marks_640')).n).toBe(0);
    expect(await dispatch(s,p.order_id,a.attempt_id)).toBe(false);
  });

  it('untaxed payment binding and one dispatch CAS fence ambiguous and raw terminal labels until verified authority exists',async()=>{
    const s=await shop(),p=await place(s,await token(s)),a=await claim(s,p.order_id),pay=await payment(s,p.order_id,a.attempt_id);
    expect(await dispatch(s,p.order_id,a.attempt_id)).toBe(true);
    expect(await dispatch(s,p.order_id,a.attempt_id)).toBe(false);
    expect(await terminal(s,p.order_id,a.attempt_id)).toBe(false);
    await rows("UPDATE payments SET status='failed',gateway_status='transport_unknown' WHERE id=$1",[pay]);
    expect(await terminal(s,p.order_id,a.attempt_id)).toBe(false);
    expect(await openOffer(s,p.order_id)).toEqual({error:'competing_payment'});
    // A raw terminal-status string is not a durable provider observation.
    await rows("UPDATE payments SET gateway_status='provider_terminal_failed' WHERE id=$1",[pay]);
    expect(await terminal(s,p.order_id,a.attempt_id)).toBe(false);
    expect(await openOffer(s,p.order_id)).toEqual({error:'competing_payment'});
    expect(await close(s,p.order_id,1,null,'cancel',null)).toEqual({error:'competing_payment'});
    expect((await one('SELECT state FROM web_order_card_attempts WHERE id=$1',[a.attempt_id])).state).toBe('dispatched');
  });

  it('taxable card attempt retains canonical tax reservation and release proof without a competing bank offer',async()=>{
    const s=await shop({tax:true}),{placed}=await webTaxOrder(s),a=await claim(s,placed.order_id),pay=await payment(s,placed.order_id,a.attempt_id,true);
    expect((await one('SELECT released_at FROM merchant_tax_payment_ledger WHERE payment_id=$1',[pay])).released_at).toBeNull();
    expect(await dispatch(s,placed.order_id,a.attempt_id)).toBe(true);
    expect(await terminal(s,placed.order_id,a.attempt_id)).toBe(false);
    expect(await openOffer(s,placed.order_id)).toEqual({error:'competing_payment'});
    const row=await one('SELECT gateway,gateway_reference FROM payments WHERE id=$1',[pay]);
    await rows("UPDATE payments SET status='failed',gateway_status='provider_terminal_failed' WHERE id=$1",[pay]);
    expect(await terminal(s,placed.order_id,a.attempt_id)).toBe(false);
    expect(await val("SELECT public.confirm_merchant_tax_payment_failure_980($1,$2,$3,'failed') r",[pay,row.gateway,row.gateway_reference])).toBe(true);
    expect(await terminal(s,placed.order_id,a.attempt_id)).toBe(true);
    expect((await one('SELECT release_reason FROM merchant_tax_payment_ledger WHERE payment_id=$1',[pay])).release_reason).toBe('provider_declined');
  });

  it('verified card winner binds existing canonical payment and inventory only once',async()=>{
    const s=await shop(),p=await place(s,await token(s)),a=await claim(s,p.order_id),pay=await payment(s,p.order_id,a.attempt_id);
    expect(await dispatch(s,p.order_id,a.attempt_id)).toBe(true);
    // Disposable proof of the downstream stock authority using a seeded provider
    // success. Actual provider confirmation/custody is covered by existing suites.
    await rows("UPDATE payments SET status='success',provider_init_state='provider_confirmed',paid_at=now() WHERE id=$1",[pay]);
    expect(await role('service_role',()=>val('SELECT public.apply_order_stock_once($1,$2,false) r',[p.order_id,pay]))).toMatchObject({applied:true,order_confirmed:true});
    expect(await role('service_role',()=>val('SELECT public.apply_order_stock_once($1,$2,false) r',[p.order_id,pay]))).toMatchObject({applied:true,already_applied:true});
    expect(await stock(s)).toBe(8);
    expect(await tender(p.order_id)).toMatchObject({state:'card_paid',winner_payment_id:pay});
    expect(await one('SELECT status,payment_id FROM orders WHERE id=$1',[p.order_id])).toEqual({status:'confirmed',payment_id:pay});
    expect((await one("SELECT count(*)::int n FROM web_order_tender_events WHERE order_id=$1 AND event_type='card_won'",[p.order_id])).n).toBe(1);
  });

  it('managed-first concurrent old checkout cannot see transient link or create payment/order',async()=>{
    const s=await shop(),t=await token(s),a=new Client({connectionString:url}),b=new Client({connectionString:url});
    await Promise.all([a.connect(),b.connect()]);
    const aPid=Number((await one('SELECT pg_backend_pid() pid',[],a)).pid);
    const bPid=Number((await one('SELECT pg_backend_pid() pid',[],b)).pid);
    try{
      await a.query('BEGIN');const p=await place(s,t,'card',body(s),a);
      expect((await oldBindings(t)).order_id).toBeNull();
      expect((await oldBindings(t)).used_at).toBeNull();
      const old=oldPlace(s,t,b);await waitBlocked(bPid,aPid);
      await a.query('COMMIT');
      expect(await old).toEqual({error:'token_already_used'});
      expect((await oldBindings(t)).order_id).toBeNull();
      expect(await stats(s,t)).toEqual({orders:1,stock:8,unused:false,tenders:1});
      expect((await tender(p.order_id)).original_token_id).toBe(t);
    }finally{await a.query('ROLLBACK').catch(()=>{});await Promise.all([a.end(),b.end()]);}
  });

  it('legacy-first concurrent placement cannot adopt an unmanaged consumed order',async()=>{
    const s=await shop(),t=await token(s),a=new Client({connectionString:url}),b=new Client({connectionString:url});
    await Promise.all([a.connect(),b.connect()]);
    const aPid=Number((await one('SELECT pg_backend_pid() pid',[],a)).pid);
    const bPid=Number((await one('SELECT pg_backend_pid() pid',[],b)).pid);
    try{
      await a.query('BEGIN');const p=await oldPlace(s,t,a);
      const managed=place(s,t,'card',body(s),b);await waitBlocked(bPid,aPid);
      await a.query('COMMIT');
      expect(await managed).toEqual({error:'token_already_used'});
      expect((await oldBindings(t)).order_id).toBe(p.order_id);
      expect(await stats(s,t)).toEqual({orders:1,stock:8,unused:false,tenders:0});
    }finally{await a.query('ROLLBACK').catch(()=>{});await Promise.all([a.end(),b.end()]);}
  });

  it('two connections card claim and bank offer cannot both win; rollback releases claim',async()=>{
    const s=await shop(),p=await place(s,await token(s)),a=new Client({connectionString:url}),b=new Client({connectionString:url});
    await Promise.all([a.connect(),b.connect()]);
    const aPid=Number((await one('SELECT pg_backend_pid() pid',[],a)).pid);
    const bPid=Number((await one('SELECT pg_backend_pid() pid',[],b)).pid);
    try{
      await a.query('BEGIN');const c=await claim(s,p.order_id,randomUUID(),1,a);
      const offerWait=openOffer(s,p.order_id,1,b);await waitBlocked(bPid,aPid);
      await a.query('ROLLBACK');
      expect(await offerWait).toMatchObject({revision:2});
      expect((await one('SELECT count(*)::int n FROM web_order_card_attempts WHERE id=$1',[c.attempt_id])).n).toBe(0);
      expect((await tender(p.order_id)).method).toBe('bank_transfer');
    }finally{await a.query('ROLLBACK').catch(()=>{});await Promise.all([a.end(),b.end()]);}
  });

  it('repeatable read and serializable managed admissions refuse without side effects',async()=>{
    const s=await shop(),t=await token(s);
    for(const isolation of ['REPEATABLE READ','SERIALIZABLE']){
      await db.query('BEGIN ISOLATION LEVEL '+isolation);
      try{await expect(place(s,t)).rejects.toMatchObject({code:'25001'});}
      finally{await db.query('ROLLBACK');}
    }
    expect(await stats(s,t)).toEqual({orders:0,stock:10,unused:true,tenders:0});
  });

  it('M640 rollback refuses durable use and predecessor rollbacks refuse until M640 is removed',async()=>{
    await expect(db.query(rollback)).rejects.toThrow(/M640 rollback refused: durable managed tender state exists/);
    await db.query('ROLLBACK');
    for(const predecessor of ['606-pod-unpaid-order-protection-rollback.sql','595-own-number-transfer-hold-rollback.sql']){
      await expect(db.query(readFileSync('docs/ops/'+predecessor,'utf8'))).rejects.toThrow(/M640.*first/);
      await db.query('ROLLBACK');
    }
    expect((await one('SELECT count(*)::int n FROM web_order_tenders')).n).toBeGreaterThan(0);
  });
});
