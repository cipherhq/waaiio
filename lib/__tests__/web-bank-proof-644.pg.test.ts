/** Inert M644 full-replay disposable PostgreSQL 17 proof. Provider claims are fixtures, not network certification. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.WEB_BANK_PROOF_644_TEST_DATABASE_URL;
if (!url) throw new Error('WEB_BANK_PROOF_644_TEST_DATABASE_URL required');
const u = new URL(url);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || u.pathname !== '/waaiio_web_bank_proof_644_test') {
  throw new Error('Dedicated local full-schema M644 test database required');
}
const migration = readFileSync('supabase/migrations/644_web_bank_proof_authority.sql', 'utf8');
const rollback = readFileSync('docs/ops/644-web-bank-proof-authority-rollback.sql', 'utf8');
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
  const items=[{product_id:s.product,quantity:2,unit_price:100},{product_id:s.product,quantity:2,unit_price:100}];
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


const digest = () => randomUUID().replaceAll('-','') + randomUUID().replaceAll('-','');
type Bank = {s:Shop; order:string; offer:string; revision:number; token:string; secret:string};
const issue = (b:Bank,t=b.token,secret=b.secret,recovery=false,customer=b.s.owner,conn=db) =>
  val('SELECT private.web_bank_credential_issue_644($1,$2,$3,$4,$5,$6) r',
    [b.s.business,b.order,customer,t,secret,recovery],conn);
async function bank(s:Shop|undefined=undefined,delta?:string): Promise<Bank>{
  s=s??await shop();
  const placed=delta?await agedOffer(s,delta):await place(s,await token(s),'bank_transfer');
  const t=await tender(placed.order_id);
  const b={s,order:placed.order_id,offer:placed.offer_id,revision:t.revision,token:t.original_token_id,secret:digest()};
  expect(await issue(b)).toBe(true);
  return b;
}
const receipt=(b:Bank,secret=b.secret,customer=b.s.owner)=>
  val('SELECT private.web_bank_receipt_644($1,$2,$3,$4,$5) r',[b.s.business,b.order,customer,secret,b.offer]);
const submit=(b:Bank,request:string,reference:string|null,opts:{
  secret?:string; customer?:string; upload?:string; lease?:string; object?:string; version?:string; hash?:string; mime?:string; bytes?:number;
}={},conn=db)=>val('SELECT private.web_bank_proof_accept_644($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) r',
  [b.s.business,b.order,b.revision,b.offer,opts.customer??b.s.owner,opts.secret??b.secret,request,reference,
   opts.upload??null,opts.lease??null,opts.object??null,opts.version??null,opts.hash??null,opts.mime??null,opts.bytes??null],conn);
const resolve=(b:Bank,proof:string,request:string,action='confirm',approve:boolean|null=true,reason:string|null=null,owner=b.s.owner,conn=db)=>
  val('SELECT private.web_bank_resolve_644($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) r',
    [b.s.business,b.order,b.revision,b.offer,proof,owner,request,action,approve,reason],conn);
const view=(b:Bank,proof:string,owner=b.s.owner)=>
  val('SELECT private.web_bank_proof_view_644($1,$2,$3,$4,$5) r',[b.s.business,b.order,b.offer,proof,owner]);
const admit=(b:Bank,request=randomUUID(),mime='image/heic',bytes=1234,sender=digest(),secret=b.secret)=>
  val('SELECT private.web_bank_upload_admit_644($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) r',
    [b.s.business,b.order,b.revision,b.offer,b.s.owner,secret,request,sender,mime,bytes]);
const lease=(b:Bank,upload:string,leaseId:string)=>
  val('SELECT private.web_bank_upload_lease_644($1,$2,$3,$4,$5,$6,$7,$8) r',
    [b.s.business,b.order,b.revision,b.offer,b.s.owner,b.secret,upload,leaseId]);
async function object(path:string,mime='image/heic',bytes=1234) {
  const id=randomUUID(), version=randomUUID();
  await rows("INSERT INTO storage.objects(id,bucket_id,name,version,metadata) VALUES($1,'web-bank-proof',$2,$3,$4)",
    [id,path,version,JSON.stringify({size:bytes,mimetype:mime})]);
  return {id,version};
}
const late=(b:Bank,request:string,disposition:string,amount:number,reference:string,received:string|null=null,owner=b.s.owner)=>
  val('SELECT private.web_bank_late_disposition_644($1,$2,$3,$4,$5,$6,$7,$8,$9) r',
    [b.s.business,b.order,b.offer,owner,request,disposition,amount,reference,received]);
const snapshot=(b:Bank)=>one(
  "SELECT o.status,o.payment_id,t.state,t.winner_payment_id,(SELECT count(*)::int FROM payments WHERE order_id=o.id) AS payments,(SELECT count(*)::int FROM platform_fees WHERE order_id=o.id) AS fees,(SELECT count(*)::int FROM business_payouts WHERE business_id=o.business_id) payouts,(SELECT stock_quantity FROM products WHERE id=$2) stock FROM orders o JOIN web_order_tenders t ON t.order_id=o.id WHERE o.id=$1",
  [b.order,b.s.product]);
const count=(table:string,where:string,value:string)=>val('SELECT count(*)::int r FROM private.'+table+' WHERE '+where+'=$1',[value]);
const catalogSql=readFileSync('scripts/release-v3/catalog-v3.sql','utf8');

type Card = {s:Shop; order:string; attempt:string; payment:string; reference:string; account:string; gateway:string; amount:number; currency:string};
async function card(tax=false):Promise<Card> {
  const s=await shop({tax});
  const placed=tax?(await webTaxOrder(s)).placed:await place(s,await token(s));
  const order=placed.order_id,reference=randomUUID(),account='test-platform-account';
  const result=await claim(s,order,reference);
  const attempt=result.attempt_id;
  const pay=await payment(s,order,attempt,tax);
  const a=await one('SELECT * FROM web_order_card_attempts WHERE id=$1',[attempt]);
  return {s,order,attempt,payment:pay,reference,account,gateway:a.gateway,amount:Number(a.amount),currency:a.currency};
}
const bindAccount=(c:Card,account=c.account,origin='platform',connection:string|null=null,destination:string|null=null)=>
  val('SELECT private.web_card_bind_account_644($1,$2,1,$3,$4,$5,$6,$7,$8) r',
    [c.s.business,c.order,c.attempt,c.payment,account,origin,connection,destination]);
const bindReference=(c:Card,ref=c.reference,account=c.account,intent=c.reference)=>
  val('SELECT private.web_card_bind_reference_644($1,$2,1,$3,$4,$5,$6,$7,$8) r',
    [c.s.business,c.order,c.attempt,c.payment,c.gateway,account,intent,ref]);
type Obs={id:string;hash:string;when:Date;status?:string;account?:string;amount?:number;currency?:string;reference?:string};
const observe=(c:Card,o:Obs)=>val('SELECT private.web_card_terminal_observe_644($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) r',
  [c.s.business,c.order,c.attempt,c.payment,c.gateway,o.account??c.account,c.reference,o.reference??c.reference,
    o.amount??c.amount,o.currency??c.currency,o.id,o.status??'failed',o.when,o.hash]);
const observation=async():Promise<Obs>=>({id:randomUUID(),hash:digest(),when:(await one('SELECT clock_timestamp() AS t')).t});
async function dispatched(c:Card) {
  expect(await bindAccount(c)).toBe(true);
  expect(await dispatch(c.s,c.order,c.attempt)).toBe(true);
}
async function concurrent<A,B>(first:(c:Client)=>Promise<A>,second:(c:Client)=>Promise<B>):Promise<[A,B]> {
  const a=new Client({connectionString:url}),b=new Client({connectionString:url});
  await Promise.all([a.connect(),b.connect()]);
  try {
    await a.query('BEGIN');
    const resultA=await first(a);
    const apid=(await one('SELECT pg_backend_pid() pid',[],a)).pid,bpid=(await one('SELECT pg_backend_pid() pid',[],b)).pid;
    const pending=second(b);
    await waitBlocked(bpid,apid);
    await a.query('COMMIT');
    return [resultA,await pending];
  } finally {await a.query('ROLLBACK').catch(()=>{});await Promise.all([a.end(),b.end()]);}
}

describe('M644 inert bank proof and durable provider terminal authority (real PG17)',()=>{
  beforeAll(async()=>{
    db=new Client({connectionString:url});await db.connect();
    expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeGreaterThanOrEqual(170000);
    expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeLessThan(180000);
    // Disposable oracle's reduced auth/storage schemas omit these actual Supabase fields.
    await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
    await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone text');
    await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_confirmed_at timestamptz');
    await rows('ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS version text');
    await rows('ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS metadata jsonb');
    await rows("INSERT INTO platform_settings(key,value) VALUES('minimum_bank_transfer','{\"NG\":1,\"GH\":1}'::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
  });
  afterAll(async()=>{await db?.end();});
  it('empty rollback and reapply restore exact full catalog and inert authority',async()=>{
    const before=await rows(catalogSql);
    const predecessorRollback=readFileSync('docs/ops/640-web-bank-tender-authority-rollback.sql','utf8');
    await expect(db.query(predecessorRollback)).rejects.toThrow('roll back M644 proof authority first');
    await db.query('ROLLBACK');
    await db.query(rollback);
    expect(await val("SELECT to_regclass('private.web_bank_proofs_644') IS NULL r")).toBe(true);
    expect(await val("SELECT NOT EXISTS(SELECT 1 FROM storage.buckets WHERE id='web-bank-proof') r")).toBe(true);
    await db.query(migration);
    expect(await rows(catalogSql)).toEqual(before);
    await db.query(migration);
    expect(await rows(catalogSql)).toEqual(before);
  });
  it('accepts null and explicit default-equivalent fee ACLs but rejects additional, missing or grantable authority',async()=>{
    const signature='public.guard_fee_policy_immutability()';
    const aclSql=`SELECT p.proacl IS NULL AS implicit,
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
       FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a) AS grants
      FROM pg_proc p WHERE p.oid=$1::regprocedure`;
    const acl=()=>one(aclSql,[signature]);
    const implicit=await acl();
    expect(implicit.implicit).toBe(true);
    const installed=await rows(catalogSql);
    await db.query(rollback);
    expect(await acl()).toEqual(implicit);
    const preceding=await rows(catalogSql);
    await db.query(`GRANT EXECUTE ON FUNCTION ${signature} TO PUBLIC`);
    expect(await acl()).toEqual({implicit:false,grants:implicit.grants});
    expect(await rows(catalogSql)).toEqual(preceding);
    await db.query(migration);
    expect(await rows(catalogSql)).toEqual(installed);
    const changes=[
      [`GRANT EXECUTE ON FUNCTION ${signature} TO authenticated`,`REVOKE EXECUTE ON FUNCTION ${signature} FROM authenticated`],
      [`REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC`,`GRANT EXECUTE ON FUNCTION ${signature} TO PUBLIC`],
      [`GRANT EXECUTE ON FUNCTION ${signature} TO postgres WITH GRANT OPTION`,`REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION ${signature} FROM postgres`],
    ];
    for(const [change,restore] of changes){
      await db.query(change);
      expect((await acl()).grants).not.toEqual(implicit.grants);
      await expect(db.query(rollback)).rejects.toThrow('M644 fee policy invoker drift');
      await db.query('ROLLBACK');
      expect(await val("SELECT to_regclass('private.web_bank_proofs_644') IS NOT NULL r")).toBe(true);
      await db.query(restore);
      expect(await acl()).toEqual({implicit:false,grants:implicit.grants});
    }
    await db.query(rollback);
    expect(await rows(catalogSql)).toEqual(preceding);
    for(const [change,restore] of changes){
      await db.query(change);
      expect((await acl()).grants).not.toEqual(implicit.grants);
      await expect(db.query(migration)).rejects.toThrow('M644 fee policy invoker drift');
      await db.query('ROLLBACK');
      expect(await val("SELECT to_regclass('private.web_bank_proofs_644') IS NULL r")).toBe(true);
      await db.query(restore);
      expect(await acl()).toEqual({implicit:false,grants:implicit.grants});
    }
    await db.query(migration);
    await db.query(migration);
    expect(await rows(catalogSql)).toEqual(installed);
  });
  it('new private functions and tables deny all browser and service execution or direct writes',async()=>{
    const f=await rows("SELECT p.oid::regprocedure::text id,p.prosecdef,p.proconfig,pg_get_userbyid(p.proowner) owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private' AND (p.proname LIKE 'web_bank_%_644' OR p.proname LIKE 'web_card_%_644')");
    expect(f).toHaveLength(15);
    const tables=await rows("SELECT c.oid::regclass::text id,c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='private' AND c.relkind='r' AND (c.relname LIKE 'web_bank_%_644' OR c.relname LIKE 'web_card_%_644')");
    expect(tables).toHaveLength(11);
    for(const r of ['anon','authenticated','service_role']){
      for(const fn of f){
        const searchPath=fn.id.includes('web_bank_upload_admit_644')?'search_path=pg_catalog, extensions':'search_path=""';
        expect(fn).toMatchObject({prosecdef:true,proconfig:[searchPath],owner:'postgres'});
        expect(await val("SELECT has_function_privilege($1,$2,'EXECUTE') r",[r,fn.id])).toBe(false);
      }
      for(const t of tables){
        expect(t.relrowsecurity).toBe(true);
        for(const p of ['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) expect(await val('SELECT has_table_privilege($1,$2,$3) r',[r,t.id,p])).toBe(false);
      }
    }
  });
  it('original receipt credential exchange is exact and idempotent without legacy token reassociation',async()=>{
    const b=await bank();
    expect(await issue(b)).toBe(true);
    expect(await issue(b,b.token,digest())).toBe(false);
    const t=await one('SELECT used_at,order_id FROM web_checkout_tokens WHERE id=$1',[b.token]);
    expect(t.used_at).toBeInstanceOf(Date);expect(t.order_id).toBeNull();
    expect(await receipt(b)).toMatchObject({offer_id:b.offer,amount_minor:20000,account_number:'1234567890'});
    expect(await receipt(b,digest())).toBeNull();
    expect(await receipt(b,b.secret,randomUUID())).toBeNull();
  });
  it('recovery consumes only fresh verified matching OTP and rotates the receipt credential',async()=>{
    const b=await bank(),other=await shop();
    expect(await issue(b,await token(other),digest(),true)).toBe(false);
    const wrong=await token(b.s);
    await rows("UPDATE web_checkout_tokens SET phone_e164='+2347777777777' WHERE id=$1",[wrong]);
    expect(await issue(b,wrong,digest(),true)).toBe(false);
    expect(await issue(b,await token(b.s,{verified:false}),digest(),true)).toBe(false);
    expect(await issue(b,await token(b.s,{expires:'-1 minute'}),digest(),true)).toBe(false);
    const next=await token(b.s),secret=digest();
    expect(await issue(b,next,secret,true)).toBe(true);
    expect(await issue(b,next,secret,true)).toBe(true);
    expect(await receipt(b)).toBeNull();
    expect(await receipt(b,secret)).toMatchObject({offer_id:b.offer});
    expect((await one('SELECT used_at,order_id FROM web_checkout_tokens WHERE id=$1',[next])).order_id).toBeNull();
    expect(await role('service_role',()=>val('SELECT public.svc_web_checkout_place_order($1,$2,$3,$4) r',[next,b.s.business,b.s.owner,JSON.stringify(body(b.s))]))).toEqual({error:'token_already_used'});
    expect(await stock(b.s)).toBe(8);
  });
  it('receipt and typed proof remain available after merchant market disable with original deadline',async()=>{
    const b=await bank(),before=await receipt(b);
    await rows("UPDATE businesses SET metadata=jsonb_set(metadata,'{bank_transfer_enabled}','false') WHERE id=$1",[b.s.business]);
    expect(await receipt(b)).toEqual(before);
    const proof=await submit(b,randomUUID(),'BANK-REFERENCE');
    expect(proof.proof_id).toBeTruthy();
    expect((await receipt(b)).expires_at).toBe(before.expires_at);
    expect(await view(b,proof.proof_id)).toMatchObject({reference:'BANK-REFERENCE'});
    expect(await resolve(b,proof.proof_id,randomUUID())).toMatchObject({resolution:'confirm'});
  });
  it('typed proof commits one immutable acceptance, notification and original protection without money',async()=>{
    const b=await bank(),request=randomUUID();
    expect(await submit(b,request,'bad\nreference')).toBeNull();
    const proof=await submit(b,request,'REF-001');
    expect(await submit(b,request,'REF-001')).toEqual(proof);
    expect(await submit(b,request,'REF-002')).toBeNull();
    expect(await submit(b,randomUUID(),'REF-001')).toBeNull();
    const transfer=await one('SELECT * FROM pending_transfers WHERE id=(SELECT transfer_id FROM web_order_bank_offers WHERE id=$1)',[b.offer]);
    expect(transfer.proof_protected).toBe(true);
    expect(transfer.proof_submitted_at).toBeInstanceOf(Date);
    expect(transfer.proof_text).toBeNull();
    expect(transfer.proof_image_url).toBeNull();
    expect(await count('web_bank_proof_notifications_644','proof_id',proof.proof_id)).toBe(1);
    expect(await snapshot(b)).toMatchObject({status:'pending',state:'open',payments:0,fees:0,payouts:0,stock:8});
    expect(await close(b.s,b.order,b.revision,b.offer,'cancel',true)).toEqual({error:'merchant_resolution_required'});
    expect(await close(b.s,b.order,b.revision,b.offer,'switch_to_card',true)).toEqual({error:'merchant_resolution_required'});
  });
  it('expired first proof refuses, while exact timely proof replay survives expiry and merchant resolution',async()=>{
    const expired=await bank(await shop(),'-1 second');
    expect(await submit(expired,randomUUID(),'LATE')).toBeNull();
    expect(await close(expired.s,expired.order,expired.revision,expired.offer,'expire',null,null)).toMatchObject({cancelled:true});
    const b=await bank(await shop(),'2 seconds'),request=randomUUID();
    const proof=await submit(b,request,'TIMELY');
    expect(proof.proof_id).toBeTruthy();
    await rows('SELECT pg_sleep(2.1)');
    expect(await submit(b,request,'TIMELY')).toEqual(proof);
    expect(await submit(b,randomUUID(),'NEW')).toBeNull();
    expect(await close(b.s,b.order,b.revision,b.offer,'expire',null,null)).toEqual({error:'merchant_resolution_required'});
    const resolved=await resolve(b,proof.proof_id,randomUUID());
    expect(resolved).toMatchObject({resolution:'confirm'});
    expect(await submit(b,request,'TIMELY')).toEqual(proof);
  });
  it('proof credentials cannot cross merchant, order or customer boundaries',async()=>{
    const a=await bank(),b=await bank();
    expect(await submit(a,randomUUID(),'REF',{secret:b.secret})).toBeNull();
    expect(await submit(a,randomUUID(),'REF',{customer:b.s.owner})).toBeNull();
    expect(await submit({...a,offer:b.offer},randomUUID(),'REF')).toBeNull();
    expect(await receipt({...a,offer:b.offer})).toBeNull();
    expect(await admit(a,randomUUID(),'image/png',100,digest(),b.secret)).toBeNull();
  });
  it('upload accepts all four approved MIME types within 10MiB and enforces exact idempotence and quota',async()=>{
    for(const mime of ['image/jpeg','image/png','image/webp','image/heic']){
      const b=await bank(),request=randomUUID(),sender=digest();
      const u=await admit(b,request,mime,10485760,sender);
      expect(u.path).toContain(b.offer);
      expect(await admit(b,request,mime,10485760,sender)).toEqual(u);
      expect(await admit(b,request,mime,10485759,sender)).toBeNull();
      expect(await admit(b,randomUUID(),mime,10485761,sender)).toBeNull();
      expect(await admit(b,randomUUID(),'image/svg+xml',10,sender)).toBeNull();
      expect(await admit(b,randomUUID(),mime,10,sender)).toBeTruthy();
      expect(await admit(b,randomUUID(),mime,10,sender)).toBeTruthy();
      expect(await admit(b,randomUUID(),mime,10,sender)).toBeNull();
      expect(await submit(b,randomUUID(),'TYPED-FALLBACK')).toBeTruthy();
    }
  });
  it('upload lease and admission never extend the original bank deadline',async()=>{
    const b=await bank(await shop(),'2 seconds'),u=await admit(b);
    expect(u.expires_at).toBe((await receipt(b)).expires_at);
    const obj=await object(u.path),leaseId=randomUUID();
    const l=await lease(b,u.upload_id,leaseId);
    expect(l.expires_at).toBe(u.expires_at);
    expect(await lease(b,u.upload_id,randomUUID())).toBeNull();
    await rows('SELECT pg_sleep(2.1)');
    expect(await submit(b,randomUUID(),null,{upload:u.upload_id,lease:leaseId,object:obj.id,version:obj.version,hash:digest(),mime:'image/heic',bytes:1234})).toBeNull();
    expect(await admit(b)).toBeNull();
  });
  it('private bucket restricts broad permissive browser policies and immutable admitted service objects',async()=>{
    const b=await bank(),u=await admit(b);
    expect(await val("SELECT public IS FALSE r FROM storage.buckets WHERE id='web-bank-proof'")).toBe(true);
    await rows("GRANT SELECT,INSERT,UPDATE,DELETE ON storage.objects TO anon,authenticated");
    await rows("CREATE POLICY m644_test_broad ON storage.objects FOR ALL TO anon,authenticated USING(true) WITH CHECK(true)");
    try {
      await expect(role('authenticated',()=>object(u.path))).rejects.toThrow();
      await expect(role('service_role',()=>object('foreign/path'))).rejects.toThrow();
      const obj=await role('service_role',()=>object(u.path));
      expect(await role('anon',()=>val("SELECT count(*)::int r FROM storage.objects WHERE id=$1",[obj.id]))).toBe(0);
      expect(await role('authenticated',()=>val("SELECT count(*)::int r FROM storage.objects WHERE id=$1",[obj.id]))).toBe(0);
      await expect(role('service_role',()=>object(u.path))).rejects.toThrow();
      await expect(role('service_role',()=>rows("UPDATE storage.objects SET name='changed' WHERE id=$1",[obj.id]))).rejects.toThrow();
      await expect(role('service_role',()=>rows('DELETE FROM storage.objects WHERE id=$1',[obj.id]))).rejects.toThrow();
    } finally {
      await rows('DROP POLICY m644_test_broad ON storage.objects');
      await rows('REVOKE SELECT,INSERT,UPDATE,DELETE ON storage.objects FROM anon,authenticated');
    }
  });
  it('file proof requires exact leased object, actual metadata and version, with private immutable view',async()=>{
    const b=await bank(),u=await admit(b),other=await bank(),u2=await admit(other);
    const obj=await object(u.path),o2=await object(u2.path),leaseId=randomUUID(),request=randomUUID();
    const base={upload:u.upload_id,lease:leaseId,object:obj.id,version:obj.version,hash:digest(),mime:'image/heic',bytes:1234};
    expect(await submit(b,request,null,base)).toBeNull();
    expect(await lease(b,u.upload_id,leaseId)).toBeTruthy();
    expect(await submit(b,request,null,{...base,object:o2.id})).toBeNull();
    expect(await submit(b,request,null,{...base,version:randomUUID()})).toBeNull();
    expect(await submit(b,request,null,{...base,bytes:1233})).toBeNull();
    expect(await submit(b,request,null,{...base,mime:'image/png'})).toBeNull();
    const proof=await submit(b,request,null,base);
    expect(proof.proof_id).toBeTruthy();
    expect(await submit(b,request,null,base)).toEqual(proof);
    expect(await submit(b,request,null,{...base,hash:digest()})).toBeNull();
    expect(await view(b,proof.proof_id,other.s.owner)).toBeNull();
    expect(await view(b,proof.proof_id)).toMatchObject({path:u.path,content_digest:base.hash,mime_type:'image/heic',bytes:1234});
    expect(await count('web_bank_proof_views_644','proof_id',proof.proof_id)).toBe(1);
    await expect(role('service_role',()=>rows('DELETE FROM storage.objects WHERE id=$1',[obj.id]))).rejects.toThrow();
  });
  it('legacy proof, confirm and reject remain denied for managed web even before and after proof',async()=>{
    const b=await bank(),o=await offer(b.offer);
    const oldProof=()=>role('service_role',()=>val("SELECT public.submit_transfer_proof($1,$2,'reference',NULL,'legacy',NULL,false) r",[o.transfer_id,b.s.business]));
    const oldConfirm=()=>role('service_role',()=>val('SELECT public.confirm_order_transfer_atomic($1,$2,$3,$4,true) r',[o.transfer_id,b.order,b.s.business,b.s.owner]));
    const oldReject=()=>role('service_role',()=>val("SELECT public.reject_order_transfer_atomic($1,$2,$3,'old') r",[o.transfer_id,b.order,b.s.business]));
    expect(await oldProof()).toEqual({submitted:false,reason:'managed_web_authority_required'});
    expect(await oldConfirm()).toEqual({confirmed:false,reason:'managed_web_authority_required'});
    expect(await oldReject()).toEqual({rejected:false,reason:'managed_web_authority_required'});
    const p=await submit(b,randomUUID(),'REF');
    expect(await oldProof()).toEqual({submitted:false,reason:'managed_web_authority_required'});
    expect(await oldConfirm()).toEqual({confirmed:false,reason:'managed_web_authority_required'});
    expect(await oldReject()).toEqual({rejected:false,reason:'managed_web_authority_required'});
    expect(await resolve(b,p.proof_id,randomUUID(),'confirm',true,null,randomUUID())).toBeNull();
    await expect(role('service_role',()=>rows("UPDATE pending_transfers SET proof_submitted_at=NULL WHERE id=$1",[o.transfer_id]))).rejects.toThrow();
  });
  it('confirm direct payment retains zero fee and exact winner with approval state and idempotent stock replay',async()=>{
    const b=await bank(),p=await submit(b,randomUUID(),'BANK-PAID'),request=randomUUID();
    const result=await resolve(b,p.proof_id,request,'confirm',false);
    expect(result).toMatchObject({resolution:'confirm',approved:false});
    expect(await resolve(b,p.proof_id,request,'confirm',false)).toEqual(result);
    expect(await resolve(b,p.proof_id,request,'confirm',true)).toBeNull();
    const pay=await one('SELECT * FROM payments WHERE id=$1',[result.payment_id]);
    expect(pay).toMatchObject({gateway:'direct',payment_method:'bank_transfer',status:'success',gateway_fee:'0.00'});
    expect(Number(pay.amount)).toBe(200);
    expect(await snapshot(b)).toMatchObject({status:'paid_pending_approval',state:'bank_paid',payment_id:result.payment_id,
      winner_payment_id:result.payment_id,payments:1,fees:0,payouts:0,stock:8});
    expect(await role('service_role',()=>val('SELECT public.apply_order_stock_once($1,$2) r',[b.order,result.payment_id])))
      .toMatchObject({applied:true,already_applied:true,order_confirmed:false});
    expect(await snapshot(b)).toMatchObject({status:'paid_pending_approval',stock:8});
  });
  it('taxed direct winner uses M638 stored tax lines and M532 zero-fee ledger',async()=>{
    const s=await shop({tax:true});
    const items=[{product_id:s.product,quantity:2,unit_price:100},{product_id:s.product,quantity:2,unit_price:100}];
    const quote=await val("SELECT public.create_order_atomic(p_bot_session_id:=NULL,p_business_id:=$1,p_user_id:=$2,p_items:=$3,p_validate_products:=true,p_preview:=true,p_channel:='web') r",[s.business,s.owner,JSON.stringify(items)]);
    const t=await token(s),placed=await place(s,t,'card',{total_amount:quote.server_total,discount_amount:quote.server_discount,
      volume_discount_amount:quote.server_volume_discount,tax_snapshot:quote.tax_snapshot,items});
    const opened=await openOffer(s,placed.order_id);
    const b:Bank={s,order:placed.order_id,offer:opened.offer_id,revision:opened.revision,token:t,secret:digest()};
    expect(await issue(b)).toBe(true);
    const p=await submit(b,randomUUID(),'TAXED-REF');
    const result=await resolve(b,p.proof_id,randomUUID());
    const pay=await one('SELECT * FROM payments WHERE id=$1',[result.payment_id]);
    expect(pay.gateway).toBe('direct');expect(Number(pay.gateway_fee)).toBe(0);
    expect(Number(pay.tax_fee_basis.feeTotal)).toBe(0);
    expect(pay.tax_allocation.grossAmount).toBe(Number(quote.server_total)*100);
    expect(pay.tax_allocation.lines).toHaveLength(2);
    expect(await snapshot(b)).toMatchObject({status:'confirmed',state:'bank_paid',fees:0,payouts:0,stock:6});
    const ledger=await one('SELECT allocation,fee_basis FROM merchant_tax_payment_ledger WHERE payment_id=$1',[result.payment_id]);
    expect(ledger.allocation).toEqual(pay.tax_allocation);expect(ledger.fee_basis).toEqual(pay.tax_fee_basis);
  });
  it('merchant rejection restores stock exactly once and keeps accepted evidence',async()=>{
    const b=await bank(),p=await submit(b,randomUUID(),'REFERENCE'),request=randomUUID();
    const result=await resolve(b,p.proof_id,request,'reject',null,'funds not verified');
    expect(await resolve(b,p.proof_id,request,'reject',null,'funds not verified')).toEqual(result);
    expect(await resolve(b,p.proof_id,randomUUID(),'confirm',true)).toBeNull();
    expect(await snapshot(b)).toMatchObject({status:'cancelled',state:'cancelled',stock:10,payments:0,fees:0,payouts:0});
    expect(await view(b,p.proof_id)).toMatchObject({reference:'REFERENCE'});
  });
  it('two sessions serialize proof versus cancellation and prevent customer cancellation after proof',async()=>{
    const b=await bank(),request=randomUUID();
    const [proof,cancel]=await concurrent(c=>submit(b,request,'RACE',{},c),
      c=>close(b.s,b.order,b.revision,b.offer,'cancel',true,b.s.owner,c));
    expect(proof.proof_id).toBeTruthy();
    expect(cancel).toEqual({error:'merchant_resolution_required'});
    expect(await snapshot(b)).toMatchObject({status:'pending',stock:8,payments:0});
  });
  it('switch wins before competing proof, with no resurrection or second reservation',async()=>{
    const b=await bank();
    const [switched,proof]=await concurrent(c=>close(b.s,b.order,b.revision,b.offer,'switch_to_card',true,b.s.owner,c),
      c=>submit(b,randomUUID(),'RACE',{},c));
    expect(switched).toMatchObject({switched:true,revision:2});
    expect(proof).toBeNull();
    expect(await snapshot(b)).toMatchObject({status:'pending',stock:8,payments:0});
  });
  it('two distinct proof submissions serialize, returning only the first durable acceptance',async()=>{
    const b=await bank();
    const [first,second]=await concurrent(c=>submit(b,randomUUID(),'FIRST',{},c),
      c=>submit(b,randomUUID(),'SECOND',{},c));
    expect(first.proof_id).toBeTruthy();expect(second).toBeNull();
    expect(await count('web_bank_proofs_644','offer_id',b.offer)).toBe(1);
    expect(await count('web_bank_proof_notifications_644','proof_id',first.proof_id)).toBe(1);
  });
  it('merchant confirm wins against concurrent reject without second payment or stock mutation',async()=>{
    const b=await bank(),p=await submit(b,randomUUID(),'REFERENCE');
    const [confirmed,rejected]=await concurrent(c=>resolve(b,p.proof_id,randomUUID(),'confirm',true,null,b.s.owner,c),
      c=>resolve(b,p.proof_id,randomUUID(),'reject',null,'not seen',b.s.owner,c));
    expect(confirmed.resolution).toBe('confirm');expect(rejected).toBeNull();
    expect(await snapshot(b)).toMatchObject({status:'confirmed',stock:8,payments:1});
  });
  it('late direct funds append-only with exact owner, idempotency and cumulative returns without order resurrection',async()=>{
    const b=await bank(),other=await shop();
    expect(await late(b,randomUUID(),'received',20000,'external')).toBeNull();
    expect(await close(b.s,b.order,b.revision,b.offer,'cancel',true)).toMatchObject({cancelled:true});
    const before=await snapshot(b),req=randomUUID();
    expect(await late(b,req,'received',20000,'external',null,other.owner)).toBeNull();
    const r=await late(b,req,'received',20000,'external');
    expect(r).toBeTruthy();expect(await late(b,req,'received',20000,'external')).toBe(r);
    expect(await late(b,req,'received',21000,'external')).toBeNull();
    expect(await late(b,randomUUID(),'returned',20001,'refund',r)).toBeNull();
    expect(await late(b,randomUUID(),'returned',10000,'refund-a',r)).toBeTruthy();
    expect(await late(b,randomUUID(),'returned',10001,'refund-b',r)).toBeNull();
    expect(await late(b,randomUUID(),'returned',10000,'refund-b',r)).toBeTruthy();
    expect(await snapshot(b)).toEqual(before);
  });
  it('untaxed provider dispatch needs frozen account binding and raw failed labels do not lift the terminal fence',async()=>{
    const c=await card();
    expect(await dispatch(c.s,c.order,c.attempt)).toBe(false);
    await dispatched(c);
    await rows("UPDATE payments SET status='failed',gateway_status='provider_terminal_failed' WHERE id=$1",[c.payment]);
    expect(await terminal(c.s,c.order,c.attempt)).toBe(false);
    expect(await openOffer(c.s,c.order)).toEqual({error:'competing_payment'});
    await expect(rows("UPDATE payments SET gateway_reference='OTHER' WHERE id=$1",[c.payment])).rejects.toThrow();
    await expect(rows("UPDATE payments SET metadata=metadata||'{\"payment_origin\":\"byo\"}' WHERE id=$1",[c.payment])).rejects.toThrow();
  });
  it('untaxed provider exact verified terminal observation allows switch; unknown or mismatched evidence cannot',async()=>{
    const c=await card();await dispatched(c);
    expect(await bindReference(c,c.reference,'wrong-account')).toBe(false);
    const e=await observation();
    expect(await observe(c,e)).toBe(false);
    expect(await bindReference(c)).toBe(true);
    expect(await bindReference(c)).toBe(true);
    expect(await bindReference(c,'wrong')).toBe(false);
    for(const o of [{...e,account:'wrong'},{...e,amount:c.amount+1},{...e,currency:'USD'},
      {...e,status:'processing'},{...e,status:'success'},{...e,reference:'unbound'}]) expect(await observe(c,o)).toBe(false);
    expect(await observe(c,e)).toBe(true);
    expect(await observe(c,e)).toBe(true);
    expect(await observe(c,{...e,hash:digest()})).toBe(false);
    expect(await openOffer(c.s,c.order)).toMatchObject({revision:2});
    expect(await count('web_card_terminal_observations_644','attempt_id',c.attempt)).toBe(1);
  });
  it('successful or finalizing online payment prevents terminal evidence disposition',async()=>{
    const c=await card();await dispatched(c);expect(await bindReference(c)).toBe(true);
    await rows('UPDATE payments SET finalization_processing_at=clock_timestamp() WHERE id=$1',[c.payment]);
    expect(await observe(c,await observation())).toBe(false);
    await rows("UPDATE payments SET status='success',finalization_processing_at=NULL WHERE id=$1",[c.payment]);
    expect(await observe(c,await observation())).toBe(false);
    expect(await openOffer(c.s,c.order)).toEqual({error:'competing_payment'});
    expect(await count('web_card_terminal_observations_644','attempt_id',c.attempt)).toBe(0);
  });
  it('taxable dispatched attempt only closes after canonical released ledger, retaining exact M532 authority',async()=>{
    const c=await card(true);await dispatched(c);expect(await bindReference(c)).toBe(true);
    await rows("UPDATE payments SET status='failed',gateway_status='provider_terminal_failed' WHERE id=$1",[c.payment]);
    expect(await terminal(c.s,c.order,c.attempt)).toBe(false);
    expect(await observe(c,await observation())).toBe(false);
    expect(await role('service_role',()=>val("SELECT public.confirm_merchant_tax_payment_failure_980($1,'paystack',$2,'failed') r",[c.payment,c.reference]))).toBe(true);
    expect(await terminal(c.s,c.order,c.attempt)).toBe(true);
    expect(await openOffer(c.s,c.order)).toMatchObject({revision:2});
    expect(await val("SELECT released_at IS NOT NULL AND release_reason='provider_declined' r FROM merchant_tax_payment_ledger WHERE payment_id=$1",[c.payment])).toBe(true);
  });
  it('unmanaged direct or online raw provider skip retains the original fee guard rejection',async()=>{
    const s=await shop({tax:true}),items=[{product_id:s.product,quantity:2,unit_price:100}];
    const quote=await val("SELECT public.create_order_atomic(p_bot_session_id:=NULL,p_business_id:=$1,p_user_id:=$2,p_items:=$3,p_validate_products:=true,p_preview:=true,p_channel:='web') r",[s.business,s.owner,JSON.stringify(items)]);
    const t=await token(s),p=await role('service_role',()=>val('SELECT public.svc_web_checkout_place_order($1,$2,$3,$4) r',
      [t,s.business,s.owner,JSON.stringify({total_amount:quote.server_total,discount_amount:quote.server_discount,
      volume_discount_amount:quote.server_volume_discount,tax_snapshot:quote.tax_snapshot,items})]));
    const r=await role('service_role',()=>val('SELECT public.reserve_merchant_tax_payment_980($1) r',[JSON.stringify({
      business_id:s.business,order_id:p.order_id,amount:Number(quote.server_total),currency:'NGN',gateway:'direct',payment_method:'bank_transfer',
      gateway_reference:'transfer:legacy-test',metadata:{_direct_transfer:true,pending_transfer_id:randomUUID(),transfer_reference:'legacy-test'}
    })]));
    const id=r.payment.id;
    await role('service_role',()=>val('SELECT public.bind_merchant_tax_fee_980($1) r',[id]));
    const skip=()=>rows("UPDATE payments SET status='success',gateway_status='merchant_confirmed',gateway_fee=0,paid_at=now(),provider_init_state='provider_confirmed' WHERE id=$1",[id]);
    await expect(skip()).rejects.toThrow('Invalid provider_init_state transition');
    await expect(role('service_role',skip)).rejects.toThrow('permission denied for table payments');
    const c=await card();
    await expect(rows("UPDATE payments SET status='success',provider_init_state='provider_confirmed' WHERE id=$1",[c.payment])).rejects.toThrow('Invalid provider_init_state transition');
    await dispatched(c);
    await rows("UPDATE payments SET status='success',provider_init_state='provider_confirmed' WHERE id=$1",[c.payment]);
    expect(await role('service_role',()=>val('SELECT public.apply_order_stock_once($1,$2) r',[c.order,c.payment]))).toMatchObject({applied:true});
  });
  it('merchant promo reservation finalizes or releases only once with the winning proof resolution',async()=>{
    for(const action of ['confirm','reject']){
      const s=await shop(),promo=randomUUID();
      await rows("INSERT INTO promo_codes(id,business_id,code,discount_type,discount_value,is_active,valid_from,valid_until,max_uses,current_uses,applicable_flow_types,applicable_services,min_order_amount) VALUES($1,$2,'TEN','percentage',10,true,now()-interval '1 day',now()+interval '1 day',1,0,'{}','{}',0)",[promo,s.business]);
      const t=await token(s),placed=await place(s,t,'bank_transfer',{...body(s),total_amount:180,discount_amount:20,promo_code_id:promo});
      expect(placed.created).toBe(true);
      const b:Bank={s,order:placed.order_id,offer:placed.offer_id,revision:placed.revision,token:t,secret:digest()};
      expect(await issue(b)).toBe(true);
      expect(await one('SELECT state FROM promo_reservations WHERE order_id=$1',[b.order])).toEqual({state:'reserved'});
      const p=await submit(b,randomUUID(),'PROMO-REFERENCE'),req=randomUUID();
      const result=await resolve(b,p.proof_id,req,action,action==='confirm'?true:null,action==='reject'?'not seen':null);
      expect(result.resolution).toBe(action);
      expect(await resolve(b,p.proof_id,req,action,action==='confirm'?true:null,action==='reject'?'not seen':null)).toEqual(result);
      expect(Number((await one('SELECT current_uses FROM promo_codes WHERE id=$1',[promo])).current_uses)).toBe(action==='confirm'?1:0);
      expect(await one('SELECT state FROM promo_reservations WHERE order_id=$1',[b.order])).toEqual(action==='confirm'?{state:'finalized'}:undefined);
      expect(await stock(s)).toBe(action==='confirm'?8:10);
    }
  });
  it('provider binding preserves connected Stripe identity and rejects another account or mutable response',async()=>{
    const s=await shop({country:'US'}),placed=await place(s,await token(s));
    expect(placed.created).toBe(true);
    const reference=randomUUID(),claimed=await val("SELECT private.web_tender_claim_card_640($1,$2,1,'stripe',$3,'USD') r",[s.business,placed.order_id,reference]);
    const pay=await payment(s,placed.order_id,claimed.attempt_id);
    const connection=randomUUID(),account='acct_test_connected';
    await rows("INSERT INTO business_payment_credentials(id,business_id,gateway,connect_account_id,is_active,connection_type,verified_at) VALUES($1,$2,'stripe',$3,true,'connect',now())",[connection,s.business,account]);
    await rows("UPDATE payments SET metadata=metadata||$2::jsonb WHERE id=$1",[pay,JSON.stringify({
      payment_origin:'connect',provider_connection_id:connection,connect_account_id:account,provider_account_id:account})]);
    const c:Card={s,order:placed.order_id,attempt:claimed.attempt_id,payment:pay,reference,account,gateway:'stripe',amount:200,currency:'USD'};
    expect(await bindAccount(c,'acct_wrong','connect',connection,account)).toBe(false);
    expect(await bindAccount(c,account,'connect',connection,account)).toBe(true);
    expect(await dispatch(s,c.order,c.attempt)).toBe(true);
    const session='cs_test_fixture';
    expect(await bindReference(c,session,account,'wrong-intent')).toBe(false);
    expect(await bindReference(c,session)).toBe(true);
    expect(await bindReference(c,'cs_other_fixture')).toBe(false);
    expect(await observe(c,{...await observation(),reference:session,status:'failed'})).toBe(false);
    expect(await observe(c,{...await observation(),reference:session,status:'expired'})).toBe(true);
    expect((await one('SELECT payment_origin,payout_destination FROM private.web_card_provider_bindings_644 WHERE attempt_id=$1',[c.attempt])))
      .toEqual({payment_origin:'connect',payout_destination:account});
  });
  it('provider binding preserves the Paystack platform split destination while refusing a different merchant connection',async()=>{
    const c=await card(),other=await shop(),connection=randomUUID(),destination='ACCT_fixture';
    await rows("INSERT INTO business_payment_credentials(id,business_id,gateway,platform_subaccount_code,connect_account_id,is_active,connection_type,verified_at) VALUES($1,$2,'paystack',$3,$3,true,'connect',now())",[connection,other.business,destination]);
    await rows("UPDATE payments SET metadata=metadata||$2::jsonb WHERE id=$1",[c.payment,JSON.stringify({provider_connection_id:connection,provider_account_id:destination,provider_split:'paystack_subaccount'})]);
    expect(await bindAccount(c,c.account,'platform',connection,destination)).toBe(false);
    await rows("UPDATE business_payment_credentials SET business_id=$2 WHERE id=$1",[connection,c.s.business]);
    expect(await bindAccount(c,c.account,'platform',connection,'ACCT_other')).toBe(false);
    expect(await bindAccount(c,c.account,'platform',connection,destination)).toBe(true);
    expect(await dispatch(c.s,c.order,c.attempt)).toBe(true);
    expect(await bindReference(c)).toBe(true);
    expect(await observe(c,{...await observation(),status:'abandoned'})).toBe(true);
    expect((await one('SELECT payment_origin,payout_destination FROM private.web_card_provider_bindings_644 WHERE attempt_id=$1',[c.attempt])))
      .toEqual({payment_origin:'platform',payout_destination:destination});
    expect(await openOffer(c.s,c.order)).toMatchObject({revision:2});
  });
  it('connected Paystack account binding is checked again before dispatch, and survives later revocation for historical terminal verification',async()=>{
    const c=await card(),connection=randomUUID(),account='CONNECT_test';
    await rows("INSERT INTO business_payment_credentials(id,business_id,gateway,connect_account_id,is_active,connection_type,verified_at) VALUES($1,$2,'paystack',$3,true,'connect',now())",[connection,c.s.business,account]);
    await rows("UPDATE payments SET metadata=metadata||$2::jsonb WHERE id=$1",[c.payment,JSON.stringify({
      payment_origin:'connect',provider_connection_id:connection,connect_account_id:account})]);
    expect(await bindAccount(c,account,'connect',connection)).toBe(true);
    await rows('UPDATE business_payment_credentials SET is_active=false WHERE id=$1',[connection]);
    expect(await dispatch(c.s,c.order,c.attempt)).toBe(false);
    await rows('UPDATE business_payment_credentials SET is_active=true WHERE id=$1',[connection]);
    expect(await dispatch(c.s,c.order,c.attempt)).toBe(true);
    await rows('UPDATE business_payment_credentials SET is_active=false WHERE id=$1',[connection]);
    const connected={...c,account};
    expect(await bindReference(connected)).toBe(true);
    expect(await observe(connected,await observation())).toBe(true);
    expect(await openOffer(c.s,c.order)).toMatchObject({revision:2});
  });
  it('fault after proof acceptance or canonical resolution rolls the whole transaction back',async()=>{
    const b=await bank(),request=randomUUID();
    await rows("CREATE FUNCTION private.m644_test_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'm644 injected failure'; END $$");
    try {
      await rows('CREATE TRIGGER m644_fault BEFORE INSERT ON private.web_bank_proof_notifications_644 FOR EACH ROW EXECUTE FUNCTION private.m644_test_abort()');
      await expect(submit(b,request,'FAILURE-REFERENCE')).rejects.toThrow('m644 injected failure');
      expect((await offer(b.offer)).accepted_proof_id).toBeNull();
      expect(await count('web_bank_proofs_644','offer_id',b.offer)).toBe(0);
      expect(await val("SELECT proof_submitted_at IS NULL AND NOT proof_protected r FROM pending_transfers WHERE id=(SELECT transfer_id FROM web_order_bank_offers WHERE id=$1)",[b.offer])).toBe(true);
      await rows('DROP TRIGGER m644_fault ON private.web_bank_proof_notifications_644');
      const proof=await submit(b,request,'FAILURE-REFERENCE'),resolveId=randomUUID();
      await rows('CREATE TRIGGER m644_fault BEFORE INSERT ON private.web_bank_resolutions_644 FOR EACH ROW EXECUTE FUNCTION private.m644_test_abort()');
      await expect(resolve(b,proof.proof_id,resolveId)).rejects.toThrow('m644 injected failure');
      expect(await snapshot(b)).toMatchObject({status:'pending',payments:0,fees:0,stock:8,state:'open'});
      expect((await offer(b.offer)).accepted_proof_id).toBe(proof.proof_id);
      await rows('DROP TRIGGER m644_fault ON private.web_bank_resolutions_644');
      expect(await resolve(b,proof.proof_id,resolveId)).toMatchObject({resolution:'confirm'});
    } finally {
      await rows('DROP TRIGGER IF EXISTS m644_fault ON private.web_bank_proof_notifications_644');
      await rows('DROP TRIGGER IF EXISTS m644_fault ON private.web_bank_resolutions_644');
      await rows('DROP FUNCTION private.m644_test_abort()');
    }
  });
  it('exact fee transition refuses an invalid gateway fee or absent private transaction mark',async()=>{
    const s=await shop({tax:true}),{t,placed}=await webTaxOrder(s);
    const opened=await openOffer(s,placed.order_id);
    const b:Bank={s,order:placed.order_id,offer:opened.offer_id,revision:opened.revision,token:t,secret:digest()};
    expect(await issue(b)).toBe(true);
    const p=await submit(b,randomUUID(),'TAX-PROOF'),o=await offer(b.offer);
    const payload=JSON.stringify({business_id:s.business,order_id:b.order,amount:o.expected_amount/100,currency:o.currency,
      gateway:'direct',payment_method:'bank_transfer',gateway_reference:'transfer:'+o.reference_code,
      metadata:{_direct_transfer:true,pending_transfer_id:o.transfer_id,transfer_reference:o.reference_code,confirmed_by:s.owner}});
    await expect(val('SELECT public.reserve_merchant_tax_payment_980($1) r',[payload])).rejects.toThrow('managed_web_direct_requires_proof');
    await db.query('BEGIN');
    try {
      await rows("INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),$1,'bank_winner')",[b.order]);
      const r=await val('SELECT public.reserve_merchant_tax_payment_980($1) r',[payload]),id=r.payment.id;
      await val('SELECT public.bind_merchant_tax_fee_980($1) r',[id]);
      await db.query('SAVEPOINT incorrect_fee');
      await expect(rows("UPDATE payments SET status='success',gateway_status='merchant_confirmed',gateway_fee=1,paid_at=now(),provider_init_state='provider_confirmed' WHERE id=$1",[id])).rejects.toThrow('Invalid provider_init_state transition');
      await db.query('ROLLBACK TO SAVEPOINT incorrect_fee');
      await rows("DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=$1 AND purpose='bank_winner'",[b.order]);
      await expect(rows("UPDATE payments SET status='success',gateway_status='merchant_confirmed',gateway_fee=0,paid_at=now(),provider_init_state='provider_confirmed' WHERE id=$1",[id])).rejects.toThrow('Invalid provider_init_state transition');
    } finally {await db.query('ROLLBACK');}
    expect(await snapshot(b)).toMatchObject({status:'pending',payments:0,stock:6});
    expect(await resolve(b,p.proof_id,randomUUID())).toMatchObject({resolution:'confirm'});
  });
  async function paidBank(tax=false,payoutMode='platform_managed',promo=false) {
    const s=await shop({tax});
    await rows('UPDATE businesses SET payout_mode=$2 WHERE id=$1',[s.business,payoutMode]);
    let b:Bank,promoId:string|null=null;
    if(tax){
      const {t,placed}=await webTaxOrder(s),opened=await openOffer(s,placed.order_id);
      b={s,order:placed.order_id,offer:opened.offer_id,revision:opened.revision,token:t,secret:digest()};
      expect(await issue(b)).toBe(true);
    } else if(promo){
      promoId=randomUUID();
      await rows("INSERT INTO promo_codes(id,business_id,code,discount_type,discount_value,is_active,valid_from,valid_until,max_uses,current_uses,applicable_flow_types,applicable_services,min_order_amount) VALUES($1,$2,'TEN','percentage',10,true,now()-interval '1 day',now()+interval '1 day',1,0,'{}','{}',0)",[promoId,s.business]);
      const t=await token(s),placed=await place(s,t,'bank_transfer',{...body(s),total_amount:180,discount_amount:20,promo_code_id:promoId});
      expect(placed.created).toBe(true);
      b={s,order:placed.order_id,offer:placed.offer_id,revision:placed.revision,token:t,secret:digest()};
      expect(await issue(b)).toBe(true);
    } else b=await bank(s);
    const proof=await submit(b,randomUUID(),'PAID-PENDING-APPROVAL'),request=randomUUID();
    const original=await resolve(b,proof.proof_id,request,'confirm',false);
    expect(original).toMatchObject({resolution:'confirm',approved:false});
    return {b,proof:proof.proof_id,pay:original.payment_id,promoId,original,request};
  }
  const fulfill=(b:Bank,proof:string,request:string,action:string,reason:string|null=null,owner=b.s.owner,conn=db)=>
    val('SELECT private.web_bank_fulfill_644($1,$2,$3,$4,$5,$6,$7,$8) r',
      [b.s.business,b.order,b.offer,proof,owner,request,action,reason],conn);
  it('post-payment explicit approval requires current owner and private marked authority without new money or refund',async()=>{
    const {b,proof,pay,original,request}=await paidBank(),other=await shop();
    expect(await role('service_role',()=>val('SELECT public.approve_paid_order($1,$2,$3) r',[b.order,b.s.business,b.s.owner])))
      .toEqual({approved:false,reason:'managed_web_authority_required'});
    expect(await role('service_role',()=>val("SELECT public.reject_paid_order($1,$2,$3,'legacy') r",[b.order,b.s.business,b.s.owner])))
      .toEqual({rejected:false,reason:'managed_web_authority_required'});
    await expect(rows("UPDATE orders SET status='confirmed' WHERE id=$1",[b.order])).rejects.toThrow('managed_web_fulfillment_requires_authority');
    expect(await fulfill(b,proof,randomUUID(),'approve',null,other.owner)).toBeNull();
    const decision=randomUUID();
    const result=await fulfill(b,proof,decision,'approve');
    expect(result).toMatchObject({action:'approve',payment_id:pay,refund_id:null});
    expect(await fulfill(b,proof,decision,'approve')).toEqual(result);
    expect(await fulfill(b,proof,decision,'reject','different')).toBeNull();
    expect(await resolve(b,proof,request,'confirm',false)).toEqual(original);
    expect(await snapshot(b)).toMatchObject({status:'confirmed',state:'bank_paid',winner_payment_id:pay,payments:1,stock:8,fees:0,payouts:0});
    expect(await val('SELECT count(*)::int r FROM refunds WHERE payment_id=$1',[pay])).toBe(0);
  });
  it('untaxed paid rejection records one direct merchant obligation and releases finalized promo and stock once',async()=>{
    const {b,proof,pay,promoId,original,request}=await paidBank(false,'platform_managed',true),decision=randomUUID();
    expect(promoId).toBeTruthy();
    expect(Number((await one('SELECT current_uses FROM promo_codes WHERE id=$1',[promoId])).current_uses)).toBe(1);
    const result=await fulfill(b,proof,decision,'reject','merchant cannot fulfill');
    expect(result).toMatchObject({action:'reject',payment_id:pay});
    expect(result.refund_id).toBeTruthy();
    expect(await fulfill(b,proof,decision,'reject','merchant cannot fulfill')).toEqual(result);
    expect(await fulfill(b,proof,randomUUID(),'approve')).toBeNull();
    expect(await resolve(b,proof,request,'confirm',false)).toEqual(original);
    expect(await snapshot(b)).toMatchObject({status:'cancelled',state:'bank_paid',winner_payment_id:pay,payments:1,stock:10,fees:0,payouts:0});
    expect(Number((await one('SELECT current_uses FROM promo_codes WHERE id=$1',[promoId])).current_uses)).toBe(0);
    expect(await one('SELECT state FROM promo_reservations WHERE order_id=$1',[b.order])).toEqual({state:'released'});
    expect(await one('SELECT status,gateway,refund_type,is_direct_split,provider_refund_id,dispatched_at,recovery_token FROM refunds WHERE id=$1',[result.refund_id]))
      .toEqual({status:'merchant_obligation',gateway:'direct',refund_type:'full',is_direct_split:false,provider_refund_id:null,dispatched_at:null,recovery_token:null});
    expect(await val('SELECT count(*)::int r FROM refunds WHERE payment_id=$1',[pay])).toBe(1);
    expect(await val('SELECT count(*)::int r FROM order_stock_applications WHERE order_id=$1',[b.order])).toBe(0);
    expect(await view(b,proof)).toMatchObject({proof_id:proof});
  });
  it('taxed post-payment rejection in both payout modes creates one full exact tax ledger obligation and no provider dispatch',async()=>{
    for(const payoutMode of ['platform_managed','direct_split']){
      const {b,proof,pay}=await paidBank(true,payoutMode),request=randomUUID();
      const original=await one('SELECT tax_allocation,tax_fee_basis,amount,status FROM payments WHERE id=$1',[pay]);
      const result=await fulfill(b,proof,request,'reject','merchant cannot fulfill');
      expect(result).toMatchObject({action:'reject',payment_id:pay});
      expect(await fulfill(b,proof,request,'reject','merchant cannot fulfill')).toEqual(result);
      const refund=await one('SELECT * FROM refunds WHERE id=$1',[result.refund_id]);
      expect(refund).toMatchObject({gateway:'direct',status:'merchant_obligation',refund_type:'full',is_direct_split:false,
        provider_refund_id:null,dispatched_at:null,recovery_token:null,provider_connection_id:null,connect_account_id:null});
      expect(Number(refund.amount)).toBe(Number(original.amount));
      expect(refund.tax_allocation).toEqual(original.tax_allocation);
      const ledger=await one('SELECT allocation,selection,request_id FROM merchant_tax_refund_ledger WHERE refund_id=$1',[refund.id]);
      expect(ledger).toEqual({allocation:refund.tax_allocation,selection:{mode:'full'},request_id:request});
      const claimResult=await role('service_role',()=>rows('SELECT * FROM public.claim_refund_dispatch($1,NULL,false)',[refund.id]));
      expect(claimResult.some(r=>r.claimed===true)).toBe(false);
      expect((await one('SELECT status,dispatched_at FROM refunds WHERE id=$1',[refund.id]))).toEqual({status:'merchant_obligation',dispatched_at:null});
      expect(await snapshot(b)).toMatchObject({status:'cancelled',state:'bank_paid',winner_payment_id:pay,payments:1,stock:10,fees:0,payouts:0});
      expect(await one('SELECT tax_allocation,tax_fee_basis,amount,status FROM payments WHERE id=$1',[pay])).toEqual(original);
    }
  });
  it('taxed explicit fulfillment approval preserves M532 collected allocation and creates no refund',async()=>{
    const {b,proof,pay}=await paidBank(true),before=await one('SELECT allocation,fee_basis FROM merchant_tax_payment_ledger WHERE payment_id=$1',[pay]);
    const result=await fulfill(b,proof,randomUUID(),'approve');
    expect(result).toMatchObject({action:'approve',payment_id:pay,refund_id:null});
    expect(await one('SELECT allocation,fee_basis FROM merchant_tax_payment_ledger WHERE payment_id=$1',[pay])).toEqual(before);
    expect(await snapshot(b)).toMatchObject({status:'confirmed',state:'bank_paid',stock:6,payments:1,fees:0,payouts:0});
    expect(await val('SELECT count(*)::int r FROM merchant_tax_refund_ledger WHERE payment_id=$1',[pay])).toBe(0);
  });
  it('competing merchant post-payment decisions serialize in both directions on the exact winner',async()=>{
    for(const firstAction of ['approve','reject']){
      const {b,proof,pay}=await paidBank(),secondAction=firstAction==='approve'?'reject':'approve';
      const [first,second]=await concurrent(c=>fulfill(b,proof,randomUUID(),firstAction,firstAction==='reject'?'not fulfilled':null,b.s.owner,c),
        c=>fulfill(b,proof,randomUUID(),secondAction,secondAction==='reject'?'not fulfilled':null,b.s.owner,c));
      expect(first.action).toBe(firstAction);expect(second).toBeNull();
      expect(await count('web_bank_fulfillments_644','proof_id',proof)).toBe(1);
      expect(await val('SELECT count(*)::int r FROM refunds WHERE payment_id=$1',[pay])).toBe(firstAction==='reject'?1:0);
      expect(await stock(b.s)).toBe(firstAction==='reject'?10:8);
    }
  });
  it('paid rejection does not adopt an unrelated refund and rolls back tax reservation and stock on later decision failure',async()=>{
    const {b,proof,pay}=await paidBank(true),decision=randomUUID();
    // Test control uses the existing canonical reserve with a distinct request.
    const p=await one('SELECT amount FROM payments WHERE id=$1',[pay]);
    const separate=await role('service_role',()=>val("SELECT public.reserve_merchant_tax_refund_980($1,$2,$3,'{\"mode\":\"full\"}'::jsonb,$4,'separate request',$5,'business') r",
      [pay,b.s.business,p.amount,randomUUID(),b.s.owner]));
    expect(separate.refund_id).toBeTruthy();
    expect(await fulfill(b,proof,decision,'reject','do not adopt')).toBeNull();
    expect(await snapshot(b)).toMatchObject({status:'paid_pending_approval',stock:6});
    // Failed earlier reservation remains history; canonical M532 excludes it from full refund accounting.
    await rows("UPDATE refunds SET status='failed' WHERE id=$1",[separate.refund_id]);
    await rows("CREATE FUNCTION private.m644_test_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'm644 fulfillment injected failure'; END $$");
    try {
      await rows('CREATE TRIGGER m644_fault BEFORE INSERT ON private.web_bank_fulfillments_644 FOR EACH ROW EXECUTE FUNCTION private.m644_test_abort()');
      await expect(fulfill(b,proof,decision,'reject','do not adopt')).rejects.toThrow('m644 fulfillment injected failure');
      expect(await snapshot(b)).toMatchObject({status:'paid_pending_approval',state:'bank_paid',stock:6,payments:1});
      expect(await val("SELECT count(*)::int r FROM refunds WHERE payment_id=$1 AND status='merchant_obligation'",[pay])).toBe(0);
      expect(await val('SELECT count(*)::int r FROM merchant_tax_refund_ledger WHERE request_id=$1',[decision])).toBe(0);
    } finally {
      await rows('DROP TRIGGER m644_fault ON private.web_bank_fulfillments_644');
      await rows('DROP FUNCTION private.m644_test_abort()');
    }
    expect(await fulfill(b,proof,decision,'reject','do not adopt')).toMatchObject({action:'reject',payment_id:pay});
  });
  it('READ COMMITTED requirement rejects repeatable-read mutations without changing proof state',async()=>{
    const b=await bank();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try { await expect(submit(b,randomUUID(),'NOT-COMMITTED')).rejects.toThrow('READ COMMITTED'); }
    finally { await db.query('ROLLBACK'); }
    expect(await count('web_bank_proofs_644','offer_id',b.offer)).toBe(0);
  });
  it('rollback refuses any durable proof/credential or managed use',async()=>{
    await expect(db.query(rollback)).rejects.toThrow('rollback refused');
    await db.query('ROLLBACK');
    expect(await val("SELECT to_regclass('private.web_bank_proofs_644') IS NOT NULL r")).toBe(true);
  });
});
