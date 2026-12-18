/** M638 on the catalog-oracle's full-replayed disposable PG17 only. */
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.ORDER_TAX_LINE_638_TEST_DATABASE_URL;
if (!url) throw new Error('ORDER_TAX_LINE_638_TEST_DATABASE_URL is required');
const parsed = new URL(url);
if (!['127.0.0.1', 'localhost'].includes(parsed.hostname) || parsed.pathname !== '/waaiio_order_tax_line_638_test') {
  throw new Error('Dedicated local full-schema M638 test database required');
}
const signature = 'public.create_order_atomic(uuid,uuid,uuid,text,text,text,numeric,numeric,numeric,uuid,text,text,uuid,text,numeric,numeric,text,text,text,text,jsonb,uuid,boolean,numeric,jsonb,boolean)';
const migration = readFileSync('supabase/migrations/638_order_tax_repeated_lines.sql', 'utf8');
const rollback = readFileSync('docs/ops/638-order-tax-repeated-lines-rollback.sql', 'utf8');
let db: Client;
const rows = async (sql: string, args: unknown[] = [], conn = db) => (await conn.query(sql,args)).rows;
const one = async (sql: string, args: unknown[] = [], conn = db) => (await rows(sql,args,conn))[0];
const value = async (sql: string, args: unknown[] = [], conn = db) => (await one(sql,args,conn)).r;
async function asRole<T>(conn: Client, role: 'anon'|'authenticated'|'service_role', operation: () => Promise<T>): Promise<T> {
  await conn.query(`SET ROLE ${role}`);
  try { return await operation(); } finally { await conn.query('RESET ROLE'); }
}

type Shop = { business: string; owner: string; product: string; session: string; addon: string; secondAddon: string; variant: string; secondVariant: string };
type Item = { product_id: string; quantity: number; unit_price?: number; variant_id?: string | null; addons?: Array<{ id: string; quantity: number }> | null };
type Options = { zone?: string | null; shipping?: number; promo?: string | null };
async function shop(stock = 10, enabled = true, mode = 'exclusive'): Promise<Shop> {
  const [business,owner,product,session,addon,secondAddon,variant,secondVariant] = Array.from({length:8},()=>randomUUID());
  await rows('INSERT INTO auth.users(id,email) VALUES($1,$2)',[owner,owner+'@example.test']);
  await rows("INSERT INTO businesses(id,owner_id,name,slug,address,city,phone,country_code,status,category,payout_mode) VALUES($1,$2,'Tax 638',$1::uuid::text,'Address','City','15550000001','NG','active','restaurant','platform_managed')",[business,owner]);
  await rows("INSERT INTO products(id,business_id,name,price,is_active,track_inventory,stock_quantity) VALUES($1,$2,'Meal',100,true,true,$3)",[product,business,stock]);
  await rows("INSERT INTO bot_sessions(id,business_id,user_id,whatsapp_number) VALUES($1,$2,$3,'15550000001')",[session,business,owner]);
  await rows("INSERT INTO merchant_tax_settings(business_id,enabled,label,rate_bps,price_mode) VALUES($1,$2,'Tax',750,$3)",[business,enabled,mode]);
  await rows("INSERT INTO product_addons(id,business_id,product_id,name,price,price_type,is_active) VALUES($1,$2,$3,'Extra',10,'fixed',true),($4,$2,$3,'Side',20,'fixed',true)",[addon,business,product,secondAddon]);
  await rows("INSERT INTO product_variants(id,product_id,label,price,is_active,stock_quantity) VALUES($1,$2,'Large',120,true,$3),($4,$2,'Small',80,true,$3)",[variant,product,stock,secondVariant]);
  return {business,owner,product,session,addon,secondAddon,variant,secondVariant};
}
const item = (s: Shop, quantity = 1, over: Partial<Item> = {}): Item => ({product_id:s.product,quantity,unit_price:100,...over});
const repeated = (s: Shop) => [item(s,1,{addons:[{id:s.addon,quantity:1}]}),item(s,2,{addons:[{id:s.addon,quantity:2},{id:s.secondAddon,quantity:1}]})];
const key = (s: Shop, variant = 'base') => `product:${s.product}:${variant}`;
const quote = (s: Shop, items: Item[], opts: Options = {}, conn = db) => asRole(conn,'service_role',()=>value(`SELECT public.create_order_atomic(p_bot_session_id:=$1,p_business_id:=$2,p_user_id:=$3,p_items:=$4,p_validate_products:=true,p_preview:=true,p_delivery_zone_id:=$5,p_shipping_cost:=$6,p_promo_code_id:=$7) r`,[s.session,s.business,s.owner,JSON.stringify(items),opts.zone??null,opts.shipping??0,opts.promo??null],conn));
const commit = (s: Shop, items: Item[], q: any, opts: Options = {}, conn = db) => asRole(conn,'service_role',()=>value(`SELECT public.create_order_atomic(p_bot_session_id:=$1,p_business_id:=$2,p_user_id:=$3,p_items:=$4,p_validate_products:=true,p_expected_total:=$5,p_total_amount:=$5,p_expected_tax_snapshot:=$6,p_discount_amount:=$7,p_volume_discount_amount:=$8,p_addons_total:=$9,p_delivery_zone_id:=$10,p_shipping_cost:=$11,p_promo_code_id:=$12) r`,[s.session,s.business,s.owner,JSON.stringify(items),q.server_total,JSON.stringify(q.tax_snapshot),q.server_discount,q.server_volume_discount,q.server_addons_total,opts.zone??null,opts.shipping??0,opts.promo??null],conn));
async function state(s: Shop) {
  return one(`SELECT (SELECT stock_quantity FROM products WHERE id=$1) stock,
    (SELECT count(*) FROM orders WHERE business_id=$2)::int orders,
    (SELECT count(*) FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.business_id=$2)::int items,
    (SELECT count(*) FROM order_stock_applications a JOIN orders o ON o.id=a.order_id WHERE o.business_id=$2)::int markers,
    (SELECT count(*) FROM promo_reservations a JOIN orders o ON o.id=a.order_id WHERE o.business_id=$2)::int promos`,[s.product,s.business]);
}
const ids = (q: any) => q.tax_snapshot.lines.map((l:{id:string})=>l.id);
const taxLines = (q: any) => q.tax_snapshot.lines as Array<{id:string;quantity:number;netAmount:number;taxAmount:number;grossAmount:number;discountAmount:number;lineDiscountAmount:number;treatment:string}>;
const definition = () => one('SELECT pg_get_functiondef($1::regprocedure) body, proacl::text acl, proowner, proconfig, prosecdef FROM pg_proc WHERE oid=$1::regprocedure',[signature]);

describe('M638 distinct repeated order tax lines (real PG17)',()=>{
  beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeGreaterThanOrEqual(170000);expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeLessThan(180000);});
  afterAll(async()=>{await db?.end();});

  it('retains the exact authority and denies both browser roles',async()=>{
    const d=await definition();expect(d.prosecdef).toBe(true);expect(d.proconfig).toEqual(['search_path=public']);
    expect((await one('SELECT pg_get_userbyid($1) owner',[d.proowner])).owner).toBe('postgres');
    for(const role of ['anon','authenticated','service_role']) expect((await one('SELECT has_function_privilege($1,$2,\'EXECUTE\') allowed',[role,signature])).allowed).toBe(role==='service_role');
    const s=await shop();
    for(const role of ['anon','authenticated'] as const) await expect(asRole(db,role,()=>value('SELECT public.create_order_atomic($1,$2,$3) r',[s.session,s.business,s.owner]))).rejects.toThrow(/permission denied/);
    expect((await quote(s,[item(s)])).is_preview).toBe(true);
  });

  it('reproduces the old collision, preserves singleton and tax-off snapshots, historical replay and exact rollback/reapply',async()=>{
    const s=await shop(), disabled=await shop(10,false), historic=await shop();
    const unique=[item(s,2,{variant_id:s.variant,addons:[{id:s.addon,quantity:2}]}),item(s,1,{variant_id:s.secondVariant})];
    const unmerged=[item(disabled),item(disabled,2)];
    const current=await definition();
    const baseline=await quote(s,unique);const disabledBaseline=await quote(disabled,unmerged);
    await db.query(rollback);
    try {
      await expect(quote(historic,repeated(historic))).rejects.toThrow(/Duplicate tax line identifier/);
      expect(await quote(s,unique)).toEqual(baseline);
      expect(await quote(disabled,unmerged)).toEqual(disabledBaseline);
      const oldItems=[item(historic,1,{addons:[{id:historic.addon,quantity:1}]})];
      const oldQuote=await quote(historic,oldItems);const oldOrder=await commit(historic,oldItems,oldQuote);
      const oldState=await state(historic);const before=await definition();
      await db.query(migration);await db.query(migration);
      expect(await definition()).toEqual(current);
      expect(await quote(s,unique)).toEqual(baseline);
      expect(await quote(disabled,unmerged)).toEqual(disabledBaseline);
      expect(await commit(disabled,unmerged,disabledBaseline)).toMatchObject({created:true,tax_snapshot:null,server_total:300});
      expect(await state(disabled)).toEqual({stock:7,orders:1,items:2,markers:1,promos:0});
      expect(ids(oldQuote)).toEqual([key(historic),`addon:${key(historic)}:${historic.addon}`]);
      await rows('UPDATE merchant_tax_settings SET rate_bps=900 WHERE business_id=$1',[historic.business]);
      expect(await commit(historic,oldItems,oldQuote)).toMatchObject({created:false,order_id:oldOrder.order_id,tax_snapshot:oldQuote.tax_snapshot});
      expect(await state(historic)).toEqual(oldState);
      expect((await one('SELECT tax_snapshot,items_fingerprint FROM orders WHERE id=$1',[oldOrder.order_id]))).toEqual({tax_snapshot:oldQuote.tax_snapshot,items_fingerprint:oldOrder.items_fingerprint});
      const currentShop=await shop(),currentItems=repeated(currentShop),currentQuote=await quote(currentShop,currentItems);
      const currentOrder=await commit(currentShop,currentItems,currentQuote),currentState=await state(currentShop);
      await db.query(rollback);expect(await definition()).toEqual(before);
      // The rollback restores the prior calculation for NEW quotes, but stored
      // already-committed suffixed snapshots still replay without being rewritten.
      expect(await commit(currentShop,currentItems,currentQuote)).toMatchObject({created:false,order_id:currentOrder.order_id,tax_snapshot:currentQuote.tax_snapshot});
      expect(await state(currentShop)).toEqual(currentState);
    } finally {await db.query(migration);}
    expect(await definition()).toEqual(current);
  });

  it('quotes distinct same-base, same-add-on occurrences with no mutation and commits exactly once',async()=>{
    const s=await shop();const items=repeated(s);const before=await state(s);const q=await quote(s,items);
    expect(await state(s)).toEqual(before);
    expect(ids(q)).toEqual([`${key(s)}:line:1`,`addon:${key(s)}:line:1:${s.addon}`,`${key(s)}:line:2`,...([s.addon,s.secondAddon].sort().map(id=>`addon:${key(s)}:line:2:${id}`))]);
    expect(q.tax_snapshot).toMatchObject({netAmount:35000,taxAmount:2625,grossAmount:37625,percentageFeeBase:35000});
    expect(await quote(s,items)).toEqual(q);
    const order=await commit(s,items,q);expect(order).toMatchObject({created:true,tax_snapshot:q.tax_snapshot});
    expect(await state(s)).toEqual({stock:7,orders:1,items:2,markers:1,promos:0});
    expect(await rows('SELECT quantity,addons FROM order_items WHERE order_id=$1 ORDER BY quantity',[order.order_id])).toEqual(items.map(x=>({quantity:x.quantity,addons:x.addons})));
    expect(await commit(s,items,q)).toMatchObject({created:false,order_id:order.order_id,tax_snapshot:q.tax_snapshot});
    expect(await state(s)).toEqual({stock:7,orders:1,items:2,markers:1,promos:0});
  });

  it('distinguishes identical repeated variant rows, leaves an unrelated variant singleton intact and deducts exact variant stock',async()=>{
    const s=await shop();const v=item(s,2,{variant_id:s.variant,addons:[{id:s.addon,quantity:1}]});
    const items=[v,{...v},item(s,1,{variant_id:s.secondVariant})];const q=await quote(s,items);
    expect(ids(q)).toContain(`${key(s,s.variant)}:line:1`);expect(ids(q)).toContain(`${key(s,s.variant)}:line:2`);expect(ids(q)).toContain(key(s,s.secondVariant));
    expect(new Set(ids(q)).size).toBe(5);await commit(s,items,q);
    expect((await one('SELECT stock_quantity FROM product_variants WHERE id=$1',[s.variant])).stock_quantity).toBe(6);
    expect((await one('SELECT stock_quantity FROM product_variants WHERE id=$1',[s.secondVariant])).stock_quantity).toBe(9);
    expect((await state(s)).stock).toBe(10);
    const base=await shop();const mixed=await quote(base,[item(base,1,{variant_id:null}),item(base,1,{variant_id:''})]);
    expect(ids(mixed)).toEqual([`${key(base)}:line:1`,`${key(base)}:line:2`]);
  });

  it.each(['inclusive','exclusive'])('keeps %s tax, direct volume discount, promotion and delivery allocation',async mode=>{
    const s=await shop(10,true,mode);const zone=randomUUID();const promo=randomUUID();
    await rows("INSERT INTO delivery_zones(id,business_id,name,price,is_active) VALUES($1,$2,'Local',3,true)",[zone,s.business]);
    await rows("INSERT INTO volume_discount_rules(business_id,product_id,name,min_quantity,discount_type,discount_value,is_active) VALUES($1,$2,'Two items',2,'fixed_total',5,true)",[s.business,s.product]);
    await rows("INSERT INTO promo_codes(id,business_id,code,discount_type,discount_value,is_active) VALUES($1,$2,'TEN','fixed',10,true)",[promo,s.business]);
    const items=repeated(s);const opts={zone,shipping:3,promo};const before=await state(s);const q=await quote(s,items,opts);
    expect(await state(s)).toEqual(before);expect(q.server_volume_discount).toEqual(5);expect(q.server_discount).toEqual(10);expect(q.server_addons_total).toEqual(50);
    const lines=taxLines(q);expect(lines.find(l=>l.id===`${key(s)}:line:1`)?.lineDiscountAmount).toBe(0);expect(lines.find(l=>l.id===`${key(s)}:line:2`)?.lineDiscountAmount).toBe(500);
    expect(lines.find(l=>l.id==='delivery')).toMatchObject({treatment:'exempt',discountAmount:0,taxAmount:0,grossAmount:300});
    expect(lines.reduce((sum,l)=>sum+l.discountAmount,0)).toEqual(1500);
    for(const line of lines)expect(line.grossAmount).toBe(line.netAmount+line.taxAmount);
    expect(q.tax_snapshot.grossAmount).toBe(q.tax_snapshot.netAmount+q.tax_snapshot.taxAmount);
    expect(q.tax_snapshot.percentageFeeBase).toBe(q.tax_snapshot.netAmount);
    expect((await commit(s,items,q,opts)).tax_snapshot).toEqual(q.tax_snapshot);
    expect(await state(s)).toEqual({stock:7,orders:1,items:2,markers:1,promos:1});
    // Treatment remains a product-level rule for every separately identified line.
    const other=await shop(10,true,mode);const zero=randomUUID();const exempt=randomUUID();
    await rows("INSERT INTO products(id,business_id,name,price,is_active,tax_treatment,tax_label,tax_rate_bps,tax_price_mode) VALUES($1,$2,'Zero rated',10,true,'override','Zero',0,$3),($4,$2,'Exempt',20,true,'exempt',NULL,NULL,NULL)",[zero,other.business,mode,exempt]);
    const policyItems=[item(other,1,{product_id:zero}),item(other,2,{product_id:zero}),item(other,1,{product_id:exempt}),item(other,2,{product_id:exempt})];
    const policyQuote=await quote(other,policyItems);
    expect(taxLines(policyQuote).filter(line=>line.treatment==='zero_rated')).toHaveLength(2);
    expect(taxLines(policyQuote).filter(line=>line.treatment==='exempt')).toHaveLength(2);
    expect(policyQuote.tax_snapshot).toMatchObject({netAmount:9000,taxAmount:0,grossAmount:9000});
    expect((await commit(other,policyItems,policyQuote)).tax_snapshot).toEqual(policyQuote.tax_snapshot);
  });

  it('fails aggregate stock, tampered or stale quotes and changed configurations atomically',async()=>{
    const s=await shop(2);const items=repeated(s);const before=await state(s);const q=await quote(s,items);
    await expect(commit(s,items,q)).rejects.toThrow(/insufficient_stock/);expect(await state(s)).toEqual(before);
    const other=await shop();const valid=repeated(other);const vq=await quote(other,valid);const old=await state(other);
    await expect(commit(other,valid,{...vq,server_total:vq.server_total+1})).rejects.toThrow(/total_mismatch/);
    await expect(commit(other,valid,{...vq,tax_snapshot:{...vq.tax_snapshot,grossAmount:1}})).rejects.toThrow(/tax_terms_changed/);
    await expect(commit(other,[...valid].reverse(),vq)).rejects.toThrow(/tax_terms_changed/);
    await rows('UPDATE products SET price=101 WHERE id=$1',[other.product]);
    await expect(commit(other,valid,vq)).rejects.toThrow(/tax_terms_changed/);expect(await state(other)).toEqual(old);
  });

  it('rejects foreign catalog choices, invalid quantities, duplicate same-parent add-ons and tax line overflow',async()=>{
    const s=await shop();const foreign=await shop();const before=await state(s);
    await expect(quote(s,[item(s,1,{product_id:foreign.product})])).rejects.toThrow(/product_wrong_business/);
    await expect(quote(s,[item(s,1,{variant_id:foreign.variant})])).rejects.toThrow(/variant_wrong_product/);
    await expect(quote(s,[item(s,1,{addons:[{id:foreign.addon,quantity:1}]})])).rejects.toThrow(/addon_wrong_business/);
    await expect(quote(s,[item(s,0)])).rejects.toThrow(/invalid_quantity/);
    await expect(quote(s,[item(s,1,{addons:[{id:s.addon,quantity:1},{id:s.addon,quantity:1}]})])).rejects.toThrow(/Duplicate tax line identifier/);
    await expect(quote(s,Array.from({length:201},()=>item(s)))).rejects.toThrow(/Tax quote requires 1-200 lines/);
    const line={id:'duplicate',description:'Item',quantity:1,unitAmount:100};
    await expect(asRole(db,'service_role',()=>value('SELECT public.calculate_merchant_tax_quote_980($1,$2,$3) r',[JSON.stringify({enabled:true,label:'Tax',rateBps:750,priceMode:'exclusive'}),'NGN',JSON.stringify([line,line])]))).rejects.toThrow(/Duplicate tax line identifier/);
    expect(await state(s)).toEqual(before);
  });

  it('serializes concurrent same-session commits with the same quote and stock reservation',async()=>{
    const s=await shop();const items=repeated(s);const q=await quote(s,items);const second=new Client({connectionString:url});await second.connect();
    try {const result=await Promise.all([commit(s,items,q),commit(s,items,q,{},second)]);
      expect(new Set(result.map(r=>r.order_id)).size).toBe(1);expect(result.filter(r=>r.created)).toHaveLength(1);
      expect(await state(s)).toEqual({stock:7,orders:1,items:2,markers:1,promos:0});
    } finally {await second.end();}
  });

  it('M636 wrapper consumes its verified token once and preserves distinct configuration rows after an atomic refusal',async()=>{
    const s=await shop(2);const items=repeated(s);const q=await quote(s,items);
    const t=(await one("INSERT INTO web_checkout_tokens(business_id,phone_e164,phone_verified,name_first,name_last,code_hash,expires_at) VALUES($1,'+2348011111111',true,'Ada','Obi','hash-ok',now()+interval '10 minutes') RETURNING id",[s.business])).id;
    const body={items,total_amount:q.server_total,tax_snapshot:q.tax_snapshot,addons_total:q.server_addons_total};
    const place=()=>asRole(db,'service_role',()=>value('SELECT public.svc_web_checkout_place_order($1,$2,$3,$4) r',[t,s.business,s.owner,JSON.stringify(body)]));
    await expect(place()).rejects.toThrow(/insufficient_stock|out_of_stock|stock/);
    expect((await one('SELECT used_at FROM web_checkout_tokens WHERE id=$1',[t])).used_at).toBeNull();expect((await state(s)).orders).toBe(0);
    await rows('UPDATE products SET stock_quantity=10 WHERE id=$1',[s.product]);
    const order=await place();expect(order.order_id).toBeTruthy();expect(await place()).toMatchObject({replay:true,order_id:order.order_id});
    expect(await state(s)).toEqual({stock:7,orders:1,items:2,markers:1,promos:0});
    expect(await one('SELECT tax_snapshot,total_amount,channel FROM orders WHERE id=$1',[order.order_id])).toEqual({tax_snapshot:q.tax_snapshot,total_amount:q.server_total.toFixed(2),channel:'web'});
  });
});
